// Keyboard, Web Gamepad API, and touch controls for the browser frontend.

import { BUTTON } from './emulator.js';

const BUTTON_COUNT = 8;

const KEY_CODE_MAP = new Map([
  ['ArrowUp', BUTTON.UP],
  ['KeyI', BUTTON.UP],
  ['ArrowDown', BUTTON.DOWN],
  ['KeyK', BUTTON.DOWN],
  ['ArrowLeft', BUTTON.LEFT],
  ['KeyJ', BUTTON.LEFT],
  ['ArrowRight', BUTTON.RIGHT],
  ['KeyL', BUTTON.RIGHT],
  ['KeyA', BUTTON.A],
  ['KeyS', BUTTON.B],
  ['KeyB', BUTTON.B],
  ['KeyD', BUTTON.C],
  ['KeyC', BUTTON.C],
  ['KeyF', BUTTON.FLASH],
]);

const KEY_NAME_MAP = new Map([
  ['arrowup', BUTTON.UP],
  ['i', BUTTON.UP],
  ['arrowdown', BUTTON.DOWN],
  ['k', BUTTON.DOWN],
  ['arrowleft', BUTTON.LEFT],
  ['j', BUTTON.LEFT],
  ['arrowright', BUTTON.RIGHT],
  ['l', BUTTON.RIGHT],
  ['a', BUTTON.A],
  ['s', BUTTON.B],
  ['b', BUTTON.B],
  ['d', BUTTON.C],
  ['c', BUTTON.C],
  ['f', BUTTON.FLASH],
]);

const GAMEPAD_BUTTON_MAP = [
  [0, BUTTON.A],
  [1, BUTTON.B],
  [2, BUTTON.C],
  [3, BUTTON.FLASH],
  [12, BUTTON.UP],
  [13, BUTTON.DOWN],
  [14, BUTTON.LEFT],
  [15, BUTTON.RIGHT],
];

function isEditableTarget(target) {
  if (!target || target.nodeType !== 1) {
    return false;
  }
  if (target.isContentEditable) {
    return true;
  }
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}

function getKeyButton(event) {
  if (event.code && KEY_CODE_MAP.has(event.code)) {
    return KEY_CODE_MAP.get(event.code);
  }
  const key = typeof event.key === 'string' ? event.key.toLowerCase() : '';
  if (key && KEY_NAME_MAP.has(key)) {
    return KEY_NAME_MAP.get(key);
  }
  return undefined;
}

export class InputManager {
  constructor(emulator, { touchRoot = document } = {}) {
    this.emulator = emulator;
    this.touchRoot = touchRoot;
    this.pressedKeys = new Map();
    this.touchPointers = new Map();
    this.gamepadButtons = new Uint8Array(BUTTON_COUNT);
    this.gamepadConnected = false;
    this.appliedButtons = new Uint8Array(BUTTON_COUNT);
    this.appliedAxisX = null;
    this.appliedAxisY = null;
    this.touchElements = [];
    this.attached = false;

    this.boundKeyDown = (event) => this.onKeyDown(event);
    this.boundKeyUp = (event) => this.onKeyUp(event);
    this.boundRelease = () => this.releaseAll();
    this.boundPointerUp = (event) => this.releasePointer(event.pointerId);
    this.boundVisibility = () => {
      if (document.hidden) {
        this.releaseAll();
      }
    };
  }

  attach() {
    if (this.attached) {
      return;
    }
    this.attached = true;
    window.addEventListener('keydown', this.boundKeyDown);
    window.addEventListener('keyup', this.boundKeyUp);
    window.addEventListener('blur', this.boundRelease);
    window.addEventListener('pointerup', this.boundPointerUp);
    window.addEventListener('pointercancel', this.boundPointerUp);
    document.addEventListener('visibilitychange', this.boundVisibility);
    this.bindTouchControls();
    this.syncButtons();
    this.applyAxis(0, 0);
  }

  bindTouchControls(root = this.touchRoot) {
    this.touchRoot = root;
    this.touchElements = Array.from(root.querySelectorAll('[data-button]'));
    for (const element of this.touchElements) {
      const name = String(element.dataset.button || '').toUpperCase();
      const button = BUTTON[name];
      if (button === undefined) {
        continue;
      }
      element.addEventListener('pointerdown', (event) => {
        if (event.pointerType === 'mouse' && event.button !== 0 && event.button !== undefined) {
          return;
        }
        event.preventDefault();
        this.releasePointer(event.pointerId);
        this.touchPointers.set(event.pointerId, { button, element });
        element.classList.add('active');
        try {
          element.setPointerCapture(event.pointerId);
        } catch {
          // Pointer capture is best-effort; window pointerup still releases it.
        }
        this.syncButtons();
      });
      element.addEventListener('lostpointercapture', (event) => {
        this.releasePointer(event.pointerId);
      });
      element.addEventListener('contextmenu', (event) => event.preventDefault());
    }
  }

  releasePointer(pointerId) {
    const current = this.touchPointers.get(pointerId);
    if (!current) {
      return;
    }
    this.touchPointers.delete(pointerId);
    current.element.classList.remove('active');
    this.syncButtons();
  }

  onKeyDown(event) {
    if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) {
      return;
    }
    if (isEditableTarget(event.target)) {
      return;
    }
    const button = getKeyButton(event);
    if (button === undefined) {
      return;
    }
    event.preventDefault();
    if (event.repeat) {
      return;
    }
    this.pressedKeys.set(event.code || event.key, button);
    this.syncButtons();
  }

  onKeyUp(event) {
    if (event.ctrlKey || event.metaKey || event.altKey) {
      return;
    }
    const button = getKeyButton(event);
    if (button === undefined) {
      return;
    }
    const id = event.code || event.key;
    if (this.pressedKeys.delete(id)) {
      event.preventDefault();
      this.syncButtons();
    }
  }

  update() {
    if (typeof navigator === 'undefined' || typeof navigator.getGamepads !== 'function') {
      return;
    }
    let gamepads;
    try {
      gamepads = navigator.getGamepads();
    } catch {
      return;
    }

    const nextButtons = new Uint8Array(BUTTON_COUNT);
    let axisX = 0;
    let axisY = 0;
    let connected = false;

    for (const gamepad of gamepads) {
      if (!gamepad || !gamepad.connected) {
        continue;
      }
      connected = true;

      for (const [index, button] of GAMEPAD_BUTTON_MAP) {
        const state = gamepad.buttons && gamepad.buttons[index];
        if (state && (state.pressed || state.value > 0.5)) {
          nextButtons[button] = 1;
        }
      }

      const axes = gamepad.axes || [];
      const x = typeof axes[0] === 'number' ? axes[0] : 0;
      const y = typeof axes[1] === 'number' ? axes[1] : 0;
      const deadzone = 0.45;
      if (x < -deadzone) {
        nextButtons[BUTTON.LEFT] = 1;
      } else if (x > deadzone) {
        nextButtons[BUTTON.RIGHT] = 1;
      }
      if (y < -deadzone) {
        nextButtons[BUTTON.UP] = 1;
      } else if (y > deadzone) {
        nextButtons[BUTTON.DOWN] = 1;
      }

      if (axisX === 0 && Math.abs(x) > 0.08) {
        axisX = x;
      }
      if (axisY === 0 && Math.abs(y) > 0.08) {
        axisY = y;
      }
    }

    let buttonsChanged = connected !== this.gamepadConnected;
    if (!buttonsChanged) {
      for (let i = 0; i < BUTTON_COUNT; ++i) {
        if (nextButtons[i] !== this.gamepadButtons[i]) {
          buttonsChanged = true;
          break;
        }
      }
    }
    if (buttonsChanged) {
      this.gamepadButtons = nextButtons;
      this.gamepadConnected = connected;
      this.syncButtons();
    }

    const intX = Math.max(-32768, Math.min(32767, Math.round(axisX * 32767)));
    const intY = Math.max(-32768, Math.min(32767, Math.round(axisY * 32767)));
    this.applyAxis(intX, intY);
  }

  applyAxis(x, y) {
    if (this.appliedAxisX === x && this.appliedAxisY === y) {
      return;
    }
    this.appliedAxisX = x;
    this.appliedAxisY = y;
    this.emulator.setAxis(x, y);
  }

  syncButtons() {
    const next = new Uint8Array(BUTTON_COUNT);
    for (const button of this.pressedKeys.values()) {
      next[button] = 1;
    }
    for (let i = 0; i < BUTTON_COUNT; ++i) {
      if (this.gamepadButtons[i]) {
        next[i] = 1;
      }
    }
    for (const entry of this.touchPointers.values()) {
      next[entry.button] = 1;
    }

    for (let i = 0; i < BUTTON_COUNT; ++i) {
      if (next[i] !== this.appliedButtons[i]) {
        this.appliedButtons[i] = next[i];
        this.emulator.setButton(i, next[i] === 1);
      }
    }
  }

  releaseAll() {
    this.pressedKeys.clear();
    for (const pointerId of Array.from(this.touchPointers.keys())) {
      this.releasePointer(pointerId);
    }
    if (this.gamepadConnected || this.gamepadButtons.some((value) => value !== 0)) {
      this.gamepadConnected = false;
      this.gamepadButtons = new Uint8Array(BUTTON_COUNT);
    }
    this.syncButtons();
    this.applyAxis(0, 0);
  }

  // Forget all input state after the emulator instance was replaced.
  resetForNewMachine() {
    this.pressedKeys.clear();
    this.touchPointers.clear();
    this.gamepadButtons = new Uint8Array(BUTTON_COUNT);
    this.gamepadConnected = false;
    this.appliedButtons = new Uint8Array(BUTTON_COUNT);
    this.appliedAxisX = null;
    this.appliedAxisY = null;
    this.applyAxis(0, 0);
  }

  dispose() {
    if (this.attached) {
      this.attached = false;
      window.removeEventListener('keydown', this.boundKeyDown);
      window.removeEventListener('keyup', this.boundKeyUp);
      window.removeEventListener('blur', this.boundRelease);
      window.removeEventListener('pointerup', this.boundPointerUp);
      window.removeEventListener('pointercancel', this.boundPointerUp);
      document.removeEventListener('visibilitychange', this.boundVisibility);
    }
    this.touchElements = [];
    this.releaseAll();
  }
}
