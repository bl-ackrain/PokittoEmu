// Browser audio bridge: unlocks AudioContext on user gestures and streams mono
// 8-bit PCM from the WASM core into the AudioWorklet ring buffer.

export class AudioEngine {
  constructor(emulator, { onStateChange } = {}) {
    this.emulator = emulator;
    this.onStateChange = onStateChange || null;
    this.ctx = null;
    this.node = null;
    this.gainNode = null;
    this.available = false;
    this.unlocked = false;
    this.muted = false;
    this.volume = 0.8;
    this.sampleRate = emulator.audioSampleRate || 22050;
    this.sampleAccumulator = 0;
    this.error = null;
    this.stats = null;
    this.initPromise = null;
    this.gestureAttached = false;
    this.boundGesture = () => {
      this.unlock().catch(() => {});
    };
  }

  getState() {
    return {
      available: this.available,
      unlocked: this.unlocked,
      muted: this.muted,
      volume: this.volume,
      sampleRate: this.sampleRate,
      error: this.error,
      latency:
        this.ctx && this.ctx.state === 'running'
          ? (this.ctx.baseLatency || 0) + (this.ctx.outputLatency || 0)
          : null,
    };
  }

  notify() {
    if (this.onStateChange) {
      this.onStateChange(this.getState());
    }
  }

  async init() {
    if (this.initPromise) {
      return this.initPromise;
    }
    this.initPromise = this.setup().catch((err) => {
      this.available = false;
      this.error = err;
      this.notify();
      throw err;
    });
    return this.initPromise;
  }

  async setup() {
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextClass) {
      throw new Error('Web Audio is not supported by this browser.');
    }
    this.ctx = new AudioContextClass({ latencyHint: 'interactive' });
    this.gainNode = this.ctx.createGain();
    this.gainNode.gain.value = this.muted ? 0 : this.volume;
    this.gainNode.connect(this.ctx.destination);

    if (!this.ctx.audioWorklet) {
      throw new Error('AudioWorklet is not supported by this browser.');
    }

    const workletUrl = new URL('./audio-worklet.js', import.meta.url).href;
    await this.ctx.audioWorklet.addModule(workletUrl);

    this.node = new AudioWorkletNode(this.ctx, 'pokitto-audio', {
      numberOfInputs: 0,
      numberOfOutputs: 1,
      outputChannelCount: [2],
    });
    this.node.connect(this.gainNode);
    this.node.port.onmessage = (event) => {
      if (event.data && event.data.type === 'stats') {
        this.stats = event.data;
      }
    };

    this.sampleRate = this.ctx.sampleRate;
    this.available = true;
    this.unlocked = this.ctx.state === 'running';
    this.emulator.audioInit(this.sampleRate);
    this.ctx.onstatechange = () => {
      this.unlocked = this.available && this.ctx && this.ctx.state === 'running';
      this.notify();
    };
    this.notify();
  }

  setGestureListeners(attach) {
    if (attach === this.gestureAttached) {
      return;
    }
    const method = attach ? 'addEventListener' : 'removeEventListener';
    window[method]('pointerdown', this.boundGesture, { passive: true });
    window[method]('keydown', this.boundGesture);
    window[method]('touchstart', this.boundGesture, { passive: true });
    this.gestureAttached = attach;
  }

  async unlock() {
    if (!this.available) {
      if (this.error) {
        return false;
      }
      try {
        await this.init();
      } catch {
        return false;
      }
    }
    if (!this.ctx) {
      return false;
    }
    try {
      if (this.ctx.state !== 'running') {
        await this.ctx.resume();
      }
    } catch (err) {
      this.error = err;
      this.notify();
      return false;
    }
    this.unlocked = this.ctx.state === 'running';
    if (this.unlocked) {
      this.setGestureListeners(false);
      this.clear();
    }
    this.notify();
    return this.unlocked;
  }

  setMuted(muted) {
    this.muted = !!muted;
    if (this.gainNode && this.ctx) {
      const now = this.ctx.currentTime;
      this.gainNode.gain.cancelScheduledValues(now);
      this.gainNode.gain.setTargetAtTime(this.muted ? 0 : this.volume, now, 0.015);
    }
    this.notify();
  }

  toggleMuted() {
    this.setMuted(!this.muted);
  }

  setVolume(volume) {
    const next = Math.min(1, Math.max(0, Number(volume) || 0));
    this.volume = next;
    if (this.gainNode && this.ctx && !this.muted) {
      const now = this.ctx.currentTime;
      this.gainNode.gain.cancelScheduledValues(now);
      this.gainNode.gain.setTargetAtTime(this.volume, now, 0.015);
    }
  }

  clear() {
    this.sampleAccumulator = 0;
    // Drop any queued audio in the core ring too: otherwise stale audio from
    // before a load/unlock/tab switch keeps playing seconds late.
    if (this.emulator.audioReset) {
      this.emulator.audioReset();
    }
    if (this.node) {
      this.node.port.postMessage({ type: 'clear' });
    }
  }

  // Point the engine at a freshly created emulator instance.
  setEmulator(emulator) {
    this.emulator = emulator;
    this.sampleAccumulator = 0;
    this.stats = null;
    if (this.available && this.ctx) {
      // The new machine starts at the core's default rate; match the output
      // device again so we generate exactly as many samples as are consumed.
      this.emulator.audioInit(this.ctx.sampleRate);
      this.sampleRate = this.ctx.sampleRate;
    } else {
      this.sampleRate = emulator.audioSampleRate || this.sampleRate;
    }
    if (this.node) {
      this.node.port.postMessage({ type: 'reset' });
    }
  }

  // Full audio reset for a new game or a machine reset: clears the core ring,
  // the worklet queue and its adaptive latency target/statistics.
  reset() {
    this.sampleAccumulator = 0;
    this.stats = null;
    if (this.emulator.audioReset) {
      this.emulator.audioReset();
    }
    if (this.node) {
      this.node.port.postMessage({ type: 'reset' });
    }
  }

  // Advance audio generation by `dtMs` of emulated time. Audio is always
  // drained from the core ring, even while playback is locked or unavailable,
  // so the ring can never build up a backlog that would be heard seconds late.
  tick(dtMs) {
    const dt = Number.isFinite(dtMs) && dtMs > 0 ? dtMs : 0;
    this.sampleAccumulator += (dt / 1000) * this.sampleRate;

    let frames = Math.floor(this.sampleAccumulator);
    if (frames <= 0) {
      return;
    }
    if (frames > 16384) {
      frames = 16384;
    }
    this.sampleAccumulator -= frames;
    this.sampleAccumulator = Math.max(0, this.sampleAccumulator);

    const pcm = this.emulator.readAudio(frames);
    if (!pcm || !pcm.length) {
      return;
    }
    if (!this.unlocked || !this.ctx || this.ctx.state !== 'running') {
      return;
    }

    const samples = new Float32Array(pcm.length);
    for (let i = 0; i < pcm.length; ++i) {
      samples[i] = (pcm[i] - 128) / 128;
    }
    this.node.port.postMessage({ type: 'push', samples }, [samples.buffer]);
  }
}
