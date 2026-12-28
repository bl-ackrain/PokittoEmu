#pragma once

#include <cstdint>

// Portable C API for the Pokitto emulator core.
// This header is shared by the WebAssembly frontend, native test tools, and
// any other embedder. No SDL2 or platform-specific headers are required.

#ifdef __cplusplus
extern "C" {
#endif

// Pokitto button identifiers for emu_set_button().
enum EmuButton {
    EMU_BUTTON_A = 0,
    EMU_BUTTON_B = 1,
    EMU_BUTTON_C = 2,
    EMU_BUTTON_FLASH = 3,
    EMU_BUTTON_UP = 4,
    EMU_BUTTON_DOWN = 5,
    EMU_BUTTON_LEFT = 6,
    EMU_BUTTON_RIGHT = 7,
    EMU_BUTTON_COUNT = 8
};

// --- Lifecycle -------------------------------------------------------------

// Initialise the emulator core. Safe to call more than once.
bool emu_init(void);

// Reset the CPU/peripherals while keeping the loaded ROM, EEPROM and SD image.
void emu_reset(void);

// Advance emulation for `dt_ms` milliseconds of emulated time.
// The delta is clamped and accumulated so pauses/tab switches cannot trigger
// unbounded catch-up work.
void emu_step_frame(double dt_ms);

// Pause or resume emulation. Input and storage APIs remain usable while paused.
void emu_set_paused(bool paused);
bool emu_is_paused(void);

// --- ROM loading -----------------------------------------------------------

// Load a Pokitto executable .bin payload from memory into flash and reset the
// machine. For archive containers (.pop/.zip) the host extracts the .bin entry
// (and any SD files) first and passes them separately. Returns false for
// NULL/empty data or a malformed image without disturbing the current ROM.
bool emu_load_rom(const uint8_t* data, uint32_t size);
bool emu_is_rom_loaded(void);

// --- Input -----------------------------------------------------------------

// `pressed` is non-zero for pressed, zero for released.
void emu_set_button(int button, bool pressed);

// Analog axes in the range [-32768, 32767], with (0, 0) centred.
void emu_set_axis(int16_t x, int16_t y);

// --- Video -----------------------------------------------------------------

// 220 x 176 RGB565 framebuffer. The returned address is a Wasm linear-memory
// offset that stays stable; create a fresh typed-array view after any call
// that can grow memory (such as emu_load_rom / emu_load_sd_image).
const uint16_t* emu_framebuffer_ptr(void);
uint32_t emu_framebuffer_width(void);
uint32_t emu_framebuffer_height(void);
bool emu_is_frame_dirty(void);
void emu_clear_frame_dirty(void);

// Optional helper: convert the RGB565 framebuffer to tightly packed RGBA8888.
// `out` must point to at least width * height * 4 bytes.
void emu_framebuffer_to_rgba(uint8_t* out);

// --- Audio -----------------------------------------------------------------

// Mono unsigned 8-bit PCM at the requested sample rate (0 selects 22050 Hz).
bool emu_audio_init(uint32_t sample_rate);
// Fill `frames` bytes of unsigned 8-bit mono PCM. Returns frames written.
uint32_t emu_audio_read(uint8_t* out, uint32_t frames);
void emu_audio_reset(void);
uint32_t emu_audio_sample_rate(void);

// --- Storage ---------------------------------------------------------------

uint8_t* emu_get_eeprom_ptr(void);
uint32_t emu_get_eeprom_size(void);
bool emu_is_eeprom_dirty(void);
void emu_clear_eeprom_dirty(void);

// Replace the in-memory SD card image. Returns false for NULL/empty data.
bool emu_load_sd_image(const uint8_t* data, uint32_t size);
const uint8_t* emu_get_sd_image_ptr(void);
uint32_t emu_get_sd_image_size(void);
bool emu_is_sd_dirty(void);
void emu_clear_sd_dirty(void);

// Build an SD card image in memory from extracted archive entries. Call
// emu_sd_begin_image(), add directories/files, then emu_sd_finish_image() to
// format and install the image atomically. Paths are relative (e.g. "data/x.bin").
bool emu_sd_begin_image(uint32_t size_bytes);
bool emu_sd_add_directory(const char* path);
bool emu_sd_add_file(const char* path, const uint8_t* data, uint32_t size);
bool emu_sd_finish_image(void);
void emu_sd_abort_image(void);

// --- Debugging --------------------------------------------------------------

// Bounded serial (USART0) output ring buffer. Bytes are appended whenever the
// emulated firmware writes to THR; oldest bytes are dropped once full.
uint32_t emu_serial_available(void);
uint32_t emu_serial_read(uint8_t* out, uint32_t capacity);
void emu_serial_clear(void);
uint32_t emu_serial_dropped(void);

// Write a byte to the 4 KiB EEPROM and mark it dirty. Returns false if offset
// is out of range.
bool emu_eeprom_write_byte(uint32_t offset, uint8_t value);

#define EMU_SD_NAME_MAX 256

// One entry returned by emu_sd_list().
typedef struct EmuSdEntry {
    char name[EMU_SD_NAME_MAX]; // UTF-8, NUL-terminated
    uint32_t size;              // file size in bytes (0 for directories)
    uint16_t date;              // FatFs packed FAT date
    uint16_t time;              // FatFs packed FAT time
    uint8_t is_dir;
    uint8_t reserved[3];
} EmuSdEntry;

// List one directory of the current SD card image into `out`. `path` "" or "/"
// is the root; subdirectories use '/' separators. Returns the number of entries
// written (up to `max_entries`), or 0 on error.
uint32_t emu_sd_list(const char* path, EmuSdEntry* out, uint32_t max_entries);

// Read a file from the current SD card image into `out` (up to `capacity`
// bytes). Returns the number of bytes read, or 0 on error / missing file.
uint32_t emu_sd_read_file(const char* path, uint8_t* out, uint32_t capacity);

// CPU register snapshot for debug views.
typedef struct EmuDebugState {
    uint32_t pc;      // current instruction address (armNextPC & ~1)
    uint32_t sp;      // banked r13
    uint32_t lr;      // banked r14
    uint32_t cpsr;    // r16 / CPSR
    uint64_t ticks;   // total CPU ticks
    uint32_t reg[13]; // r0-r12
} EmuDebugState;

void emu_debug_snapshot(EmuDebugState* out);

// Raw memory peek without MMU register/hole side effects.
// Regions: 0 = flash (256 KiB), 1 = SRAM (32 KiB), 2 = SRAM1 (2 KiB),
//          3 = USB SRAM (2 KiB).
uint32_t emu_debug_read_region(uint32_t region, uint32_t offset,
                               uint8_t* out, uint32_t size);

// --- WASM memory helpers (implemented in src/wasm/exports.cpp) -------------

void* emu_alloc(uint32_t size);
void emu_free(void* ptr);

#ifdef __cplusplus
}
#endif
