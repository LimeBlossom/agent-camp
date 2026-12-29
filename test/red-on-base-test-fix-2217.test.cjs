'use strict';

require('../test-support/fixture-identity.cjs');

/** Card 2217: a testsReady of kind "test-fix" (the red was a broken test, the product code is correct) is accepted when the OLD test fails on the merge base and a mutation run of the new one is pasted as evidence; an ordinary testsReady whose tests pass on the base is still cleared. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');

const { planTaskMessage, redOnBaseReopen } = loadTs('src/main/taskPatch.ts');
const { redOnBase, redOnBaseFor } = loadTs('src/main/redOnBase.ts');

const HEAD = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const MUTATION = 'mutated src/v.cjs to return 2: not ok 1 - v';
const PASSING_TEST = "const t=require('node:test');const a=require('node:assert');t('v',()=>a.equal(require('../src/v.cjs')(),1));\n";
// The stale test: it asserts something the product code no longer does, so it is red on the base.
const STALE_TEST = "const t=require('node:test');const a=require('node:assert');t('v',()=>a.equal(require('../src/v.cjs')(),2));\n";
const FIX_GREEN = { red: false, testsOnly: true, files: ['test/v.test.cjs'], output: 'ok 1 - v', oldRed: true, oldFiles: ['test/v.test.cjs'] };

const ready = (over = {}) => ({ branch: 'b', worktree: '/tmp/wt', head: HEAD, then: 'implement', uncovered: [], ...over });
const card = (testsReady) => ({ id: 'c1', status: 'doing', testsReady: { declaredAt: '2026-12-07T09:00:00Z', ...testsReady } });
const send = (testsReady) => planTaskMessage({
  act: 'task-patch', sender: 'charmander', isBoss: false, now: '2026-12-07T10:00:00Z',
  tasks: [{ id: 'c1', title: 'T', status: 'doing', assignee: 'charmander', dependsOn: [] }],
  body: { id: 'c1', testsReady }, headOnBranch: () => HEAD,
});

function repo(baseTest) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rob-testfix-'));
  const g = (...a) => { const r = spawnSync('git', ['-C', dir, ...a], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  g('init', '-q', '-b', 'main'); fs.mkdirSync(path.join(dir, 'src')); fs.mkdirSync(path.join(dir, 'test'));
  fs.writeFileSync(path.join(dir, 'src/v.cjs'), 'module.exports = () => 1;\n');
  if (baseTest) fs.writeFileSync(path.join(dir, 'test/v.test.cjs'), baseTest);
  g('add', '-A'); g('commit', '-q', '-m', 'base');
  g('checkout', '-q', '-b', 'w');
  return { dir, g, done: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('test-fix: the old test, run as it is on the base, is red there; the new one is green', async () => {
  const { dir, g, done } = repo(STALE_TEST);
  try {
    fs.writeFileSync(path.join(dir, 'test/v.test.cjs'), PASSING_TEST);
    g('add', '-A'); g('commit', '-q', '-m', 'replace the stale test');
    const r = await redOnBase(dir, g('rev-parse', 'HEAD'), undefined, undefined, undefined, { testFix: true });
    assert.equal(r.red, false, 'the new test passes on the base: the product code was fine');
    assert.equal(r.testsOnly, true);
    assert.equal(r.oldRed, true, 'the old test fails on the base');
    assert.deepEqual(r.oldFiles, ['test/v.test.cjs']);
  } finally { done(); }
});

test('test-fix: an old test that passes on the base is not the broken-test evidence', async () => {
  const { dir, g, done } = repo(PASSING_TEST);
  try {
    fs.writeFileSync(path.join(dir, 'test/v.test.cjs'), PASSING_TEST.replace("t('v'", "t('v2'"));
    g('add', '-A'); g('commit', '-q', '-m', 'rename');
    const r = await redOnBase(dir, g('rev-parse', 'HEAD'), undefined, undefined, undefined, { testFix: true });
    assert.equal(r.oldRed, false);
  } finally { done(); }
});

test('test-fix: a stale test deleted and replaced by a new file still counts as the old test', async () => {
  const { dir, g, done } = repo(STALE_TEST);
  try {
    g('rm', '-q', 'test/v.test.cjs');
    fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'test/v-behaviour.test.cjs'), PASSING_TEST);
    g('add', '-A'); g('commit', '-q', '-m', 'behaviour test');
    const r = await redOnBase(dir, g('rev-parse', 'HEAD'), undefined, undefined, undefined, { testFix: true });
    assert.equal(r.red, false);
    assert.equal(r.oldRed, true);
    assert.deepEqual(r.oldFiles, ['test/v.test.cjs']);
  } finally { done(); }
});

test('an ordinary base check does not run the old tests', async () => {
  const { dir, g, done } = repo(STALE_TEST);
  try {
    fs.writeFileSync(path.join(dir, 'test/v.test.cjs'), PASSING_TEST);
    g('add', '-A'); g('commit', '-q', '-m', 'replace');
    const r = await redOnBase(dir, g('rev-parse', 'HEAD'));
    assert.equal(r.oldRed, undefined);
  } finally { done(); }
});

test('test-fix: a diff that only deletes the stale test still runs it on the base', async () => {
  const { dir, g, done } = repo(STALE_TEST);
  try {
    g('rm', '-q', 'test/v.test.cjs'); g('commit', '-q', '-m', 'delete the stale test');
    const r = await redOnBase(dir, g('rev-parse', 'HEAD'), undefined, undefined, undefined, { testFix: true });
    assert.equal(r.oldRed, true, 'the deleted test fails on the base');
    assert.deepEqual(r.oldFiles, ['test/v.test.cjs']);
    assert.deepEqual(r.files, []);
    assert.equal(r.red, false);
    assert.equal(r.testsOnly, true);
    assert.equal(redOnBaseReopen(card({ ...ready({ kind: 'test-fix' }) }), HEAD, r), null, 'old red on base: accepted');
  } finally { done(); }
});

test('test-fix: a delete-only diff whose deleted test passes on the base is cleared', async () => {
  const { dir, g, done } = repo(PASSING_TEST);
  try {
    g('rm', '-q', 'test/v.test.cjs'); g('commit', '-q', '-m', 'delete a passing test');
    const r = await redOnBase(dir, g('rev-parse', 'HEAD'), undefined, undefined, undefined, { testFix: true });
    assert.equal(r.oldRed, false);
    const reopen = redOnBaseReopen(card({ ...ready({ kind: 'test-fix' }) }), HEAD, r);
    assert.equal(reopen.body.testsReady, null, 'old test green on base: testsReady cleared');
  } finally { done(); }
});

test('an ordinary base check on a delete-only diff still has nothing to run', async () => {
  const { dir, g, done } = repo(STALE_TEST);
  try {
    g('rm', '-q', 'test/v.test.cjs'); g('commit', '-q', '-m', 'delete');
    assert.equal(await redOnBase(dir, g('rev-parse', 'HEAD')), null);
  } finally { done(); }
});

test('redOnBaseFor runs the old test for a test-fix testsReady, and for one with no kind whose tests-only diff changes it', async () => {
  const { dir, g, done } = repo(STALE_TEST);
  try {
    fs.writeFileSync(path.join(dir, 'test/v.test.cjs'), PASSING_TEST);
    g('add', '-A'); g('commit', '-q', '-m', 'replace');
    const head = g('rev-parse', 'HEAD');
    assert.equal((await redOnBaseFor({ worktree: dir, head, kind: 'test-fix' })).oldRed, true);
    assert.equal((await redOnBaseFor({ worktree: dir, head })).oldRed, true);
    assert.equal((await redOnBase(dir, head)).oldRed, undefined);
  } finally { done(); }
});

test('a test-fix testsReady whose old test is red on the base, with a mutation run, is accepted', () => {
  assert.equal(redOnBaseReopen(card(ready({ kind: 'test-fix', evidence: MUTATION })), HEAD, FIX_GREEN), null);
});

test('a test-fix testsReady whose old test passes on the base is cleared, and the reason says so', () => {
  const r = redOnBaseReopen(card(ready({ kind: 'test-fix', evidence: MUTATION })), HEAD, { ...FIX_GREEN, oldRed: false });
  assert.ok(r);
  assert.equal(r.body.testsReady, null);
  assert.match(r.reason, /test-fix/);
  assert.match(r.reason, /old test/);
});

test('a test-fix testsReady whose diff changes src keeps the ordinary gate', () => {
  const r = redOnBaseReopen(card(ready({ kind: 'test-fix', evidence: MUTATION })), HEAD, { ...FIX_GREEN, testsOnly: false });
  assert.ok(r);
  assert.match(r.reason, /these tests do not catch the bug/);
});

test('a testsReady with no kind is accepted when its run showed the old test red, and cleared when it did not', () => {
  assert.equal(redOnBaseReopen(card(ready()), HEAD, FIX_GREEN), null);
  const r = redOnBaseReopen(card(ready()), HEAD, { ...FIX_GREEN, oldRed: false });
  assert.ok(r);
  assert.equal(r.body.testsReady, null);
  assert.match(r.reason, /these tests do not catch the bug/);
});

test('the tests-only refusal sends a broken test the run did not confirm to the Boss', () => {
  const r = redOnBaseReopen(card(ready()), HEAD, { ...FIX_GREEN, oldRed: undefined, oldFiles: undefined });
  assert.match(r.reason, /mail the Boss to turn the tests step off/);
});

test('testsReady takes kind test-fix with its mutation run and stores both on the card', () => {
  const p = send(ready({ kind: 'test-fix', evidence: MUTATION }));
  assert.equal(p.ok, true, p.reason);
  assert.equal(p.patch.testsReady.kind, 'test-fix');
  assert.equal(p.patch.testsReady.evidence, MUTATION);
});

test('a test-fix testsReady needs its mutation run; any other kind is refused', () => {
  const bare = send(ready({ kind: 'test-fix' }));
  assert.equal(bare.ok, false);
  assert.match(bare.reason, /mutation/);
  const other = send(ready({ kind: 'flaky' }));
  assert.equal(other.ok, false);
  assert.match(other.reason, /kind/);
});
