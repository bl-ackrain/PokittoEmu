#pragma once

#include <cstdint>

namespace GDB {
    enum class InterruptKind {
        User,       // Ctrl-C / F8 / F9 / PEX -> SIGINT (T02)
        Step,       // single instruction step -> SIGTRAP (T05)
        Breakpoint, // Z0/Z1 or BKPT -> SIGTRAP with swbreak/hwbreak
    };

    bool init(uint32_t port);
    void update();
    bool connected();
    void interrupt(InterruptKind kind = InterruptKind::User);
    // Called by the CPU core before executing an instruction at `pc`.
    // Returns true when a GDB breakpoint was hit (and stops emulation).
    // Sets `software` to true for Z0 (swbreak) or false for Z1 (hwbreak).
    bool breakpointAt(uint32_t pc, bool &software);
}
