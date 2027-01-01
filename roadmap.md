# PokittoEmu Roadmap

The original WASM-first modernization plan lives in [`plan.md`](plan.md).
Phases 1–5 there are complete (CMake build, core C API, zero-build web
frontend, native `SDL_Texture` frontend, headless regression tests). This
file tracks what comes next.

## Phase 6 (complete): Debugging tools

Debugging tools are available in **both frontends** (native ImGui and web),
with an **editable EEPROM viewer** and an **SD card browser**. All tools are
driven through the shared core C API (`src/core/emulator.hpp`) so behavior
matches across platforms.

Implemented core additions (`src/core/debug.cpp`, `usart.cpp`):
- **Serial ring buffer** (`64 KiB`, drop-oldest + dropped counter) fed by
  `writeUSART0()` whenever the emulated firmware configures 8N1 (`LCR == 3`).
  `std::cout` mirroring now happens only in verbose mode (`-V`), so GUI builds
  no longer lose serial output. API: `emu_serial_available()`,
  `emu_serial_read()`, `emu_serial_clear()`, `emu_serial_dropped()`.
- **`emu_eeprom_write_byte(offset, value)`** — bounds-checked, sets the dirty
  flag; both editors use it instead of writing memory directly.
- **SD listing/reading**: `emu_sd_list()` and `emu_sd_read_file()` copy the
  SD image, mount the copy with `mountYAPFS()`, walk it with FatFs
  (`f_opendir`/`f_readdir`/`f_read`), then unmount. Refuses to run while an SD
  image build owns FatFs. UTF-8 long file names are preserved.
- **CPU & memory**: `emu_debug_snapshot()` (PC, r0–r12, SP, LR, CPSR, ticks)
  and `emu_debug_read_region()` (flash/SRAM/SRAM1/USB SRAM raw peek, no MMU
  register/hole side effects).

### Tools

| Tool | Native (`Debug` menu → ImGui window) | Web (`Debug` button → tabbed panel) |
| ---- | ------------------------------------ | ----------------------------------- |
| Serial viewer | Auto-scroll text/hex, wrap, clear, copy, save `.log`, byte + dropped counts | Same, polled each frame while open, capped DOM (64 KiB), copy/download `.log` |
| EEPROM viewer | 4096-byte hex grid (16 B/row + ASCII), click-to-edit byte, jump/search, dirty highlight; Load/Save EEPROM | Same grid; edits commit through the existing IndexedDB save path, Load/Save EEPROM |
| SD browser | Folder tree with sizes/dates, per-file export, Save SD Image | Same; folder navigation + file download |
| CPU & memory | Register/PC/CPSR/tick view + region hex dump | Same in the CPU tab |

### UI placement & threading

- Native: `src/frontend/debug_windows.cpp/.hpp`, toggled from the existing
  **Debug** menu. `DebugWindows::poll()` runs on the emulation thread (~10 Hz
  while any window is open) and writes snapshots into a mutex-protected
  state; `draw()` runs on the UI thread. All core state changes (serial clear,
  EEPROM byte writes) are queued via `SDL::post()`.
- Web: `web/debug.js` + `#debug-panel` in `index.html`, toggled by the
  **Debug** header button. Views re-fetch WASM heap pointers after machine
  swaps, and `window.pokittoDebug` now exposes a live `emulator` getter plus
  `serial()` / `eeprom()` / `sdList()` helpers.

### Verification

- Framebuffer regression hashes are unchanged
  (`file.bin 0x4d5d278d`, `file_gb.bin 0x5bd8cf24`) — the serial tap does not
  affect timing or output.
- `tests/core_test.cpp` and `tests/wasm_test.mjs` cover serial write/read/
  clear, EEPROM byte edit + dirty flag, CPU snapshot, region peek, SD listing
  (including UTF-8 names) and file readback.
- `tests/debug_panel_test.mjs` drives headless Edge through all four web tabs
  (with `tests/fixtures/debug_sd.zip` as the SD browser fixture).

## Next ideas

- Expose GDB breakpoint/watchpoint control from the native ImGui debug windows.
- Live SD card modification from the browser (file upload into the current
  image), plus EEPROM diff/history.
- Wire `ctest` and the headless browser tests (`tests/debug_panel_test.mjs`, `tests/compact_test.mjs`) into CI.
- Share the ROM/save session logic between `web/main.js` and `web-compact/main.js` (currently each wires `SaveStore`/archive resolution independently).
