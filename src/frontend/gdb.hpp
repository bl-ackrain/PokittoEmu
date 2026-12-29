#pragma once

#include <cstdint>

namespace GDB {
    bool init(uint32_t port);
    void update();
    bool connected();
    void interrupt();
    // Called by the CPU core before executing an instruction at `pc`.
    // Returns true when a GDB breakpoint was hit (and stops emulation).
    bool breakpointAt(uint32_t pc);
}
