#include <cstdint>
#include <cstdlib>

// Optional subsystem stubs for native builds with CMake feature options disabled.

#include "types.hpp"
#ifndef POKITTO_ENABLE_GDB
#include "gdb.hpp"
#endif
#ifndef POKITTO_ENABLE_PEX
#include "pex.hpp"
#endif
#include "mmu.hpp"
#ifndef POKITTO_ENABLE_PROF
#include "prof.hpp"
#endif
#ifndef POKITTO_ENABLE_VERIFY
#include "verify.hpp"
#endif
#ifndef POKITTO_ENABLE_LIBARCHIVE
#include <string>
#endif

#ifndef POKITTO_ENABLE_GDB
namespace GDB {
    bool init(u32) { return false; }
    void update() {}
    bool connected() { return false; }
    void interrupt() {}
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

#ifndef POKITTO_ENABLE_LIBARCHIVE
bool convertFile(const std::string&) { return false; }
#endif
