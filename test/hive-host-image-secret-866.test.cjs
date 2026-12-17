'use strict';
// Card task-20261214142448-866: in host mode the clipboard image, feedback thumbnail and saved secrets work.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');

const root = path.join(__dirname, '..');
const LOADER = path.join(root, 'test-support', 'load-ts.cjs');
const PNG = Buffer.from([137, 80, 78, 71, 1, 2, 3]);

function runNode(script) {
  const r = spawnSync(process.execPath, ['-e', script], { cwd: root, env: { ...process.env, CAMP_HIVE_HOST: '1', ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout.trim().split('\n').pop());
}

// A host whose rpc port is answered by main's real image handler over a fake electron (structured clone like the port).
const HOST_PRELUDE = `
  const load = require(${JSON.stringify(LOADER)});
  const { setHostContext, hostElectron, rpcReply } = load('src/main/hostElectron.ts');
  const { imageRpc } = load('src/main/hostImageRpc.ts');
  const img = (png, resized) => ({ isEmpty: () => !png, toPNG: () => png, toDataURL: () => 'data:image/jpeg;base64,' + (resized || 'X'), resize: (o) => img(png, 'w' + o.width) });
  const fake = { clipboard: { readImage: () => img(Buffer.from([137, 80, 78, 71, 1, 2, 3])) }, nativeImage: { createFromPath: (p) => img(Buffer.from([1]), p) } };
  const posts = [];
  setHostContext({ rt: { on() {}, post(m) {
    posts.push(m);
    if (m.t !== 'rpc' || !m.id) return;
    Promise.resolve().then(() => rpcReply({ id: m.id, ok: true, value: structuredClone(imageRpc(fake, m.api + '.' + m.fn, m.args)) }));
  } }, init: { mainPid: 1, paths: {}, windows: [], displays: [], secrets: {}, safeStorageAvailable: true } });
`;

test('host clipboard.readImage returns main\'s clipboard PNG (clipboard:saveImage reads isEmpty/toPNG)', () => {
  const out = runNode(HOST_PRELUDE + `
    (async () => {
      const i = await hostElectron().clipboard.readImage();
      console.log(JSON.stringify({ empty: i.isEmpty(), png: Array.from(i.toPNG()) }));
    })();`);
  assert.equal(out.empty, false, 'a clipboard image is not reported empty');
  assert.deepEqual(out.png, [...PNG]);
});

test('host feedback thumbnail comes from main (feedbackForDesktop uses thumbDataUrl in the host)', () => {
  const out = runNode(HOST_PRELUDE + `
    (async () => {
      console.log(JSON.stringify({ url: await hostElectron().nativeImage.thumbDataUrl('/s/shot.png', 96) }));
    })();`);
  assert.equal(out.url, 'data:image/jpeg;base64,w96');
});

test('main image rpc: an empty clipboard answers null; unknown keys throw', () => {
  const { imageRpc } = loadTs('src/main/hostImageRpc.ts');
  const empty = { isEmpty: () => true, toPNG: () => Buffer.alloc(0), toDataURL: () => '', resize() { return empty; } };
  assert.equal(imageRpc({ clipboard: { readImage: () => empty }, nativeImage: {} }, 'clipboard.readImage', []), null);
  assert.throws(() => imageRpc({}, 'x.y', []));
});

test('host secrets round trip: setSecret keeps the plaintext in the host and tells main to encrypt', () => {
  const out = runNode(`
    const load = require(${JSON.stringify(LOADER)});
    const { setHostContext } = load('src/main/hostElectron.ts');
    const posts = [];
    setHostContext({ rt: { on() {}, post(m) { posts.push(m); } }, init: { mainPid: 1, paths: {}, windows: [], displays: [], secrets: { old: 'o' }, safeStorageAvailable: true } });
    const s = load('src/main/integrations.ts');
    const r = s.setSecret('ref1', 'hunter2');
    console.log(JSON.stringify({ r, got: s.getSecret('ref1'), has: s.hasSecret('ref1'), old: s.getSecret('old'),
      sent: posts.filter((m) => m.api === 'secrets').map((m) => [m.fn, m.args]) }));
  `);
  assert.deepEqual(out.r, { ok: true });
  assert.equal(out.got, 'hunter2');
  assert.equal(out.has, true);
  assert.equal(out.old, 'o');
  assert.deepEqual(out.sent, [['set', ['ref1', 'hunter2']]]);
});
