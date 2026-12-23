#include <cmath>
#include <cstring>
#include <atomic>
#include "core/types.hpp"
#include "core/audio.hpp"
#include "core/cpu.hpp"
#include "core/mmu.hpp"
#include "core/sys.hpp"

namespace {

constexpr u32 BUFFSIZE = 1 << 15;
constexpr u32 BUFFMASK = BUFFSIZE - 1;

u8 dataRing[BUFFSIZE];
f32 deltaRing[BUFFSIZE];

std::atomic<u32> ringStart{0};
std::atomic<u32> ringEnd{0};
std::atomic<u32> ringSize{0};

u32 outputSampleRate = 22050;
f32 outputDelta = 1.0f / 22050.0f;
u8 lastLevel = 128;
f32 resampleError = 0.0f;

enum class HLEState {
    detect,
    disabled,
    enabled
};

HLEState hleState = HLEState::detect;
u32 irqAddress = 0;
u32 hleFrequency = 0;
std::atomic<bool> hleEnabled{false};
std::atomic<u8*> hleBuffer{nullptr};
std::atomic<u32*> hlePlayhead{nullptr};
f32 hlePhase = 0.0f;

u32 prevData = ~0u;
u64 prevTicks = 0;

// Largest time span a single level-change event may represent. Anything longer
// is a held (DC) level, so clamping only prevents one anomalous gap from
// desyncing playback for seconds.
constexpr f32 kMaxEventDelta = 0.5f;

void clearRing() {
    ringStart.store(0, std::memory_order_relaxed);
    ringEnd.store(0, std::memory_order_relaxed);
    ringSize.store(0, std::memory_order_relaxed);
    resampleError = 0.0f;
}

u32 clockHz() {
    return SYS::SYSPLLCTRL == 0x25 ? 72000000u : 45000000u;
}

u8* mapAddress(u32 v, u32 length) {
    const u64 addr = v;
    const u64 end = addr + length;
    if (end < addr)
        return nullptr; // overflow

    if (end <= sizeof(MMU::flash))
        return MMU::flash + v;

    if (addr >= 0x10000000 && end <= 0x10000000ull + sizeof(MMU::sram))
        return MMU::sram + (v - 0x10000000);

    if (addr >= 0x20000000 && end <= 0x20000000ull + sizeof(MMU::sram1))
        return MMU::sram1 + (v - 0x20000000);

    if (addr >= 0x20004000 && end <= 0x20004000ull + sizeof(MMU::usbsram))
        return MMU::usbsram + (v - 0x20004000);

    return nullptr;
}

} // namespace

namespace AUDIO {

    bool init(u32 sampleRate) {
        if (sampleRate == 0)
            sampleRate = 22050;
        outputSampleRate = sampleRate;
        outputDelta = 1.0f / f32(outputSampleRate);
        reset();
        return true;
    }

    void reset() {
        clearRing();
        lastLevel = 128;

        hleState = HLEState::detect;
        irqAddress = 0;
        hleFrequency = 0;
        hleEnabled.store(false, std::memory_order_release);
        hleBuffer.store(nullptr, std::memory_order_release);
        hlePlayhead.store(nullptr, std::memory_order_release);
        hlePhase = 0.0f;

        prevData = ~0u;
        prevTicks = CPU::cpuTotalTicks;
    }

    u32 sampleRate() {
        return outputSampleRate;
    }

    void update() {
        if (CPU::cpuTotalTicks - prevTicks > 1000)
            write(u8(prevData));
    }

    void write(u8 data) {
        prevData = data;

        // Always advance prevTicks, even during HLE playback: otherwise the
        // first ring event after HLE is disabled would span the whole HLE
        // period and stall playback for seconds.
        const u64 ticks = CPU::cpuTotalTicks;
        f32 delta = f32(ticks - prevTicks) / f32(clockHz());
        prevTicks = ticks;
        if (!(delta < kMaxEventDelta))
            delta = kMaxEventDelta;

        if (hleEnabled.load(std::memory_order_acquire))
            return;

        const u32 e = ringEnd.load(std::memory_order_relaxed);
        deltaRing[e] = delta;
        dataRing[e] = data;

        const u32 next = (e + 1) & BUFFMASK;
        ringEnd.store(next, std::memory_order_release);

        if (ringSize.load(std::memory_order_relaxed) == BUFFSIZE) {
            // Full: drop the oldest queued event.
            ringStart.store((ringStart.load(std::memory_order_relaxed) + 1) & BUFFMASK,
                            std::memory_order_release);
        } else {
            ringSize.fetch_add(1, std::memory_order_release);
        }
    }

    void checkHLE(u32 rate) {
        const u32 timerIRQ = MMU::read32(SYS::VTOR + (34 << 2));
        if (hleState != HLEState::detect && irqAddress == timerIRQ)
            return;

        hleState = HLEState::disabled;
        if (hleEnabled.exchange(false, std::memory_order_acq_rel)) {
            // Leaving HLE playback: discard the ring so stale audio is not
            // played when the ring path resumes.
            clearRing();
        }

        irqAddress = timerIRQ;
        u32 irqChecksum = 0;
        for (u32 i = 0; i < 10; ++i)
            irqChecksum += MMU::read32(timerIRQ + (i << 2));

        if (irqChecksum != 0x32a90803 || rate == 0)
            return;

        const u32 vbuffer = MMU::read32(timerIRQ + 0x70 - 1);
        const u32 vplay = MMU::read32(timerIRQ + 0x6c - 1);

        if ((vplay & 3) != 0)
            return;

        u8* bufferPtr = mapAddress(vbuffer, 1024);
        u8* playPtr = mapAddress(vplay, 4);
        if (!bufferPtr || !playPtr)
            return;

        const u32 sampleFreq = clockHz() / rate;
        if (sampleFreq == 0)
            return;

        hleFrequency = sampleFreq;
        hleBuffer.store(bufferPtr, std::memory_order_release);
        hlePlayhead.store(reinterpret_cast<u32*>(playPtr), std::memory_order_release);
        hlePhase = 0.0f;
        clearRing();
        hleEnabled.store(true, std::memory_order_release);
        hleState = HLEState::enabled;
    }

    u32 read(u8* out, u32 frames) {
        if (!out || frames == 0)
            return 0;

        if (hleEnabled.load(std::memory_order_acquire)) {
            u8* bufferPtr = hleBuffer.load(std::memory_order_acquire);
            u32* playPtr = hlePlayhead.load(std::memory_order_acquire);
            if (bufferPtr && playPtr) {
                const f32 step = f32(hleFrequency) / f32(outputSampleRate);
                if (step > 0.0f) {
                    u32 playhead = 0;
                    std::memcpy(&playhead, playPtr, sizeof(playhead));
                    const u8* src = bufferPtr + 512 * ((playhead >> 9) & 1);

                    for (u32 i = 0; i < frames; ++i) {
                        while (hlePhase >= 512.0f) {
                            std::memcpy(&playhead, playPtr, sizeof(playhead));
                            src = bufferPtr + 512 * ((playhead >> 9) & 1);
                            hlePhase -= 512.0f;
                        }
                        const u32 index = u32(hlePhase);
                        out[i] = src[index];
                        hlePhase += step;
                    }
                    return frames;
                }
            }
        }

        u32 start = ringStart.load(std::memory_order_acquire);
        u32 pending = ringSize.load(std::memory_order_acquire);
        const u32 initialPending = pending;
        f32 err = resampleError;

        for (u32 i = 0; i < frames; ++i) {
            while (pending > 0) {
                const f32 d = (deltaRing[start] + err) - outputDelta;
                if (d > 0.0f) {
                    deltaRing[start] = d;
                    err = 0.0f;
                    break;
                }
                lastLevel = dataRing[start];
                err = -d;
                start = (start + 1) & BUFFMASK;
                pending--;
            }
            out[i] = lastLevel;
        }

        ringStart.store(start, std::memory_order_release);
        const u32 consumed = initialPending - pending;
        if (consumed)
            ringSize.fetch_sub(consumed, std::memory_order_release);
        resampleError = err;
        return frames;
    }
}
