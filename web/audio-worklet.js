// AudioWorklet processor that plays mono float samples pushed from the main
// thread through a ring buffer. Kept dependency-free so it can be loaded
// directly by AudioContext.audioWorklet.addModule().

const PROCESSOR_NAME = 'pokitto-audio';

class PokittoAudioProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.capacity = Math.max(16384, Math.ceil(sampleRate * 2));
    this.ring = new Float32Array(this.capacity);
    this.readIndex = 0;
    this.writeIndex = 0;
    this.available = 0;
    this.underruns = 0;
    this.overflowDrops = 0;
    this.lastReportFrame = 0;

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
      }
    };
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

    // Bound queued latency to a quarter second by dropping the oldest frames.
    const maxQueued = Math.max(2048, Math.floor(sampleRate * 0.25));
    const free = this.capacity - this.available;
    if (length > free) {
      const drop = length - free;
      this.readIndex = (this.readIndex + drop) % this.capacity;
      this.available -= drop;
      this.overflowDrops += drop;
    }

    // Also keep the total queued amount under maxQueued.
    if (this.available + length > maxQueued) {
      const target = Math.max(0, maxQueued - length);
      const drop = Math.max(0, this.available - target);
      if (drop > 0) {
        this.readIndex = (this.readIndex + drop) % this.capacity;
        this.available -= drop;
        this.overflowDrops += drop;
      }
    }

    const first = Math.min(length, this.capacity - this.writeIndex);
    this.ring.set(input.subarray(offset, offset + first), this.writeIndex);
    if (first < length) {
      this.ring.set(input.subarray(offset + first, offset + length), 0);
    }
    this.writeIndex = (this.writeIndex + length) % this.capacity;
    this.available += length;
  }

  process(_inputs, outputs) {
    const output = outputs[0];
    if (!output || !output.length) {
      return true;
    }

    const blockSize = output[0].length;
    let underrun = false;

    for (let channel = 0; channel < output.length; ++channel) {
      const out = output[channel];
      if (this.available >= blockSize) {
        const first = Math.min(blockSize, this.capacity - this.readIndex);
        const chunk = this.ring.subarray(this.readIndex, this.readIndex + first);
        out.set(chunk, 0);
        if (first < blockSize) {
          out.set(this.ring.subarray(0, blockSize - first), first);
        }
      } else {
        underrun = true;
        if (this.available > 0) {
          const first = Math.min(this.available, this.capacity - this.readIndex);
          out.set(this.ring.subarray(this.readIndex, this.readIndex + first), 0);
          if (first < this.available) {
            out.set(this.ring.subarray(0, this.available - first), first);
          }
        }
        out.fill(0, this.available);
      }
    }

    if (this.available >= blockSize) {
      this.readIndex = (this.readIndex + blockSize) % this.capacity;
      this.available -= blockSize;
    } else {
      this.available = 0;
      this.readIndex = this.writeIndex;
    }

    if (underrun) {
      this.underruns++;
    }

    if (currentFrame - this.lastReportFrame >= sampleRate * 0.25) {
      this.lastReportFrame = currentFrame;
      this.port.postMessage({
        type: 'stats',
        available: this.available,
        underruns: this.underruns,
        overflowDrops: this.overflowDrops,
      });
    }

    return true;
  }
}

registerProcessor(PROCESSOR_NAME, PokittoAudioProcessor);
