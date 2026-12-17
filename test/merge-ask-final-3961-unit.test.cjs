'use strict';
// The (a) held-ask cases of merge-ask-final-3961.test.cjs: the ask path reaches git only through approvedMerge.ts
// (resolveBranchTip, headOnBranch), so it runs on a memory HiveStore and a scripted git (setApprovedGit). The (b)/(c)
// cases call campTools.mergeBranch and stay in the integration file. Same inputs and assertions.
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { approveReplyLine, setApprovedGit } = loadTs('src/main/approvedMerge.ts');
const { memoryHiveStore, fakeGitRunner } = loadTs('src/main/hiveSeams.ts');

const TARGET = 'lime/local';
const BRANCH = 'w1/feature';
const Q = '**Merge the feature?**\n\nIt adds the feature.';
const TOKENS = { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'boss', reason: 'fixture' };
const TIP = '0123456789abcdef0123456789abcdef01234567';
const FIXED = 'fedcba9876543210fedcba9876543210fedcba98';
const REPO = '/main-repo';
const WT = '/scratch/w1/MD-worker';
const settle = async () => { for (let i = 0; i < 60; i++) await Promise.resolve(); };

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

async function floor(t) {
  const repos = { tip: () => repos.cur, cur: TIP, commit: () => { repos.cur = FIXED; } };
  const git = fakeGitRunner([
    [/^rev-parse/, () => repos.cur + '\n'],
    [/^merge-base --is-ancestor/, { status: 0 }]
  ]);
  t.after(setApprovedGit(git));
  const store = memoryHiveStore();
  const hive = new HiveManager(() => '/floor');
  hive.setStore(store);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: '/floor', isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: '/floor' });
  hive.setFfMergeDeps({ repos: { GT: '/floor/no-gt', HoHo: '/floor/no-hoho' }, git });
  hive.setApprovedMergeDeps({ scratchRoot: '/scratch', cleanup: () => false });
  hive.writeTasks([{
    id: 'c', title: 'Card', assignee: 'w1', status: 'doing', project: 'PokeCamp', steps: [{ title: 'work', kind: 'code' }], dependsOn: [],
    createdAt: '2026-12-10T00:00:00Z', brief: 'feature on w1/feature', notes: 'worker done', tokens: TOKENS
  }]);
  const get = () => hive.tasks().tasks.find((x) => x.id === 'c');
  const openAsks = () => (get().humanQA ?? []).filter((e) => !e.a && !e.dismissedAt);
  // The Boss's ask_lime on_approve, as it reaches the harness (a task-patch in the Boss's outbox).
  const bossAsk = async (head) => {
    store.writeText('/floor/hive/agents/god-1/outbox/ask-1.json', JSON.stringify({
      to: 'harness', act: 'task-patch',
      body: { id: 'c', humanQAAppend: { q: `${Q}\n\n${approveReplyLine({ branch: BRANCH, target: TARGET, head })}` }, approveAction: { type: 'merge', repo: REPO, worktree: WT, branch: BRANCH, target: TARGET, head } }
    }));
    await hive.routeSettled();
  };
  return { hive, get, openAsks, bossAsk, repos };
}

test('(a) a merge ask on a head whose merge review has a blocking finding is held, not shown, and the card goes back', async (t) => {
  const f = await floor(t);
  const tip = f.repos.tip();
  const rv = fakeReviewer({ [tip]: { state: 'blocking', blocking: ['null deref in feature.txt'] } });
  f.hive.setMergeReviewer(rv);
  await f.bossAsk(tip);
  assert.equal(f.openAsks().length, 0, 'nothing reaches ASK ME');
  assert.equal(f.get().approveAction, undefined, 'no live approve action while held');
  assert.equal(f.get().heldAsk?.action?.head, tip, 'the ask is kept on the card, pinned to the reviewed head');
  assert.equal(f.get().status, 'todo', 'the card goes back to its worker');
  assert.match(String(f.get().notes), /null deref in feature\.txt/);

  // The fix moves the branch; its review is clean; the ask goes up pinned to the fixed head.
  f.repos.commit();
  const fixed = f.repos.tip();
  rv.status[fixed] = { state: 'clean' };
  await f.hive.sweepHeldAsks(0);
  await settle();
  const open = f.openAsks();
  assert.equal(open.length, 1, 'the held ask is shown once the fixed head is clean');
  assert.match(open[0].q, new RegExp(fixed.slice(0, 8)), 'the ask names the fixed head');
  assert.equal(f.get().approveAction.head, fixed);
  assert.equal(f.get().heldAsk, undefined);
});

test('(a) a merge ask whose review has not run is held until the review lands clean', async (t) => {
  const f = await floor(t);
  const tip = f.repos.tip();
  const rv = fakeReviewer({});
  f.hive.setMergeReviewer(rv);
  await f.bossAsk(tip);
  assert.equal(f.openAsks().length, 0, 'held while the review runs');
  assert.deepEqual(rv.calls, [tip], 'the harness starts the review of the asked head');
  rv.status[tip] = { state: 'clean' };
  rv.release();
  await settle();
  assert.equal(f.openAsks().length, 1, 'shown once the review is clean');
  assert.equal(f.get().approveAction.head, tip);
});

test('(a) a merge ask whose review failed to run is held, the Boss told once, and it goes up when a fixed head is clean', async (t) => {
  const f = await floor(t);
  const tip = f.repos.tip();
  const rv = fakeReviewer({ [tip]: { state: 'failed' } });
  f.hive.setMergeReviewer(rv);
  await f.bossAsk(tip);
  await settle();
  assert.equal(f.openAsks().length, 0, 'a failed review keeps the ask off ASK ME');
  assert.equal(f.get().approveAction, undefined, 'no live approve action while held');
  assert.equal(f.get().heldAsk?.failedHead, tip, 'the failed head is recorded so the exception is sent once');
  assert.deepEqual(rv.calls, [], 'a failed review is not started again');
  const mails = () => f.hive.bossDigest().filter((l) => /failed to run/.test(l));
  assert.equal(mails().length, 1, 'the Boss hears once that the review failed');
  await f.hive.sweepHeldAsks(0);
  await settle();
  assert.equal(mails().length, 1, 'a repeat sweep on the same tip stays quiet');
  assert.equal(f.openAsks().length, 0);

  f.repos.commit();
  const fixed = f.repos.tip();
  rv.status[fixed] = { state: 'clean' };
  await f.hive.sweepHeldAsks(0);
  await settle();
  assert.equal(f.openAsks().length, 1, 'the held ask is shown once the moved head is clean');
  assert.equal(f.get().approveAction.head, fixed);
  assert.equal(f.get().heldAsk, undefined);
});

test('(a) a merge ask whose review is unavailable is shown at once, not held', async (t) => {
  const f = await floor(t);
  const tip = f.repos.tip();
  const rv = fakeReviewer({ [tip]: { state: 'unavailable' } });
  f.hive.setMergeReviewer(rv);
  await f.bossAsk(tip);
  assert.equal(f.openAsks().length, 1, 'no review to wait for');
  assert.equal(f.get().heldAsk, undefined);
  assert.equal(f.get().approveAction.head, tip);
  assert.deepEqual(rv.calls, [], 'no review is started');
});

test('a merge ask whose head is already clean is shown at once', async (t) => {
  const f = await floor(t);
  const tip = f.repos.tip();
  f.hive.setMergeReviewer(fakeReviewer({ [tip]: { state: 'clean' } }));
  await f.bossAsk(tip);
  assert.equal(f.openAsks().length, 1);
  assert.equal(f.get().heldAsk, undefined);
});
