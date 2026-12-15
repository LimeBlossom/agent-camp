'use strict';
// ask_lime refuses images whose text cannot be read: integer nearest-neighbour upscales and small full-screen captures.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { copyAndEmbedImages, askLime } = loadTs('src/main/campTools.ts');

function chunk(type, data) {
  const t = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32(Buffer.concat([t, data])) >>> 0);
  return Buffer.concat([len, t, data, crc]);
}
/** RGB 8-bit PNG; pixel(x, y) -> [r, g, b]. */
function png(w, h, pixel) {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const o = y * (w * 3 + 1) + 1 + x * 3;
    const [r, g, b] = pixel(x, y);
    raw[o] = r; raw[o + 1] = g; raw[o + 2] = b;
  }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
const noise = (x, y) => [(x * 37 + y * 11) % 256, (x * 5 + y * 91) % 256, (x * y) % 256];

const upscale5 = () => png(1200, 800, (x, y) => noise(Math.floor(x / 5), Math.floor(y / 5)));
function attempt(name, bytes, questionMd = '**Is the tooltip text readable?**') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-img-read-'));
  try {
    const src = path.join(dir, name);
    fs.writeFileSync(src, bytes);
    return copyAndEmbedImages({ hiveRoot: path.join(dir, 'hive'), agentId: 'a', questionMd, images: [src], refuseUnreadable: true });
  } finally { rmTree(dir); }
}

test('a 5x nearest-neighbour upscale is refused with the rule and the measured size', () => {
  const small = (x, y) => noise(Math.floor(x / 5), Math.floor(y / 5));
  assert.throws(() => attempt('up.png', png(1200, 800, small)), (e) => /1200x800/.test(e.message) && /5x/.test(e.message) && /upscale/i.test(e.message));
});

test('a native 2560x1440 crop passes', () => {
  assert.doesNotThrow(() => attempt('crop.png', png(2560, 1440, noise)));
});

test('a 390x844 full capture is refused with the size and the 1000 px rule', () => {
  assert.throws(() => attempt('phone.png', png(390, 844, noise)), (e) => /390x844/.test(e.message) && /1000/.test(e.message));
});

test('a small icon sheet marked as a size test passes, by file name or by the question', () => {
  assert.doesNotThrow(() => attempt('icons-size-test.png', png(390, 844, noise)));
  assert.doesNotThrow(() => attempt('icons.png', png(390, 844, noise), '**Size test: do the icons still read at this size?**'));
});

test('bytes that are not a decodable image are left alone', () => {
  assert.doesNotThrow(() => attempt('fake.png', Buffer.from('fake-png-data')));
});

test('askLime returns the refusal as an error', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-img-read-'));
  try {
    const src = path.join(dir, 'phone.png');
    fs.writeFileSync(src, png(390, 844, noise));
    const r = askLime({ hiveRoot: path.join(dir, 'hive'), agentId: 'a', cardId: 'c1', kind: 'decision', answers: 'yes_no', questionMd: '**Is the tooltip readable?**', images: [src], outboxDir: path.join(dir, 'out') });
    assert.equal(r.ok, false);
    assert.match(r.error, /390x844/);
  } finally { rmTree(dir); }
});

test('an image embedded in question_md (no images arg) is checked too', () => {
  for (const [name, bytes, re] of [['up.png', upscale5(), /5x nearest/], ['phone.png', png(390, 844, noise), /390x844/]]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-img-read-'));
    try {
      const src = path.join(dir, name);
      fs.writeFileSync(src, bytes);
      const r = askLime({ hiveRoot: path.join(dir, 'hive'), agentId: 'a', cardId: 'c1', kind: 'decision', answers: 'yes_no', questionMd: `**Readable?**\n\n![](${src})`, outboxDir: path.join(dir, 'out') });
      assert.equal(r.ok, false);
      assert.match(r.error, re);
    } finally { rmTree(dir); }
  }
});

test('copyAndEmbedImages without the ask_lime flag (card results) does not refuse', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-img-read-'));
  try {
    const src = path.join(dir, 'phone.png');
    fs.writeFileSync(src, png(390, 844, noise));
    assert.doesNotThrow(() => copyAndEmbedImages({ hiveRoot: path.join(dir, 'hive'), agentId: 'a', questionMd: 'x', images: [src] }));
  } finally { rmTree(dir); }
});

/** Header-only JPEG: SOI then a baseline SOF0 carrying the size. */
function jpegHeader(w, h) {
  const sof = Buffer.from([0xff, 0xc0, 0, 11, 8, h >> 8, h & 255, w >> 8, w & 255, 1, 1, 0x11, 0]);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), sof, Buffer.from([0xff, 0xd9])]);
}

test('JPEG gets the size rule but not upscale detection (PNG-only by decision; lossy blocks never match exactly)', () => {
  assert.throws(() => attempt('phone.jpg', jpegHeader(390, 844)), (e) => /390x844/.test(e.message));
  assert.doesNotThrow(() => attempt('upscaled.jpg', jpegHeader(1500, 1000)));
});

test('malformed JPEG marker streams return promptly and pass through unrefused', () => {
  const tail = Buffer.alloc(16, 0x11);
  const cases = {
    'soi-soi': [0xff, 0xd8, 0xff, 0xd8],
    'rst': [0xff, 0xd8, 0xff, 0xd3],
    'tem': [0xff, 0xd8, 0xff, 0x01],
    'zero-length': [0xff, 0xd8, 0xff, 0xe0, 0x00, 0x00],
    'one-length': [0xff, 0xd8, 0xff, 0xe0, 0x00, 0x01],
  };
  for (const [label, head] of Object.entries(cases)) {
    assert.doesNotThrow(() => attempt(label + '.jpg', Buffer.concat([Buffer.from(head), tail])), label);
  }
});
