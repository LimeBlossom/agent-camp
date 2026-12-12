'use strict';

require('../test-support/fixture-identity.cjs');

/** Card 2033: testsReady is checked against the merge base off the patch path; a green run reopens the tests step. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');

const { planTaskMessage, redOnBaseReopen } = loadTs('src/main/taskPatch.ts');
const { redOnBase } = loadTs('src/main/redOnBase.ts');

const HEAD = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const SLOW_BASE_RUN_MS = 2000;
const PATCH_BUDGET_MS = 1000;
const GREEN = { red: false, files: ['test/a.test.cjs'], output: 'ok 1 - passes' };

const send = (over) => planTaskMessage({
  act: 'task-patch', sender: 'charmander', isBoss: false, now: '2026-12-06T10:00:00Z',
  tasks: [{ id: 'c1', title: 'T', status: 'doing', assignee: 'charmander', dependsOn: [] }],
  body: { id: 'c1', testsReady: { branch: 'b', worktree: '/tmp/wt', head: HEAD, then: 'implement', uncovered: [] } },
  headOnBranch: () => HEAD, ...over
});

const card = (over = {}) => ({ id: 'c1', status: 'doing', testsReady: { branch: 'b', worktree: '/tmp/wt', head: HEAD, then: 'implement', uncovered: [], declaredAt: '2026-12-06T09:00:00Z' }, ...over });

function repo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rob-test-'));
  const g = (...a) => { const r = spawnSync('git', ['-C', dir, ...a], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  g('init', '-q', '-b', 'main'); fs.mkdirSync(path.join(dir, 'src')); fs.mkdirSync(path.join(dir, 'test'));
  fs.writeFileSync(path.join(dir, 'src/v.cjs'), 'module.exports = () => 1;\n');
  g('add', '-A'); g('commit', '-q', '-m', 'base');
  return { dir, g };
}

test('a worker testsReady is accepted at once; the base run is slow and comes after', async () => {
  const { dir, g } = repo();
  try {
    g('checkout', '-q', '-b', 'w');
    fs.writeFileSync(path.join(dir, 'src/v.cjs'), 'module.exports = () => 2;\n');
    fs.writeFileSync(path.join(dir, 'test/slow.test.cjs'), `const t=require('node:test');const a=require('node:assert');t('slow',()=>{Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,${SLOW_BASE_RUN_MS});a.equal(require('../src/v.cjs')(),2);});\n`);
    g('add', '-A'); g('commit', '-q', '-m', 'fix and slow test');
    const full = g('rev-parse', 'HEAD');
    const t0 = Date.now();
    const p = send({ headOnBranch: () => full, body: { id: 'c1', testsReady: { branch: 'w', worktree: dir, head: full, then: 'implement', uncovered: [] } } });
    assert.ok(Date.now() - t0 < PATCH_BUDGET_MS, 'the patch path waited on the base run');
    assert.equal(p.ok, true, p.reason);
    const run = redOnBase(dir, full);
    assert.equal(typeof run.then, 'function', 'redOnBase must be async');
    const r = await run;
    assert.equal(r.red, true);
    assert.deepEqual(r.files, ['test/slow.test.cjs']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a test that passes on the base is not red', async () => {
  const { dir, g } = repo();
  try {
    g('checkout', '-q', '-b', 'w');
    fs.writeFileSync(path.join(dir, 'test/v.test.cjs'), "const t=require('node:test');const a=require('node:assert');t('v',()=>a.equal(require('../src/v.cjs')(),1));\n");
    g('add', '-A'); g('commit', '-q', '-m', 'test only');
    assert.equal((await redOnBase(dir, g('rev-parse', 'HEAD'))).red, false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('no changed test file, or a non-repo worktree, skips the check', async () => {
  const { dir, g } = repo();
  try {
    assert.equal(await redOnBase(dir, g('rev-parse', 'HEAD')), null);
    assert.equal(await redOnBase(os.tmpdir(), HEAD), null);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a green base run reopens the tests step: testsReady cleared, the refusal as the reason', () => {
  const r = redOnBaseReopen(card(), HEAD, GREEN);
  assert.ok(r);
  assert.equal(r.body.id, 'c1');
  assert.equal(r.body.testsReady, null);
  assert.match(r.reason, /these tests do not catch the bug/);
  assert.match(r.reason, /test\/a\.test\.cjs/);
  assert.match(r.reason, /ok 1 - passes/);
});

test('a red run, a missing run, a card that moved on, or another head reopens nothing', () => {
  assert.equal(redOnBaseReopen(card(), HEAD, { ...GREEN, red: true }), null);
  assert.equal(redOnBaseReopen(card(), HEAD, null), null);
  assert.equal(redOnBaseReopen(card({ status: 'done' }), HEAD, GREEN), null);
  assert.equal(redOnBaseReopen(card(), 'deadbeef00', GREEN), null);
  assert.equal(redOnBaseReopen(card({ testsReady: undefined }), HEAD, GREEN), null);
});

test('the ledger accepts the harness reopen and clears testsReady', () => {
  const reopen = redOnBaseReopen(card(), HEAD, GREEN);
  const p = planTaskMessage({ act: 'task-patch', sender: 'harness', isBoss: true, now: '2026-12-06T10:00:00Z', tasks: [card()], body: reopen.body });
  assert.equal(p.ok, true, p.reason);
  assert.equal(p.patch.testsReady ?? null, null, 'testsReady is cleared');
});
