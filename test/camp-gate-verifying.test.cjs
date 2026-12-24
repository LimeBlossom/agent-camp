'use strict';

// A done held at the Camp merge gate frees its worker: the card is a typed verifying wait, a decline returns it to the pool,
// and the gate never depends on the worker's checkout.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { logText } = require('../test-support/hive-log.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { planPoolClaim } = loadTs('src/main/poolAssignment.ts');
const { cardColumn, computeWaitingOn } = loadTs('src/shared/waitingOn.ts');
Object.assign(process.env, { GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.com' });
const TARGET = 'lime/local';
const BRANCH = 'w1/feature';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond, ms = 120_000) {
  const end = Date.now() + ms;
  while (Date.now() < end && !cond()) await sleep(50);
  assert.ok(cond(), 'waitFor timed out');
}
const git = (...args) => {
  const r = spawnSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr || r.stdout}`);
  return r.stdout.trim();
};
const commit = (dir, rel, text) => {
  const full = path.join(dir, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, text);
  git('-C', dir, 'add', rel);
  git('-C', dir, 'commit', '-qm', rel);
};
const CARD = {
  id: 'c', title: 'Card', assignee: 'w1', assignment: 'pool', status: 'doing', project: 'PokeCamp', branch: BRANCH, steps: [{ title: 'work', kind: 'code' }],
  tokens: { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'boss', reason: 'fixture' }, dependsOn: [],
  createdAt: '2026-12-05T09:00:00Z', brief: 'x', notes: '', result: ''
};
const NEXT = { id: 'n', title: 'Next', status: 'todo', assignment: 'pool', project: 'PokeCamp', kind: 'code', steps: [{ title: 'w', kind: 'code' }], dependsOn: [], createdAt: '2026-12-05T09:30:00Z' };

async function floor(t, { failing = false } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-gate-verifying-'));
  t.after(() => rmTree(tmp));
  const repo = path.join(tmp, 'main-repo');
  const scratch = path.join(tmp, 'scratch');
  const wt = path.join(scratch, 'w1', 'MD-worker');
  git('init', '-q', '-b', TARGET, repo);
  commit(repo, 'base.txt', 'base\n');
  commit(repo, 'test/ok.test.cjs', "require('node:test')('ok', () => {});\n");
  // failing: the branch breaks a test it did not change, which the done-time precheck (changed tests only) passes and
  // only the gate's whole suite catches; a red test the branch itself adds is refused at done time instead.
  if (failing) commit(repo, 'test/bad.test.cjs', "require('node:test')('bad', () => { if (require('node:fs').existsSync(require('node:path').join(__dirname, '..', 'breaks.txt'))) throw new Error('regression'); });\n");
  git('-C', repo, 'branch', BRANCH);
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  git('-C', repo, 'worktree', 'add', '-q', wt, BRANCH);
  commit(wt, 'feature.txt', 'feature\n');
  if (failing) commit(wt, 'breaks.txt', 'breaks test/bad.test.cjs\n');
  const home = path.join(tmp, 'home');
  fs.mkdirSync(home);
  const open = async () => {
    const hive = new HiveManager(() => home);
    await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
    await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
    hive.setFfMergeDeps({ repos: { Camp: repo, GT: path.join(home, 'no-gt'), HoHo: path.join(home, 'no-hoho') }, scratchRoot: scratch });
    return hive;
  };
  const hive = await open();
  hive.writeTasks([{ ...CARD }]);
  // Holds the suite queue so the done waits at the gate until release() is called.
  const hold = (h = hive) => {
    let release;
    const gate = new Promise((r) => { release = r; });
    h.campSuiteQueue = h.campSuiteQueue.then(() => gate);
    return release;
  };
  const done = async (h = hive) => {
    fs.writeFileSync(path.join(home, 'hive', 'agents', 'w1', 'outbox', `done-${Date.now()}.json`), JSON.stringify({
      to: 'boss', act: 'done', subject: 'c done',
      body: `Branch: ${BRANCH}\nnode --test test/ok.test.cjs: 1 passed, 0 failed\nTokens: no change to turns, wakes, mails, nudges or prompt text per merge, net: same because only feature code changed.`
    }));
    await h.routeSettled();
  };
  const card = (h = hive) => h.readLedger().find((c) => c.id === 'c');
  const claim = () => planPoolClaim([...hive.readLedger(), { ...NEXT }], {
    workers: [{ id: 'w1', dormant: false, live: true, idle: true, restorable: true, kinds: ['code'], projects: ['PokeCamp'] }]
  });
  return { hive, open, hold, done, card, claim, repo, wt, home, tip: () => git('-C', repo, 'rev-parse', TARGET) };
}

test('a done held at the gate makes the card a typed verifying wait that the next pool card can pass', async (t) => {
  const f = await floor(t);
  const release = f.hold();
  await f.done();
  const c = f.card();
  assert.equal(c.verifying.branch, BRANCH);
  assert.ok(computeWaitingOn(c, f.hive.readLedger()).some((w) => w.kind === 'verifying'), 'a typed wait names the gate');
  assert.equal(cardColumn(c, f.hive.readLedger()), 'merging');
  assert.equal(f.claim()?.cardId, 'n', 'the verifying card does not hold its worker');
  assert.equal(f.claim()?.assignee, 'w1', 'the same worker takes the next card at once');
  release();
  await waitFor(() => f.card().verifying === undefined);
});

test('a card with no review wait is still not the worker current card while it verifies', async (t) => {
  const f = await floor(t);
  const release = f.hold();
  f.hive.writeTasks([{ ...CARD, brief: undefined }]);
  await f.done();
  const c = f.card();
  assert.equal(c.review, undefined, 'the fixture card gets no auto-block review');
  assert.equal(f.claim()?.cardId, 'n');
  release();
  await waitFor(() => /"suite-finished"/.test(logText(f.hive)) || f.card().verifying === undefined);
});

test('a gate pass merges the branch and clears verifying', async (t) => {
  const f = await floor(t);
  const before = f.tip();
  const release = f.hold();
  await f.done();
  assert.ok(f.card().verifying);
  release();
  await waitFor(() => f.tip() !== before);
  assert.equal(git('-C', f.repo, 'rev-parse', BRANCH), f.tip());
  await waitFor(() => f.card().verifying === undefined);
  assert.match(f.card().notes, /merged [0-9a-f]{8} into lime\/local/);
});

test('a gate decline returns the card to the pool with the failing tests and mails nobody', async (t) => {
  const f = await floor(t, { failing: true });
  const before = f.tip();
  const release = f.hold();
  await f.done();
  release();
  // Card 3390: the done in the gate is already stored todo (handed off), so wait for the decline's release itself.
  await waitFor(() => f.card().status === 'todo' && !f.card().verifying);
  const c = f.card();
  assert.equal(c.assignee, '');
  assert.equal(c.assignment, 'pool');
  assert.equal(c.preferredAssignee, 'w1');
  assert.equal(c.verifying, undefined);
  assert.equal(c.review, undefined);
  assert.ok(c.suiteDecline.failing.some((n) => /bad\.test\.cjs/.test(n)), 'the failing test is recorded');
  assert.match(c.notes, /Camp gate declined/);
  assert.match(c.notes, /bad\.test\.cjs/);
  assert.equal(f.hive.inbox('w1').filter((m) => m.from === 'harness').length, 0, 'the worker is not interrupted');
  assert.equal(f.tip(), before, 'nothing merged');
  const again = f.claim();
  assert.equal(again.cardId, 'c');
  assert.equal(again.assignee, 'w1', 'the previous worker is preferred');
});

test('a worker that switches branch before the gate starts does not break the rebase', async (t) => {
  const f = await floor(t);
  const release = f.hold();
  await f.done();
  commit(f.repo, 'later.txt', 'later\n');
  git('-C', f.wt, 'checkout', '-q', '-b', 'w1/next-card');
  const moved = f.tip();
  release();
  await waitFor(() => { try { return git('-C', f.repo, 'show', `${TARGET}:feature.txt`) === 'feature'; } catch { return false; } }, 60_000);
  assert.equal(git('-C', f.repo, 'show', `${TARGET}:later.txt`), 'later', 'the target kept its own commit');
  git('-C', f.repo, 'merge-base', '--is-ancestor', moved, TARGET);
  assert.equal(git('-C', f.wt, 'symbolic-ref', '--short', 'HEAD'), 'w1/next-card', 'the worker checkout was left alone');
  assert.equal(git('-C', f.wt, 'status', '--porcelain'), '');
});

test('a worker that switches branch while the suite runs does not break the merge', async (t) => {
  const f = await floor(t);
  const release = f.hold();
  await f.done();
  git('-C', f.wt, 'checkout', '-q', '-b', 'w1/next-card');
  release();
  await waitFor(() => { try { return git('-C', f.repo, 'show', `${TARGET}:feature.txt`) === 'feature'; } catch { return false; } }, 60_000);
  assert.equal(git('-C', f.wt, 'symbolic-ref', '--short', 'HEAD'), 'w1/next-card');
  await waitFor(() => f.card().verifying === undefined);
});

test('a restart retries the held done and the verifying card resolves', async (t) => {
  const f = await floor(t);
  const before = f.tip();
  const stuck = f.hold();
  t.after(() => stuck());
  await f.done();
  assert.ok(f.card().verifying, 'held before the restart');
  const second = await f.open();
  await second.routeSettled();
  await waitFor(() => f.tip() !== before);
  await waitFor(() => f.card(second).verifying === undefined);
  assert.match(f.card(second).notes, /merged [0-9a-f]{8} into lime\/local/);
});
