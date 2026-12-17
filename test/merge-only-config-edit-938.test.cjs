const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const loadTs = require('../test-support/load-ts.cjs');

test('a direct config.json edit reaches the floor mirror and the windows after one reconcile', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-merge-only-938-'));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'md-merge-only-938-root-'));
  const load = Module._load;
  const noop = new Proxy(function () {}, { get: () => noop, apply: () => undefined });
  Module._load = function (req, ...rest) {
    if (req !== 'electron') return load.call(this, req, ...rest);
    return new Proxy({}, { get: (_t, k) => (k === 'app' ? { getPath: () => dir, isPackaged: false } : noop) });
  };
  try {
    const pool = loadTs('src/main/mainPool.ts');
    const boot = loadTs('src/main/mainBoot.ts');
    const mirror = loadTs('src/main/mergeOnly.ts');
    const logged = [];
    const sent = [];
    const win = { isDestroyed: () => false, webContents: { send: (ch, v) => sent.push([ch, v]) } };
    const saved = { hive: boot.hive, todoNudger: boot.todoNudger };
    boot.hive = { root: () => root, appendLog: (e) => { logged.push(e); } };
    boot.todoNudger = { cardsChanged() {} };
    const pty = loadTs('src/main/mainPty.ts');
    pty.allWindows.add ? pty.allWindows.add(win) : pty.allWindows.push(win);
    const cfg = path.join(dir, 'config.json');
    const edit = (on, n) => { fs.writeFileSync(cfg, JSON.stringify({ mergeOnly: on })); const t = new Date(Date.now() + n * 5000); fs.utimesSync(cfg, t, t); };
    try {
      assert.equal(pool.reconcileMergeOnly(), false);
      edit(true, 1);
      assert.equal(pool.mergeOnlyOn(), true);
      assert.equal(mirror.readMergeOnly(root), false);
      assert.equal(pool.reconcileMergeOnly(), true);
      assert.equal(mirror.readMergeOnly(root), true);
      assert.deepEqual(sent, [['hive:mergeOnly', true]]);
      assert.equal(pool.reconcileMergeOnly(), false);
      edit(false, 2);
      assert.equal(pool.reconcileMergeOnly(), true);
      assert.equal(mirror.readMergeOnly(root), false);
      assert.deepEqual(sent[1], ['hive:mergeOnly', false]);
    } finally { Object.assign(boot, saved); }
    assert.deepEqual(logged.filter((e) => e.kind === 'merge-only-synced'), [
      { kind: 'merge-only-synced', on: true, by: 'config' }, { kind: 'merge-only-synced', on: false, by: 'config' }]);
  } finally { Module._load = load; fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(root, { recursive: true, force: true }); }
});

test('the reconcile tick is wired outside the packaged-linux camp build queue', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src/main/mainServices.ts'), 'utf8');
  const poll = src.slice(src.indexOf('const poll = (): void'), src.indexOf('campBuildPoll = setInterval'));
  assert.ok(!/reconcileMergeOnly/.test(poll), 'the build poll must not own the reconcile');
  assert.match(src, /setInterval\(mergeOnlyTick, MERGE_ONLY_RECONCILE_MS\)/);
  assert.ok(src.indexOf('setInterval(mergeOnlyTick') > src.indexOf('  startCampBuildQueue();\n'));
});
