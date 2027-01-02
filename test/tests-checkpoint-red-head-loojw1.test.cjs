'use strict';

require('../test-support/fixture-identity.cjs');

/**
 * Card loojw1: the testsReady checkpoint took a head whose branch diff touched src (a carried commit from an earlier
 * card) as "already holds the fix" while the head's own tests were red, and skipped the implement session. The fix
 * counts only when the branch changes non-test files AND its changed tests pass at the head.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');

const { createTestsCheckpoint, judgeHead } = loadTs('src/main/testsCheckpoint.ts');
const { redAtHead } = loadTs('src/main/redOnBase.ts');

const READY = { branch: 'b', worktree: '/tmp/wt', head: 'a1b2c3d4e5f6', then: 'implement', uncovered: [] };
const SRC_AND_TEST = ['src/main/index.ts', 'test/x.test.cjs'];
const TEST_ONLY = ['test/x.test.cjs'];

/** Fake deps for judgeHead: the changed files and what the head run showed (or a throw). */
const fixDeps = (files, run) => {
  const calls = { runs: 0 };
  return {
    calls,
    deps: {
      changedFiles: () => files,
      redAtHead: async () => { calls.runs++; if (run instanceof Error) throw run; return run; }
    }
  };
};

test('a red head that touches src does not hold the fix (the lo73y6 case)', async () => {
  const { deps } = fixDeps(SRC_AND_TEST, { red: true, files: TEST_ONLY, output: 'fail 1' });
  assert.equal(await judgeHead(READY, deps), 'red');
});

test('a green head that touches src holds the fix', async () => {
  const { deps } = fixDeps(SRC_AND_TEST, { red: false, files: TEST_ONLY, output: 'pass 1' });
  assert.equal(await judgeHead(READY, deps), 'green');
});

test('a tests-only head is never judged green: its tests pass, fail or could not run', async () => {
  assert.equal(await judgeHead(READY, fixDeps(TEST_ONLY, { red: false, files: TEST_ONLY, output: 'pass 1' }).deps), 'tests-pass');
  assert.equal(await judgeHead(READY, fixDeps(TEST_ONLY, { red: true, files: TEST_ONLY, output: 'fail 1' }).deps), 'red');
  assert.equal(await judgeHead(READY, fixDeps(TEST_ONLY, null).deps), 'tests-only');
});

test('a head run that cannot run (null) or throws is not judged', async () => {
  assert.equal(await judgeHead(READY, fixDeps(SRC_AND_TEST, null).deps), 'unrun');
  assert.equal(await judgeHead(READY, fixDeps(SRC_AND_TEST, new Error('git down')).deps), 'unrun');
});

test('the checkpoint restarts for implement on a red head that touches src', async () => {
  const s = { settled: [], fresh: [], ledger: [] };
  const { deps } = fixDeps(SRC_AND_TEST, { red: true, files: TEST_ONLY, output: 'fail 1' });
  const cp = createTestsCheckpoint({
    turnsHeld: () => false,
    agent: () => ({ name: 'Charmander', live: true, role: 'worker' }),
    card: () => ({ id: 'c1', assignee: 'charmander', steps: [{ title: 'tests', kind: 'code' }, { title: 'implement', kind: 'code' }] }),
    writeHandoff: async () => {},
    settle: (id, note) => s.settled.push(note),
    holdMail: () => {}, releaseMail: () => {}, tell: () => {},
    holdsFix: (ready) => judgeHead(ready, deps),
    switcher: { freshRestart: async (id) => { s.fresh.push(id); return { ok: true, state: 'applied' }; } },
    ledger: (e) => s.ledger.push(e)
  });
  const r = await cp.onSignal('charmander', 'c1', READY);
  assert.equal(r.fired, true, 'a red head must get its implement session');
  assert.equal(s.fresh.length, 1);
  assert.ok(!s.ledger.some((e) => e.phase === 'fix-in-head'), 'no fix-in-head on a red head');
});

/** A real repo: main, then a branch carrying an earlier card's src commit plus this card's failing test. */
function repo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'red-at-head-'));
  const g = (...a) => { const r = spawnSync('git', ['-C', dir, ...a], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  g('init', '-q', '-b', 'main');
  fs.mkdirSync(path.join(dir, 'src')); fs.mkdirSync(path.join(dir, 'test'));
  fs.writeFileSync(path.join(dir, 'src/v.cjs'), 'module.exports = { one: () => 1, two: () => 0 };\n');
  g('add', '-A'); g('commit', '-q', '-m', 'base');
  g('checkout', '-q', '-b', 'work');
  fs.writeFileSync(path.join(dir, 'src/other.cjs'), 'module.exports = 3;\n');
  g('add', '-A'); g('commit', '-q', '-m', 'carried src commit from an earlier card');
  fs.writeFileSync(path.join(dir, 'test/two.test.cjs'),
    "const test = require('node:test'); const assert = require('node:assert');\n" +
    "const v = require('../src/v.cjs');\ntest('two', () => assert.equal(v.two(), 2));\n");
  g('add', '-A'); g('commit', '-q', '-m', 'failing test');
  return { dir, g };
}

test('redAtHead runs the changed tests at the head: red before the fix, green after', async () => {
  const { dir, g } = repo();
  try {
    const red = await redAtHead(dir, g('rev-parse', 'HEAD'));
    assert.ok(red, 'the head run must run');
    assert.equal(red.red, true, red.output);
    assert.deepEqual(red.files, ['test/two.test.cjs']);
    fs.writeFileSync(path.join(dir, 'src/v.cjs'), 'module.exports = { one: () => 1, two: () => 2 };\n');
    g('add', '-A'); g('commit', '-q', '-m', 'fix');
    const green = await redAtHead(dir, g('rev-parse', 'HEAD'));
    assert.equal(green.red, false, green.output);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('redAtHead runs the committed head, not the worktree checkout', async () => {
  const { dir, g } = repo();
  try {
    const head = g('rev-parse', 'HEAD');
    // An uncommitted fix in the worker's tree must not turn the committed red head green.
    fs.writeFileSync(path.join(dir, 'src/v.cjs'), 'module.exports = { one: () => 1, two: () => 2 };\n');
    const r = await redAtHead(dir, head);
    assert.equal(r.red, true, r.output);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('redAtHead resolves null when the branch changed no test file', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'red-at-head-'));
  const g = (...a) => { const r = spawnSync('git', ['-C', dir, ...a], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  try {
    g('init', '-q', '-b', 'main');    fs.writeFileSync(path.join(dir, 'a.txt'), '1\n'); g('add', '-A'); g('commit', '-q', '-m', 'base');
    g('checkout', '-q', '-b', 'work');
    fs.writeFileSync(path.join(dir, 'a.txt'), '2\n'); g('add', '-A'); g('commit', '-q', '-m', 'src only');
    assert.equal(await redAtHead(dir, g('rev-parse', 'HEAD')), null);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
