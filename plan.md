# PokittoEmu Modernization Plan (WASM-First)

Modernize **PokittoEmu** with **WebAssembly (WASM) as the primary target** while keeping native desktop builds (Linux, Windows, macOS) clean and maintainable.

## Key Architectural Decisions

- **Pure Core in WASM (no SDL2 in WASM)**: Decouple the emulator core from SDL2. The WASM target exposes a minimal C/C++ API consumed directly by a browser shell (Canvas2D / WebGL2 for video, `AudioWorklet` for audio, DOM/Gamepad API for input). SDL2 is retained only for native desktop targets.
- **Zero-Build Web Frontend**: Plain HTML, CSS, and native ES modules (`<script type="module">`) — no bundler, no Node.js build step required to serve or edit the frontend.
- **Unified Build System**: Replace fragmented Makefiles (`Makefile`, `Makefile.wasm`, `Makefile.emscripten`, `Makefile.win32`) and `Emu.cbp` with a single `CMakeLists.txt` + `CMakePresets.json`.

---

## Current State & Pain Points

- **Build system**: Fragmented across multiple Makefiles (`Makefile`, `Makefile.wasm`, `Makefile.emscripten`, `Makefile.win32`) and Code::Blocks (`Emu.cbp`).
- **Outdated Emscripten setup** (`Makefile.wasm`):
  - Uses deprecated `EXTRA_EXPORTED_RUNTIME_METHODS` (replaced by `EXPORTED_RUNTIME_METHODS`).
  - Hardcodes `--preload-file file.bin` instead of clean runtime loading from JS.
  - Missing modern WASM options (`MODULARIZE`, `EXPORT_ES6`, `ENVIRONMENT=web`, `ALLOW_MEMORY_GROWTH`).
  - Links unnecessary SDL2 / SDL2_image ports into WASM.
- **Outdated web frontend** (`index.html` & `emscripten/index.html` are duplicated):
  - Still fetches legacy `PokittoEmu.html.mem` via XHR (obsolete for modern WASM).
  - Relies on defunct proxies/CDNs (`cors-anywhere.herokuapp.com`, `gitcdn.xyz`).
  - No touch controls, audio unlock/mute UI, save/load UI, screenshot download, or proper error display.
- **WASM feature gaps**:
  - `loadEeprom.cpp` is disabled under `__EMSCRIPTEN__` (no persistent saves).
  - `emscriptenstub.cpp` stubs out `convertFile()`, so `.zip`/`.pop` archives with SD assets fail in the browser.
  - `audio.cpp` opens a stray `std::ofstream out{"log.txt"};` at static init, uses a non-resettable global ring buffer, and doesn't handle browser `AudioContext` unlock cleanly.
- **Native rendering**: `sdl.cpp` uses software window surfaces (`SDL_GetWindowSurface` / `SDL_RENDERER_SOFTWARE` / `SDL_BlitScaled`) instead of a hardware-accelerated streaming `SDL_Texture`.
- **Safety / correctness issues**:
  - `loadBin.cpp` (`std::vector<uint8_t>` overload) copies `sizeof(MMU::flash) - targetAddr` bytes without clamping to remaining buffer size (out-of-bounds read risk) and returns `true` unconditionally.
  - `sd.cpp` reads/writes `image[addr]` / `image[writeAddress]` without bounds checks, and flushes via `atexit()`.
- **CI/CD** (`.github/workflows/`):
  - Uses deprecated GitHub Actions (`checkout@v2`, `upload-artifact@v2`, `setup-emsdk@v11`, `configure-pages@v2`, `upload-pages-artifact@v1`, `deploy-pages@v1`).
  - Windows build is pinned to 32-bit `i686` with 27 manually copied DLLs.
  - macOS build hardcodes Intel Homebrew paths (`/usr/local/opt/libarchive`).

---

## Phase 1: Unify Build System & Toolchain (CMake + Modern Emscripten)

1. **Add `CMakeLists.txt` + `CMakePresets.json`**:
   - Static library target `pokitto_core`: CPU, Thumb-2, MMU, SYS, timers, SCT, SPI, GPIO, ADC, IOCON, USART, RTC, IAP, screen, SD, FatFs (`ChaN/`), `loadBin`, `loadEeprom`.
   - Frontend targets linking `pokitto_core`:
     - `pokitto_wasm` (Emscripten, primary target — **no SDL2, no SDL2_image, no SDL2_net, no libarchive**).
     - `pokitto_native` (SDL2 desktop app for Linux, Windows x64, macOS arm64/x64).
   - Gate native-only extras behind CMake options (`POKITTO_ENABLE_GDB`, `POKITTO_ENABLE_PEX`, `POKITTO_ENABLE_VERIFY`, `POKITTO_ENABLE_PROF`).
   - Retire `Makefile.emscripten` (asm.js `WASM=0`), `Makefile.win32`, `Makefile.wasm`, and `Makefile` once CMake parity is verified.
2. **Modernize Emscripten compile/link flags**:
   - `-sMODULARIZE=1 -sEXPORT_ES6=1 -sENVIRONMENT=web -sALLOW_MEMORY_GROWTH=1`
   - Replace `EXTRA_EXPORTED_RUNTIME_METHODS` with `EXPORTED_RUNTIME_METHODS`.
   - Export only the minimal C API functions needed by the JS shell.
   - Add an optional `-msimd128` preset/flag for performance testing.
   - Remove mandatory `--preload-file file.bin`; load default demo or user ROMs at runtime from JS.
3. **Modernize GitHub Actions workflows**:
   - Upgrade actions (`checkout@v4`, `setup-emsdk@v14`, `upload-artifact@v4`, `configure-pages@v5`, `upload-pages-artifact@v3`, `deploy-pages@v4`).
   - Deploy the zero-build `web/` directory (with built `.js`/`.wasm` artifacts) directly to GitHub Pages.
   - Upgrade Windows CI from `i686` (MINGW32) to `x86_64` (MINGW64 or vcpkg).
   - Fix macOS CI to use `brew --prefix libarchive` for both Apple Silicon and Intel.

---

## Phase 2: Decouple Core Engine & Fix Bugs

1. **Define a clean C API for the emulator core** (e.g., `core/emulator.hpp` + `wasm/exports.cpp`):
   - Lifecycle: `emu_init()`, `emu_reset()`, `emu_step_frame(double dt_ms)`, `emu_set_paused(bool)`
   - ROM loading: `emu_load_rom(const uint8_t* data, uint32_t size)` (supports `.bin` and `.pop` payloads)
   - Input: `emu_set_button(int button, bool pressed)`, `emu_set_axis(int16_t x, int16_t y)`
   - Video: `emu_framebuffer_ptr()`, `emu_framebuffer_width()`, `emu_framebuffer_height()`, `emu_is_frame_dirty()`, `emu_clear_frame_dirty()` (220×176 RGB565, with optional RGBA8888 conversion helper)
   - Audio: `emu_audio_init(uint32_t sample_rate)`, `emu_audio_read(float* out, uint32_t frames)` (or `uint8_t*`), `emu_audio_reset()`
   - Storage: `emu_get_eeprom_ptr()`, `emu_get_eeprom_size()`, `emu_is_eeprom_dirty()`, `emu_clear_eeprom_dirty()`, `emu_load_sd_image(const uint8_t* data, uint32_t size)`, `emu_get_sd_image_ptr()`, `emu_get_sd_image_size()`
   - Memory helpers for JS: `emu_alloc(uint32_t size)`, `emu_free(void* ptr)`
   - Archive support (WASM): decide between minimal C zip reader (`miniz`) inside WASM or JS-side extraction feeding files into `YAPFS`/FAT image in memory.
2. **Fix immediate safety & correctness bugs**:
   - `loadBin.cpp`: Clamp copy size to `std::min(remaining, flashSpace)`, validate header/size, return `false` on malformed input.
   - `sd.cpp`: Add bounds checks on block reads/writes; replace `atexit()` with explicit `SD::flush()`.
   - `audio.cpp`: Remove stray `std::ofstream out{"log.txt"};`, add `AUDIO::reset()`, validate HLE buffer pointers, separate core ring buffer/HLE logic from SDL2 audio device management.
   - Frame timing: Use a clamped frame-delta accumulator so tab switches and pauses never trigger runaway catch-up loops.
3. **Clean up `#ifdef __EMSCRIPTEN__` sprawl**:
   - Isolate native-only subsystems (GDB, PEX, Linux verifier, profiler) behind clean stub headers controlled by CMake options instead of scattering preprocessor checks through core files and `main.cpp`.

---

## Phase 3: Zero-Build ES Module Web Frontend

Replace the duplicated `index.html` and `emscripten/index.html` with a single clean `web/` directory (zero build step, pure ES modules + CSS):

```text
web/
  index.html
  style.css
  main.js           # App bootstrap, UI wiring, ROM loading
  emulator.js       # Thin ES module wrapper around WASM exports
  renderer.js       # Canvas2D / WebGL2 renderer (integer scale, Scale2x/nearest, aspect lock)
  audio.js          # AudioContext unlock + AudioWorklet bridge
  audio-worklet.js  # Pulls audio frames cleanly from ring buffer / MessagePort
  input.js          # Keyboard mapping, Web Gamepad API, touch controls
  storage.js        # IndexedDB persistence for .eeprom and SD images + export/import
  wasm/             # Generated PokittoEmu.js + PokittoEmu.wasm (build artifact)
```

Features:
- **Remove legacy artifacts**: Drop `PokittoEmu.html.mem` XHR loader and dead `cors-anywhere` / `gitcdn` URLs.
- **Video**: Direct rendering from WASM memory (`Uint16Array` RGB565 / `Uint8ClampedArray` RGBA) to `<canvas>` with crisp nearest-neighbor pixel scaling, aspect-ratio lock, and optional Scale2x.
- **Audio**: Unlock `AudioContext` on first user gesture; `AudioWorklet` playback with mute toggle and volume slider.
- **ROM & Archive loading**: Drag-and-drop and file picker for `.bin`, `.pop`, and `.zip`, plus clean `?url=` query loading with helpful CORS error messages.
- **Persistence**: Auto-save dirty `.eeprom` and modified SD images to IndexedDB (keyed per ROM hash/name), with manual download/upload buttons.
- **Controls & Toolbar**:
  - Keyboard controls (matching desktop defaults) + Web Gamepad API.
  - Touch-friendly on-screen Pokitto controls (D-pad, A, B, C, Flash) for mobile.
  - Reset, Pause/Resume, Mute, Scale toggle, Screenshot PNG download, and fullscreen button.

---

## Phase 4: Keep Native Desktop Healthy

- Keep `pokitto_native` linking the exact same `pokitto_core` library and bug fixes.
- Upgrade `sdl.cpp` from `SDL_GetWindowSurface` / `SDL_RENDERER_SOFTWARE` to a hardware-accelerated streaming `SDL_Texture` (`SDL_PIXELFORMAT_RGB565`) + `SDL_RenderPresent`.
- Keep desktop-only features (GDB stub, PEX network, Linux verifier, profiler, PNG/GIF capture) working cleanly.

---

## Phase 5: Verification & Quality

1. **Smoke & regression testing**:
   - Headless test runner (native + Node/WASM) that boots `file.bin` / `file_gb.bin` for N frames and checks a framebuffer hash to catch regressions.
   - Run native Debug builds with ASan/UBSan to verify `loadBin`, `sd`, and `audio` fixes.
2. **WASM size & performance tuning**:
   - Compare `.wasm` binary size and frame times (`-O3`, `-flto`, optional `-msimd128`).
   - Verify no SDL2 symbols remain in the WASM bundle.
3. **Documentation**:
   - Update `README.md` with CMake build steps for WASM and desktop, local serving instructions for `web/`, and the new web controls/API.
