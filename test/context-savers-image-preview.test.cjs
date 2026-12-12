'use strict';

// Card task-20261208092826-2395 step 3: a Claude worker's first Read of a large image
// gets a reduced preview; reading the same path again in that session gets the original.
// Camp's PreToolUse hook swaps file_path through updatedInput (checked live on claude
// 2.1.339, including a Read called from inside a REPL script).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const electron = require.resolve('electron');
require.cache[electron] = {
  id: electron, filename: electron, loaded: true,
  exports: { Notification: class { show() {} static isSupported() { return false; } } }
};

const { ImagePreviews, imageSize, IMAGE_PREVIEW_MAX_EDGE, IMAGE_PREVIEW_DIR } = loadTs('src/main/contextSavers.ts');
const { HiveManager } = loadTs('src/main/hive.ts');
const { HookServer } = loadTs('src/main/hooks.ts');

function png(width, height) {
  const b = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write('IHDR', 12, 'ascii');
  b.writeUInt32BE(width, 16);
  b.writeUInt32BE(height, 20);
  return b;
}

function jpeg(width, height) {
  const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00]);
  const sof = Buffer.alloc(19);
  sof.writeUInt16BE(0xffc0, 0); sof.writeUInt16BE(17, 2); sof[4] = 8;
  sof.writeUInt16BE(height, 5); sof.writeUInt16BE(width, 7); sof[9] = 3;
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof]);
}

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-img-'));
  t.after(() => rmTree(dir));
  const pad = path.join(dir, 'pad');
  fs.mkdirSync(pad);
  const calls = [];
  const resize = (src, maxEdge, out) => { calls.push({ src, maxEdge, out }); fs.mkdirSync(path.dirname(out), { recursive: true }); fs.writeFileSync(out, 'preview'); return true; };
  // The bypassPermissions fallback writes under tmpdir()/camp, outside dir: remove what this test wrote
  // and then each parent that is now empty, up to tmpdir(), so a shared camp folder is never deleted.
  t.after(() => {
    for (const { out } of calls) {
      fs.rmSync(out, { force: true });
      for (let d = path.dirname(out); d.startsWith(os.tmpdir() + path.sep) && d !== os.tmpdir(); d = path.dirname(d)) {
        try { fs.rmdirSync(d); } catch { break; }
      }
    }
  });
  return { dir, pad, calls, resize };
}

const read = (file, extra = {}) => ({ tool_name: 'Read', tool_use_id: 'repl_1', tool_input: { file_path: file }, session_id: 's1', ...extra });

test('imageSize reads PNG and JPEG headers and gives up on anything else', (t) => {
  const { dir } = setup(t);
  const p = path.join(dir, 'a.png'); fs.writeFileSync(p, png(2400, 1600));
  const j = path.join(dir, 'b.jpg'); fs.writeFileSync(j, jpeg(1920, 1080));
  const x = path.join(dir, 'c.png'); fs.writeFileSync(x, 'not an image');
  assert.deepEqual(imageSize(p), { width: 2400, height: 1600 });
  assert.deepEqual(imageSize(j), { width: 1920, height: 1080 });
  assert.equal(imageSize(x), null);
  assert.equal(imageSize(path.join(dir, 'missing.png')), null);
});

test('imageSize skips standalone JPEG markers (TEM, RSTn, fill bytes) before the frame header', (t) => {
  const { dir } = setup(t);
  const plain = jpeg(2048, 1536);
  const soi = plain.subarray(0, 2), rest = plain.subarray(2);
  const standalone = Buffer.from([0xff, 0x01, 0xff, 0xd0, 0xff, 0xd7, 0xff, 0xff, 0xff, 0xd3]);
  const j = path.join(dir, 'rst.jpg'); fs.writeFileSync(j, Buffer.concat([soi, standalone, rest]));
  assert.deepEqual(imageSize(j), { width: 2048, height: 1536 });
  const eoi = path.join(dir, 'eoi.jpg'); fs.writeFileSync(eoi, Buffer.concat([soi, Buffer.from([0xff, 0xd9]), rest]));
  assert.equal(imageSize(eoi), null, 'an end-of-image marker before any frame header gives up');
});

test('the preview edge is a named constant below the CLI\'s own image edge', () => {
  assert.equal(typeof IMAGE_PREVIEW_MAX_EDGE, 'number');
  assert.ok(IMAGE_PREVIEW_MAX_EDGE >= 768 && IMAGE_PREVIEW_MAX_EDGE <= 1280, String(IMAGE_PREVIEW_MAX_EDGE));
});

test('first Read of a large image is swapped for a preview; the second gets the original', (t) => {
  const { dir, pad, calls, resize } = setup(t);
  const img = path.join(dir, 'still.png'); fs.writeFileSync(img, png(2400, 1600));
  const previews = new ImagePreviews({ resize });
  const first = previews.decide(read(img, { scratchpad_dir: pad }));
  assert.ok(first, 'previewed');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].src, img);
  assert.equal(calls[0].maxEdge, IMAGE_PREVIEW_MAX_EDGE);
  assert.ok(calls[0].out.startsWith(path.join(pad, IMAGE_PREVIEW_DIR)), calls[0].out);
  assert.equal(first.updatedInput.file_path, calls[0].out);
  assert.match(first.additionalContext, new RegExp(img.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), 'names the original');
  assert.match(first.additionalContext, /2400x1600/, 'gives the original size');
  assert.match(first.additionalContext, /again/i, 'says how to get the full image');
  assert.equal(previews.decide(read(img, { scratchpad_dir: pad })), null, 'a second Read in the same session is the original');
  assert.ok(previews.decide(read(img, { scratchpad_dir: pad, session_id: 's2' })), 'a new session starts with a preview again');
});

test('small images, other files and PDFs pass through untouched', (t) => {
  const { dir, pad, calls, resize } = setup(t);
  const small = path.join(dir, 'icon.png'); fs.writeFileSync(small, png(IMAGE_PREVIEW_MAX_EDGE, 600));
  const src = path.join(dir, 'a.ts'); fs.writeFileSync(src, 'export {}');
  const pdf = path.join(dir, 'a.pdf'); fs.writeFileSync(pdf, '%PDF-1.4');
  const previews = new ImagePreviews({ resize });
  assert.equal(previews.decide(read(small, { scratchpad_dir: pad })), null);
  assert.equal(previews.decide(read(src, { scratchpad_dir: pad })), null);
  assert.equal(previews.decide(read(pdf, { scratchpad_dir: pad, tool_input: { file_path: pdf, pages: '1-2' } })), null);
  assert.equal(previews.decide({ ...read(src), tool_name: 'Edit' }), null);
  assert.equal(calls.length, 0);
});

test('with no scratchpad the tmp preview only fires in bypassPermissions', (t) => {
  // The preview sends no permissionDecision, so Claude Code checks the preview path itself
  // (live on claude 2.1.339, card 2395 r4): a tmp path outside the session's folders asks
  // in every mode but bypassPermissions, while deny rules on the original still deny first.
  const { dir } = setup(t);
  const img = path.join(dir, 'big.png'); fs.writeFileSync(img, png(3000, 2000));
  const calls = [];
  // Records the call and writes nothing, so the tmp fallback leaves no folder behind.
  const previews = new ImagePreviews({ resize: (src, maxEdge, out) => { calls.push(out); return true; } });
  for (const mode of [undefined, 'default', 'acceptEdits', 'plan']) {
    assert.equal(previews.decide(read(img, { session_id: `s-${mode}`, permission_mode: mode })), null, `no preview in ${mode} mode without a scratchpad`);
  }
  assert.equal(calls.length, 0, 'nothing resized');
  const bypass = previews.decide(read(img, { session_id: 's-bypass', permission_mode: 'bypassPermissions' }));
  assert.ok(bypass, 'bypassPermissions reads the tmp fallback without asking');
  assert.ok(bypass.updatedInput.file_path.startsWith(os.tmpdir()), bypass.updatedInput.file_path);
});

test('a resize that fails or throws leaves the Read alone', (t) => {
  const { dir, pad } = setup(t);
  const img = path.join(dir, 'big.png'); fs.writeFileSync(img, png(3000, 3000));
  assert.equal(new ImagePreviews({ resize: () => false }).decide(read(img, { scratchpad_dir: pad })), null);
  assert.equal(new ImagePreviews({ resize: () => { throw new Error('boom'); } }).decide(read(img, { scratchpad_dir: pad })), null);
});

async function serverWith(t, { agentId, isGod = false, provider = 'claude' }) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-img-hook-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  hive.setUserConfigHome(home);
  await hive.ensureAgent({ id: agentId, name: agentId, isGod, provider, cwd: home });
  fs.writeFileSync(path.join(hive.root(), 'tasks.json'), JSON.stringify({ tasks: [] }), 'utf8');
  const server = new HookServer(hive, () => null, () => ({ notifications: false }));
  return { server, home };
}

test('HookServer: a Claude worker\'s Read of a large image is rewritten to the preview', async (t) => {
  const { pad, calls, resize } = setup(t);
  const { server, home } = await serverWith(t, { agentId: 'grookey-img' });
  server.setImagePreviewDeps({ resize });
  const img = path.join(home, 'shot.png'); fs.writeFileSync(img, png(1920, 1080));
  const res = await server.handle({ hook_event_name: 'PreToolUse', agent_id: 'grookey-img', session_id: 's1', scratchpad_dir: pad, tool_name: 'Read', tool_use_id: 'repl_2', tool_input: { file_path: img } });
  const hso = res && res.hookSpecificOutput;
  assert.ok(hso, JSON.stringify(res));
  assert.equal(hso.hookEventName, 'PreToolUse');
  // No permission claim (round 4, checked live on claude 2.1.339): updatedInput swaps the path
  // on its own, and deny rules (on the original or the swapped path) and deny hooks still win.
  assert.equal(hso.permissionDecision, undefined, 'the preview makes no permission decision');
  assert.deepEqual(Object.keys(hso).sort(), ['additionalContext', 'hookEventName', 'updatedInput']);
  assert.equal(hso.updatedInput.file_path, calls[0].out);
  assert.match(hso.additionalContext, /1920x1080/);
});

test('HookServer: the Boss and a Codex worker read images as they are', async (t) => {
  const { pad, calls, resize } = setup(t);
  for (const who of [{ agentId: 'god', isGod: true }, { agentId: 'charm-cx', provider: 'codex' }]) {
    const { server, home } = await serverWith(t, who);
    server.setImagePreviewDeps({ resize });
    const img = path.join(home, 'shot.png'); fs.writeFileSync(img, png(1920, 1080));
    const res = await server.handle({ hook_event_name: 'PreToolUse', agent_id: who.agentId, session_id: 's1', scratchpad_dir: pad, tool_name: 'Read', tool_use_id: 'toolu_3', tool_input: { file_path: img } });
    assert.equal(res?.hookSpecificOutput?.updatedInput, undefined, who.agentId);
  }
  assert.equal(calls.length, 0);
});

test('HookServer: permission_mode in the payload gates the tmp preview when there is no scratchpad', async (t) => {
  const { calls, resize } = setup(t);
  const { server, home } = await serverWith(t, { agentId: 'grookey-mode' });
  server.setImagePreviewDeps({ resize });
  const img = path.join(home, 'shot.png'); fs.writeFileSync(img, png(1920, 1080));
  const send = (session_id, extra) => server.handle({ hook_event_name: 'PreToolUse', agent_id: 'grookey-mode', session_id, tool_name: 'Read', tool_use_id: 'repl_4', tool_input: { file_path: img }, ...extra });
  const none = await send('s-default', { permission_mode: 'default' });
  assert.equal(none?.hookSpecificOutput?.updatedInput, undefined, 'default mode previews nothing outside session folders');
  assert.equal(calls.length, 0, 'nothing resized');
  const bypass = await send('s-bypass', { permission_mode: 'bypassPermissions' });
  const hso = bypass && bypass.hookSpecificOutput;
  assert.ok(hso && hso.updatedInput, JSON.stringify(bypass));
  assert.ok(hso.updatedInput.file_path.startsWith(os.tmpdir()), hso.updatedInput.file_path);
});
