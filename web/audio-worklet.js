// AudioWorklet processor that plays mono float samples pushed from the main
// thread through a ring buffer. Kept dependency-free so it can be loaded
// directly by AudioContext.audioWorklet.addModule().

const PROCESSOR_NAME = 'pokitto-audio';

// Queued audio is the dominant app-side latency, so keep it short. The target
// adapts upward when the browser feeds us in bursts (or the main thread
// stutters) and decays back down while playback is stable.
const MIN_TARGET_SECONDS = 0.02;
const MAX_TARGET_SECONDS = 0.2;
const START_TARGET_SECONDS = 0.04;
const TARGET_STEP_SECONDS = 0.01;
const DECAY_INTERVAL_SECONDS = 5;

class PokittoAudioProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.capacity = Math.max(8192, Math.ceil(sampleRate * 0.5));
    this.ring = new Float32Array(this.capacity);
    this.readIndex = 0;
    this.writeIndex = 0;
    this.available = 0;
    this.underruns = 0;
    this.overflowDrops = 0;
    this.lastReportFrame = 0;

    const round = (seconds) => Math.round(sampleRate * seconds);
    this.minTarget = Math.max(256, round(MIN_TARGET_SECONDS));
    this.maxTarget = round(MAX_TARGET_SECONDS);
    this.target = Math.min(this.maxTarget, Math.max(this.minTarget, round(START_TARGET_SECONDS)));
    this.nextDecayFrame = currentFrame + round(DECAY_INTERVAL_SECONDS);

    this.port.onmessage = (event) => {
      const message = event.data;
      if (!message || typeof message !== 'object') {
        return;
      }
      if (message.type === 'push' && message.samples) {
        this.push(message.samples);
      } else if (message.type === 'clear') {
        this.readIndex = 0;
        this.writeIndex = 0;
        this.available = 0;
      } else if (message.type === 'reset') {
        // Full reset for a new game: drop queued audio and forget the
        // adaptive latency target and statistics.
        this.readIndex = 0;
        this.writeIndex = 0;
        this.available = 0;
        this.underruns = 0;
        this.overflowDrops = 0;
        this.lastReportFrame = 0;
        this.target = Math.min(
          this.maxTarget,
          Math.max(this.minTarget, Math.round(sampleRate * START_TARGET_SECONDS))
        );
        this.nextDecayFrame = currentFrame + Math.round(sampleRate * DECAY_INTERVAL_SECONDS);
      }
    };
  }

  drop(count) {
    if (count <= 0) {
      return;
    }
    if (count > this.available) {
      count = this.available;
    }
    this.readIndex = (this.readIndex + count) % this.capacity;
    this.available -= count;
    this.overflowDrops += count;
  }

  raiseTarget() {
    const step = Math.round(sampleRate * TARGET_STEP_SECONDS);
    this.target = Math.min(this.maxTarget, this.target + step);
  }

  push(samples) {
    const input = samples instanceof Float32Array ? samples : new Float32Array(samples);
    if (!input.length) {
      return;
    }

    let offset = 0;
    let length = input.length;

    if (length > this.capacity) {
      offset = length - this.capacity;
      this.overflowDrops += offset;
      length = this.capacity;
    }

    const overflow = this.available + length - this.capacity;
    if (overflow > 0) {
      this.drop(overflow);
    }

    const first = Math.min(length, this.capacity - this.writeIndex);
    this.ring.set(input.subarray(offset, offset + first), this.writeIndex);
    if (first < length) {
      this.ring.set(input.subarray(offset + first, offset + length), 0);
    }
    this.writeIndex = (this.writeIndex + length) % this.capacity;
    this.available += length;

    // Never let audio sit in the queue for long: if we're above target plus one
    // push, skip the oldest samples instead of playing them late.
    const maxQueued = this.target + length;
    if (this.available > maxQueued) {
      this.drop(this.available - this.target);
    }
  }

  process(_inputs, outputs) {
    const output = outputs[0];
    if (!output || !output.length) {
      return true;
    }

    const blockSize = output[0].length;

    if (this.available >= blockSize) {
      const first = Math.min(blockSize, this.capacity - this.readIndex);
      for (const out of output) {
        out.set(this.ring.subarray(this.readIndex, this.readIndex + first), 0);
        if (first < blockSize) {
          out.set(this.ring.subarray(0, blockSize - first), first);
        }
      }
      this.readIndex = (this.readIndex + blockSize) % this.capacity;
      this.available -= blockSize;
    } else {
      // Underrun: play what is left, pad with silence, then resync to the writer.
      const count = this.available;
      const first = Math.min(count, this.capacity - this.readIndex);
      for (const out of output) {
        out.fill(0);
        if (count > 0) {
          out.set(this.ring.subarray(this.readIndex, this.readIndex + first), 0);
          if (first < count) {
            out.set(this.ring.subarray(0, count - first), first);
          }
        }
      }
      this.available = 0;
      this.readIndex = this.writeIndex;
      this.underruns++;
      this.raiseTarget();
    }

    if (currentFrame >= this.nextDecayFrame) {
      this.nextDecayFrame = currentFrame + Math.round(sampleRate * DECAY_INTERVAL_SECONDS);
      if (this.target > this.minTarget) {
        this.target = Math.max(
          this.minTarget,
          this.target - Math.round(sampleRate * TARGET_STEP_SECONDS)
        );
      }
    }

    if (currentFrame - this.lastReportFrame >= sampleRate * 0.25) {
      this.lastReportFrame = currentFrame;
      this.port.postMessage({
        type: 'stats',
        available: this.available,
        target: this.target,
        underruns: this.underruns,
        overflowDrops: this.overflowDrops,
      });
    }

    return true;
  }
}

registerProcessor(PROCESSOR_NAME, PokittoAudioProcessor);
