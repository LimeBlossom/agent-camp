const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const loadTs = require('../test-support/load-ts.cjs');

// Card lopki0: a nudge that claimed ids but never typed must give them back.
const { NudgeLedger } = loadTs('src/main/nudgeLedger.ts');

test('a released claim is named again by the next claim', () => {
  const l = new NudgeLedger();
  l.startSession('a', []);
  assert.deepEqual(l.claim('a', ['x', 'y'], false), ['x', 'y']);
  l.release('a', ['x', 'y'], false);
  assert.deepEqual(l.claim('a', ['x', 'y'], false), ['x', 'y']);
});

test('release touches only the set the claim used, and only the named ids', () => {
  const l = new NudgeLedger();
  l.startSession('a', []);
  l.claim('a', ['x', 'y'], false);
  l.claim('a', ['x', 'y'], true);
  l.release('a', ['x'], true);
  assert.deepEqual(l.claim('a', ['x', 'y'], false), [], 'normal set keeps its record');
  assert.deepEqual(l.claim('a', ['x', 'y'], true), ['x'], 'closing set released only x');
  l.release('nobody', ['x'], false);});

// Run the real runWorkerWakeBeat with a fake nudgeWorker and a real ledger.
const ts = require('typescript');
const { indexSource } = require('../test-support/main-source.cjs');
const { liveWakeIds } = loadTs('src/shared/hiveNudge.ts');
function beatWith(mode, nudgeResult) {
  const src = fs.readFileSync('src/main/mainNudges.ts', 'utf8');
  const ast = ts.createSourceFile('n.ts', src, ts.ScriptTarget.Latest, true);
  const node = ast.statements.find((n) => ts.isFunctionDeclaration(n) && n.name?.text === 'runWorkerWakeBeat');
  const js = ts.transpileModule(node.getText(ast).replace(/^export /, ''), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
  const ledger = new NudgeLedger();
  ledger.startSession('w', []);
  const releases = [];
  const settled = [];
  const hive = {
    enabled: () => true,
    registry: () => ({ godId: 'god', agents: { w: { provider: 'claude' } } }),
    inbox: () => [{ id: 'm1' }],
    wakingInbox: () => [{ id: 'm1' }],
    claimNudgeIds: (a, ids, closing) => ledger.claim(a, ids, closing),
    releaseNudgeIds: (a, ids, closing) => { releases.push([a, ids, closing]); ledger.release(a, ids, closing); }
  };
  const nudgeWorker = () => { const p = nudgeResult(); settled.push(p.catch(() => {})); return p; };
  const run = new Function('hive', 'limitHeld', 'ptyForAgent', 'control', 'ptyManager', 'closingTime', 'workerWake', 'liveWakeIds', 'wakeModeFor', 'nudgeWorker', 'console',
    js + '\nreturn runWorkerWakeBeat;')(
    hive, () => false, () => 'pty', { snapshot: () => ({}) }, { lastOutputAt: () => 1 }, { wakeMode: () => mode },
    { decide: () => ['w'] }, liveWakeIds, () => mode, nudgeWorker, { log() {} });
  return { run, releases, settled, ledger };
}
const flush = () => new Promise((r) => setTimeout(r, 5));

for (const mode of ['normal', 'closing']) {
  const closing = mode === 'closing';
  test('wake beat (' + mode + '): a nudge that did not type releases its claim in the same set', async () => {
    const h = beatWith(mode, () => Promise.resolve(false));
    h.run(); await flush();
    assert.equal(h.releases.length, 1);
    assert.deepEqual(h.releases[0], ['w', ['m1'], closing]);
    assert.deepEqual(h.ledger.claim('w', ['m1'], closing), ['m1'], 'next beat can name it again');
  });
  test('wake beat (' + mode + '): a rejected nudge releases too', async () => {
    const h = beatWith(mode, () => Promise.reject(new Error('pty gone')));
    h.run(); await flush();
    assert.deepEqual(h.releases, [['w', ['m1'], closing]]);
  });
  test('wake beat (' + mode + '): a typed nudge keeps its claim', async () => {
    const h = beatWith(mode, () => Promise.resolve(true));
    h.run(); await flush();
    assert.equal(h.releases.length, 0);
    assert.deepEqual(h.ledger.claim('w', ['m1'], closing), []);
  });
}

test('renderer and ipc release hooks stay wired', () => {
  const pool = fs.readFileSync('src/main/mainPool.ts', 'utf8');
  assert.match(pool, /hive:release-nudge-ids/);
  const ui = fs.readFileSync('src/renderer/src/hooks/useHive.ts', 'utf8');
  assert.match(ui, /if \(!sent\) releaseClaimedNudge\(/);
});
