// Canvas2D renderer for the 220x176 RGB565 framebuffer, with crisp scaling,
// aspect-ratio lock, optional Scale2x filtering, and integer-scale layout.

const LITTLE_ENDIAN = new Uint8Array(new Uint32Array([0x01020304]).buffer)[0] === 0x04;

export class Renderer {
  constructor(canvas, emulator, { container = null, scale2x = false, scaleMode = 'integer' } = {}) {
    this.canvas = canvas;
    this.emulator = emulator;
    this.container = container || canvas.parentElement;
    this.width = emulator.width;
    this.height = emulator.height;
    this.ctx = canvas.getContext('2d', { alpha: false });
    this.scale2x = !!scale2x;
    this.scaleMode = scaleMode === 'fit' ? 'fit' : 'integer';

    this.baseImage = new ImageData(this.width, this.height);
    this.base32 = new Uint32Array(this.baseImage.data.buffer, this.baseImage.data.byteOffset, this.width * this.height);
    this.scaledImage = null;
    this.scaled32 = null;

    this.applyCanvasSize();
    this.render();

    this.boundFit = () => this.fit();
    window.addEventListener('resize', this.boundFit);
    document.addEventListener('fullscreenchange', this.boundFit);
    if (typeof ResizeObserver !== 'undefined' && this.container) {
      this.resizeObserver = new ResizeObserver(this.boundFit);
      this.resizeObserver.observe(this.container);
    }
  }

  applyCanvasSize() {
    const factor = this.scale2x ? 2 : 1;
    const targetWidth = this.width * factor;
    const targetHeight = this.height * factor;
    if (this.canvas.width !== targetWidth || this.canvas.height !== targetHeight) {
      this.canvas.width = targetWidth;
      this.canvas.height = targetHeight;
    }
    if (this.scale2x && !this.scaledImage) {
      this.scaledImage = new ImageData(targetWidth, targetHeight);
      this.scaled32 = new Uint32Array(
        this.scaledImage.data.buffer,
        this.scaledImage.data.byteOffset,
        targetWidth * targetHeight
      );
    }
  }

  setScale2x(enabled) {
    const next = !!enabled;
    if (this.scale2x === next) {
      return;
    }
    this.scale2x = next;
    this.applyCanvasSize();
    this.render();
    this.fit();
  }

  setScaleMode(mode) {
    this.scaleMode = mode === 'fit' ? 'fit' : 'integer';
    this.fit();
  }

  fit() {
    if (!this.container) {
      return;
    }
    const availWidth = Math.max(1, this.container.clientWidth);
    const availHeight = Math.max(1, this.container.clientHeight);
    if (availWidth <= 1 || availHeight <= 1) {
      return;
    }
    const sourceWidth = this.canvas.width;
    const sourceHeight = this.canvas.height;
    let cssWidth;
    let cssHeight;

    if (this.scaleMode === 'integer') {
      const factor = Math.floor(Math.min(availWidth / sourceWidth, availHeight / sourceHeight));
      if (factor >= 1) {
        cssWidth = sourceWidth * factor;
        cssHeight = sourceHeight * factor;
      }
    }
    if (!cssWidth) {
      const scale = Math.min(availWidth / sourceWidth, availHeight / sourceHeight);
      cssWidth = Math.max(1, Math.floor(sourceWidth * scale));
      cssHeight = Math.max(1, Math.floor(sourceHeight * scale));
    }

    this.canvas.style.width = `${cssWidth}px`;
    this.canvas.style.height = `${cssHeight}px`;
  }

  convertFramebuffer() {
    const width = this.width;
    const height = this.height;
    const count = width * height;
    const framebufferPtr = this.emulator.framebufferPtr();
    const source = new Uint16Array(this.emulator.memoryBuffer, framebufferPtr, count);
    const destination = this.base32;

    if (LITTLE_ENDIAN) {
      for (let i = 0; i < count; ++i) {
        const color = source[i];
        const r = ((color >> 11) & 0x1f) * 255 / 31 | 0;
        const g = ((color >> 5) & 0x3f) * 255 / 63 | 0;
        const b = (color & 0x1f) * 255 / 31 | 0;
        destination[i] = (0xff << 24) | (b << 16) | (g << 8) | r;
      }
    } else {
      const bytes = this.baseImage.data;
      let offset = 0;
      for (let i = 0; i < count; ++i) {
        const color = source[i];
        bytes[offset++] = ((color >> 11) & 0x1f) * 255 / 31 | 0;
        bytes[offset++] = ((color >> 5) & 0x3f) * 255 / 63 | 0;
        bytes[offset++] = (color & 0x1f) * 255 / 31 | 0;
        bytes[offset++] = 255;
      }
    }
  }

  applyScale2x() {
    const width = this.width;
    const height = this.height;
    const source = this.base32;
    const destination = this.scaled32;
    const destinationWidth = width * 2;

    for (let y = 0; y < height; ++y) {
      const row = y * width;
      const rowAbove = (y > 0 ? y - 1 : 0) * width;
      const rowBelow = (y + 1 < height ? y + 1 : height - 1) * width;
      const outRow = y * 2 * destinationWidth;

      for (let x = 0; x < width; ++x) {
        const color = source[row + x];
        const top = source[rowAbove + x];
        const bottom = source[rowBelow + x];
        const left = source[row + (x > 0 ? x - 1 : 0)];
        const right = source[row + (x + 1 < width ? x + 1 : width - 1)];

        let topLeft = color;
        let topRight = color;
        let bottomLeft = color;
        let bottomRight = color;

        if (top !== bottom && left !== right) {
          topLeft = left === top ? left : color;
          topRight = top === right ? right : color;
          bottomLeft = left === bottom ? left : color;
          bottomRight = bottom === right ? right : color;
        }

        const outIndex = outRow + x * 2;
        destination[outIndex] = topLeft;
        destination[outIndex + 1] = topRight;
        destination[outIndex + destinationWidth] = bottomLeft;
        destination[outIndex + destinationWidth + 1] = bottomRight;
      }
    }
  }

  render() {
    this.applyCanvasSize();
    this.convertFramebuffer();

    if (this.scale2x) {
      this.applyScale2x();
      this.ctx.putImageData(this.scaledImage, 0, 0);
    } else {
      this.ctx.putImageData(this.baseImage, 0, 0);
    }
  }

  renderIfDirty() {
    if (this.emulator.isFrameDirty()) {
      this.render();
      this.emulator.clearFrameDirty();
      return true;
    }
    return false;
  }

  screenshot() {
    this.render();
    return new Promise((resolve, reject) => {
      this.canvas.toBlob((blob) => {
        if (blob) {
          resolve(blob);
        } else {
          reject(new Error('Could not encode the screenshot as PNG.'));
        }
      }, 'image/png');
    });
  }

  dispose() {
    window.removeEventListener('resize', this.boundFit);
    document.removeEventListener('fullscreenchange', this.boundFit);
    if (this.resizeObserver) {
      this.resizeObserver.disconnect();
      this.resizeObserver = null;
    }
  }
}
