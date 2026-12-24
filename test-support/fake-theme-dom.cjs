'use strict';

const { resolveObjectURL } = require('node:buffer');
const { pngSize } = require('./theme-pack-fixture.cjs');

/** Browser bits the cast builder touches, faked: <img> reads the real PNG size
 *  from its blob URL, canvases record draws and report opaque pixels. */
function withFakeDom(fn) {
  const saved = { document: globalThis.document, Image: globalThis.Image, HTMLCanvasElement: globalThis.HTMLCanvasElement };
  const draws = [];
  class FakeCanvas {
    constructor() { this.width = 0; this.height = 0; }
    getContext() {
      const canvas = this;
      return {
        imageSmoothingEnabled: true,
        drawImage: (...args) => draws.push(args),
        getImageData: () => ({ data: new Uint8ClampedArray(canvas.width * canvas.height * 4).fill(255) }),
        isContextLost: () => false,
      };
    }
  }
  class FakeImage {
    set src(url) {
      this._src = url;
      const blob = resolveObjectURL(url);
      if (!blob) { setImmediate(() => this.onerror?.(new Error(`no blob for ${url}`))); return; }
      blob.arrayBuffer().then((buf) => {
        const { width, height } = pngSize(Buffer.from(buf));
        Object.assign(this, { width, height, naturalWidth: width, complete: true });
        this.onload?.();
      });
    }
    get src() { return this._src; }
  }
  globalThis.HTMLCanvasElement = FakeCanvas;
  globalThis.Image = FakeImage;
  globalThis.document = { createElement: () => new FakeCanvas() };
  return Promise.resolve(fn(draws)).finally(() => Object.assign(globalThis, saved));
}

module.exports = { withFakeDom };
