#include <cstdint>
#include <cstdlib>

#include "core/emulator.hpp"

// Emscripten entry point for JS-side memory helpers. The rest of the emulator
// C API is implemented in src/emulator.cpp and linked into pokitto_core.

extern "C" {

void* emu_alloc(uint32_t size) {
    return std::malloc(size);
}

void emu_free(void* ptr) {
    std::free(ptr);
}

} // extern "C"
