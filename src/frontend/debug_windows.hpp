#pragma once

#ifdef POKITTO_ENABLE_MENU

#include <cstdint>
#include <mutex>
#include <string>
#include <vector>

#include "core/emulator.hpp"

class SDL;

// Snapshot bridge between the emulation thread (which owns the core state)
// and the ImGui UI thread. poll() runs on the emulation thread; draw() runs
// on the UI thread. Every access to `state` is protected by `mutex`.
namespace DebugWindows {

    struct State {
        std::vector<uint8_t> serialLog;
        uint32_t serialDropped = 0;
        std::vector<uint8_t> eeprom;
        bool eepromDirty = false;
        EmuDebugState cpu{};

        // Region hex viewer (0 = flash, 1 = SRAM, 2 = SRAM1, 3 = USB SRAM).
        uint32_t memRegion = 1;
        uint32_t memOffset = 0;
        std::vector<uint8_t> memBytes;
        bool memRequest = false;

        // Pending requests issued by the UI thread.
        std::string sdListRequest;   // empty = none
        std::string sdListCurrent;   // path represented by sdEntries
        std::vector<EmuSdEntry> sdEntries;
        std::string sdError;

        std::string sdFileRequest;   // empty = none
        std::string sdFilePath;
        std::vector<uint8_t> sdFileData;
        bool sdFileReady = false;
        bool sdFileFailed = false;
    };

    bool anyOpen();
    void toggleSerial();
    void toggleEeprom();
    void toggleSd();
    void toggleCpu();

    // Called on the emulation thread (~10 Hz while a window is open).
    void poll();

    // Called on the UI thread from SDL::drawMenu().
    void draw(SDL &sdl);

} // namespace DebugWindows

#endif // POKITTO_ENABLE_MENU
