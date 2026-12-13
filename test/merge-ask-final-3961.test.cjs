'use strict';

// Card 3961 (Lime 12-10): "If I say good on a merge, do not let it come back to ask me."
// 1. A merge ask (ask_lime on_approve) is held off ASK ME until its head has a merge review with no unresolved
//    blocking finding; a blocking review sends the card back, and the fix re-pins the head before the ask goes up.
// 2. Lime's good belongs to the card: a later rework merges on it with no new ask, unless the token net moved to
//    higher (a materially different change is the reviewer's needs_boss, which merges nothing).
require('../test-support/fixture-identity.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { mergeBranch } = loadTs('src/main/campTools.ts');
const { limeApprovalFor, limeApprovalCovers, approveReplyLine } = loadTs('src/main/approvedMerge.ts');

const TARGET = 'lime/local';
const BRANCH = 'w1/feature';
const Q = '**Merge the feature?**\n\nIt adds the feature.';
const TOKENS = { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'boss', reason: 'fixture' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const git = (...args) => {
  const r = spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr || r.stdout}`);
  return r.stdout.trim();
};
const commit = (dir, rel, text) => {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
  git('-C', dir, 'add', rel);
  git('-C', dir, 'commit', '-qm', rel);
};

function makeRepos(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-3961-'));
  t.after(() => rmTree(tmp));
  const repo = path.join(tmp, 'main-repo');
  const scratch = path.join(tmp, 'scratch');
  const wt = path.join(scratch, 'w1', 'MD-worker');
  git('init', '-q', '-b', TARGET, repo);
  commit(repo, 'base.txt', 'base\n');
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  git('-C', repo, 'worktree', 'add', '-q', '-b', BRANCH, wt, TARGET);
  commit(wt, 'src/feature.txt', 'feature work\n');
  return { tmp, repo, scratch, wt, tip: () => git('-C', wt, 'rev-parse', 'HEAD') };
}

function fakeReviewer(status) {
  const calls = [];
  let release;
  const gate = new Promise((r) => { release = r; });
  return {
    calls, status, release: () => release(),
    reviewStatus: (_repo, head) => status[head] || { state: 'none' },
    reviewBranch: async (o) => { calls.push(o.head); await gate; return { ok: true, head: o.head, findings: [], blocking: [], nonBlocking: [], text: '' }; }
  };
}

async function floor(t, repos, card = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-3961-floor-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  hive.setFfMergeDeps({ repos: { GT: path.join(home, 'no-gt'), HoHo: path.join(home, 'no-hoho') } });
  hive.setApprovedMergeDeps({ scratchRoot: repos.scratch, cleanup: () => false });
  hive.writeTasks([{
    id: 'c', title: 'Card', assignee: 'w1', status: 'doing', project: 'PokeCamp', steps: [{ title: 'work', kind: 'code' }], dependsOn: [],
    createdAt: '2026-12-10T00:00:00Z', brief: 'feature on w1/feature', notes: 'worker done', tokens: TOKENS, ...card
  }]);
  const get = () => hive.tasks().tasks.find((x) => x.id === 'c');
  const openAsks = () => (get().humanQA ?? []).filter((e) => !e.a && !e.dismissedAt);
  // The Boss's ask_lime on_approve, as it reaches the harness (a task-patch in the Boss's outbox).
  const bossAsk = async (head) => {
    fs.writeFileSync(path.join(home, 'hive', 'agents', 'god-1', 'outbox', `ask-${Date.now()}.json`), JSON.stringify({
      to: 'harness', act: 'task-patch',
      body: { id: 'c', humanQAAppend: { q: `${Q}\n\n${approveReplyLine({ branch: BRANCH, target: TARGET, head })}` }, approveAction: { type: 'merge', repo: repos.repo, worktree: repos.wt, branch: BRANCH, target: TARGET, head } }
    }));
    await hive.routeSettled();
  };
  return { hive, home, get, openAsks, bossAsk };
}

test('(a) a merge ask on a head whose merge review has a blocking finding is held, not shown, and the card goes back', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  const tip = repos.tip();
  const rv = fakeReviewer({ [tip]: { state: 'blocking', blocking: ['null deref in feature.txt'] } });
  f.hive.setMergeReviewer(rv);
  await f.bossAsk(tip);
  assert.equal(f.openAsks().length, 0, 'nothing reaches ASK ME');
  assert.equal(f.get().approveAction, undefined, 'no live approve action while held');
  assert.equal(f.get().heldAsk?.action?.head, tip, 'the ask is kept on the card, pinned to the reviewed head');
  assert.equal(f.get().status, 'todo', 'the card goes back to its worker');
  assert.match(String(f.get().notes), /null deref in feature\.txt/);

  // The fix moves the branch; its review is clean; the ask goes up pinned to the fixed head.
  commit(repos.wt, 'src/fix.txt', 'fixed\n');
  const fixed = repos.tip();
  rv.status[fixed] = { state: 'clean' };
  await f.hive.sweepHeldAsks(0);
  await sleep(20);
  const open = f.openAsks();
  assert.equal(open.length, 1, 'the held ask is shown once the fixed head is clean');
  assert.match(open[0].q, new RegExp(fixed.slice(0, 8)), 'the ask names the fixed head');
  assert.equal(f.get().approveAction.head, fixed);
  assert.equal(f.get().heldAsk, undefined);
});

test('(a) a merge ask whose review has not run is held until the review lands clean', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  const tip = repos.tip();
  const rv = fakeReviewer({});
  f.hive.setMergeReviewer(rv);
  await f.bossAsk(tip);
  assert.equal(f.openAsks().length, 0, 'held while the review runs');
  assert.deepEqual(rv.calls, [tip], 'the harness starts the review of the asked head');
  rv.status[tip] = { state: 'clean' };
  rv.release();
  await sleep(50);
  assert.equal(f.openAsks().length, 1, 'shown once the review is clean');
  assert.equal(f.get().approveAction.head, tip);
});

test('(a) a merge ask whose review failed to run is held, the Boss told once, and it goes up when a fixed head is clean', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  const tip = repos.tip();
  const rv = fakeReviewer({ [tip]: { state: 'failed' } });
  f.hive.setMergeReviewer(rv);
  await f.bossAsk(tip);
  await sleep(20);
  assert.equal(f.openAsks().length, 0, 'a failed review keeps the ask off ASK ME');
  assert.equal(f.get().approveAction, undefined, 'no live approve action while held');
  assert.equal(f.get().heldAsk?.failedHead, tip, 'the failed head is recorded so the exception is sent once');
  assert.deepEqual(rv.calls, [], 'a failed review is not started again');
  const mails = () => f.hive.bossDigest().filter((l) => /failed to run/.test(l));
  assert.equal(mails().length, 1, 'the Boss hears once that the review failed');
  await f.hive.sweepHeldAsks(0);
  await sleep(20);
  assert.equal(mails().length, 1, 'a repeat sweep on the same tip stays quiet');
  assert.equal(f.openAsks().length, 0);

  commit(repos.wt, 'src/fix.txt', 'fixed\n');
  const fixed = repos.tip();
  rv.status[fixed] = { state: 'clean' };
  await f.hive.sweepHeldAsks(0);
  await sleep(20);
  assert.equal(f.openAsks().length, 1, 'the held ask is shown once the moved head is clean');
  assert.equal(f.get().approveAction.head, fixed);
  assert.equal(f.get().heldAsk, undefined);
});

test('(a) a merge ask whose review is unavailable is shown at once, not held', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  const tip = repos.tip();
  const rv = fakeReviewer({ [tip]: { state: 'unavailable' } });
  f.hive.setMergeReviewer(rv);
  await f.bossAsk(tip);
  assert.equal(f.openAsks().length, 1, 'no review to wait for');
  assert.equal(f.get().heldAsk, undefined);
  assert.equal(f.get().approveAction.head, tip);
  assert.deepEqual(rv.calls, [], 'no review is started');
});

test('a merge ask whose head is already clean is shown at once', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  const tip = repos.tip();
  f.hive.setMergeReviewer(fakeReviewer({ [tip]: { state: 'clean' } }));
  await f.bossAsk(tip);
  assert.equal(f.openAsks().length, 1);
  assert.equal(f.get().heldAsk, undefined);
});

// ── Part 2: the approval belongs to the card ────────────────────────────────

function approvedCardFixture(t, over = {}) {
  const repos = makeRepos(t);
  const approvedHead = repos.tip();
  const approval = limeApprovalFor({ repo: repos.repo, target: TARGET, head: approvedHead, branch: BRANCH }, '2026-12-10T14:00:00Z', 'same');
  // The merge review found a blocking gap after Lime's good; the worker fixed it in a new commit.
  commit(repos.wt, 'test/gap.test.cjs', "require('node:test')('gap', () => {});\n");
  const hive = path.join(repos.tmp, 'hive');
  fs.mkdirSync(hive, { recursive: true });
  // Lime's answer stamps approvalHeldAt on a held card (hive.ts), so the hold predates the approval.
  const card = { id: 'c', project: 'PokeCamp', approvalRequired: true, approvalHeldAt: '2026-12-10T13:00:00Z', tokens: TOKENS, limeApproval: approval, humanQA: [{ q: Q, a: 'good', askedAt: 'x', answeredAt: 'y' }], ...(typeof over === 'function' ? over(approval) : over) };
  fs.writeFileSync(path.join(hive, 'tasks.json'), JSON.stringify({ tasks: [card] }));
  const merge = () => mergeBranch({ repo: repos.repo, worktree: repos.wt, branch: BRANCH, target: TARGET, cardId: 'c', hiveRoot: hive });
  const read = () => JSON.parse(fs.readFileSync(path.join(hive, 'tasks.json'), 'utf8')).tasks[0];
  return { repos, card, merge, read, approvedHead };
}

test('(b) good, then a blocking finding, then the fix: the fixed head merges on the same approval with no new ask', (t) => {
  const f = approvedCardFixture(t);
  assert.equal(limeApprovalCovers(f.card, f.repos.repo, TARGET, `refs/heads/${BRANCH}`), true, 'the approval carries to the fixed head');
  const res = f.merge();
  assert.equal(res.ok, true, res.error);
  assert.equal(f.read().humanQA.length, 1, 'no new humanQA entry');
});

test('(c) good, then the token net goes higher: the approval no longer carries, so Lime is asked once more', (t) => {
  const f = approvedCardFixture(t, { tokens: { ...TOKENS, net: 'higher' } });
  assert.equal(limeApprovalCovers(f.card, f.repos.repo, TARGET, `refs/heads/${BRANCH}`), false);
  const res = f.merge();
  assert.equal(res.ok, false);
  assert.match(res.error, /approval/i);
});

test('(c) good, the merge review sends the approved head back, then the token net goes higher: the fix is not covered either', (t) => {
  // hive.ts stamps findingFixFrom on the approval when the merge review sends the approved head back.
  const f = approvedCardFixture(t, (approval) => ({ tokens: { ...TOKENS, net: 'higher' }, limeApproval: { ...approval, findingFixFrom: approval.head } }));
  assert.equal(limeApprovalCovers(f.card, f.repos.repo, TARGET, `refs/heads/${BRANCH}`), false);
  const res = f.merge();
  assert.equal(res.ok, false);
  assert.match(res.error, /approval/i);
  assert.equal(f.read().humanQA.length, 1, 'the merge adds no humanQA entry of its own: the Boss asks once');
});

test('(b) good, the merge review sends the approved head back, the net stays the same: the fix merges with no new ask', (t) => {
  const f = approvedCardFixture(t, (approval) => ({ limeApproval: { ...approval, findingFixFrom: approval.head } }));
  assert.equal(limeApprovalCovers(f.card, f.repos.repo, TARGET, `refs/heads/${BRANCH}`), true);
  const res = f.merge();
  assert.equal(res.ok, true, res.error);
  assert.equal(f.read().humanQA.length, 1, 'no new humanQA entry');
});
