#include <cstdint>
#include <cstdlib>

// Phase 1 placeholder entry points for the SDL2-free WASM target.
// Full C API (ROM loading, stepping, framebuffer, audio, storage) is wired in Phase 2.

extern "C" {

void* emu_alloc(uint32_t size) {
    return std::malloc(size);
}

void emu_free(void* ptr) {
    std::free(ptr);
}

}
