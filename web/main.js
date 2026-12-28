// PokittoEmu browser entry point: wires ROM/archive loading, rendering, audio,
// input, persistence, and toolbar controls around the WASM core.

import { createEmulator, BUTTON } from './emulator.js';
import { Renderer } from './renderer.js';
import { AudioEngine } from './audio.js';
import { InputManager } from './input.js';
import { SaveStore, hashBytes, makeRomId } from './storage.js';
import { DebugPanel } from './debug.js';
import {
  readZip,
  looksLikeZip,
  normalizeArchivePath,
  isJunkArchivePath,
  isValidPokittoBin,
} from './archive.js';

const $ = (selector) => document.querySelector(selector);

const dom = {
  app: $('#app'),
  loadBtn: $('#load-btn'),
  fileInput: $('#file-input'),
  resetBtn: $('#reset-btn'),
  pauseBtn: $('#pause-btn'),
  muteBtn: $('#mute-btn'),
  volume: $('#volume'),
  scale2xBtn: $('#scale2x-btn'),
  scaleModeBtn: $('#scale-mode-btn'),
  screenshotBtn: $('#screenshot-btn'),
  fullscreenBtn: $('#fullscreen-btn'),
  savesBtn: $('#saves-btn'),
  debugBtn: $('#debug-btn'),
  romName: $('#rom-name'),
  screenContainer: $('#screen-container'),
  canvas: $('#screen'),
  overlay: $('#screen-overlay'),
  overlayTitle: $('#overlay-title'),
  overlayDetail: $('#overlay-detail'),
  pauseBadge: $('#pause-badge'),
  touchControls: $('#touch-controls'),
  savesPanel: $('#saves-panel'),
  savesRomName: $('#saves-rom-name'),
  saveStatus: $('#save-status'),
  downloadEepromBtn: $('#download-eeprom'),
  uploadEepromBtn: $('#upload-eeprom'),
  eepromInput: $('#eeprom-input'),
  downloadSdBtn: $('#download-sd'),
  uploadSdBtn: $('#upload-sd'),
  sdInput: $('#sd-input'),
  uploadSdZipBtn: $('#upload-sd-zip'),
  sdZipInput: $('#sd-zip-input'),
  uploadSdFolderBtn: $('#upload-sd-folder'),
  sdFolderInput: $('#sd-folder-input'),
  deleteSavesBtn: $('#delete-saves'),
  dropOverlay: $('#drop-overlay'),
  toast: $('#toast'),
};

let emulator = null;
let renderer = null;
let audio = null;
let input = null;
let store = null;
let debugPanel = null;

let currentRom = null;
let loading = false;
let saveInFlight = null;
let lastFrameTime = performance.now();
let lastDirtyUiTime = 0;
let toastTimer = null;
let storageWarningShown = false;
let dragDepth = 0;
// Set by the ?debug hook to drive the emulator frame-by-frame from a script.
let manualStepping = false;

// --- Small UI helpers -------------------------------------------------------

function showToast(message, type = 'info', duration = 3500) {
  if (!dom.toast) {
    return;
  }
  dom.toast.textContent = message;
  dom.toast.className = `toast visible ${type}`;
  if (toastTimer) {
    clearTimeout(toastTimer);
  }
  if (duration > 0) {
    toastTimer = setTimeout(() => {
      dom.toast.className = 'toast';
      toastTimer = null;
    }, duration);
  }
}

function setOverlay(title, detail = '') {
  if (!dom.overlay) {
    return;
  }
  if (!title) {
    dom.overlay.hidden = true;
    return;
  }
  dom.overlayTitle.textContent = title;
  dom.overlayDetail.textContent = detail;
  dom.overlay.hidden = false;
}

function setSaveStatus(text) {
  if (dom.saveStatus) {
    dom.saveStatus.textContent = text;
  }
}

function formatBytes(count) {
  if (count < 1024) {
    return `${count} B`;
  }
  if (count < 1024 * 1024) {
    return `${(count / 1024).toFixed(1)} KiB`;
  }
  return `${(count / (1024 * 1024)).toFixed(2)} MiB`;
}

function baseName(name) {
  return String(name || 'pokitto').replace(/^.*[\\/]/, '').replace(/\.[^.]+$/, '') || 'pokitto';
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

function updatePauseUi() {
  const paused = emulator ? emulator.isPaused() : false;
  dom.pauseBtn.textContent = paused ? 'Resume' : 'Pause';
  dom.pauseBtn.setAttribute('aria-pressed', paused ? 'true' : 'false');
  if (dom.pauseBadge) {
    dom.pauseBadge.hidden = !paused;
  }
}

function updateAudioUi(state) {
  if (!dom.muteBtn) {
    return;
  }
  const latencyText =
    state.latency !== null && state.latency !== undefined
      ? ` Output latency: ${Math.round(state.latency * 1000)} ms.`
      : '';
  if (!state.available) {
    if (state.error) {
      dom.muteBtn.textContent = '🔇 Audio N/A';
      dom.muteBtn.disabled = true;
      dom.muteBtn.title = state.error.message || String(state.error);
    } else {
      dom.muteBtn.textContent = '🔈 Enable Sound';
      dom.muteBtn.disabled = false;
      dom.muteBtn.title = 'Click or press a key to enable audio';
    }
  } else if (!state.unlocked) {
    dom.muteBtn.textContent = '🔈 Enable Sound';
    dom.muteBtn.disabled = false;
    dom.muteBtn.title = 'Click or press a key to enable audio';
  } else if (state.muted) {
    dom.muteBtn.textContent = '🔇 Muted';
    dom.muteBtn.disabled = false;
    dom.muteBtn.title = `Unmute audio.${latencyText}`;
  } else {
    dom.muteBtn.textContent = '🔊 Sound On';
    dom.muteBtn.disabled = false;
    dom.muteBtn.title = `Mute audio.${latencyText}`;
  }
  if (dom.volume && document.activeElement !== dom.volume) {
    dom.volume.value = String(state.volume);
  }
}

function updateScaleUi() {
  if (renderer) {
    dom.scale2xBtn.textContent = `Scale2x: ${renderer.scale2x ? 'On' : 'Off'}`;
    dom.scale2xBtn.setAttribute('aria-pressed', renderer.scale2x ? 'true' : 'false');
    dom.scaleModeBtn.textContent = renderer.scaleMode === 'integer' ? 'Scale: Integer' : 'Scale: Fit';
  }
}

function updateControlsEnabled() {
  const loaded = !!(emulator && emulator.isRomLoaded() && currentRom);
  dom.loadBtn.disabled = !emulator || loading;
  dom.resetBtn.disabled = !loaded || loading;
  dom.pauseBtn.disabled = !loaded || loading;
  dom.screenshotBtn.disabled = !loaded || loading;
  dom.savesBtn.disabled = !loaded || loading;
  dom.debugBtn.disabled = !emulator || loading;
  dom.downloadEepromBtn.disabled = !loaded;
  dom.uploadEepromBtn.disabled = !loaded || loading;
  dom.downloadSdBtn.disabled = !loaded || !emulator || emulator.getSdImageSize() === 0;
  dom.uploadSdBtn.disabled = !loaded || loading;
  dom.uploadSdZipBtn.disabled = !loaded || loading;
  dom.uploadSdFolderBtn.disabled = !loaded || loading;
  dom.deleteSavesBtn.disabled = !loaded || loading;
}

function updateSavesUi() {
  if (!currentRom) {
    dom.savesRomName.textContent = 'No ROM loaded';
    return;
  }
  const eepromSize = emulator.getEepromSize();
  const sdSize = emulator.getSdImageSize();
  dom.savesRomName.textContent = `${currentRom.name} — EEPROM ${formatBytes(eepromSize)}, SD ${formatBytes(sdSize)}`;
  updateControlsEnabled();
}

function updateRomNameUi() {
  dom.romName.textContent = currentRom ? currentRom.name : 'No ROM';
  document.title = currentRom ? `PokittoEmu — ${currentRom.name}` : 'PokittoEmu';
}

// --- Persistence ------------------------------------------------------------

function reportStorageError(err) {
  console.warn('Browser storage unavailable:', err);
  if (!storageWarningShown) {
    storageWarningShown = true;
    setSaveStatus('Browser storage is unavailable — use the Download buttons to keep saves.');
    showToast('Browser storage is unavailable; saves will not persist automatically.', 'warn', 5000);
  }
}

function bytesEqual(a, b) {
  if (!a || !b || a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; ++i) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}

async function flushSaves() {
  if (!currentRom || !emulator) {
    return false;
  }
  if (saveInFlight) {
    try {
      await saveInFlight;
    } catch {
      // The original save already reported its error.
    }
  }
  if (!currentRom) {
    return false;
  }

  const rom = currentRom;
  const jobs = [];

  // Clear dirty flags only after the save succeeds, and only if the data has
  // not changed again while the asynchronous IndexedDB write was pending.
  if (emulator.isEepromDirty()) {
    const eepromSnapshot = emulator.getEepromBytes();
    jobs.push(
      store.saveEeprom(rom.id, eepromSnapshot).then(
        () => {
          if (currentRom === rom && bytesEqual(emulator.getEepromBytes(), eepromSnapshot)) {
            emulator.clearEepromDirty();
          }
        },
        (err) => {
          reportStorageError(err);
          throw err;
        }
      )
    );
  }

  if (emulator.isSdDirty()) {
    const sdSnapshot = emulator.getSdImageBytes();
    if (sdSnapshot && sdSnapshot.length) {
      jobs.push(
        store.saveSdImage(rom.id, sdSnapshot).then(
          () => {
            const current = emulator.getSdImageBytes();
            if (currentRom === rom && bytesEqual(current, sdSnapshot)) {
              emulator.clearSdDirty();
            }
          },
          (err) => {
            reportStorageError(err);
            throw err;
          }
        )
      );
    }
  }

  if (jobs.length === 0) {
    return false;
  }

  const job = Promise.allSettled(jobs).then((results) => {
    const failed = results.some((result) => result.status === 'rejected');
    if (!failed) {
      const stamp = new Date().toLocaleTimeString();
      setSaveStatus(`Saved to this browser at ${stamp}.`);
    }
    return !failed;
  });
  const tracked = job.finally(() => {
    if (saveInFlight === tracked) {
      saveInFlight = null;
    }
  });
  saveInFlight = tracked;
  return tracked;
}

// --- ROM / archive loading --------------------------------------------------

function countPathDepth(path) {
  let depth = 0;
  for (let i = 0; i < path.length; ++i) {
    if (path[i] === '/') {
      depth++;
    }
  }
  return depth;
}

async function resolveArchive(bytes, archiveName) {
  let rawEntries;
  try {
    rawEntries = await readZip(bytes);
  } catch (err) {
    throw new Error(`Could not read archive "${archiveName}": ${err.message}`);
  }

  const entries = [];
  for (const entry of rawEntries) {
    const path = normalizeArchivePath(entry.path);
    if (!path || isJunkArchivePath(path)) {
      continue;
    }
    entries.push({
      path,
      isDirectory: entry.isDirectory,
      data: entry.isDirectory ? new Uint8Array(0) : entry.data,
    });
  }

  const candidates = entries
    .filter(
      (entry) =>
        !entry.isDirectory &&
        /\.(bin|pop)$/i.test(entry.path) &&
        isValidPokittoBin(entry.data)
    )
    .sort(
      (a, b) =>
        countPathDepth(a.path) - countPathDepth(b.path) ||
        a.path.length - b.path.length
    );

  if (candidates.length === 0) {
    throw new Error(`No valid Pokitto .bin ROM was found inside "${archiveName}".`);
  }

  const romEntry = candidates[0];
  return {
    romBytes: romEntry.data,
    romName: romEntry.path.split('/').pop(),
    archiveEntries: entries,
  };
}

async function resolveRomInput(bytes, name) {
  if (!bytes || bytes.length === 0) {
    throw new Error('The selected file is empty.');
  }
  const lowerName = String(name || '').toLowerCase();
  const ext = lowerName.includes('.') ? lowerName.slice(lowerName.lastIndexOf('.')) : '';

  if (looksLikeZip(bytes) || ext === '.zip') {
    return resolveArchive(bytes, name);
  }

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
    `"${name}" is not a valid Pokitto .bin ROM. ` +
      'Choose a .bin, .pop, or .zip file exported for Pokitto.'
  );
}

// Replace the running emulator with a fresh WASM instance, keeping the
// frontend managers (renderer, audio, input) pointed at the new one.
async function replaceMachine() {
  if (!emulator || !emulator.isRomLoaded()) {
    return; // nothing has run yet
  }

  const fresh = await createEmulator({
    onPrint: (text) => console.log('[pokitto]', text),
    onPrintErr: (text) => console.warn('[pokitto]', text),
  });

  const old = emulator;
  emulator = fresh;
  old.dispose();

  if (renderer) {
    renderer.emulator = emulator;
  }
  if (audio) {
    audio.setEmulator(emulator);
  }
  if (input) {
    input.emulator = emulator;
    if (typeof input.resetForNewMachine === 'function') {
      input.resetForNewMachine();
    } else {
      // Older cached input.js without the reset helper.
      input.releaseAll();
    }
  }
  if (debugPanel) {
    debugPanel.onMachineSwap();
  }
}

async function loadRom(bytes, name) {
  const resolved = await resolveRomInput(bytes, name);
  const { romBytes, romName, archiveEntries } = resolved;

  // Persist the current game before replacing it.
  await flushSaves();

  const hash = await hashBytes(romBytes);
  const id = makeRomId(hash, romName);

  let saved = { eeprom: null, sdImage: null };
  try {
    saved = await store.loadRomSave(id);
  } catch (err) {
    reportStorageError(err);
  }

  // Swap in a brand-new machine instance: nothing from the previous game
  // (peripherals, timers, audio, heap) can leak into the new one.
  await replaceMachine();

  if (!emulator.loadRom(romBytes)) {
    throw new Error(`"${romName}" could not be loaded as a Pokitto ROM.`);
  }
  // The core fully resets the machine on ROM load; reset the frontend state
  // around it too so the new game always starts running with clean audio.
  emulator.setPaused(false);
  audio.reset();

  // Restore (or clear) per-ROM EEPROM.
  const eepromSize = emulator.getEepromSize();
  const eeprom = new Uint8Array(eepromSize);
  if (saved.eeprom && saved.eeprom.length) {
    eeprom.set(saved.eeprom.subarray(0, Math.min(saved.eeprom.length, eepromSize)));
  }
  emulator.writeEeprom(eeprom);
  emulator.clearEepromDirty();

  // Restore SD image from IndexedDB, otherwise build one from archive files,
  // otherwise start with the same blank 1024-byte SD image as the core.
  let restoredSd = false;
  if (saved.sdImage && saved.sdImage.length) {
    restoredSd = emulator.loadSdImage(saved.sdImage);
    if (!restoredSd) {
      console.warn('Stored SD image could not be loaded; falling back to archive contents.');
    }
  }
  let builtSd = false;
  if (!restoredSd) {
    if (archiveEntries && archiveEntries.length) {
      try {
        builtSd = emulator.buildSdImage(archiveEntries);
      } catch (err) {
        console.warn('Could not build an SD card image from archive:', err);
      }
    }
    if (!builtSd) {
      emulator.loadSdImage(new Uint8Array(1024));
    }
  }
  emulator.clearSdDirty();

  currentRom = {
    id,
    name: romName,
    hash,
    archiveName: archiveEntries ? name : null,
  };
  input.releaseAll();
  renderer.render();
  renderer.fit();
  emulator.clearFrameDirty();

  updateRomNameUi();
  updatePauseUi();
  updateSavesUi();
  updateControlsEnabled();
  setOverlay('');

  if (saved.eeprom || saved.sdImage) {
    setSaveStatus('Restored saved data from this browser.');
  } else {
    setSaveStatus('No saved data yet; it will be stored in this browser automatically.');
  }

  if (archiveEntries && !restoredSd && !builtSd) {
    showToast(`Loaded ${romName}, but its SD card files could not be unpacked.`, 'warn', 5000);
  } else {
    showToast(`Loaded ${romName}`, 'info', 2200);
  }
}

function reportLoadError(err) {
  console.error(err);
  const message = err && err.message ? err.message : String(err);
  showToast(message, 'error', 7000);
  if (!emulator || !emulator.isRomLoaded()) {
    setOverlay(
      'Could not load ROM',
      `${message} Drop a .bin, .pop, or .zip file here, or use Load ROM.`
    );
  }
}

async function runLoad(task) {
  if (loading) {
    showToast('A ROM is already loading; please wait.', 'info', 2000);
    return;
  }
  loading = true;
  updateControlsEnabled();
  try {
    await task();
  } catch (err) {
    reportLoadError(err);
  } finally {
    loading = false;
    lastFrameTime = performance.now();
    updateControlsEnabled();
    updateSavesUi();
  }
}

async function loadFromFile(file) {
  if (!file) {
    return;
  }
  await runLoad(async () => {
    setOverlay('Loading ROM…', file.name);
    let buffer;
    try {
      buffer = await file.arrayBuffer();
    } catch (err) {
      throw new Error(`Could not read "${file.name}": ${err.message}`);
    }
    await loadRom(new Uint8Array(buffer), file.name);
  });
}

async function loadFromUrl(url) {
  const response = await (async () => {
    try {
      return await fetch(url, { cache: 'no-store' });
    } catch (err) {
      throw new Error(
        `Could not fetch "${url}". Check your connection, or the server may block cross-origin requests (CORS). ` +
          'Download the ROM and drop it here instead.'
      );
    }
  })();

  if (!response.ok) {
    throw new Error(
      `Could not fetch "${url}" (HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ''}).`
    );
  }

  const buffer = await response.arrayBuffer();
  let name = 'rom.bin';
  try {
    const parsed = new URL(response.url || url, location.href);
    const last = parsed.pathname.split('/').filter(Boolean).pop();
    if (last) {
      name = decodeURIComponent(last);
    }
  } catch {
    // Keep the fallback name.
  }

  await runLoad(async () => {
    setOverlay('Loading ROM…', url);
    await loadRom(new Uint8Array(buffer), name);
  });
}

// --- Manual save import/export ---------------------------------------------

async function importEeprom(file) {
  if (!currentRom) {
    showToast('Load a ROM before importing an EEPROM image.', 'warn');
    return;
  }
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const expected = emulator.getEepromSize();
    if (bytes.length === 0) {
      throw new Error('The EEPROM file is empty.');
    }
    if (bytes.length > expected) {
      throw new Error(`EEPROM image is ${bytes.length} bytes; expected at most ${expected} bytes.`);
    }
    const padded = new Uint8Array(expected);
    padded.set(bytes);
    emulator.writeEeprom(padded);
    await flushSaves();
    await store.saveEeprom(currentRom.id, padded).catch(reportStorageError);
    emulator.clearEepromDirty();
    setSaveStatus(`Imported EEPROM (${formatBytes(bytes.length)}) and saved it to this browser.`);
    showToast('EEPROM image imported.', 'info');
  } catch (err) {
    console.error(err);
    showToast(err.message || String(err), 'error', 5000);
  }
}

async function importSdImage(file) {
  if (!currentRom) {
    showToast('Load a ROM before importing an SD card image.', 'warn');
    return;
  }
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (bytes.length === 0) {
      throw new Error('The SD image file is empty.');
    }
    if (!emulator.loadSdImage(bytes)) {
      throw new Error('The SD image could not be loaded (out of memory or invalid data).');
    }
    await store.saveSdImage(currentRom.id, bytes).catch(reportStorageError);
    emulator.clearSdDirty();
    updateSavesUi();
    updateControlsEnabled();
    setSaveStatus(`Imported SD image (${formatBytes(bytes.length)}) and saved it to this browser.`);
    showToast('SD card image imported.', 'info');
  } catch (err) {
    console.error(err);
    showToast(err.message || String(err), 'error', 5000);
  }
}

// --- SD card contents from ZIP archives or folders -------------------------

function collectSdEntries(rawEntries) {
  const entries = [];
  for (const entry of rawEntries) {
    const path = normalizeArchivePath(entry.path);
    if (!path || isJunkArchivePath(path)) {
      continue;
    }
    entries.push({
      path,
      isDirectory: !!entry.isDirectory,
      data: entry.isDirectory ? new Uint8Array(0) : entry.data,
    });
  }
  return entries;
}

async function importSdEntries(entries, sourceName) {
  if (!currentRom) {
    showToast('Load a ROM before loading SD card contents.', 'warn');
    return;
  }
  if (!entries.length) {
    showToast(`No usable files found in ${sourceName}.`, 'warn');
    return;
  }
  try {
    if (!emulator.buildSdImage(entries)) {
      throw new Error('The SD image could not be built (it may be too large or contain invalid paths).');
    }
    const bytes = emulator.getSdImageBytes();
    if (!bytes || !bytes.length) {
      throw new Error('The SD image is empty.');
    }
    await store.saveSdImage(currentRom.id, bytes).catch(reportStorageError);
    emulator.clearSdDirty();
    updateSavesUi();
    updateControlsEnabled();
    setSaveStatus(`Loaded SD contents from ${sourceName} (${formatBytes(bytes.length)}).`);
    showToast('SD card contents loaded (press Reset if the game is already running).', 'info', 4000);
  } catch (err) {
    console.error(err);
    showToast(err.message || String(err), 'error', 5000);
  }
}

async function importSdFromZip(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const raw = await readZip(bytes);
  await importSdEntries(collectSdEntries(raw), file.name);
}

async function importSdFromFolder(fileList) {
  const files = Array.from(fileList || []);
  const raw = [];
  for (const file of files) {
    const relative = file.webkitRelativePath || file.name;
    // Drop the selected top-level folder: its contents become the SD root.
    const withoutRoot = relative.split('/').slice(1).join('/');
    if (!withoutRoot) {
      continue;
    }
    raw.push({ path: withoutRoot, isDirectory: false, data: new Uint8Array(await file.arrayBuffer()) });
  }
  await importSdEntries(collectSdEntries(raw), 'the selected folder');
}

// --- UI wiring --------------------------------------------------------------

function wireUi() {
  dom.debugBtn.addEventListener('click', () => {
    debugPanel?.toggle();
    dom.debugBtn.blur();
  });

  dom.loadBtn.addEventListener('click', () => {
    dom.fileInput.click();
    dom.loadBtn.blur();
  });

  dom.fileInput.addEventListener('change', async () => {
    const file = dom.fileInput.files && dom.fileInput.files[0];
    dom.fileInput.value = '';
    if (file) {
      await loadFromFile(file);
    }
  });

  dom.resetBtn.addEventListener('click', () => {
    if (!emulator || !currentRom || loading) {
      return;
    }
    emulator.reset();
    audio.reset();
    input.releaseAll();
    renderer.render();
    renderer.fit();
    emulator.clearFrameDirty();
    updatePauseUi();
    showToast('Machine reset.', 'info', 1800);
    dom.resetBtn.blur();
  });

  dom.pauseBtn.addEventListener('click', () => {
    if (!emulator || !currentRom || loading) {
      return;
    }
    const next = !emulator.isPaused();
    emulator.setPaused(next);
    if (next) {
      audio.clear();
    }
    lastFrameTime = performance.now();
    updatePauseUi();
    dom.pauseBtn.blur();
  });

  dom.muteBtn.addEventListener('click', async () => {
    if (!audio) {
      return;
    }
    if (!audio.available || !audio.unlocked) {
      await audio.unlock();
      audio.setMuted(false);
    } else {
      audio.setMuted(!audio.muted);
    }
    dom.muteBtn.blur();
  });

  dom.volume.addEventListener('input', () => {
    if (audio) {
      audio.setVolume(Number(dom.volume.value));
    }
  });
  dom.volume.addEventListener('pointerup', () => dom.volume.blur());

  dom.scale2xBtn.addEventListener('click', () => {
    if (renderer) {
      renderer.setScale2x(!renderer.scale2x);
      updateScaleUi();
    }
    dom.scale2xBtn.blur();
  });

  dom.scaleModeBtn.addEventListener('click', () => {
    if (renderer) {
      renderer.setScaleMode(renderer.scaleMode === 'integer' ? 'fit' : 'integer');
      updateScaleUi();
    }
    dom.scaleModeBtn.blur();
  });

  dom.screenshotBtn.addEventListener('click', async () => {
    if (!renderer || !currentRom || loading) {
      return;
    }
    try {
      const blob = await renderer.screenshot();
      downloadBlob(blob, `${baseName(currentRom.name)}-screenshot.png`);
      showToast('Screenshot downloaded.', 'info', 2000);
    } catch (err) {
      console.error(err);
      showToast(err.message || String(err), 'error', 4000);
    }
    dom.screenshotBtn.blur();
  });

  dom.fullscreenBtn.addEventListener('click', async () => {
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen();
      } else if (dom.app.requestFullscreen) {
        await dom.app.requestFullscreen();
      } else {
        showToast('Fullscreen is not supported by this browser.', 'warn');
      }
    } catch (err) {
      showToast(`Fullscreen failed: ${err.message || err}`, 'warn', 3500);
    }
    dom.fullscreenBtn.blur();
  });

  document.addEventListener('fullscreenchange', () => {
    dom.fullscreenBtn.textContent = document.fullscreenElement ? 'Exit Fullscreen' : 'Fullscreen';
    if (renderer) {
      renderer.fit();
    }
  });

  dom.savesBtn.addEventListener('click', () => {
    const open = dom.savesPanel.hidden;
    dom.savesPanel.hidden = !open;
    dom.savesBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
  });

  dom.downloadEepromBtn.addEventListener('click', () => {
    if (!emulator || !currentRom) {
      return;
    }
    const bytes = emulator.getEepromBytes();
    downloadBlob(new Blob([bytes], { type: 'application/octet-stream' }), `${baseName(currentRom.name)}.eeprom`);
    showToast('EEPROM image downloaded.', 'info', 2000);
  });

  dom.uploadEepromBtn.addEventListener('click', () => {
    dom.eepromInput.click();
  });
  dom.eepromInput.addEventListener('change', async () => {
    const file = dom.eepromInput.files && dom.eepromInput.files[0];
    dom.eepromInput.value = '';
    if (file) {
      await importEeprom(file);
    }
  });

  dom.downloadSdBtn.addEventListener('click', () => {
    if (!emulator || !currentRom) {
      return;
    }
    const bytes = emulator.getSdImageBytes();
    if (!bytes) {
      showToast('There is no SD image to download.', 'warn');
      return;
    }
    downloadBlob(new Blob([bytes], { type: 'application/octet-stream' }), `${baseName(currentRom.name)}.img`);
    showToast('SD image downloaded.', 'info', 2000);
  });

  dom.uploadSdBtn.addEventListener('click', () => {
    dom.sdInput.click();
  });
  dom.sdInput.addEventListener('change', async () => {
    const file = dom.sdInput.files && dom.sdInput.files[0];
    dom.sdInput.value = '';
    if (file) {
      await importSdImage(file);
    }
  });

  dom.uploadSdZipBtn.addEventListener('click', () => {
    dom.sdZipInput.click();
  });
  dom.sdZipInput.addEventListener('change', async () => {
    const file = dom.sdZipInput.files && dom.sdZipInput.files[0];
    dom.sdZipInput.value = '';
    if (!file) {
      return;
    }
    try {
      await importSdFromZip(file);
    } catch (err) {
      console.error(err);
      showToast(err.message || String(err), 'error', 5000);
    }
  });

  dom.uploadSdFolderBtn.addEventListener('click', () => {
    dom.sdFolderInput.click();
  });
  dom.sdFolderInput.addEventListener('change', async () => {
    const files = dom.sdFolderInput.files;
    dom.sdFolderInput.value = '';
    if (!files || !files.length) {
      return;
    }
    try {
      await importSdFromFolder(files);
    } catch (err) {
      console.error(err);
      showToast(err.message || String(err), 'error', 5000);
    }
  });

  dom.deleteSavesBtn.addEventListener('click', async () => {
    if (!currentRom || !emulator) {
      return;
    }
    if (!window.confirm(`Delete the stored EEPROM and SD image for "${currentRom.name}"?`)) {
      return;
    }
    try {
      await store.deleteRomSave(currentRom.id);
    } catch (err) {
      reportStorageError(err);
    }
    const eepromSize = emulator.getEepromSize();
    emulator.writeEeprom(new Uint8Array(eepromSize));
    emulator.loadSdImage(new Uint8Array(1024));
    emulator.clearEepromDirty();
    emulator.clearSdDirty();
    emulator.reset();
    audio.reset();
    renderer.render();
    emulator.clearFrameDirty();
    updatePauseUi();
    updateSavesUi();
    setSaveStatus('Stored saves deleted.');
    showToast('Stored saves deleted.', 'info', 2000);
  });

  // Drag and drop
  const hasFiles = (event) => event.dataTransfer && Array.from(event.dataTransfer.types || []).includes('Files');
  window.addEventListener('dragenter', (event) => {
    if (!hasFiles(event)) {
      return;
    }
    event.preventDefault();
    dragDepth++;
    if (dom.dropOverlay) {
      dom.dropOverlay.hidden = false;
    }
  });
  window.addEventListener('dragover', (event) => {
    if (!hasFiles(event)) {
      return;
    }
    event.preventDefault();
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = 'copy';
    }
  });
  window.addEventListener('dragleave', (event) => {
    if (!hasFiles(event)) {
      return;
    }
    event.preventDefault();
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0 && dom.dropOverlay) {
      dom.dropOverlay.hidden = true;
    }
  });
  window.addEventListener('drop', async (event) => {
    if (!hasFiles(event)) {
      return;
    }
    event.preventDefault();
    dragDepth = 0;
    if (dom.dropOverlay) {
      dom.dropOverlay.hidden = true;
    }
    const files = Array.from(event.dataTransfer.files || []);
    if (!files.length) {
      return;
    }
    const romFile = files.find((file) => /\.(bin|pop|zip)$/i.test(file.name));
    if (!romFile) {
      const saveFile = files.find((file) => /\.(eeprom|img)$/i.test(file.name));
      if (saveFile && /\.eeprom$/i.test(saveFile.name)) {
        await importEeprom(saveFile);
      } else if (saveFile && /\.img$/i.test(saveFile.name)) {
        await importSdImage(saveFile);
      } else {
        showToast('Drop a .bin, .pop, or .zip ROM file.', 'warn');
      }
      return;
    }
    if (files.length > 1) {
      showToast(`Multiple files dropped; loading ${romFile.name}.`, 'info', 2200);
    }
    await loadFromFile(romFile);
  });

  // Persist before leaving / hiding the page.
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      flushSaves().catch(() => {});
    } else {
      // No frames were generated while hidden; drop stale queued audio so
      // playback resumes in sync instead of seconds late.
      if (audio) {
        audio.clear();
      }
      lastFrameTime = performance.now();
    }
  });
  window.addEventListener('pagehide', () => {
    flushSaves().catch(() => {});
  });
  window.addEventListener('beforeunload', () => {
    flushSaves().catch(() => {});
  });
}

// --- Main loop --------------------------------------------------------------

function frame(now) {
  requestAnimationFrame(frame);

  const delta = Math.max(0, now - lastFrameTime);
  lastFrameTime = now;

  if (!emulator) {
    return;
  }

  input.update();

  if (!loading && !manualStepping && emulator.isRomLoaded() && !emulator.isPaused()) {
    const dt = Math.min(delta, 100);
    emulator.stepFrame(dt);
    if (audio) {
      audio.tick(dt);
    }
  }

  if (renderer && !loading) {
    renderer.renderIfDirty();
  }
  if (debugPanel) {
    debugPanel.tick(now);
  }

  if (now - lastDirtyUiTime > 200) {
    lastDirtyUiTime = now;
    if (dom.savesBtn && emulator) {
      const dirty =
        emulator.isRomLoaded() && (emulator.isEepromDirty() || emulator.isSdDirty());
      dom.savesBtn.classList.toggle('unsaved', dirty);
    }
  }
}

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

  debugPanel = new DebugPanel({
    getEmulator: () => emulator,
    onEepromEdited: () => {
      flushSaves().catch(() => {});
    },
  });

  store = new SaveStore();
  renderer = new Renderer(dom.canvas, emulator, {
    container: dom.screenContainer,
  });
  input = new InputManager(emulator, { touchRoot: dom.touchControls });
  input.attach();

  audio = new AudioEngine(emulator, { onStateChange: updateAudioUi });
  // Create the AudioContext lazily inside the first user gesture: browsers
  // then give it a low-latency output buffer. Until then, tick() keeps
  // draining the core ring so no stale audio can pile up.
  audio.setGestureListeners(true);
  updateAudioUi(audio.getState());

  updatePauseUi();
  updateScaleUi();
  updateRomNameUi();
  updateSavesUi();
  updateControlsEnabled();
  renderer.fit();

  requestAnimationFrame(frame);

  // Deterministic driving for debugging/automation (?debug):
  //   pokittoDebug.step(n) runs n frames with the real-time loop paused.
  const params = new URLSearchParams(location.search);
  if (params.has('debug')) {
    window.pokittoDebug = {
      // Always point at the live instance, even after replaceMachine().
      get emulator() {
        return emulator;
      },
      serial() {
        return emulator ? emulator.serialRead(65536) : new Uint8Array(0);
      },
      eeprom() {
        return emulator ? emulator.getEepromBytes() : new Uint8Array(0);
      },
      sdList(path = '') {
        return emulator ? emulator.sdList(path, 256) : [];
      },
      step(frames = 1, dt = 1000 / 60) {
        manualStepping = true;
        for (let i = 0; i < frames; ++i) {
          emulator.stepFrame(dt);
          if (audio) audio.tick(dt);
        }
        if (renderer) renderer.render();
        return emulator.isRomLoaded();
      },
      setButton(name, pressed) {
        emulator.setButton(BUTTON[name], pressed);
      },
      resume() {
        manualStepping = false;
      },
    };
  }

  // Auto-save periodically while the page is active.
  setInterval(() => {
    if (!loading && currentRom) {
      flushSaves().catch(() => {});
    }
  }, 1000);

  const urlParam = params.get('url') || params.get('file');
  if (urlParam) {
    try {
      await loadFromUrl(urlParam);
    } catch (err) {
      reportLoadError(err);
    }
  } else {
    setOverlay(
      'Load a ROM to start',
      'Drop a .bin, .pop, or .zip file here, or use the Load ROM button.'
    );
  }
}

main().catch((err) => {
  console.error(err);
  reportLoadError(err);
});
