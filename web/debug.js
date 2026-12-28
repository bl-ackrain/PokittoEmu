// Web debugging panel: Serial viewer, editable EEPROM hex viewer,
// SD card browser and CPU/memory inspector.
// Zero-build native ES module; all data comes from the WASM C API via
// emulator.js (no direct heap writes except through emu_* helpers).

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));

const REGIONS = [
  { name: 'Flash (0x00000000)', size: 0x40000 },
  { name: 'SRAM (0x20000000)', size: 0x8000 },
  { name: 'SRAM1 (0x20008000)', size: 0x800 },
  { name: 'USB SRAM (0x2000A000)', size: 0x800 },
];

const MAX_SERIAL_BYTES = 65536;
const DECODER = new TextDecoder('utf-8');

function formatBytes(count) {
  if (count < 1024) return `${count} B`;
  if (count < 1024 * 1024) return `${(count / 1024).toFixed(1)} KiB`;
  return `${(count / (1024 * 1024)).toFixed(2)} MiB`;
}

function formatSdDate(date, time) {
  if (!date) return '';
  const year = 1980 + ((date >> 9) & 0x7f);
  const month = (date >> 5) & 0x0f;
  const day = date & 0x1f;
  const hour = (time >> 11) & 0x1f;
  const minute = (time >> 5) & 0x3f;
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')} ` +
    `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

function hex2(value) {
  return (value & 0xff).toString(16).toUpperCase().padStart(2, '0');
}

function hex4(value) {
  return (value & 0xffff).toString(16).toUpperCase().padStart(4, '0');
}

function hex8(value) {
  return (value >>> 0).toString(16).toUpperCase().padStart(8, '0');
}

function printable(byte) {
  return byte >= 0x20 && byte < 0x7f ? String.fromCharCode(byte) : '.';
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export class DebugPanel {
  constructor({ getEmulator, onEepromEdited }) {
    this.getEmulator = getEmulator;
    this.onEepromEdited = onEepromEdited;
    this.panel = $('#debug-panel');
    this.toggleBtn = $('#debug-btn');

    this.activeTab = 'serial';
    this.open = false;
    this.serialBytes = new Uint8Array(0);
    this.serialDropped = 0;
    this.serialDirty = false;
    this.serialFormat = 'text';
    this.eepromHighlight = -1;
    this.editOffset = -1;
    this.sdPath = '';
    this.memRegion = 1;
    this.memOffset = 0;
    this.lastRefresh = 0;
    this.lastSerialRender = 0;

    if (!this.panel || !this.toggleBtn) return;

    this.dom = {
      tabs: $$('.debug-tab', this.panel),
      views: $$('.debug-view', this.panel),
      close: $('#debug-close', this.panel),
      serialOutput: $('#debug-serial-output', this.panel),
      serialStats: $('#debug-serial-stats', this.panel),
      serialClear: $('#debug-serial-clear', this.panel),
      serialCopy: $('#debug-serial-copy', this.panel),
      serialDownload: $('#debug-serial-download', this.panel),
      serialFormats: $$('input[name="debug-serial-format"]', this.panel),
      serialWrap: $('#debug-serial-wrap', this.panel),
      serialScroll: $('#debug-serial-scroll', this.panel),
      eepromStats: $('#debug-eeprom-stats', this.panel),
      eepromGrid: $('#debug-eeprom-grid', this.panel),
      eepromRefresh: $('#debug-eeprom-refresh', this.panel),
      eepromJump: $('#debug-eeprom-jump', this.panel),
      eepromFind: $('#debug-eeprom-find', this.panel),
      eepromLoad: $('#debug-eeprom-load', this.panel),
      eepromSave: $('#debug-eeprom-save', this.panel),
      eepromEditor: $('#debug-eeprom-editor', this.panel),
      eepromEditorLabel: $('#debug-eeprom-editor-label', this.panel),
      eepromEditorValue: $('#debug-eeprom-editor-value', this.panel),
      eepromEditorApply: $('#debug-eeprom-editor-apply', this.panel),
      eepromEditorCancel: $('#debug-eeprom-editor-cancel', this.panel),
      sdPath: $('#debug-sd-path', this.panel),
      sdList: $('#debug-sd-list', this.panel),
      sdUp: $('#debug-sd-up', this.panel),
      sdRefresh: $('#debug-sd-refresh', this.panel),
      sdSaveImage: $('#debug-sd-save-image', this.panel),
      cpuState: $('#debug-cpu-state', this.panel),
      memRegion: $('#debug-mem-region', this.panel),
      memOffset: $('#debug-mem-offset', this.panel),
      memDump: $('#debug-mem-dump', this.panel),
    };

    this.wire();
  }

  setEnabled(enabled) {
    if (this.toggleBtn) this.toggleBtn.disabled = !enabled;
    if (!enabled) this.setOpen(false);
  }

  setOpen(open) {
    if (!this.panel) return;
    this.open = open;
    this.panel.hidden = !open;
    if (this.toggleBtn) {
      this.toggleBtn.setAttribute('aria-expanded', String(open));
      this.toggleBtn.classList.toggle('active', open);
    }
    if (open) {
      this.lastRefresh = 0;
      this.refreshActiveTab();
    }
  }

  toggle() {
    this.setOpen(!this.open);
  }

  // Clear views when a fresh emulator instance replaces the machine.
  onMachineSwap() {
    this.serialBytes = new Uint8Array(0);
    this.serialDropped = 0;
    this.serialDirty = true;
    this.sdPath = '';
    this.editOffset = -1;
    if (this.dom?.eepromEditor) this.dom.eepromEditor.hidden = true;
    if (this.open) {
      this.renderSerial(true);
      this.refreshActiveTab();
    }
  }

  switchTab(name) {
    this.activeTab = name;
    for (const tab of this.dom.tabs) {
      const active = tab.dataset.tab === name;
      tab.classList.toggle('active', active);
      tab.setAttribute('aria-selected', String(active));
    }
    for (const view of this.dom.views) {
      view.hidden = view.dataset.tab !== name;
    }
    this.refreshActiveTab();
  }

  wire() {
    // The host page owns #debug-btn and calls toggle().
    this.dom.close?.addEventListener('click', () => this.setOpen(false));

    for (const tab of this.dom.tabs) {
      tab.addEventListener('click', () => this.switchTab(tab.dataset.tab));
    }

    for (const radio of this.dom.serialFormats) {
      radio.addEventListener('change', () => {
        if (radio.checked) {
          this.serialFormat = radio.value;
          this.renderSerial(true);
        }
      });
    }
    this.dom.serialClear?.addEventListener('click', () => {
      this.serialBytes = new Uint8Array(0);
      this.serialDropped = 0;
      this.getEmulator()?.serialClear();
      this.renderSerial(true);
    });
    this.dom.serialCopy?.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(this.formatSerial());
      } catch {
        // Clipboard permission denied; ignore.
      }
    });
    this.dom.serialDownload?.addEventListener('click', () => {
      downloadBlob(new Blob([this.formatSerial()], { type: 'text/plain' }),
        'pokitto-serial.log');
    });

    this.dom.eepromRefresh?.addEventListener('click', () => this.renderEeprom());
    this.dom.eepromJump?.addEventListener('change', () => {
      const value = parseInt(this.dom.eepromJump.value, 16);
      if (!Number.isNaN(value)) {
        const row = Math.max(0, Math.min(255, Math.floor(value / 16)));
        this.dom.eepromGrid.scrollTop = row * this.dom.eepromGrid.querySelector('.dbg-row')?.offsetHeight
          || row * 20;
        this.eepromHighlight = Math.max(0, Math.min(4095, value));
        this.renderEeprom();
      }
    });
    this.dom.eepromFind?.addEventListener('change', () => {
      const value = parseInt(this.dom.eepromFind.value, 16);
      this.eepromHighlight = Number.isNaN(value) ? -1 : (value & 0xff);
      this.renderEeprom();
    });
    this.dom.eepromLoad?.addEventListener('click', () => $('#eeprom-input')?.click());
    this.dom.eepromSave?.addEventListener('click', () => $('#download-eeprom')?.click());

    // Event delegation for clicking an EEPROM byte.
    this.dom.eepromGrid?.addEventListener('click', (event) => {
      const cell = event.target.closest('.dbg-byte');
      if (!cell) return;
      const offset = Number(cell.dataset.offset);
      if (!Number.isInteger(offset)) return;
      this.editOffset = offset;
      if (this.dom.eepromEditorLabel) {
        this.dom.eepromEditorLabel.textContent = `Byte at 0x${hex4(offset)}`;
      }
      if (this.dom.eepromEditorValue) {
        this.dom.eepromEditorValue.value = String(Number(cell.dataset.value));
      }
      if (this.dom.eepromEditor) this.dom.eepromEditor.hidden = false;
    });
    this.dom.eepromEditorApply?.addEventListener('click', () => {
      const value = parseInt(this.dom.eepromEditorValue.value, 10);
      const emu = this.getEmulator();
      if (this.editOffset >= 0 && emu && !Number.isNaN(value)) {
        if (emu.eepromWriteByte(this.editOffset, value & 0xff)) {
          this.onEepromEdited?.();
          this.renderEeprom();
        }
      }
      if (this.dom.eepromEditor) this.dom.eepromEditor.hidden = true;
    });
    this.dom.eepromEditorCancel?.addEventListener('click', () => {
      if (this.dom.eepromEditor) this.dom.eepromEditor.hidden = true;
    });

    this.dom.sdUp?.addEventListener('click', () => {
      const slash = this.sdPath.lastIndexOf('/');
      this.navigateSd(slash < 0 ? '' : this.sdPath.slice(0, slash));
    });
    this.dom.sdRefresh?.addEventListener('click', () => this.navigateSd(this.sdPath));
    this.dom.sdSaveImage?.addEventListener('click', () => $('#download-sd')?.click());
    this.dom.sdList?.addEventListener('click', (event) => {
      const row = event.target.closest('[data-sd-name]');
      if (!row) return;
      const name = row.dataset.sdName;
      const full = this.sdPath ? `${this.sdPath}/${name}` : name;
      if (row.dataset.sdDir === '1') {
        this.navigateSd(full);
      } else {
        const data = this.getEmulator()?.sdReadFile(full, 32 * 1024 * 1024);
        if (data) {
          downloadBlob(new Blob([data]), name);
        }
      }
    });

    this.dom.memRegion?.addEventListener('change', () => {
      this.memRegion = Number(this.dom.memRegion.value);
      this.memOffset = 0;
      if (this.dom.memOffset) this.dom.memOffset.value = '00000000';
      this.renderCpu(true);
    });
    this.dom.memOffset?.addEventListener('change', () => {
      const parsed = parseInt(this.dom.memOffset.value, 16);
      if (!Number.isNaN(parsed)) {
        this.memOffset = Math.max(0, Math.min(REGIONS[this.memRegion].size - 1, parsed));
        this.dom.memOffset.value = hex8(this.memOffset);
        this.renderCpu(true);
      }
    });
  }

  // Called once per animation frame from main.js.
  tick(now = performance.now()) {
    if (!this.open) return;
    const emu = this.getEmulator();
    if (!emu) return;

    const bytes = emu.serialRead(65536);
    if (bytes.length) {
      if (this.serialBytes.length + bytes.length > MAX_SERIAL_BYTES) {
        const keep = Math.max(0, MAX_SERIAL_BYTES - bytes.length);
        this.serialBytes = this.serialBytes.slice(this.serialBytes.length - keep);
      }
      const merged = new Uint8Array(this.serialBytes.length + bytes.length);
      merged.set(this.serialBytes);
      merged.set(bytes, this.serialBytes.length);
      this.serialBytes = merged;
      this.serialDirty = true;
    }
    const dropped = emu.serialDropped();
    if (dropped !== this.serialDropped) {
      this.serialDropped = dropped;
      this.serialDirty = true;
    }

    if (this.activeTab === 'serial' && this.serialDirty && now - this.lastSerialRender >= 100) {
      this.renderSerial();
    } else if (this.activeTab !== 'serial' && now - this.lastRefresh >= 200) {
      this.lastRefresh = now;
      if (this.activeTab === 'eeprom') this.renderEeprom();
      else if (this.activeTab === 'cpu') this.renderCpu();
    }
  }

  refreshActiveTab() {
    if (!this.open) return;
    if (this.activeTab === 'serial') this.renderSerial(true);
    else if (this.activeTab === 'eeprom') this.renderEeprom();
    else if (this.activeTab === 'sd') this.navigateSd(this.sdPath);
    else if (this.activeTab === 'cpu') this.renderCpu(true);
  }

  formatSerial() {
    const bytes = this.serialBytes;
    if (this.serialFormat === 'hex') {
      let out = '';
      for (let i = 0; i < bytes.length; ++i) {
        out += hex2(bytes[i]) + ' ';
        if ((i + 1) % 16 === 0) out += '\n';
      }
      return out;
    }
    let out = '';
    for (const b of bytes) {
      if (b === 10) out += '\n';
      else if (b >= 0x20 && b < 0x7f) out += String.fromCharCode(b);
    }
    return out;
  }

  renderSerial(force = false) {
    if (!this.dom?.serialOutput) return;
    if (!force && !this.serialDirty) return;
    this.serialDirty = false;
    this.lastSerialRender = performance.now();

    const text = this.formatSerial();
    this.dom.serialOutput.textContent = text;
    if (this.dom.serialOutput.parentElement) {
      this.dom.serialOutput.parentElement.classList.toggle(
        'wrap', !!this.dom.serialWrap?.checked
      );
    }
    if (this.dom.serialStats) {
      this.dom.serialStats.textContent =
        `${this.serialBytes.length} B buffered, ${this.serialDropped} dropped`;
    }
    if (this.dom.serialScroll?.checked) {
      const scroll = this.dom.serialOutput.parentElement;
      if (scroll) scroll.scrollTop = scroll.scrollHeight;
    }
  }

  renderEeprom() {
    if (!this.dom?.eepromGrid) return;
    const emu = this.getEmulator();
    if (!emu) return;
    const bytes = emu.getEepromBytes();
    if (this.dom.eepromStats) {
      this.dom.eepromStats.textContent =
        `${bytes.length} bytes | ${emu.isEepromDirty() ? 'modified' : 'clean'}`;
    }

    const frag = document.createDocumentFragment();
    for (let base = 0; base < bytes.length; base += 16) {
      const row = document.createElement('div');
      row.className = 'dbg-row';
      const off = document.createElement('span');
      off.className = 'dbg-offset';
      off.textContent = `${hex4(base)}:`;
      row.appendChild(off);

      const hexPart = document.createElement('span');
      hexPart.className = 'dbg-hex';
      for (let col = 0; col < 16; ++col) {
        const offset = base + col;
        const value = bytes[offset] ?? 0;
        const cell = document.createElement('span');
        cell.className = 'dbg-byte';
        cell.dataset.offset = String(offset);
        cell.dataset.value = String(value);
        cell.textContent = hex2(value);
        if (this.eepromHighlight >= 0 && value === this.eepromHighlight) {
          cell.classList.add('match');
        }
        if (offset === this.editOffset) cell.classList.add('editing');
        hexPart.appendChild(cell);
      }
      row.appendChild(hexPart);

      const ascii = document.createElement('span');
      ascii.className = 'dbg-ascii';
      let text = '|';
      for (let col = 0; col < 16; ++col) text += printable(bytes[base + col] ?? 0);
      ascii.textContent = text + '|';
      row.appendChild(ascii);
      frag.appendChild(row);
    }
    this.dom.eepromGrid.replaceChildren(frag);
  }

  navigateSd(path) {
    this.sdPath = path;
    if (!this.dom?.sdList) return;
    const emu = this.getEmulator();
    if (!emu) return;

    const entries = emu.sdList(path, 256);
    if (this.dom.sdPath) this.dom.sdPath.textContent = `/${path}`;
    if (this.dom.sdUp) this.dom.sdUp.disabled = !path;

    const frag = document.createDocumentFragment();
    if (!entries.length) {
      const empty = document.createElement('div');
      empty.className = 'debug-empty';
      empty.textContent = path
        ? 'Directory is empty or unreadable.'
        : 'No SD card image loaded. Load a .zip/.pop archive with data files first.';
      frag.appendChild(empty);
    } else {
      const sorted = [...entries].sort((a, b) =>
        (b.isDir ? 1 : 0) - (a.isDir ? 1 : 0) || a.name.localeCompare(b.name)
      );
      for (const entry of sorted) {
        const row = document.createElement('div');
        row.className = 'debug-sd-row';
        row.dataset.sdName = entry.name;
        row.dataset.sdDir = entry.isDir ? '1' : '0';
        const name = document.createElement('span');
        name.className = 'debug-sd-name';
        name.textContent = entry.isDir ? `[DIR]  ${entry.name}` : `       ${entry.name}`;
        const size = document.createElement('span');
        size.textContent = entry.isDir ? '' : formatBytes(entry.size);
        const modified = document.createElement('span');
        modified.textContent = formatSdDate(entry.date, entry.time);
        row.append(name, size, modified);
        frag.appendChild(row);
      }
    }
    this.dom.sdList.replaceChildren(frag);
  }

  renderCpu(force = false) {
    if (!this.dom?.cpuState) return;
    const emu = this.getEmulator();
    if (!emu) return;
    const state = emu.debugSnapshot();
    if (this.dom.cpuState) {
      const lines = [
        `PC: 0x${hex8(state.pc)}   CPSR: 0x${hex8(state.cpsr)}`,
        `SP: 0x${hex8(state.sp)}   LR:  0x${hex8(state.lr)}`,
        `Ticks: ${state.ticks}`,
        '',
      ];
      for (let i = 0; i < state.reg.length; i += 4) {
        lines.push(
          [0, 1, 2, 3]
            .map((k) => `R${String(i + k).padEnd(2)}: ${hex8(state.reg[i + k] ?? 0)}`)
            .join('   ')
        );
      }
      this.dom.cpuState.textContent = lines.join('\n');
    }

    const region = REGIONS[this.memRegion] || REGIONS[0];
    const offset = Math.min(this.memOffset, region.size - 1);
    const bytes = emu.debugReadRegion(this.memRegion, offset, 256);
    const lines = [];
    for (let row = 0; row < bytes.length; row += 16) {
      let hex = '';
      let ascii = '|';
      for (let col = 0; col < 16 && row + col < bytes.length; ++col) {
        const b = bytes[row + col];
        hex += hex2(b) + ' ';
        ascii += printable(b);
      }
      lines.push(`${hex4(offset + row)}:  ${hex.padEnd(48, ' ')} ${ascii}|`);
    }
    if (this.dom.memDump) this.dom.memDump.textContent = lines.join('\n');
  }
}
