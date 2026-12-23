# PokittoEmu

[![Linux x86_64](https://github.com/felipemanga/PokittoEmu/actions/workflows/c-cpp-linux-x86_64.yml/badge.svg)](https://github.com/felipemanga/PokittoEmu/actions/workflows/c-cpp-linux-x86_64.yml) [![Emscripten](https://github.com/felipemanga/PokittoEmu/actions/workflows/c-cpp-emscripten.yml/badge.svg)](https://github.com/felipemanga/PokittoEmu/actions/workflows/c-cpp-emscripten.yml) [![Windows x86_64](https://github.com/felipemanga/PokittoEmu/actions/workflows/c-cpp-windows-x86_64.yml/badge.svg)](https://github.com/felipemanga/PokittoEmu/actions/workflows/c-cpp-windows-x86_64.yml) [![MacOS](https://github.com/felipemanga/PokittoEmu/actions/workflows/c-cpp-macos-x86_64.yml/badge.svg)](https://github.com/felipemanga/PokittoEmu/actions/workflows/c-cpp-macos-x86_64.yml)

An emulator for the [Pokitto](https://www.pokitto.com/) DIY handheld game system.

The development library can be found at the [PokittoLib](https://github.com/pixelbath/PokittoLib) repository.

## Repository Layout

| Path | Description |
| ---- | ----------- |
| `src/` | Emulator core, native SDL2 frontend, and WASM exports |
| `assets/` | Demo ROMs (`file.bin`, `file_gb.bin`), icon, desktop entry |
| `build/` | CMake build directories (git-ignored except `.gitkeep`) |
| `web/` | Zero-build ES module web frontend (Phase 3) |
| `emscripten/` | Legacy Pages staging directory |
| `plan.md` | Modernization roadmap (WASM-first) |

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
- SDL2, SDL2_image, SDL2_net
- libarchive (optional; disable with `-DPOKITTO_ENABLE_LIBARCHIVE=OFF`)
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
sudo apt-get install cmake ninja-build libsdl2-dev libsdl2-image-dev libsdl2-net-dev libarchive-dev
cmake --preset linux-x64
cmake --build --preset linux-x64
./build/linux-x64/PokittoEmu assets/file.bin
```

#### macOS (Homebrew)

```sh
brew install cmake ninja sdl2 sdl2_image sdl2_net libarchive
cmake --preset macos -DCMAKE_PREFIX_PATH="$(brew --prefix)"
cmake --build --preset macos
./build/macos/PokittoEmu assets/file.bin
```

#### Windows (MSYS2 MINGW64)

```sh
pacman -S --needed base-devel mingw-w64-x86_64-toolchain \
  mingw-w64-x86_64-cmake mingw-w64-x86_64-ninja \
  mingw-w64-x86_64-SDL2 mingw-w64-x86_64-SDL2_image \
  mingw-w64-x86_64-SDL2_net mingw-w64-x86_64-libarchive
cmake -S . -B build/windows-x64 -G Ninja -DCMAKE_BUILD_TYPE=Release
cmake --build build/windows-x64
./build/windows-x64/PokittoEmu.exe assets/file.bin
```

### Build Options

| Option | Default | Description |
| ------ | ------- | ----------- |
| `POKITTO_ENABLE_GDB` | `ON` | Enable GDB remote debugging stub (native) |
| `POKITTO_ENABLE_PEX` | `ON` | Enable PEX TCP server (native) |
| `POKITTO_ENABLE_PROF` | `ON` | Enable profiler (native) |
| `POKITTO_ENABLE_VERIFY` | `ON` | Enable verifier (Linux native only) |
| `POKITTO_ENABLE_LIBARCHIVE` | `ON` | Enable `.zip`/`.pop` archive extraction (native) |
| `POKITTO_WASM_SIMD` | `OFF` | Build WASM with `-msimd128` |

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

## Testing

### WebAssembly smoke test

ES modules and `.wasm` cannot be loaded from `file://`; serve the build directory over HTTP:

```sh
python -m http.server 8080 --directory build/wasm
```

Create `build/wasm/test.html` for a quick module check:

```html
<!doctype html>
<script type="module">
  import createPokitto from './PokittoEmu.js';
  const mod = await createPokitto();
  const ptr = mod._emu_alloc(1024);
  console.log('allocated at', ptr);
  mod._emu_free(ptr);
  console.log('ok');
</script>
```

Open `http://localhost:8080/test.html` and check the browser console.

> **Current status (Phase 1):** the WASM target is a pure core build with placeholder exports (`emu_alloc`, `emu_free`). The playable web frontend and core API are implemented in Phases 2–3. The legacy `emscripten/index.html` is not yet compatible with the new WASM build.

### Native smoke test

```sh
./build/linux-x64/PokittoEmu assets/file.bin
```

### Sanitizer build (Linux)

```sh
cmake --preset linux-x64-debug
cmake --build --preset linux-x64-debug
./build/linux-x64-debug/PokittoEmu assets/file.bin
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

Note: Relative or absolute paths are both supported. The above syntax also works for `.pop` files.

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
