# PokittoEmu

[![Linux x86_64](https://github.com/bl-ackrain/PokittoEmu/actions/workflows/c-cpp-linux-x86_64.yml/badge.svg)](https://github.com/bl-ackrain/PokittoEmu/actions/workflows/c-cpp-linux-x86_64.yml) [![Emscripten](https://github.com/bl-ackrain/PokittoEmu/actions/workflows/c-cpp-emscripten.yml/badge.svg)](https://github.com/bl-ackrain/PokittoEmu/actions/workflows/c-cpp-emscripten.yml) [![Windows x86_64](https://github.com/bl-ackrain/PokittoEmu/actions/workflows/c-cpp-windows-x86_64.yml/badge.svg)](https://github.com/bl-ackrain/PokittoEmu/actions/workflows/c-cpp-windows-x86_64.yml) [![MacOS](https://github.com/bl-ackrain/PokittoEmu/actions/workflows/c-cpp-macos-x86_64.yml/badge.svg)](https://github.com/bl-ackrain/PokittoEmu/actions/workflows/c-cpp-macos-x86_64.yml)

An emulator for the [Pokitto](https://www.pokitto.com/) DIY handheld game system.

The development library can be found at the [PokittoLib](https://github.com/pixelbath/PokittoLib) repository.

## Repository Layout

| Path | Description |
| ---- | ----------- |
| `src/core/` | Platform-independent emulator core (CPU, MMU, timers, screen, audio, SD, C API) |
| `src/frontend/` | Native SDL2 desktop frontend, debugger/PEX/profiler services, archive loading |
| `src/wasm/` | WebAssembly export layer |
| `src/third_party/` | Vendored third-party code (FatFs, miniz) |
| `assets/` | Demo ROMs (`file.bin`, `file_gb.bin`), icon (`icon.png`, `icon.ico`), desktop entry |
| `build/` | CMake build directories (git-ignored except `.gitkeep`) |
| `web/` | Zero-build ES module web frontend (HTML, CSS, JS + generated `wasm/` and `assets/`) |
| `web-compact/` | Minimal compact frontend (screen + 4 buttons + touch controls; imports shared `web/` modules) |
| `tests/` | Headless regression tests (native core test, Node/WASM test) |
| `plan.md` | Modernization plan (WASM-first, phases 1–5 complete) |
| `roadmap.md` | Roadmap: completed phases and debugging tools |

---

## Building

The project uses **CMake** (`>= 3.20`) with `CMakePresets.json`. Legacy Makefiles have been removed.

### Prerequisites

**Common**
- CMake: https://cmake.org/download/
- Ninja (used by the `wasm` preset): https://ninja-build.org/

**WebAssembly (primary target)**
- Emscripten SDK: https://emscripten.org/docs/getting_started/downloads.html
- No SDL2 is required or linked for the WASM target.

**Native desktop (Linux / macOS / Windows MSYS2 or MinGW)**
- SDL2, SDL2_net
- A C++17 compiler and pthreads

---

### WebAssembly (Emscripten)

#### 1. Install Emscripten SDK

```sh
git clone https://github.com/emscripten-core/emsdk.git
cd emsdk
./emsdk install latest
./emsdk activate latest
source ./emsdk_env.sh
emcc --version
```

On **Windows PowerShell**:

```powershell
git clone https://github.com/emscripten-core/emsdk.git
cd emsdk
.\emsdk install latest
.\emsdk activate latest --permanent
. .\emsdk_env.ps1
emcc --version
```

If activation reports a missing tool (e.g. `node-...-64bit`), install it explicitly:

```powershell
.\emsdk install node-24.19.0-64bit
.\emsdk install latest
.\emsdk activate latest --permanent
. .\emsdk_env.ps1
```

> `$env:EMSDK` must be set in the **same terminal** before running any preset, because `CMakePresets.json` references `$env{EMSDK}` for the Emscripten toolchain file. Dot-source `emsdk_env.ps1` in every new terminal.

#### 2. Configure and build

```sh
cmake --preset wasm
cmake --build --preset wasm
```

Optional SIMD build:

```sh
cmake --preset wasm-simd
cmake --build --preset wasm-simd
```

Outputs:

```text
build/wasm/PokittoEmu.js
build/wasm/PokittoEmu.wasm
```

The post-build step also copies the generated `PokittoEmu.js`/`PokittoEmu.wasm` into `web/wasm/` and the demo `assets/file.bin` into `web/assets/`, so `web/` is ready to serve immediately after building.

If the preset cannot locate the toolchain, configure explicitly:

```powershell
cmake -S . -B build/wasm -G Ninja `
  -DCMAKE_BUILD_TYPE=Release `
  -DCMAKE_TOOLCHAIN_FILE="$env:EMSDK/upstream/emscripten/cmake/Modules/Platform/Emscripten.cmake"
cmake --build build/wasm
```

---

### Native Desktop

#### Linux (Debian/Ubuntu)

```sh
sudo apt-get install cmake ninja-build libsdl2-dev libsdl2-net-dev
cmake --preset linux-x64
cmake --build --preset linux-x64
./build/linux-x64/PokittoEmu assets/file.bin
```

#### macOS (Homebrew)

```sh
brew install cmake ninja sdl2 sdl2_net
cmake --preset macos -DCMAKE_PREFIX_PATH="$(brew --prefix)"
cmake --build --preset macos
./build/macos/PokittoEmu assets/file.bin
```

#### Windows (MSYS2 UCRT64)

Use the **MSYS2 UCRT64** shell (for example `H:\tools\msys2\ucrt64.exe` or `C:\msys64\ucrt64.exe`, depending on where MSYS2 is installed). Note the SDL2 package names: the base library is uppercase `SDL2`, while the add-on is lowercase (`sdl2-net`). If the base `SDL2` package is not available in your mirror, install `mingw-w64-ucrt-x86_64-sdl2-compat` instead (it provides the SDL2 API).

```sh
pacman -Syu
pacman -S --needed base-devel mingw-w64-ucrt-x86_64-toolchain \
  mingw-w64-ucrt-x86_64-cmake mingw-w64-ucrt-x86_64-ninja \
  mingw-w64-ucrt-x86_64-pkgconf mingw-w64-ucrt-x86_64-SDL2 \
  mingw-w64-ucrt-x86_64-sdl2-net
cmake -S . -B build/windows-x64 -G Ninja -DCMAKE_BUILD_TYPE=Release
cmake --build build/windows-x64
ctest --test-dir build/windows-x64 --output-on-failure
./build/windows-x64/PokittoEmu.exe assets/file.bin
```

For a self-contained executable that needs no SDL2 or runtime DLLs:

```sh
cmake -S . -B build/windows-x64-static -G Ninja -DCMAKE_BUILD_TYPE=Release -DPOKITTO_STATIC=ON
cmake --build build/windows-x64-static
strip build/windows-x64-static/PokittoEmu.exe
```

(`POKITTO_STATIC` uses SDL2's static libraries, so the SDL2 package must ship them; MSYS2's does. On non-Windows platforms only the C++ runtime is linked statically.)

### Build Options

| Option | Default | Description |
| ------ | ------- | ----------- |
| `POKITTO_ENABLE_GDB` | `ON` | Enable GDB remote debugging stub (native) |
| `POKITTO_ENABLE_PEX` | `ON` | Enable PEX TCP server (native) |
| `POKITTO_ENABLE_PROF` | `ON` | Enable profiler (native) |
| `POKITTO_ENABLE_VERIFY` | `ON` | Enable verifier (Linux native only) |
| `POKITTO_WASM_SIMD` | `OFF` | Build WASM with `-msimd128` |
| `POKITTO_WASM_LTO` | `ON` | Link-time optimization for WASM (`-flto`; ~9% smaller) |
| `POKITTO_ENABLE_MENU` | `ON` | ImGui menu bar in the native frontend |
| `POKITTO_STATIC` | `OFF` | Statically link the native frontend (no SDL2/runtime DLLs) |
| `POKITTO_WIN_CONSOLE` | `OFF` | Keep the console window on Windows (GUI subsystem otherwise) |

Example disabling native-only extras:

```sh
cmake -S . -B build/native-min -G Ninja \
  -DCMAKE_BUILD_TYPE=Release \
  -DPOKITTO_ENABLE_GDB=OFF \
  -DPOKITTO_ENABLE_PEX=OFF \
  -DPOKITTO_ENABLE_PROF=OFF \
  -DPOKITTO_ENABLE_VERIFY=OFF
cmake --build build/native-min
```

---

## Web Frontend

The browser build is a zero-build, native ES module frontend in `web/` (no bundler, no Node.js build step). After building the `wasm` preset, serve `web/` over HTTP:

```sh
python -m http.server 8080 --directory web
```

Then open <http://localhost:8080/>. Use **Load ROM** (or drag and drop a `.bin`/`.pop`/`.zip`) to start a game; `?url=...` loads one directly. The bundled `assets/file.bin` demo is still served under `web/assets/` if you want to load it manually.

> ES modules, AudioWorklet, and `.wasm` cannot be loaded from `file://`; always use an HTTP(S) server. GitHub Pages deploys the same `web/` directory via CI.

### Web controls and features

- **ROM loading**: use the **Load ROM** button or drag and drop a `.bin`, `.pop`, or `.zip` file onto the page. Archives are unpacked in the browser and their contents become the emulated SD card; the `.bin`/`.pop` ROM inside is booted automatically.
- **URL loading**: append `?url=https://example.com/game.bin` (or `?file=...`) to fetch a ROM with CORS. If the server blocks cross-origin requests, the page shows a CORS hint; download the file and drop it instead.
- **Keyboard**: Arrow keys or `I`/`J`/`K`/`L` for the D-pad, `A` for A, `S`/`B` for B, `D`/`C` for C, `F` for Flash.
- **Gamepad**: connected gamepads map buttons 0–3 to A/B/C/Flash and the left stick to the D-pad.
- **Touch**: on-screen D-pad, A/B/C, and Flash buttons appear on touch devices and narrow screens.
- **Audio**: sound starts after the first click/key press/tap (browser AudioContext unlock). Use **Enable Sound**/mute button and the volume slider.
- **Display**: Canvas2D RGB565 rendering with nearest-neighbor scaling, **Scale: Integer**/Fit aspect-locked scaling, optional **Scale2x**, **Fullscreen**, and **Screenshot** PNG download.
- **Saves**: dirty EEPROM and modified SD card images are auto-saved to IndexedDB (keyed by ROM hash + name) and restored when the same ROM is loaded again. The **Saves** panel provides manual EEPROM/SD image download/upload and deleting stored saves.
- **Controls**: **Reset**, **Pause**/**Resume**.
- **Debugging tools**: the **Debug** button opens a tabbed panel with a serial viewer, an editable EEPROM hex viewer, an SD card browser, and a CPU/memory inspector (see [Debugging Tools](#debugging-tools)).

Browser support requires ES modules, `AudioWorklet`, `DecompressionStream('deflate-raw')` for compressed `.zip`/`.pop` archives (stored archives work without it), and IndexedDB for automatic saves.

### Compact mode

`web-compact/` is a minimal alternative frontend with just the emulator screen, four buttons underneath (**Pause**, **Reset**, **Mute**, **Fullscreen**) and the on-screen D-pad + A/B/C/Flash controls on touch devices. It imports the shared ES modules and WASM core from `../web/`, so there is no second build or duplicated core.

Serve from the **repository root** so the relative imports resolve:

```sh
python -m http.server 8080
```

Then open <http://localhost:8080/web-compact/> (full UI remains at <http://localhost:8080/web/>). Load a ROM by dropping a `.bin`/`.pop`/`.zip` onto the page, tapping the overlay, or using `?url=...`. GitHub Pages deploys compact mode at `/compact/` alongside the full UI at `/`.

## Testing

### Core regression tests (native)

`tests/core_test.cpp` is a headless test that needs no display or SDL. It boots `assets/file.bin` and `assets/file_gb.bin` for 120 frames, compares an RGB565 framebuffer hash against reference values, and checks malformed ROM handling, audio reads, reset and storage basics. It is registered with CTest:

```sh
cmake --preset windows-x64            # or linux-x64 / macos
cmake --build --preset windows-x64
ctest --test-dir build/windows-x64 --output-on-failure
```

### WASM regression test (Node)

After building the `wasm` preset, the same framebuffer hashes and core API checks run in Node against the `web/` wrapper (the script shims `fetch` so the module can load the `.wasm` from disk):

```sh
node tests/wasm_test.mjs
```

### Debug panel browser test

With the `wasm` preset built, `node tests/debug_panel_test.mjs` drives headless
Microsoft Edge through all four web debug tabs (serial, EEPROM editing, SD
folder navigation using `tests/fixtures/debug_sd.zip`, and CPU/memory).
Set `POKITTO_EDGE` to use a different browser executable.

### GDB stub tests (Node)

With a native build present, two Node scripts verify the GDB remote stub:

```sh
node tests/gdb_protocol_test.mjs   # fake-GDB client: framing, ACK/NAK, regs, memory, Z0 breakpoints, vCont
node tests/gdb_smoke.mjs           # real arm-none-eabi-gdb attach, register/memory read, breakpoint, step
```

`gdb_smoke.mjs` skips if no `arm-none-eabi-gdb` is found; set `POKITTO_GDB` to its path. The scripts locate `PokittoEmu` under `build/` (or `POKITTO_EMU`), and `POKITTO_MSYS2_BIN` can point at the MSYS2 UCRT64 `bin` directory for DLL lookup on Windows.

### Compact mode browser test

`node tests/compact_test.mjs` serves the repository root and checks `/web-compact/` in headless Edge (4-button bar, touch controls, ROM load, framebuffer render, pause/reset, input mapping, no console errors). Set `POKITTO_EDGE` to use a different browser executable.

### Web frontend smoke tests

The repository CI deploys `web/` to GitHub Pages. For a quick local check, serve `web/` as above, load a ROM through **Load ROM**, confirm the display renders and audio unlocks after a click, and drop a `.zip` with a `.bin` and extra data files to verify SD-card extraction.

### Native smoke test

```sh
./build/linux-x64/PokittoEmu assets/file.bin
```

### Sanitizer builds

Native ASan/UBSan (Linux):

```sh
cmake --preset linux-x64-debug
cmake --build --preset linux-x64-debug
./build/linux-x64-debug/PokittoEmu assets/file.bin
```

WASM UBSan:

```sh
cmake -S . -B build/wasm-ubsan -G Ninja -DCMAKE_BUILD_TYPE=Release \
  -DCMAKE_TOOLCHAIN_FILE="$EMSDK/upstream/emscripten/cmake/Modules/Platform/Emscripten.cmake" \
  -DCMAKE_CXX_FLAGS="-fsanitize=undefined -fno-sanitize-recover=all" \
  -DCMAKE_EXE_LINKER_FLAGS="-fsanitize=undefined"
cmake --build build/wasm-ubsan
node tests/wasm_test.mjs
```

### Legacy CLI

The native emulator still supports the original command-line switches, for example:

```sh
./build/linux-x64/PokittoEmu -V assets/file.bin
```

---

## Usage

To run a game directly, pass it as the first command line parameter:

```
PokittoEmu path/to/jetpack.bin
```

...or on Windows:

```
PokittoEmu.exe path\to\jetpack.bin
```

Note: Relative or absolute paths are both supported. The above syntax also works for `.pop` files. Archives must be ZIP-based (`.zip`/`.pop`); other archive formats are not supported.

## Emulator Controls

| Key        | Function                 |
| ---------- | ------------------------ |
| Esc        | Quit PokittoEmu          |
| F2         | Save a screenshot as PNG |
| F3         | Toggle screen recording  |
| F5         | Restart                  |
| F8         | Pause/resume emulation   |
| Arrow keys | D-pad directions         |
| A          | A button                 |
| S/B        | B button                 |
| D/C        | C button                 |
| F          | Flash button             |

Screenshots and recorded GIFs will be saved in the same folder as the currently-running game.

## Native Menu

The desktop frontend has an in-window menu bar (Dear ImGui), enabled by default:

| Menu | Entries |
| ---- | ------- |
| **File** | Load ROM… (`.bin`/`.pop`/`.zip`), Recent ROMs, Load/Save SD image, Load/Save EEPROM, Screenshot, Record GIF, Quit |
| **Emulation** | Pause/Resume, Reset, Speed (1x / 2x / 4x / unlimited) |
| **Video** | Scale2x, Integer scaling, Fullscreen, Window size (1x–6x) |
| **Audio** | Mute, Volume, Sample rate (8–48 kHz) |
| **Debug** | Ignore bad writes, Statistics, Serial Viewer, EEPROM Viewer, SD Browser, CPU & Memory |
| **Help** | Keyboard shortcuts, About |

Configure with `-DPOKITTO_ENABLE_MENU=OFF` to build without it.

A status bar at the bottom of the window shows the emulation state (Running/Paused), the FPS counter and the loaded ROM or archive path.

## Debugging Tools

Both frontends share the core debug API (`src/core/debug.cpp`, `emu_serial_*`,
`emu_eeprom_write_byte`, `emu_sd_list`/`emu_sd_read_file`, `emu_debug_snapshot`,
`emu_debug_read_region`). See [roadmap.md](roadmap.md) for details.

- **Serial viewer** (native: **Debug → Serial Viewer**; web: **Debug → Serial**): displays bytes written to the emulated USART0 (when firmware sets 8N1 / `LCR == 3`) via a 64 KiB ring buffer, with text/hex view, auto-scroll, wrap, clear, copy, and `.log` download. Previously serial output went straight to `std::cout`, which was invisible in the Windows GUI build and the browser; with `-V` it is still mirrored to stdout.
- **EEPROM viewer** (native: **Debug → EEPROM Viewer**; web: **Debug → EEPROM**): 4 KiB hex grid (16 bytes/row + ASCII) with jump, byte search, and click-to-edit bytes. Edits go through `emu_eeprom_write_byte`, mark the EEPROM dirty, and persist through the existing native **Save EEPROM** / web IndexedDB auto-save paths.
- **SD browser** (native: **Debug → SD Browser**; web: **Debug → SD Card**): navigate folders of the emulated SD image with sizes and timestamps (UTF-8 long names preserved) and export individual files. Listing mounts a snapshot copy of the image on refresh so a running game is never disturbed.
- **CPU & memory** (native: **Debug → CPU & Memory**; web: **Debug → CPU**): PC, r0–r12, SP, LR, CPSR, tick count, and a raw hex dump of flash/SRAM/SRAM1/USB SRAM. For breakpoints and step control from an external debugger, the native GDB stub remains available (`-g`/`-G`), alongside the web `?debug` hook (`pokittoDebug.step/setButton/resume`).

## Debugging from VS Code (cppdbg)

The native GDB stub (`-g` / `-G <port>`) speaks the modern GDB remote protocol
(`Z0` software breakpoints, `vCont`, `qXfer:features:read` target.xml,
`qC`/thread queries, `P/G` register writes, validated `$…#xx` packets with
ACK/NAK and NoAck mode), so you can debug a game directly from VS Code with the
**C/C++** extension (`ms-vscode.cpptools`) — no `.vscode/` files are committed
to this repo.

1. Start the emulator as the debug server in a terminal:
   ```sh
   PokittoEmu.exe -G 1234 path/to/game.bin
   ```
   (Add `H:\tools\msys2\ucrt64\bin` to `PATH` for dynamic MSYS2 builds, or use
   the static build.)
2. Build your game with debug symbols (`game.elf`) and open that project in VS Code.
3. Create a local `.vscode/launch.json` in **your game project**:
   ```json
   {
     "version": "0.2.0",
     "configurations": [
       {
         "name": "Attach to PokittoEmu",
         "type": "cppdbg",
         "request": "launch",
         "program": "${workspaceFolder}/build/game.elf",
         "cwd": "${workspaceFolder}",
         "MIMode": "gdb",
         "miDebuggerPath": "H:\\tools\\arm-eabi\\bin\\arm-none-eabi-gdb.exe",
         "miDebuggerServerAddress": "localhost:1234",
         "stopAtEntry": false,
         "externalConsole": false
       }
     ]
   }
   ```
   `program` must be the ELF matching the `.bin` you loaded (so addresses and
   source lines line up). Set breakpoints in VS Code, press **F5**, then
   Continue/Step/Variables/Live Watch work against the emulated ARM Cortex-M0+.
   Detaching in VS Code resumes the game; F8 or F9 in the emulator also
   interrupts into GDB when a client is connected.

## CLI Options

All switches listed below are optional.

| Option     | Description         |
|------------|---------------------|
| `-A rate` | Set audio sample rate to `rate` |
| `-r` | Automatically record the screen |
| `-V` | Enable verbose logging |
| `-w [0|1]` | Set "ignore bad writes" setting (passing without a number defaults to `1`) |
| `-W` | Toggle "ignore bad writes" setting |
| `-e addr` | Sets entry point to `addr` |
| `-s frames` | Take a screenshot after `frames` frames |
| `-g` | Set debugger port number to `1234` |
| `-G port` | Set debugger port number to `port` |
| `-I image.img` | Load SD card image from `image.img` |
| `-o` | Set output image path to `out.img` |
| `-O image.img` | Write SD card image to `image.img` |
| `-p` | Enable profiler |
| `-P` | Enable profiler and try to guess hot functions |
| `-v` | (Linux only) Enable verifier |
| `-x` | Set PEX port to `2000` |
| `-X port` | Set PEX port to `port` |


