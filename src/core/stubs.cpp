#include <cstdint>
#include <cstdlib>

// Optional subsystem stubs for native builds with CMake feature options disabled.

#include "core/types.hpp"
#ifndef POKITTO_ENABLE_GDB
#include "frontend/gdb.hpp"
#endif
#ifndef POKITTO_ENABLE_PEX
#include "frontend/pex.hpp"
#endif
#include "core/mmu.hpp"
#ifndef POKITTO_ENABLE_PROF
#include "frontend/prof.hpp"
#endif
#ifndef POKITTO_ENABLE_VERIFY
#include "frontend/verify.hpp"
#endif

#ifndef POKITTO_ENABLE_GDB
namespace GDB {
    bool init(u32) { return false; }
    void update() {}
    bool connected() { return false; }
    void interrupt(GDB::InterruptKind) {}
    bool breakpointAt(u32, bool &) { return false; }
}
#endif

#ifndef POKITTO_ENABLE_PEX
namespace PEX {
    bool init(u32) { return false; }
    u32 update() { return ~0u; }
}
#endif

#ifndef POKITTO_ENABLE_PROF
namespace PROF {
#if defined(POKITTO_ENABLE_PEX)
    u32 hits[sizeof(MMU::flash) >> 1];
#endif
    bool dumpOnExit = true;
    void init(bool) {}
}
#endif

#ifndef POKITTO_ENABLE_VERIFY
namespace VERIFY {
    void init() {}
    void update() {}
}
#endif
