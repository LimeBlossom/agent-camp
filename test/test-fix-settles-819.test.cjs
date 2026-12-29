'use strict';

// Card task-20261228191334-819: when the bug is in the test, the tests commit is the whole fix. A testsReady on a tests-only
// diff that changes an existing test, whose base run shows the old test red and the new one green, settles the checkpoint with
// no implement restart, and the done opens the review at that head. No kind is needed. Anything less keeps the restart and the refusal.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { finishCard } = loadTs('src/main/workerTools.ts');
const { testFixConfirmed } = loadTs('src/main/taskPatchPool.ts');
const { redOnBaseFor } = loadTs('src/main/redOnBase.ts');

Object.assign(process.env, { GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' });

const CARD = 'test-only-fix';
const WORKER = 'bulbasaur';
const BRANCH = 'bulbasaur/test-only-fix';
const testOf = (n) => `require('node:test')('v', () => require('node:assert').equal(require('../src/v.cjs'), ${n}));\n`;
const STALE = testOf(2); // red on the base, whose src exports 1
const FIXED = testOf(1);
const REFUSAL_HINT = /mail the Boss to turn the tests step off/;
const CONFIRMED = { red: false, testsOnly: true, oldRed: true, oldFiles: ['test/b.test.cjs'], files: ['test/b.test.cjs'], output: '' };

function git(cwd, ...args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
}
function put(dir, rel, text) {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
}
function readAll(dir) {
  if (!fs.existsSync(dir)) return '';
  return fs.readdirSync(dir, { recursive: true }).map((f) => {
    const p = path.join(dir, String(f));
    return fs.statSync(p).isFile() ? fs.readFileSync(p, 'utf8') : '';
  }).join('\n');
}

// `real` runs the real base check on the repo's tests; otherwise `verdict` stands in for it. A null `oldTest` means the branch only adds a test.
async function floor(t, { verdict = CONFIRMED, result, real = false, oldTest = STALE, newTest = FIXED } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'md-test-fix-settles-'));
  t.after(() => rmTree(root));
  const home = path.join(root, 'home');
  const repo = path.join(root, 'repo');
  const wt = path.join(root, 'wt');
  fs.mkdirSync(home, { recursive: true });
  git(root, 'init', '-q', '-b', 'main', repo);
  put(repo, 'src/v.cjs', 'module.exports = 1;\n');
  if (oldTest) put(repo, 'test/b.test.cjs', oldTest);
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'base');
  git(repo, 'worktree', 'add', '-q', '-b', BRANCH, wt, 'main');
  put(wt, 'test/b.test.cjs', newTest);
  git(wt, 'add', '.');
  git(wt, 'commit', '-qm', 'fix the test');
  const head = git(wt, 'rev-parse', 'HEAD');
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'reviewer', name: 'Reviewer', provider: 'claude', cwd: home, role: 'Code Reviewer' });
  await hive.ensureAgent({ id: WORKER, name: 'Bulbasaur', provider: 'claude', cwd: home });
  hive.writeTasks([{
    id: CARD, title: 'Broken test', assignee: WORKER, status: 'doing', project: 'WWR', dependsOn: [],
    createdAt: '2026-12-11T15:00:00.000Z', branch: BRANCH, ...(result ? { result } : {}),
  }]);
  const state = { verdict, restarts: 0, beforeVerdict: async () => {} };
  if (!real) hive.setRedOnBaseDeps({ run: async () => { await state.beforeVerdict(); return state.verdict; }, deadlineMs: 60_000 });
  // The real checkpoint restarts a live worker for the implement step; this stands in for it.
  hive.setTestsReadyObserver(async () => {
    state.restarts += 1;
    hive.settleTestsCheckpoint(CARD, 'restart for implement', 'restart', head);
    return { fired: true };
  });
  const outbox = path.join(home, 'hive', 'agents', WORKER, 'outbox');
  const drop = async (name, msg) => {
    fs.mkdirSync(outbox, { recursive: true });
    fs.writeFileSync(path.join(outbox, name), JSON.stringify(msg));
    await hive.routeSettled();
  };
  const testsReady = async (extra = { kind: 'test-fix', evidence: 'old test on base: # fail 1' }, name = 'ready.json') => {
    await drop(name, { to: 'harness', act: 'task-patch', body: { id: CARD, testsReady: { branch: BRANCH, worktree: wt, head, then: 'implement', uncovered: [], ...extra } } });
  };
  const settled = async () => { await hive.redOnBaseSettled(); await hive.routeSettled(); };
  const sendDone = (name = 'done.json') => drop(name, { to: 'god', act: 'done', subject: CARD + ' done', body: 'ready.', cardId: CARD, receiptId: 'edit-819' });
  const reviewOpened = () => hive.logTail(500).some((r) => r.kind === 'review-open' || r.kind === 'done-to-reviewer');
  const workerMail = () => readAll(path.join(home, 'hive', 'agents', WORKER, 'inbox'));
  const card = () => hive.readLedger().find((c) => c.id === CARD);
  const tail = () => JSON.stringify(hive.logTail(40));
  return { hive, home, repo, wt, head, state, testsReady, settled, sendDone, reviewOpened, workerMail, card, tail };
}

test('a confirmed test-fix settles with no implement restart and its done opens the review', async (t) => {
  const f = await floor(t);
  await f.testsReady();
  await f.settled();
  assert.equal(f.state.restarts, 0);
  assert.equal(f.card().testsCheckpoint?.state, 'done', f.tail());
  assert.equal(f.card().testsCheckpoint?.head, f.head);
  assert.match(f.workerMail(), /No restart is coming: the base run confirmed/);
  await f.sendDone();
  assert.equal(f.reviewOpened(), true, f.tail());
});

test('a confirmed test-fix whose card result quotes the old failure still opens the review', async (t) => {
  const f = await floor(t, { result: 'Old test on base: # pass 0 # fail 1. Fixed test: # pass 1 # fail 0.' });
  await f.testsReady();
  await f.settled();
  await f.sendDone();
  assert.equal(f.reviewOpened(), true, f.tail());
});

test('a done held during the base check is replayed into review once the test-fix is confirmed', async (t) => {
  const f = await floor(t);
  let release;
  f.state.beforeVerdict = () => new Promise((resolve) => { release = resolve; });
  await f.testsReady();
  await f.sendDone();
  assert.equal(f.reviewOpened(), false);
  release();
  await f.settled();
  assert.equal(f.state.restarts, 0);
  assert.equal(f.reviewOpened(), true, f.tail());
});

for (const [name, opts, extra] of [
  ['the base run could not run', { verdict: null }],
  ['the new tests are red too', { verdict: { ...CONFIRMED, red: true } }],
  ['the testsReady leaves a step uncovered', {}, { kind: 'test-fix', evidence: 'x', uncovered: [{ step: 2, why: 'prose' }] }],
  ['the testsReady is ordinary', { verdict: { ...CONFIRMED, red: true, oldRed: undefined } }, {}],
  ['the old test passes on the base', { real: true, oldTest: FIXED, newTest: FIXED + '// renamed\n' }, { evidence: 'mutation run: # fail 1' }],
  ['the diff only adds a new test', { real: true, oldTest: null }, { evidence: 'mutation run: # fail 1' }],
]) {
  test(`no settle when ${name}: the restart runs and a done at the tests head is refused`, async (t) => {
    const f = await floor(t, opts);
    await f.testsReady(extra);
    await f.settled();
    assert.equal(f.state.restarts, 1, f.tail() + f.workerMail());
    await f.sendDone();
    assert.equal(f.reviewOpened(), false, f.tail());
    assert.match(f.workerMail(), REFUSAL_HINT);
  });
}

test('a testsReady with no kind and no evidence whose old test passes on the base is still cleared', async (t) => {
  const f = await floor(t, { real: true, oldTest: FIXED, newTest: FIXED + '// renamed\n' });
  await f.testsReady({});
  await f.settled();
  assert.equal(f.card().testsReady ?? null, null, f.tail());
  assert.equal(f.state.restarts, 0);
  assert.match(f.workerMail(), /mail the Boss to turn the tests step off/);
});

test('deleting a stale test is derived too, and deleting a passing one stays an unrunnable check', async (t) => {
  for (const [oldTest, expected] of [[STALE, true], [FIXED, null]]) {
    const f = await floor(t, { oldTest, newTest: oldTest + '// edited\n' });
    git(f.wt, 'rm', '-q', 'test/b.test.cjs');
    git(f.wt, 'commit', '-qm', 'drop the test');
    const run = await redOnBaseFor({ worktree: f.wt, head: git(f.wt, 'rev-parse', 'HEAD') });
    assert.equal(run && run.oldRed, expected);
  }
});

// finish_card looks the card's project repo up before it commits.
function finishCtx(f) {
  const hiveRoot = path.join(f.home, 'hive');
  put(hiveRoot, 'projects.json', JSON.stringify([{ name: 'WWR', repo: f.repo, base: 'main' }]));
  return { hiveRoot, agentId: WORKER, cwd: f.wt };
}

test('finish_card with no kind: the base run derives the test-fix and the done opens the review', async (t) => {
  const f = await floor(t, { real: true });
  const ctx = finishCtx(f);
  let res;
  const call = finishCard({ cardId: CARD, brief: 'b', summary: 's', uncovered: [] }, ctx, { timeoutMs: 20000, pollMs: 5, graceMs: 50 })
    .then((r) => { res = r; });
  // Stands in for the hive's outbox watcher while the tool waits on its receipts.
  while (!res) {
    await f.hive.routeSettled();
    await new Promise((resolve) => setImmediate(resolve));
  }
  await call;
  assert.ok(!res.isError, res.content[0].text);
  await f.settled();
  assert.equal(f.state.restarts, 0, f.tail());
  assert.equal(f.card().testsCheckpoint?.outcome, 'test-fix', f.tail());
  assert.equal(f.reviewOpened(), true, f.tail());
});

test('a diff that changes more than tests is never a confirmed test-fix', () => {
  const card = { testsReady: { head: 'h', kind: 'test-fix', then: 'implement', uncovered: [] } };
  assert.equal(testFixConfirmed(card, 'h', CONFIRMED), true);
  assert.equal(testFixConfirmed(card, 'h', { ...CONFIRMED, testsOnly: false }), false);
  const unasked = { testsReady: { head: 'h', then: 'implement', uncovered: [] } };
  assert.equal(testFixConfirmed(unasked, 'h', CONFIRMED), true);
  assert.equal(testFixConfirmed({ ...unasked, kind: 'coverage' }, 'h', CONFIRMED), false);
  assert.equal(testFixConfirmed({ ...unasked, lane: 'pin' }, 'h', CONFIRMED), false);
});
