# PokittoEmu Roadmap

The original WASM-first modernization plan lives in [`plan.md`](plan.md).
Phases 1–5 there are complete (CMake build, core C API, zero-build web
frontend, native `SDL_Texture` frontend, headless regression tests). This
file tracks what comes next.

## Phase 6 (planned): Debugging tools

Add debugging tools to **both frontends** (native ImGui and web), with an
**editable EEPROM viewer** and an **SD card browser**. All tools are driven
through the shared core C API (`src/core/emulator.hpp`) so behavior matches
across platforms.

Current state:
- Serial output from the emulated UART (`src/core/usart.cpp`) goes straight
  to `std::cout` — invisible in the Windows GUI build and only fragmented
  `console.log` lines in the browser. There is no serial API yet.
- EEPROM (`MMU::eeprom`, 4 KiB) is already exposed via
  `emu_get_eeprom_ptr/size/dirty`, and the web wrapper has
  `getEepromBytes()`/`writeEeprom()`. Native has Load/Save EEPROM only;
  web has Download/Upload only. No viewer in either frontend.
- The native **Debug** menu currently offers *Ignore Bad Writes* and a
  *Statistics* window (FPS, state, speed, audio rate, SD size, EEPROM dirty).
- The web `?debug` hook (`pokittoDebug.step/setButton/resume`) exists for
  deterministic stepping, but its `emulator` reference goes stale after a
  machine swap — to be fixed with a getter as part of this phase.

### Tools

| Tool | Native (ImGui, Debug menu) | Web (Debug panel) |
| ---- | -------------------------- | ----------------- |
| Serial viewer | Window: auto-scroll text, hex toggle, wrap, clear/copy/save `.log`, byte + dropped counts | Tab: same, polled per frame while open, capped DOM (~64 KiB), copy/download `.log` |
| EEPROM viewer | Hex grid (16 bytes/row + ASCII), click-to-edit byte, jump/search, dirty highlight; persists via existing Save EEPROM | Same grid; edits commit through the existing IndexedDB save path, dirty badge |
| SD browser | Folder tree/table with sizes/dates, per-file download | Same; folder navigation + file download |
| CPU & memory (stretch) | Register/PC view, region hex viewer (SRAM/flash) | Same in the CPU tab |

### Core API additions

- **Serial ring buffer** in `usart.cpp` (64 KiB, drop-oldest + dropped
  counter): `emu_serial_available()`, `emu_serial_read(dst, len)`,
  `emu_serial_clear()`, `emu_serial_dropped()`. `writeUSART0()` always
  appends; `std::cout` mirroring only in verbose mode. Exported to WASM.
- **`emu_eeprom_write_byte(offset, value)`** — bounds-checked, sets the
  dirty flag; both editors use it instead of poking memory directly.
- **SD listing/reading**: `emu_sd_list(path, …)` and
  `emu_sd_read_file(path, …)` — copy the SD image, `mountYAPFS()` the copy,
  walk it with FatFs (`f_opendir`/`f_readdir`/`f_read`), then unmount.
  Refuses to run while an SD image build is in progress. Listing a snapshot
  copy (on refresh, not continuously) means browsing can never disturb a
  running game; UTF-8 long file names are preserved.
- **CPU/memory (stretch)**: `emu_debug_snapshot()` (PC, r0–r12, SP/LR,
  tick count) and region-based `emu_debug_read_region()` peeks, which avoid
  MMU hole-read logging.

### UI placement & threading

- Native: new `src/frontend/debug_windows.cpp/.hpp`, toggled from the
  existing **Debug** menu. The UI thread never reads core state directly —
  the emulation thread posts snapshots via `SDL::post()` (~10 Hz while a
  window is open, or on demand).
- Web: new `web/debug.js` plus a tabbed Debug panel (Serial | EEPROM | SD |
  CPU) next to the existing Saves panel. Heap views are re-fetched after
  machine swaps / memory growth, never cached across them.

### Sequencing

1. Core serial ring + `emu_eeprom_write_byte` + WASM exports + tests.
2. Native Serial + EEPROM viewers.
3. Web Serial + EEPROM tabs (+ `pokittoDebug` stale-reference fix).
4. Core SD list/read API + tests (incl. UTF-8 names).
5. SD browsers in both frontends.
6. CPU/memory viewers (stretch).

### Verification

- Framebuffer regression hashes must stay unchanged
  (`file.bin 0x4d5d278d`, `file_gb.bin 0x5bd8cf24`) — the serial tap must
  not affect timing or output.
- Extend `tests/core_test.cpp` and `tests/wasm_test.mjs`: serial
  write/read/clear/drop behavior, EEPROM write + dirty flag, SD listing
  and file readback from a built image.
- Browser smoke test: open each tab, confirm serial text appears for a
  printing ROM, edit an EEPROM byte and see it persist after reload, and
  browse/download a file from a loaded SD image (e.g.
  `music/e1m1_8k.raw` from the Doomitto test archive).
