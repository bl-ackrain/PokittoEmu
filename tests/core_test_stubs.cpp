// No-op implementations of the native services the emulator core references
// (GDB hooks and the profiler counters), for the headless core test.
//
// The desktop frontend links the real implementations from
// pokitto_native_services; the test doesn't start a debugger or a profiler, so
// it only needs these symbols to exist. Guarded by the same macros that select
// the real services so exactly one definition is active per configuration.

#include "core/types.hpp"
#include "core/mmu.hpp"
#include "frontend/gdb.hpp"
#include "frontend/prof.hpp"

#ifdef POKITTO_ENABLE_GDB
namespace GDB {
    bool connected() { return false; }
    void interrupt(GDB::InterruptKind) {}
    bool breakpointAt(u32, bool &) { return false; }
}
#endif

#ifdef POKITTO_ENABLE_PROF
namespace PROF {
    u32 hits[sizeof(MMU::flash) >> 1];
    bool dumpOnExit = false;
    void init(bool) {}
}
#endif
