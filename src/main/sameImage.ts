import { readFileSync } from 'fs';
import { decodePng, type Raster } from './askImageReadability';

/** Both pictures are averaged down to this many cells a side before they are compared. */
const GRID = 32;
/** A cell differs when a channel moves this much (of 255); resampling and re-encoding stay under it. */
const CELL_TOLERANCE = 24;
/** Share of differing cells under which two pictures count as one. */
const COPY_CELL_SHARE = 0.01;

/** The picture as GRID x GRID average colours, transparency over black. */
function thumbnail(r: Raster): number[] {
  const { width: w, height: h, bytesPerPixel: bpp, data, palette } = r;
  const sums = new Array<number>(GRID * GRID * 3).fill(0);
  for (let cy = 0; cy < GRID; cy++) {
    const y0 = Math.floor(cy * h / GRID), y1 = Math.max(y0 + 1, Math.floor((cy + 1) * h / GRID));
    for (let cx = 0; cx < GRID; cx++) {
      const x0 = Math.floor(cx * w / GRID), x1 = Math.max(x0 + 1, Math.floor((cx + 1) * w / GRID));
      const cell = (cy * GRID + cx) * 3;
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const o = (y * w + x) * bpp;
          const src = palette ? palette : data;
          const at = palette ? data[o] * 3 : o;
          const colour = palette !== undefined || bpp >= 3;
          const alpha = bpp === 4 ? data[o + 3] / 255 : bpp === 2 ? data[o + 1] / 255 : 1;
          for (let c = 0; c < 3; c++) sums[cell + c] += src[at + (colour ? c : 0)] * alpha;
        }
      }
      const n = (y1 - y0) * (x1 - x0);
      for (let c = 0; c < 3; c++) sums[cell + c] /= n;
    }
  }
  return sums;
}

/** Whether `b` is the whole picture of `a` again, re-encoded, resized or stretched. Null when either is not a readable
 *  PNG, so the caller can refuse what it cannot check. A crop of `a` is not caught: it is a known, accepted limit. */
export function isSameImage(a: string, b: string): boolean | null {
  let ra: Raster | null, rb: Raster | null;
  try {
    ra = decodePng(readFileSync(a));
    rb = decodePng(readFileSync(b));
  } catch {
    return null;
  }
  if (!ra || !rb) return null;
  const ta = thumbnail(ra), tb = thumbnail(rb);
  let differing = 0;
  for (let i = 0; i < ta.length; i += 3) {
    if ([0, 1, 2].some((c) => Math.abs(ta[i + c] - tb[i + c]) > CELL_TOLERANCE)) differing++;
  }
  return differing < GRID * GRID * COPY_CELL_SHARE;
}
