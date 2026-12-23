#include <algorithm>
#include <cmath>
#include <cstring>
#include <vector>

#include "core/emulator.hpp"
#include "core/adc.hpp"
#include "core/audio.hpp"
#include "core/cpu.hpp"
#include "core/gpio.hpp"
#include "core/loadBin.hpp"
#include "core/mmu.hpp"
#include "core/rtc.hpp"
#include "core/screen.hpp"
#include "core/sd.hpp"
#include "core/spi.hpp"
#include "core/sys.hpp"
#include "core/timers.hpp"

namespace {

constexpr u32 kFramebufferWidth = 220;
constexpr u32 kFramebufferHeight = 176;
constexpr u32 kFramebufferPixels = kFramebufferWidth * kFramebufferHeight;

// Keep the framebuffer 4-byte aligned so JS can create Uint16Array views.
alignas(4) u16 framebuffer[kFramebufferPixels];

bool initialized = false;
bool romLoaded = false;
bool paused = false;

constexpr double kMaxFrameDeltaMs = 100.0;
constexpr double kMaxAccumulatedMs = 100.0;
double frameAccumulatorMs = 0.0;

void clearFramebuffer() {
    std::memset(framebuffer, 0, sizeof(framebuffer));
    SCREEN::dirty = 1;
}

void resetTiming() {
    frameAccumulatorMs = 0.0;
}

double clockMHz() {
    return SYS::SYSPLLCTRL == 0x25 ? 72.0 : 45.0;
}

void runCycles(u64 cycles) {
    const u64 endTicks = CPU::cpuTotalTicks + cycles;

    while (CPU::cpuTotalTicks < endTicks) {
        GPIO::update();

        const u64 remaining64 = endTicks - CPU::cpuTotalTicks;
        u32 remaining = remaining64 > 0xFFFFFFFFull ? 0xFFFFFFFFu : u32(remaining64);
        remaining = std::min(remaining, SYS::update());
        remaining = std::min(remaining, TIMERS::update());

        CPU::cpuNextEvent = CPU::cpuTotalTicks + remaining;
        CPU::thumbExecute();
    }
}

// Power-on reset of every emulated subsystem. EEPROM and the SD card image
// are storage and are intentionally preserved.
void coldBoot() {
    MMU::init();
    std::memset(MMU::sram, 0, sizeof(MMU::sram));
    std::memset(MMU::sram1, 0, sizeof(MMU::sram1));
    std::memset(MMU::usbsram, 0, sizeof(MMU::usbsram));

    SCREEN::LCD = framebuffer;
    SCREEN::LCDReset();
    clearFramebuffer();

    SPI::init();
    SD::reset();
    RTC::init();

    CPU::init();
    CPU::reset();
    AUDIO::reset();
}

} // namespace

extern "C" {

bool emu_init(void) {
    if (initialized)
        return true;

    SCREEN::LCD = framebuffer;
    clearFramebuffer();

    MMU::init();
    SD::init("", "");
    SPI::spi0Out(SD::write);
    CPU::init();
    CPU::reset();
    AUDIO::init(22050);

    initialized = true;
    romLoaded = false;
    paused = false;
    resetTiming();
    return true;
}

void emu_reset(void) {
    if (!initialized)
        return;

    coldBoot();
    paused = false;
    resetTiming();
}

void emu_step_frame(double dt_ms) {
    if (!initialized || !romLoaded || paused)
        return;
    if (!(dt_ms > 0.0))
        return;

    if (dt_ms > kMaxFrameDeltaMs)
        dt_ms = kMaxFrameDeltaMs;

    frameAccumulatorMs += dt_ms;
    if (frameAccumulatorMs > kMaxAccumulatedMs)
        frameAccumulatorMs = kMaxAccumulatedMs;

    const double clock = clockMHz();
    const double cyclesThisStep = frameAccumulatorMs * 1000.0 * clock;
    const u64 cycles = u64(cyclesThisStep);
    if (cycles == 0)
        return;

    frameAccumulatorMs -= double(cycles) / (clock * 1000.0);
    if (frameAccumulatorMs < 0.0)
        frameAccumulatorMs = 0.0;

    runCycles(cycles);
}

void emu_set_paused(bool value) {
    if (paused == value)
        return;
    paused = value;
    // Never catch up emulated time that elapsed while paused.
    resetTiming();
}

bool emu_is_paused(void) {
    return paused;
}

bool emu_load_rom(const uint8_t* data, uint32_t size) {
    if (!initialized || !data || size == 0)
        return false;

    // Stage the load so malformed input never destroys the current ROM.
    std::vector<uint8_t> backup(MMU::flash, MMU::flash + sizeof(MMU::flash));
    std::memset(MMU::flash, 0, sizeof(MMU::flash));
    if (!loadBin(data, size)) {
        std::memcpy(MMU::flash, backup.data(), backup.size());
        return false;
    }

    romLoaded = true;

    // Start from a clean machine: a previous game may have left the emulated
    // hardware in a stuck state. Storage (EEPROM, SD image) is preserved.
    emu_reset();
    return true;
}

bool emu_is_rom_loaded(void) {
    return romLoaded;
}

void emu_set_button(int button, bool pressed) {
    if (!initialized)
        return;

    const u32 state = pressed ? 1u : 0u;
    switch (button) {
    case EMU_BUTTON_A:
        GPIO::input(1, 9, state);
        break;
    case EMU_BUTTON_B:
        GPIO::input(1, 4, state);
        break;
    case EMU_BUTTON_C:
        GPIO::input(1, 10, state);
        break;
    case EMU_BUTTON_FLASH:
        GPIO::input(0, 1, state);
        break;
    case EMU_BUTTON_UP:
        GPIO::input(1, 13, state);
        break;
    case EMU_BUTTON_DOWN:
        GPIO::input(1, 3, state);
        break;
    case EMU_BUTTON_LEFT:
        GPIO::input(1, 25, state);
        break;
    case EMU_BUTTON_RIGHT:
        GPIO::input(1, 7, state);
        break;
    default:
        break;
    }
}

void emu_set_axis(int16_t x, int16_t y) {
    if (!initialized)
        return;

    const int32_t ax = int32_t(x);
    const int32_t ay = int32_t(y);
    ADC::DAT8 = u32((ax / 2) + 0x8000);
    ADC::DAT9 = u32((-ay / 2) + 0x8000);
}

const uint16_t* emu_framebuffer_ptr(void) {
    return framebuffer;
}

uint32_t emu_framebuffer_width(void) {
    return kFramebufferWidth;
}

uint32_t emu_framebuffer_height(void) {
    return kFramebufferHeight;
}

bool emu_is_frame_dirty(void) {
    return SCREEN::dirty != 0;
}

void emu_clear_frame_dirty(void) {
    SCREEN::dirty = 0;
}

void emu_framebuffer_to_rgba(uint8_t* out) {
    if (!out)
        return;

    for (u32 i = 0; i < kFramebufferPixels; ++i) {
        const u16 c = framebuffer[i];
        out[0] = uint8_t(float(c >> 11) / 0x1F * 255.0f);
        out[1] = uint8_t(float((c >> 5) & 0x3F) / 0x3F * 255.0f);
        out[2] = uint8_t(float(c & 0x1F) / 0x1F * 255.0f);
        out[3] = 255;
        out += 4;
    }
}

bool emu_audio_init(uint32_t sample_rate) {
    return AUDIO::init(sample_rate);
}

uint32_t emu_audio_read(uint8_t* out, uint32_t frames) {
    return AUDIO::read(out, frames);
}

void emu_audio_reset(void) {
    AUDIO::reset();
}

uint32_t emu_audio_sample_rate(void) {
    return AUDIO::sampleRate();
}

uint8_t* emu_get_eeprom_ptr(void) {
    return MMU::eeprom;
}

uint32_t emu_get_eeprom_size(void) {
    return sizeof(MMU::eeprom);
}

bool emu_is_eeprom_dirty(void) {
    return MMU::eepromDirty;
}

void emu_clear_eeprom_dirty(void) {
    MMU::eepromDirty = false;
}

bool emu_load_sd_image(const uint8_t* data, uint32_t size) {
    return SD::loadImage(data, size);
}

const uint8_t* emu_get_sd_image_ptr(void) {
    return SD::image ? SD::image.get() : nullptr;
}

uint32_t emu_get_sd_image_size(void) {
    return SD::image ? SD::length : 0;
}

bool emu_is_sd_dirty(void) {
    return SD::isDirty();
}

void emu_clear_sd_dirty(void) {
    SD::clearDirty();
}

bool emu_sd_begin_image(uint32_t size_bytes) {
    if (!initialized)
        return false;
    return SD::beginImage(size_bytes);
}

bool emu_sd_add_directory(const char* path) {
    if (!initialized)
        return false;
    return SD::addDirectory(path);
}

bool emu_sd_add_file(const char* path, const uint8_t* data, uint32_t size) {
    if (!initialized)
        return false;
    return SD::addFile(path, data, size);
}

bool emu_sd_finish_image(void) {
    if (!initialized)
        return false;
    return SD::finishImage();
}

void emu_sd_abort_image(void) {
    if (!initialized)
        return;
    SD::abortImage();
}

} // extern "C"
