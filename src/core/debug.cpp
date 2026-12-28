// Debug/inspection C API shared by the native ImGui tools and the web panel.
// Everything here is safe to call from the frontend UI thread (web is
// single-threaded; native callers on the UI thread use SDL::post() snapshots).

#include <algorithm>
#include <cstring>
#include <string>
#include <vector>

#include "core/cpu.hpp"
#include "core/emulator.hpp"
#include "core/mmu.hpp"
#include "core/sd.hpp"
#include "core/usart.hpp"
#include "third_party/FatFs/ff.h"
#include "third_party/FatFs/yapfs.hpp"

namespace {

// Normalize a relative FatFs path. Returns false for attempts to escape root.
bool normalizeSdPath(const char* input, std::string& out) {
    if (!input)
        return false;

    out.clear();
    const char* p = input;
    while (*p) {
        while (*p == '/' || *p == '\\')
            ++p;
        const char* start = p;
        while (*p && *p != '/' && *p != '\\')
            ++p;
        const size_t len = size_t(p - start);
        if (len == 0)
            continue;
        if (len == 1 && start[0] == '.')
            continue;
        if (len == 2 && start[0] == '.' && start[1] == '.')
            return false;
        for (size_t i = 0; i < len; ++i) {
            const unsigned char c = static_cast<unsigned char>(start[i]);
            if (c < 0x20 || c == ':')
                return false;
        }
        if (!out.empty())
            out.push_back('/');
        out.append(start, len);
        if (out.size() > 512)
            return false;
    }
    return true;
}

// RAII guard for mounting a snapshot copy of the SD image into FatFs. Browsing
// never touches SD::image itself, so a running game cannot be disturbed.
class SdSnapshotMount {
public:
    SdSnapshotMount() {
        if (!SD::image || SD::length == 0 || SD::isBuilding())
            return;
        snapshot.assign(SD::image.get(), SD::image.get() + SD::length);
        if (mountYAPFS(snapshot))
            mounted = true;
        else
            snapshot.clear();
    }

    ~SdSnapshotMount() {
        if (mounted)
            unmountYAPFS();
    }

    bool ok() const { return mounted; }

private:
    std::vector<uint8_t> snapshot;
    bool mounted = false;
};

} // namespace

extern "C" {

uint32_t emu_serial_available(void) {
    return USART::serialAvailable();
}

uint32_t emu_serial_read(uint8_t* out, uint32_t capacity) {
    return USART::serialRead(out, capacity);
}

void emu_serial_clear(void) {
    USART::serialClear();
}

uint32_t emu_serial_dropped(void) {
    return USART::serialDropped();
}

bool emu_eeprom_write_byte(uint32_t offset, uint8_t value) {
    if (offset >= sizeof(MMU::eeprom))
        return false;
    MMU::eeprom[offset] = value;
    MMU::eepromDirty = true;
    return true;
}

uint32_t emu_sd_list(const char* path, EmuSdEntry* out, uint32_t max_entries) {
    if (!out || max_entries == 0)
        return 0;

    std::string dirPath;
    if (!normalizeSdPath(path, dirPath))
        return 0;

    SdSnapshotMount mount;
    if (!mount.ok())
        return 0;

    DIR dir;
    std::memset(&dir, 0, sizeof(dir));
    if (f_opendir(&dir, dirPath.c_str()) != FR_OK)
        return 0;

    uint32_t count = 0;
    FILINFO info;
    while (count < max_entries) {
        std::memset(&info, 0, sizeof(info));
        if (f_readdir(&dir, &info) != FR_OK)
            break;
        if (info.fname[0] == 0)
            break; // end of directory
        if (std::strcmp(info.fname, ".") == 0 ||
            std::strcmp(info.fname, "..") == 0)
            continue;

        EmuSdEntry& entry = out[count++];
        std::memset(&entry, 0, sizeof(entry));
        std::strncpy(entry.name, info.fname, EMU_SD_NAME_MAX - 1);
        entry.name[EMU_SD_NAME_MAX - 1] = 0;
        entry.size = uint32_t(info.fsize);
        entry.date = info.fdate;
        entry.time = info.ftime;
        entry.is_dir = (info.fattrib & AM_DIR) ? 1 : 0;
    }

    f_closedir(&dir);
    return count;
}

uint32_t emu_sd_read_file(const char* path, uint8_t* out, uint32_t capacity) {
    if (!out || capacity == 0)
        return 0;

    std::string filePath;
    if (!normalizeSdPath(path, filePath) || filePath.empty())
        return 0;

    SdSnapshotMount mount;
    if (!mount.ok())
        return 0;

    FIL file;
    std::memset(&file, 0, sizeof(file));
    if (f_open(&file, filePath.c_str(), FA_READ) != FR_OK)
        return 0;

    uint32_t total = 0;
    while (total < capacity) {
        const UINT chunk = capacity - total > (1u << 20) ? (1u << 20)
                                                         : UINT(capacity - total);
        UINT read = 0;
        if (f_read(&file, out + total, chunk, &read) != FR_OK || read == 0)
            break;
        total += read;
        if (read < chunk)
            break; // EOF
    }

    f_close(&file);
    return total;
}

void emu_debug_snapshot(EmuDebugState* out) {
    if (!out)
        return;
    std::memset(out, 0, sizeof(*out));
    out->pc = CPU::armNextPC & ~1u;
    out->sp = CPU::reg[13].I;
    out->lr = CPU::reg[14].I;
    out->cpsr = CPU::reg[16].I;
    out->ticks = CPU::cpuTotalTicks;
    for (u32 i = 0; i < 13; ++i)
        out->reg[i] = CPU::reg[i].I;
}

uint32_t emu_debug_read_region(uint32_t region, uint32_t offset,
                               uint8_t* out, uint32_t size) {
    if (!out || size == 0)
        return 0;

    const u8* base = nullptr;
    size_t length = 0;
    switch (region) {
    case 0: base = MMU::flash;   length = sizeof(MMU::flash);   break;
    case 1: base = MMU::sram;    length = sizeof(MMU::sram);    break;
    case 2: base = MMU::sram1;   length = sizeof(MMU::sram1);   break;
    case 3: base = MMU::usbsram; length = sizeof(MMU::usbsram); break;
    default: return 0;
    }

    if (offset >= length)
        return 0;
    const size_t count = std::min<size_t>(size, length - offset);
    std::memcpy(out, base + offset, count);
    return uint32_t(count);
}

} // extern "C"
