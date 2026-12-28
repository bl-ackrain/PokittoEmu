// Headless WASM regression test (Node + the web frontend wrapper).
//
// Boots the bundled demo ROMs for a fixed number of frames and compares a hash
// of the RGB565 framebuffer with the same reference values as the native
// tests/core_test.cpp. Also checks a few core API behaviours.
//
// Usage: node tests/wasm_test.mjs
//
// Build the wasm preset first; this reads web/wasm/PokittoEmu.js.

import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createEmulator } from '../web/emulator.js';

const kFrames = 120;
const EXPECTED = new Map([
  ['file.bin', 0x4d5d278d],
  ['file_gb.bin', 0x5bd8cf24],
]);

// ENVIRONMENT=web modules load the .wasm with fetch(); teach Node's fetch to
// serve file:// URLs so the test can run without an HTTP server.
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : input.url || String(input);
  if (url.startsWith('file:')) {
    const path = fileURLToPath(url.split('?')[0].split('#')[0]);
    return new Response(fs.readFileSync(path), {
      status: 200,
      headers: { 'Content-Type': 'application/wasm' },
    });
  }
  return realFetch(input, init);
};

function fnv1a(bytes) {
  let hash = 2166136261 >>> 0;
  for (let i = 0; i < bytes.length; ++i) {
    hash ^= bytes[i];
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash >>> 0;
}

function framebufferHash(emu) {
  const ptr = emu.framebufferPtr();
  const bytes = new Uint8Array(
    emu.memoryBuffer,
    ptr,
    emu.width * emu.height * 2
  );
  return fnv1a(bytes);
}

function fail(message) {
  throw new Error(`FAIL: ${message}`);
}

function assert(condition, message) {
  if (!condition) fail(message);
}

function hex(value) {
  return '0x' + value.toString(16).padStart(8, '0');
}

const romPaths = [
  ['file.bin', new URL('../assets/file.bin', import.meta.url)],
  ['file_gb.bin', new URL('../assets/file_gb.bin', import.meta.url)],
];

for (const [name, url] of romPaths) {
  const emu = await createEmulator();
  try {
    const rom = new Uint8Array(fs.readFileSync(fileURLToPath(url)));
    assert(emu.loadRom(rom), `${name}: loadRom failed`);
    assert(emu.isRomLoaded(), `${name}: ROM not reported as loaded`);

    for (let i = 0; i < kFrames; ++i) {
      emu.stepFrame(1000 / 60);
    }

    let nonZero = 0;
    const fb = new Uint16Array(emu.memoryBuffer, emu.framebufferPtr(), emu.width * emu.height);
    for (const pixel of fb) {
      if (pixel) nonZero++;
    }

    const hash = framebufferHash(emu);
    console.log(`${name}: ${kFrames} frames, hash ${hex(hash)}, non-zero pixels ${nonZero}`);
    assert(nonZero > 0, `${name}: framebuffer is blank`);
    const expected = EXPECTED.get(name);
    assert(hash === expected, `${name}: expected ${hex(expected)}, got ${hex(hash)}`);

    // Audio reads always return the requested frame count.
    assert(emu.readAudio(256).length === 256, `${name}: short audio read`);

    // Malformed ROMs are rejected without unloading the current one.
    assert(!emu.loadRom(new Uint8Array([1, 2, 3])), `${name}: malformed ROM accepted`);
    assert(emu.isRomLoaded(), `${name}: malformed ROM destroyed the loaded ROM`);

    // Reset keeps the ROM loaded.
    emu.reset();
    assert(emu.isRomLoaded(), `${name}: reset unloaded the ROM`);

    // EEPROM round-trip.
    const eeprom = new Uint8Array(emu.getEepromSize());
    eeprom[0] = 0x12;
    eeprom[eeprom.length - 1] = 0x34;
    emu.writeEeprom(eeprom);
    const back = emu.getEepromBytes();
    assert(back[0] === 0x12 && back[back.length - 1] === 0x34, `${name}: EEPROM round-trip`);

    // SD image load and dirty tracking.
    const sd = new Uint8Array(2048);
    sd[0] = 0x55;
    assert(emu.loadSdImage(sd), `${name}: loadSdImage failed`);
    assert(emu.getSdImageSize() === sd.length, `${name}: SD image size`);
    assert(!emu.isSdDirty(), `${name}: fresh SD image should not be dirty`);
    assert(emu.getSdImageBytes()[0] === 0x55, `${name}: SD image content`);

    // Debug API wiring.
    emu.serialClear();
    assert(emu.serialAvailable() === 0, `${name}: serial ring should start empty`);
    assert(emu.serialRead(16).length === 0, `${name}: serialRead on empty ring`);
    assert(emu.serialDropped() === 0, `${name}: serialDropped on empty ring`);
    assert(emu.eepromWriteByte(7, 0x5A), `${name}: eepromWriteByte failed`);
    assert(emu.getEepromBytes()[7] === 0x5A, `${name}: eepromWriteByte content`);
    assert(!emu.eepromWriteByte(emu.getEepromSize(), 0),
      `${name}: out-of-range eepromWriteByte accepted`);
    emu.stepFrame(1000 / 60);
    const dbg = emu.debugSnapshot();
    assert(dbg.ticks > 0n, `${name}: debug snapshot ticks`);
    assert(dbg.reg.length === 13, `${name}: debug snapshot registers`);
    assert(emu.debugReadRegion(0, 0, 16).length === 16, `${name}: debug flash peek`);
    assert(emu.debugReadRegion(9, 0, 16).length === 0, `${name}: invalid debug region`);

    // SD browser API against a freshly built image.
    const text = new TextEncoder().encode('debug sd content');
    assert(emu.beginSdImage(1024 * 1024), `${name}: beginSdImage failed`);
    assert(emu.addSdDirectory('data'), `${name}: addSdDirectory failed`);
    assert(emu.addSdFile('data/caf\u00E9.txt', text), `${name}: addSdFile UTF-8 failed`);
    assert(emu.finishSdImage(), `${name}: finishSdImage failed`);
    const root = emu.sdList('', 64);
    assert(root.some((e) => e.name === 'data' && e.isDir), `${name}: sdList(root)`);
    const data = emu.sdList('data', 64);
    assert(data.some((e) => e.name === 'data/caf\u00E9.txt'.slice(5)),
      `${name}: sdList(data) UTF-8 name`);
    const readBack = emu.sdReadFile('data/caf\u00E9.txt', 64);
    assert(readBack && new TextDecoder().decode(readBack) === 'debug sd content',
      `${name}: sdReadFile content`);
    assert(emu.sdList('../evil', 64).length === 0, `${name}: sdList path traversal`);
  } finally {
    emu.dispose();
  }
}

console.log('ALL WASM TESTS PASSED');
