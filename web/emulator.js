// Thin ES module wrapper around the PokittoEmu WebAssembly C API.

export const BUTTON = Object.freeze({
  A: 0,
  B: 1,
  C: 2,
  FLASH: 3,
  UP: 4,
  DOWN: 5,
  LEFT: 6,
  RIGHT: 7,
});

export const FRAMEBUFFER_WIDTH = 220;
export const FRAMEBUFFER_HEIGHT = 176;

const textEncoder = new TextEncoder();

export class Emulator {
  constructor(module) {
    this.module = module;
    this.audioBufferPtr = 0;
    this.audioBufferSize = 0;
    this.rgbaBufferPtr = 0;
  }

  get heapU8() {
    return this.module.HEAPU8;
  }

  get memoryBuffer() {
    return this.module.HEAPU8.buffer;
  }

  get width() {
    return FRAMEBUFFER_WIDTH;
  }

  get height() {
    return FRAMEBUFFER_HEIGHT;
  }

  init() {
    if (!this.module._emu_init()) {
      throw new Error('Failed to initialize the emulator core.');
    }
  }

  alloc(size) {
    const ptr = this.module._emu_alloc(size >>> 0);
    if (!ptr) {
      throw new Error(`Out of WebAssembly memory (requested ${size} bytes).`);
    }
    return ptr;
  }

  free(ptr) {
    if (ptr) {
      this.module._emu_free(ptr);
    }
  }

  withBytes(bytes, callback) {
    if (!bytes || bytes.length === 0) {
      return callback(0, 0);
    }
    const ptr = this.alloc(bytes.length);
    try {
      this.heapU8.set(bytes, ptr);
      return callback(ptr, bytes.length);
    } finally {
      this.free(ptr);
    }
  }

  withCString(value, callback) {
    const bytes = textEncoder.encode(String(value));
    const ptr = this.alloc(bytes.length + 1);
    try {
      this.heapU8.set(bytes, ptr);
      this.heapU8[ptr + bytes.length] = 0;
      return callback(ptr);
    } finally {
      this.free(ptr);
    }
  }

  // --- Lifecycle -----------------------------------------------------------

  reset() {
    this.module._emu_reset();
  }

  stepFrame(dtMs) {
    this.module._emu_step_frame(dtMs);
  }

  setPaused(paused) {
    this.module._emu_set_paused(paused ? 1 : 0);
  }

  isPaused() {
    return !!this.module._emu_is_paused();
  }

  // --- ROM -----------------------------------------------------------------

  loadRom(bytes) {
    if (!bytes || bytes.length === 0) {
      return false;
    }
    return this.withBytes(bytes, (ptr, length) =>
      !!this.module._emu_load_rom(ptr, length)
    );
  }

  isRomLoaded() {
    return !!this.module._emu_is_rom_loaded();
  }

  // --- Input ---------------------------------------------------------------

  setButton(button, pressed) {
    this.module._emu_set_button(button | 0, pressed ? 1 : 0);
  }

  setAxis(x, y) {
    this.module._emu_set_axis(x | 0, y | 0);
  }

  // --- Video ---------------------------------------------------------------

  framebufferPtr() {
    return this.module._emu_framebuffer_ptr();
  }

  isFrameDirty() {
    return !!this.module._emu_is_frame_dirty();
  }

  clearFrameDirty() {
    this.module._emu_clear_frame_dirty();
  }

  framebufferToRgba(ptr) {
    this.module._emu_framebuffer_to_rgba(ptr);
  }

  // --- Audio ---------------------------------------------------------------

  audioInit(sampleRate) {
    return !!this.module._emu_audio_init(sampleRate >>> 0);
  }

  audioReset() {
    this.module._emu_audio_reset();
  }

  get audioSampleRate() {
    return this.module._emu_audio_sample_rate();
  }

  readAudio(frames) {
    const count = Math.max(0, frames | 0);
    if (count === 0) {
      return new Uint8Array(0);
    }
    if (!this.audioBufferPtr || this.audioBufferSize < count) {
      const newSize = Math.max(16384, count);
      if (this.audioBufferPtr) {
        this.free(this.audioBufferPtr);
      }
      this.audioBufferPtr = this.alloc(newSize);
      this.audioBufferSize = newSize;
    }
    const written = this.module._emu_audio_read(this.audioBufferPtr, count);
    if (!written) {
      return new Uint8Array(0);
    }
    return this.heapU8.subarray(this.audioBufferPtr, this.audioBufferPtr + written);
  }

  // --- Storage -------------------------------------------------------------

  getEepromSize() {
    return this.module._emu_get_eeprom_size();
  }

  getEepromPtr() {
    return this.module._emu_get_eeprom_ptr();
  }

  getEepromBytes() {
    const size = this.getEepromSize();
    const ptr = this.getEepromPtr();
    return this.heapU8.slice(ptr, ptr + size);
  }

  writeEeprom(bytes) {
    const size = this.getEepromSize();
    const ptr = this.getEepromPtr();
    this.heapU8.fill(0, ptr, ptr + size);
    if (bytes && bytes.length) {
      this.heapU8.set(bytes.subarray(0, Math.min(bytes.length, size)), ptr);
    }
    this.clearEepromDirty();
  }

  isEepromDirty() {
    return !!this.module._emu_is_eeprom_dirty();
  }

  clearEepromDirty() {
    this.module._emu_clear_eeprom_dirty();
  }

  loadSdImage(bytes) {
    if (!bytes || bytes.length === 0) {
      return false;
    }
    return this.withBytes(bytes, (ptr, length) =>
      !!this.module._emu_load_sd_image(ptr, length)
    );
  }

  getSdImageSize() {
    return this.module._emu_get_sd_image_size();
  }

  getSdImageBytes() {
    const size = this.getSdImageSize();
    if (!size) {
      return null;
    }
    const ptr = this.module._emu_get_sd_image_ptr();
    if (!ptr) {
      return null;
    }
    return this.heapU8.slice(ptr, ptr + size);
  }

  isSdDirty() {
    return !!this.module._emu_is_sd_dirty();
  }

  clearSdDirty() {
    this.module._emu_clear_sd_dirty();
  }

  beginSdImage(sizeBytes) {
    return !!this.module._emu_sd_begin_image(sizeBytes >>> 0);
  }

  addSdDirectory(path) {
    return this.withCString(path, (ptr) =>
      !!this.module._emu_sd_add_directory(ptr)
    );
  }

  addSdFile(path, data) {
    return this.withCString(path, (pathPtr) =>
      this.withBytes(data, (dataPtr, length) =>
        !!this.module._emu_sd_add_file(pathPtr, dataPtr, length)
      )
    );
  }

  finishSdImage() {
    return !!this.module._emu_sd_finish_image();
  }

  abortSdImage() {
    this.module._emu_sd_abort_image();
  }

  // Compute the image size the same way the native zip->FAT path does.
  static computeSdImageSize(entries) {
    let total = 0;
    for (const entry of entries) {
      const size = entry.isDirectory ? 0 : entry.data.length;
      // Equivalent to (size | 0x1FF) + 1 for 32-bit sizes.
      total += Math.ceil((size + 1) / 512) * 512;
    }
    total += 1024 * 1024; // free space for FAT bookkeeping
    total *= 2; // safety margin
    total = Math.ceil(total / (1024 * 1024)) * (1024 * 1024);
    return total;
  }

  buildSdImage(entries) {
    if (!entries || entries.length === 0) {
      return false;
    }
    const totalSize = Emulator.computeSdImageSize(entries);
    if (totalSize > 0xFFFFFFFF) {
      return false;
    }
    if (!this.beginSdImage(totalSize)) {
      return false;
    }

    let ok = true;
    try {
      for (const entry of entries) {
        if (entry.isDirectory) {
          ok = this.addSdDirectory(entry.path);
        } else {
          ok = this.addSdFile(entry.path, entry.data);
        }
        if (!ok) {
          break;
        }
      }
      if (ok) {
        ok = this.finishSdImage();
      }
    } catch (err) {
      console.warn('SD image build failed:', err);
      ok = false;
    }

    if (!ok) {
      this.abortSdImage();
    }
    return ok;
  }

  dispose() {
    if (this.audioBufferPtr) {
      this.free(this.audioBufferPtr);
      this.audioBufferPtr = 0;
      this.audioBufferSize = 0;
    }
    if (this.rgbaBufferPtr) {
      this.free(this.rgbaBufferPtr);
      this.rgbaBufferPtr = 0;
    }
  }
}

export async function createEmulator({ onPrint, onPrintErr } = {}) {
  let moduleFactory;
  try {
    const imported = await import(new URL('./wasm/PokittoEmu.js', import.meta.url).href);
    moduleFactory = imported.default;
  } catch (err) {
    throw new Error(
      'Could not load the WebAssembly core (web/wasm/PokittoEmu.js). ' +
        'Build it with "cmake --preset wasm && cmake --build --preset wasm".'
    );
  }

  const module = await moduleFactory({
    locateFile: (path) => new URL(`./wasm/${path}`, import.meta.url).href,
    print: (text) => {
      if (onPrint) onPrint(text);
      else console.log(text);
    },
    printErr: (text) => {
      if (onPrintErr) onPrintErr(text);
      else console.warn(text);
    },
  });

  const emulator = new Emulator(module);
  emulator.init();
  return emulator;
}
