/** ask_lime image check: refuse a picture Lime cannot read text in (an integer upscale, or a small full-screen capture). */
import * as fs from 'fs';
import * as zlib from 'zlib';

/** A full-screen capture needs this many pixels on its short side for small text to read. */
export const MIN_CAPTURE_SHORT_SIDE = 1000;
/** Aspect (long / short) range that reads as a screen capture, not a crop or an icon sheet. */
const SCREEN_ASPECT_MIN = 1.3;
const SCREEN_ASPECT_MAX = 2.5;
/** Shorter than this on the long side is a crop or icon, never a screen. */
const SCREEN_LONG_SIDE_MIN = 800;
/** Largest upscale factor looked for. */
const MAX_UPSCALE_FACTOR = 16;
/** A file name or question wording that says the small size is the point of the picture. */
const SIZE_TEST_MARK = /size[\s_-]?test/i;

const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const SAMPLES_PER_PIXEL: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

export interface Raster { width: number; height: number; bytesPerPixel: number; data: Buffer; palette?: Buffer }

/** Decodes an 8-bit non-interlaced PNG; null for anything else (the check then stays silent). */
// Upscale detection is PNG-only by decision: a JPEG's lossy 8x8 blocks never repeat exactly, so the exact-block test cannot see an upscaled JPEG and there is no JPEG decoder in the tree. JPEG still gets the size rule.
export function decodePng(buf: Buffer): Raster | null {
  if (buf.length < 33 || !buf.subarray(0, 8).equals(PNG_SIG)) return null;
  let width = 0, height = 0, colorType = -1, ok = false;
  const idat: Buffer[] = [];
  let palette: Buffer | undefined;
  for (let p = 8; p + 8 <= buf.length;) {
    const len = buf.readUInt32BE(p);
    const type = buf.toString('ascii', p + 4, p + 8);
    const body = buf.subarray(p + 8, p + 8 + len);
    if (type === 'IHDR') {
      width = body.readUInt32BE(0); height = body.readUInt32BE(4); colorType = body[9];
      ok = body[8] === 8 && body[12] === 0 && colorType in SAMPLES_PER_PIXEL;
    } else if (type === 'PLTE') palette = body;
    else if (type === 'IDAT') idat.push(body);
    else if (type === 'IEND') break;
    p += 12 + len;
  }
  if (!ok || !width || !height) return null;
  const bpp = SAMPLES_PER_PIXEL[colorType];
  const stride = width * bpp;
  let raw: Buffer;
  try { raw = zlib.inflateSync(Buffer.concat(idat)); } catch { return null; }
  if (raw.length < (stride + 1) * height) return null;
  const out = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const dst = y * stride;
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? out[dst + i - bpp] : 0;
      const b = y ? out[dst - stride + i] : 0;
      const c = i >= bpp && y ? out[dst - stride + i - bpp] : 0;
      let v = raw[src + i];
      if (filter === 1) v += a;
      else if (filter === 2) v += b;
      else if (filter === 3) v += (a + b) >> 1;
      else if (filter === 4) {
        const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      } else if (filter > 4) return null;
      out[dst + i] = v & 255;
    }
  }
  return { width, height, bytesPerPixel: bpp, data: out, ...(colorType === 3 ? { palette } : {}) };
}

/** Pixel size of a PNG or JPEG, null when the header is not one. */
function imageSize(buf: Buffer): { width: number; height: number } | null {
  if (buf.length > 24 && buf.subarray(0, 8).equals(PNG_SIG)) return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    for (let p = 2; p + 9 < buf.length;) {
      if (buf[p] !== 0xff) { p++; continue; }
      const m = buf[p + 1];
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { height: buf.readUInt16BE(p + 5), width: buf.readUInt16BE(p + 7) };
      if (m === 0xd8 || (m >= 0xd0 && m <= 0xd7) || m === 0x01) { p += 2; continue; }
      const segLen = buf.readUInt16BE(p + 2);
      if (segLen < 2) return null;
      p += 2 + segLen;
    }
  }
  return null;
}

/** The factor k >= 2 for which every k x k block of pixels is one colour, or 0. */
function upscaleFactor(r: Raster): number {
  const { width: w, height: h, bytesPerPixel: bpp, data } = r;
  const first = data.subarray(0, bpp);
  let varied = false;
  for (let i = bpp; i < data.length && !varied; i += bpp) varied = data.compare(first, 0, bpp, i, i + bpp) !== 0;
  if (!varied) return 0;
  for (let k = 2; k <= MAX_UPSCALE_FACTOR; k++) {
    if (w % k || h % k) continue;
    let same = true;
    for (let y = 0; y < h && same; y++) {
      const base = (y - (y % k)) * w * bpp;
      for (let x = 0; x < w; x++) {
        const o = (y * w + x) * bpp;
        const s = base + (x - (x % k)) * bpp;
        if (o !== s && data.compare(data, s, s + bpp, o, o + bpp) !== 0) { same = false; break; }
      }
    }
    if (same) return k;
  }
  return 0;
}

/** Why Lime could not read text in the image at `file`, or null when it is fine. Undecodable files pass. */
export function imageReadabilityError(file: string, questionMd = ''): string | null {
  let buf: Buffer;
  try { buf = fs.readFileSync(file); } catch { return null; }
  const size = imageSize(buf);
  if (!size) return null;
  const name = file.split('/').pop() ?? file;
  const { width: w, height: h } = size;
  const raster = decodePng(buf);
  const k = raster ? upscaleFactor(raster) : 0;
  if (k) return `${name} is ${w}x${h} and is a ${k}x nearest-neighbour upscale of a ${w / k}x${h / k} image (rule: repeated ${k}x${k} pixel blocks add no detail, so Lime cannot read it). Capture or crop at native resolution, at least ${MIN_CAPTURE_SHORT_SIDE} px on the short side, and ask again.`;
  if (SIZE_TEST_MARK.test(name) || SIZE_TEST_MARK.test(questionMd)) return null;
  const short = Math.min(w, h), long = Math.max(w, h);
  const aspect = long / short;
  if (short < MIN_CAPTURE_SHORT_SIDE && long >= SCREEN_LONG_SIDE_MIN && aspect >= SCREEN_ASPECT_MIN && aspect <= SCREEN_ASPECT_MAX) {
    return `${name} is ${w}x${h}, a full-screen capture under ${MIN_CAPTURE_SHORT_SIDE} px on its short side (rule: small screen captures are unreadable on Lime's phone). Re-capture at 2x or more, or crop a native-resolution region, and ask again; if the small size is the thing being checked, name the file or the question "size test".`;
  }
  return null;
}
