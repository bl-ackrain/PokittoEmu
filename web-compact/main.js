// Compact PokittoEmu frontend: emulator screen, four buttons underneath and
// on-screen touch controls. Shares the core/audio/render/input/storage modules
// with web/ via relative imports (no duplicated WASM or frontend libraries).

import { createEmulator } from '../web/emulator.js';
import { Renderer } from '../web/renderer.js';
import { AudioEngine } from '../web/audio.js';
import { InputManager } from '../web/input.js';
import { SaveStore, hashBytes, makeRomId } from '../web/storage.js';
import {
  readZip,
  looksLikeZip,
  normalizeArchivePath,
  isJunkArchivePath,
  isValidPokittoBin,
} from '../web/archive.js';

const $ = (selector) => document.querySelector(selector);

const dom = {
  app: $('#compact-app'),
  canvas: $('#screen'),
  screenContainer: $('#screen-container'),
  overlay: $('#screen-overlay'),
  overlayTitle: $('#overlay-title'),
  overlayDetail: $('#overlay-detail'),
  pauseBadge: $('#pause-badge'),
  pauseBtn: $('#pause-btn'),
  resetBtn: $('#reset-btn'),
  muteBtn: $('#mute-btn'),
  fullscreenBtn: $('#fullscreen-btn'),
  fileInput: $('#file-input'),
  touchControls: $('#touch-controls'),
  dropOverlay: $('#drop-overlay'),
  toast: $('#toast'),
};

let emulator = null;
let renderer = null;
let audio = null;
let input = null;
let store = null;
let currentRom = null;
let loading = false;
let saveInFlight = null;
let lastFrameTime = performance.now();
let toastTimer = null;
let dragDepth = 0;

// --- Small UI helpers -------------------------------------------------------

function showToast(message, type = 'info', duration = 3200) {
  if (!dom.toast) return;
  dom.toast.textContent = message;
  dom.toast.className = `toast visible ${type}`;
  if (toastTimer) clearTimeout(toastTimer);
  if (duration > 0) {
    toastTimer = setTimeout(() => {
      dom.toast.className = 'toast';
      toastTimer = null;
    }, duration);
  }
}

function setOverlay(title, detail = '') {
  if (!dom.overlay) return;
  if (!title) {
    dom.overlay.hidden = true;
    return;
  }
  dom.overlayTitle.textContent = title;
  dom.overlayDetail.textContent = detail;
  dom.overlay.hidden = false;
}

function updatePauseUi() {
  const paused = !!(emulator && emulator.isPaused());
  dom.pauseBtn.textContent = paused ? 'Resume' : 'Pause';
  dom.pauseBtn.setAttribute('aria-pressed', String(paused));
  dom.pauseBadge.hidden = !paused || !currentRom;
}

function updateControlsEnabled() {
  const loaded = !!(emulator && emulator.isRomLoaded() && currentRom);
  dom.pauseBtn.disabled = !loaded || loading;
  dom.resetBtn.disabled = !loaded || loading;
}

function updateAudioUi(state) {
  if (!state.available) {
    dom.muteBtn.textContent = state.error ? '🔇 Audio N/A' : '🔈 Enable Sound';
    dom.muteBtn.disabled = !!state.error || loading;
    dom.muteBtn.title = state.error
      ? (state.error.message || String(state.error))
      : 'Click or press a key to enable audio';
    return;
  }
  if (!state.unlocked) {
    dom.muteBtn.textContent = '🔈 Enable Sound';
    dom.muteBtn.title = 'Click or press a key to enable audio';
  } else {
    dom.muteBtn.textContent = state.muted ? '🔇 Muted' : '🔊 Sound On';
    dom.muteBtn.title = '';
  }
  dom.muteBtn.disabled = loading;
}

// --- ROM / archive resolution ----------------------------------------------

function countPathDepth(path) {
  let depth = 0;
  for (const ch of path) {
    if (ch === '/') depth++;
  }
  return depth;
}

async function resolveArchive(bytes, name) {
  let rawEntries;
  try {
    rawEntries = await readZip(bytes);
  } catch (err) {
    throw new Error(`Could not read archive "${name}": ${err.message}`);
  }

  const entries = [];
  for (const entry of rawEntries) {
    const path = normalizeArchivePath(entry.path);
    if (!path || isJunkArchivePath(path)) continue;
    entries.push({
      path,
      isDirectory: entry.isDirectory,
      data: entry.isDirectory ? new Uint8Array(0) : entry.data,
    });
  }

  const candidates = entries
    .filter((e) => !e.isDirectory && /\.(bin|pop)$/i.test(e.path) && isValidPokittoBin(e.data))
    .sort((a, b) => countPathDepth(a.path) - countPathDepth(b.path) ||
                    a.path.length - b.path.length);
  if (!candidates.length) {
    throw new Error(`No valid Pokitto .bin ROM was found inside "${name}".`);
  }
  return {
    romBytes: candidates[0].data,
    romName: candidates[0].path.split('/').pop(),
    archiveEntries: entries,
  };
}

async function resolveRomInput(bytes, name) {
  if (!bytes || bytes.length === 0) throw new Error('The selected file is empty.');
  const lowerName = String(name || '').toLowerCase();
  const ext = lowerName.includes('.') ? lowerName.slice(lowerName.lastIndexOf('.')) : '';

  if (looksLikeZip(bytes) || ext === '.zip') return resolveArchive(bytes, name);
  if (isValidPokittoBin(bytes)) {
    return {
      romBytes: bytes,
      romName: String(name || 'rom.bin').replace(/^.*[\\/]/, ''),
      archiveEntries: null,
    };
  }
  if (ext === '.pop') {
    try {
      return await resolveArchive(bytes, name);
    } catch (err) {
      throw new Error(`"${name}" is not a valid Pokitto .bin or .pop archive: ${err.message}`);
    }
  }
  throw new Error(
    `"${name}" is not a valid Pokitto .bin ROM. Choose a .bin, .pop, or .zip file.`
  );
}

async function flushSaves() {
  if (!currentRom || !emulator || !store) return false;
  if (saveInFlight) {
    try { await saveInFlight; } catch { /* already reported */ }
  }
  if (!currentRom || !emulator) return false;

  const rom = currentRom;
  const jobs = [];
  if (emulator.isEepromDirty()) {
    const snapshot = emulator.getEepromBytes();
    jobs.push(store.saveEeprom(rom.id, snapshot).then(() => {
      if (currentRom === rom && bytesEqual(emulator.getEepromBytes(), snapshot))
        emulator.clearEepromDirty();
    }).catch((err) => { console.warn('Could not save EEPROM:', err); }));
  }
  if (emulator.isSdDirty()) {
    const snapshot = emulator.getSdImageBytes();
    jobs.push(store.saveSdImage(rom.id, snapshot).then(() => {
      if (currentRom === rom && bytesEqual(emulator.getSdImageBytes(), snapshot))
        emulator.clearSdDirty();
    }).catch((err) => { console.warn('Could not save SD image:', err); }));
  }
  saveInFlight = Promise.all(jobs).then(() => true);
  return saveInFlight;
}

function bytesEqual(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; ++i) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

// Swap in a fresh WASM instance so no hardware state leaks between games.
async function replaceMachine() {
  if (!emulator || !emulator.isRomLoaded()) return;
  const fresh = await createEmulator({
    onPrint: (text) => console.log('[pokitto]', text),
    onPrintErr: (text) => console.warn('[pokitto]', text),
  });
  const old = emulator;
  emulator = fresh;
  old.dispose();
  renderer.emulator = emulator;
  audio.setEmulator(emulator);
  input.emulator = emulator;
  if (typeof input.resetForNewMachine === 'function') input.resetForNewMachine();
  else input.releaseAll();
}

async function loadRom(bytes, name) {
  const { romBytes, romName, archiveEntries } = await resolveRomInput(bytes, name);
  await flushSaves();

  const hash = await hashBytes(romBytes);
  const id = makeRomId(hash, romName);
  let saved = { eeprom: null, sdImage: null };
  try {
    saved = await store.loadRomSave(id);
  } catch (err) {
    console.warn('Could not load saved data:', err);
  }

  await replaceMachine();
  if (!emulator.loadRom(romBytes)) {
    throw new Error(`"${romName}" could not be loaded as a Pokitto ROM.`);
  }
  emulator.setPaused(false);
  audio.reset();

  const eepromSize = emulator.getEepromSize();
  const eeprom = new Uint8Array(eepromSize);
  if (saved.eeprom && saved.eeprom.length) {
    eeprom.set(saved.eeprom.subarray(0, Math.min(saved.eeprom.length, eepromSize)));
  }
  emulator.writeEeprom(eeprom);
  emulator.clearEepromDirty();

  let restoredSd = false;
  if (saved.sdImage && saved.sdImage.length) {
    restoredSd = emulator.loadSdImage(saved.sdImage);
  }
  if (!restoredSd) {
    let built = false;
    if (archiveEntries && archiveEntries.length) {
      try { built = emulator.buildSdImage(archiveEntries); }
      catch (err) { console.warn('Could not build SD image from archive:', err); }
    }
    if (!built) emulator.loadSdImage(new Uint8Array(1024));
  }
  emulator.clearSdDirty();

  currentRom = { id, name: romName, hash };
  input.releaseAll();
  renderer.render();
  renderer.fit();
  emulator.clearFrameDirty();
  updatePauseUi();
  updateControlsEnabled();
  setOverlay('');
  showToast(`Loaded ${romName}`, 'info', 2000);
}

function reportLoadError(err) {
  console.error(err);
  const message = err && err.message ? err.message : String(err);
  showToast(message, 'error', 6000);
  if (!emulator || !emulator.isRomLoaded()) {
    setOverlay('Could not load ROM', `${message} Drop a .bin, .pop, or .zip here.`);
  }
}

async function runLoad(task) {
  if (loading) return;
  loading = true;
  updateControlsEnabled();
  try { await task(); }
  catch (err) { reportLoadError(err); }
  finally {
    loading = false;
    lastFrameTime = performance.now();
    updateControlsEnabled();
  }
}

function loadFromFile(file) {
  if (!file) return;
  runLoad(async () => {
    const bytes = new Uint8Array(await file.arrayBuffer());
    await loadRom(bytes, file.name);
  });
}

async function loadFromUrl(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Could not fetch ROM (HTTP ${response.status}).`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  const name = decodeURIComponent(url.split('?')[0].split('/').pop() || 'rom.bin');
  await loadRom(bytes, name);
}

// --- UI wiring --------------------------------------------------------------

function wireUi() {
  dom.overlay.addEventListener('click', () => dom.fileInput.click());
  dom.overlay.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') dom.fileInput.click();
  });
  dom.fileInput.addEventListener('change', () => {
    const file = dom.fileInput.files && dom.fileInput.files[0];
    dom.fileInput.value = '';
    if (file) loadFromFile(file);
  });

  dom.pauseBtn.addEventListener('click', () => {
    if (!emulator || !currentRom || loading) return;
    emulator.setPaused(!emulator.isPaused());
    if (emulator.isPaused()) audio.clear();
    updatePauseUi();
    dom.pauseBtn.blur();
  });

  dom.resetBtn.addEventListener('click', () => {
    if (!emulator || !currentRom || loading) return;
    emulator.reset();
    audio.reset();
    input.releaseAll();
    renderer.render();
    renderer.fit();
    emulator.clearFrameDirty();
    updatePauseUi();
    showToast('Machine reset.', 'info', 1600);
    dom.resetBtn.blur();
  });

  dom.muteBtn.addEventListener('click', () => {
    if (audio) audio.toggleMuted();
    dom.muteBtn.blur();
  });

  dom.fullscreenBtn.addEventListener('click', () => {
    const target = dom.app;
    if (document.fullscreenElement) {
      document.exitFullscreen().catch(() => {});
    } else if (target.requestFullscreen) {
      target.requestFullscreen().catch(() => {});
    }
    dom.fullscreenBtn.blur();
  });

  window.addEventListener('dragenter', (event) => {
    event.preventDefault();
    dragDepth++;
    dom.dropOverlay.hidden = false;
  });
  window.addEventListener('dragover', (event) => event.preventDefault());
  window.addEventListener('dragleave', (event) => {
    event.preventDefault();
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) dom.dropOverlay.hidden = true;
  });
  window.addEventListener('drop', (event) => {
    event.preventDefault();
    dragDepth = 0;
    dom.dropOverlay.hidden = true;
    const file = event.dataTransfer && event.dataTransfer.files && event.dataTransfer.files[0];
    if (file) loadFromFile(file);
  });
}

// --- Frame loop -------------------------------------------------------------

function frame(now) {
  requestAnimationFrame(frame);
  const delta = Math.max(0, now - lastFrameTime);
  lastFrameTime = now;
  if (!emulator) return;

  input.update();
  if (!loading && emulator.isRomLoaded() && !emulator.isPaused()) {
    const dt = Math.min(delta, 100);
    emulator.stepFrame(dt);
    if (audio) audio.tick(dt);
  }
  if (renderer && !loading) renderer.renderIfDirty();
  if (now - lastDirtyUiTime > 250) {
    lastDirtyUiTime = now;
    const dirty = emulator.isRomLoaded() &&
      (emulator.isEepromDirty() || emulator.isSdDirty());
    dom.app.classList.toggle('unsaved', dirty);
  }
}
let lastDirtyUiTime = 0;

// --- Bootstrap --------------------------------------------------------------

async function main() {
  wireUi();
  setOverlay('Loading PokittoEmu…', 'Fetching the WebAssembly core.');
  try {
    emulator = await createEmulator({
      onPrint: (text) => console.log('[pokitto]', text),
      onPrintErr: (text) => console.warn('[pokitto]', text),
    });
  } catch (err) {
    console.error(err);
    reportLoadError(err);
    return;
  }

  store = new SaveStore();
  renderer = new Renderer(dom.canvas, emulator, { container: dom.screenContainer });
  input = new InputManager(emulator, { touchRoot: dom.touchControls });
  input.attach();
  audio = new AudioEngine(emulator, { onStateChange: updateAudioUi });
  audio.setGestureListeners(true);
  updateAudioUi(audio.getState());
  updatePauseUi();
  updateControlsEnabled();
  renderer.fit();
  requestAnimationFrame(frame);

  setInterval(() => {
    if (!loading && currentRom) flushSaves().catch(() => {});
  }, 1000);

  const params = new URLSearchParams(location.search);
  const urlParam = params.get('url') || params.get('file');
  if (urlParam) {
    try { await loadFromUrl(urlParam); }
    catch (err) { reportLoadError(err); }
  } else {
    setOverlay('Load a ROM to start', 'Drop a .bin, .pop, or .zip here, or tap this screen.');
  }
}

main();
