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
const { queuedPoolCard } = loadTs('src/shared/poolCard.ts');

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

async function floor(t, card = {}) {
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
    id: 'c', title: 'Card', assignee: 'w1', status: 'todo', project: 'PokeCamp', steps: [{ title: 'work', kind: 'code' }], dependsOn: [],
    createdAt: '2026-12-10T00:00:00Z', brief: 'feature on w1/feature', notes: 'worker done', tokens: TOKENS, ...card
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
  // The worker's done to the Boss, as it reaches the harness.
  const workerDone = async () => {
    store.writeText('/floor/hive/agents/w1/outbox/done-1.json', JSON.stringify({ to: 'god-1', act: 'done', subject: 'c done', body: 'c: done' }));
    await hive.routeSettled();
    await settle();
  };
  return { hive, get, openAsks, bossAsk, workerDone, repos };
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

const POOL = { assignee: undefined, assignment: 'pool', bossTriage: { reason: 'approval', at: '2026-12-10T00:00:00Z' } };
const reviewPassed = { repo: REPO, worktree: WT, branch: BRANCH, target: TARGET, head: TIP };

test('a merge ask on a reviewed pool card is accepted, keeps reviewPassed, and reaches ASK ME on a clean review', async (t) => {
  const f = await floor(t, { ...POOL, reviewPassed });
  const rv = fakeReviewer({});
  f.hive.setMergeReviewer(rv);
  await f.bossAsk(TIP);
  assert.equal(f.get().heldAsk?.action?.head, TIP, 'the ask is accepted and held');
  assert.equal(f.get().reviewPassed?.head, TIP);
  rv.status[TIP] = { state: 'clean' };
  rv.release();
  await settle();
  assert.equal(f.openAsks().length, 1);
  assert.equal(f.get().approveAction.head, TIP);
  assert.equal(f.get().heldAsk, undefined);
});

test('a pool card with a held ask is not pool work until its review sends it back', async (t) => {
  const f = await floor(t, { assignee: undefined, assignment: 'pool' });
  const rv = fakeReviewer({});
  f.hive.setMergeReviewer(rv);
  await f.bossAsk(TIP);
  assert.ok(f.get().heldAsk);
  assert.equal(queuedPoolCard(f.get()), false, 'no claim while Camp reviews the asked head');
  rv.status[TIP] = { state: 'blocking', blocking: ['null deref in feature.txt'] };
  rv.release();
  await settle();
  assert.match(String(f.get().notes), /null deref in feature\.txt/);
  assert.ok(f.get().heldAsk, 'the ask waits out the fix');
  assert.equal(queuedPoolCard(f.get()), true, 'the fix is claimable');
});

test('a pool card with a held ask stops being pool work once the fix lands', async (t) => {
  const f = await floor(t, { assignee: undefined, assignment: 'pool' });
  const rv = fakeReviewer({ [TIP]: { state: 'blocking', blocking: ['null deref in feature.txt'] } });
  f.hive.setMergeReviewer(rv);
  await f.bossAsk(TIP);
  await settle();
  assert.equal(queuedPoolCard(f.get()), true);
  f.repos.commit();
  void f.hive.sweepHeldAsks(0);
  await settle();
  assert.deepEqual(rv.calls, [FIXED]);
  assert.equal(queuedPoolCard(f.get()), false, 'no claim while Camp reviews the fixed head');
});

test('a fixed head whose review failed stays unclaimed while the review is retried', async (t) => {
  const f = await floor(t, { ...POOL, reviewPassed });
  const rv = fakeReviewer({ [TIP]: { state: 'blocking', blocking: ['null deref in feature.txt'] } });
  f.hive.setMergeReviewer(rv);
  await f.bossAsk(TIP);
  await settle();
  f.repos.commit();
  rv.status[FIXED] = { state: 'failed' };
  void f.hive.sweepHeldAsks(0);
  await settle();
  assert.deepEqual(rv.calls, [FIXED], 'the failed run is retried');
  assert.equal(queuedPoolCard(f.get()), false, JSON.stringify(f.get().heldAsk));
});

test('a reviewed pool card with a blocking held ask goes back to the pool', async (t) => {
  const f = await floor(t, { ...POOL, reviewPassed });
  f.hive.setMergeReviewer(fakeReviewer({ [TIP]: { state: 'blocking', blocking: ['null deref in feature.txt'] } }));
  await f.bossAsk(TIP);
  await settle();
  assert.match(String(f.get().notes), /null deref in feature\.txt/);
  assert.equal(queuedPoolCard(f.get()), true, JSON.stringify(f.get()));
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

test('(a) a failed merge review is retried once on the same head, then the ask goes to Lime', async (t) => {
  const f = await floor(t);
  const tip = f.repos.tip();
  const rv = fakeReviewer({ [tip]: { state: 'failed' } });
  f.hive.setMergeReviewer(rv);
  await f.bossAsk(tip);
  await settle();
  assert.deepEqual(rv.calls, [tip], 'the failed review is rerun');
  assert.equal(f.openAsks().length, 0, 'held while the retry runs');
  await f.hive.sweepHeldAsks(0);
  await settle();
  assert.equal(f.openAsks().length, 0, 'a sweep during the retry does not release');

  rv.release();
  await settle();
  assert.deepEqual(rv.calls, [tip], 'one retry only');
  assert.equal(f.openAsks().length, 1, 'a second failure on the same head sends the ask to Lime');
  assert.equal(f.get().approveAction.head, tip);
  assert.equal(f.get().heldAsk, undefined);
  assert.equal(f.hive.bossDigest().filter((l) => /failed to run/.test(l)).length, 1, 'the Boss is told once');
});

test('a held ask whose review cannot run (infra) is tried once per sweep, not in a loop', async (t) => {
  const f = await floor(t);
  const tip = f.repos.tip();
  const rv = fakeReviewer({ [tip]: { state: 'infra', reason: 'credit exhausted' } });
  const runs = rv.reviewBranch;
  // The cap ends an unbounded rerun, so the parent fails on the count instead of hanging.
  rv.reviewBranch = (o) => { if (rv.calls.length >= 5) rv.status[tip] = { state: 'clean' }; return runs(o); };
  rv.release();
  f.hive.setMergeReviewer(rv);
  await f.bossAsk(tip);
  await settle();
  assert.equal(rv.calls.length, 1);
  assert.equal(f.openAsks().length, 0, 'still held: there is no verdict');
  await f.hive.sweepHeldAsks(0);
  await settle();
  assert.equal(rv.calls.length, 2, 'the next sweep tries again');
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

for (const [name, flag] of [['says no commit settles it', true], ['asks for a commit', undefined]]) {
  test(`(a) a blocking merge review that ${name} is recorded on the send-back it causes`, async (t) => {
    const f = await floor(t);
    const tip = f.repos.tip();
    f.hive.setMergeReviewer(fakeReviewer({ [tip]: { state: 'blocking', blocking: ['no timing comparison'], ...(flag ? { noCodeChange: flag } : {}) } }));
    await f.bossAsk(tip);
    await settle();
    assert.equal(f.get().sentBackHead?.head, tip, String(f.get().notes));
    assert.equal(f.get().sentBackHead?.noCodeChange, flag);
  });
}

// Card task-20261222155619-712: a done at a sent-back head is refused, so a Boss ask of that head must not wait for one.
for (const [name, card, held] of [
  ['the Boss asks of the sent-back head', {}, false],
  ['the Boss asks of a sent-back pool claim', { status: 'todo', assignment: 'pool', claimId: 'claim-1' }, false],
  ['a worker asks of the sent-back head', { asker: 'w1' }, true]
]) {
  test(`a held ask ${name}: ${held ? 'still waits for the worker' : 'takes the card from the worker and goes out'}`, async (t) => {
    const { asker, ...fields } = card;
    const f = await floor(t, { status: 'doing', ...fields });
    const tip = f.repos.tip();
    f.hive.patchTask('c', { sendBacks: 1, sentBackHead: { head: tip, at: '2026-12-11T00:00:00.000Z', by: 'god-1' } });
    const rv = fakeReviewer({ [tip]: { state: 'pending' } });
    f.hive.setMergeReviewer(rv);
    await f.bossAsk(tip);
    await settle();
    assert.equal(f.get().heldAsk?.action?.head, tip, JSON.stringify(f.hive.logTail(8)));
    if (asker) f.hive.patchTask('c', { heldAsk: { ...f.get().heldAsk, entry: { ...f.get().heldAsk.entry, askedBy: asker } } });
    rv.status[tip] = { state: 'clean' };
    await f.hive.sweepHeldAsks(0);
    await settle();
    assert.equal(f.openAsks().length, held ? 0 : 1, JSON.stringify(f.hive.logTail(8)));
    assert.equal(!!f.get().heldAsk, held);
    if (!held) assert.equal(f.get().approveAction.head, tip);
  });
}

// A held ask waits for the worker who is working on its card.
for (const [name, card] of [
  ['a card in progress', { status: 'doing' }],
  ['a claimed pool card', { status: 'todo', assignment: 'pool', claimId: 'claim-1' }]
]) {
  test(`a held ask on ${name} is not released until the worker's done, then goes out at the finished head`, async (t) => {
    const f = await floor(t, card);
    const tip = f.repos.tip();
    const rv = fakeReviewer({ [tip]: { state: 'pending' } });
    f.hive.setMergeReviewer(rv);
    await f.bossAsk(tip);
    await settle();
    rv.status[tip] = { state: 'clean' };
    await f.hive.sweepHeldAsks(0);
    await settle();
    assert.equal(f.openAsks().length, 0, 'the old head is not asked while the worker works');
    assert.equal(f.get().assignee, 'w1', 'the worker keeps the card');
    assert.equal(f.get().status, card.status);
    assert.equal(f.get().claimId, card.claimId);
    assert.ok(f.get().heldAsk);

    f.repos.commit();
    const fixed = f.repos.tip();
    rv.status[fixed] = { state: 'pending' };
    await f.workerDone();
    await f.hive.sweepHeldAsks(0);
    await settle();
    assert.equal(f.openAsks().length, 0, 'the finished head still waits on its review');
    rv.status[fixed] = { state: 'clean' };
    await f.hive.sweepHeldAsks(0);
    await settle();
    assert.equal(f.openAsks().length, 1);
    assert.equal(f.get().approveAction.head, fixed);
    assert.equal(f.get().heldAsk, undefined);
  });
}

test('a held ask on a card nobody is working on is released when its review passes', async (t) => {
  const f = await floor(t, { assignee: undefined });
  const tip = f.repos.tip();
  const rv = fakeReviewer({ [tip]: { state: 'pending' } });
  f.hive.setMergeReviewer(rv);
  await f.bossAsk(tip);
  await settle();
  rv.status[tip] = { state: 'clean' };
  await f.hive.sweepHeldAsks(0);
  await settle();
  assert.equal(f.openAsks().length, 1);
});

test('(a) a merge ask held for its review is kept when the card has an older Boss ask withdrawn (camp-held-ask-reported-as-lost)', async (t) => {
  const f = await floor(t, { humanQA: [{ q: 'Old ask?', askedBy: 'god-1', askedAt: '2026-12-24T18:00:00Z', dismissedAt: '2026-12-24T19:19:00Z' }] });
  f.hive.setMergeReviewer(fakeReviewer({}));
  const body = { id: 'c', humanQAAppend: { q: `${Q}\n\n${approveReplyLine({ branch: BRANCH, target: TARGET, head: f.repos.tip() })}` }, approveAction: { type: 'merge', repo: REPO, worktree: WT, branch: BRANCH, target: TARGET, head: f.repos.tip() } };
  const r = f.hive.applyTaskMessage('god-1', 'task-patch', JSON.stringify(body));
  assert.equal(r.ok, true, String(r.reason));
  assert.equal(r.reason, undefined);
  assert.equal(f.get().heldAsk?.entry?.q, body.humanQAAppend.q, 'the new ask is kept on the card as heldAsk');
});

test('(a) a held merge ask that its drive releases at a clean fixed head before the check is kept (camp-held-ask-reported-as-lost)', async (t) => {
  const f = await floor(t, { humanQA: [{ q: 'Old ask?', askedBy: 'god-1', askedAt: '2026-12-24T18:00:00Z', dismissedAt: '2026-12-24T19:19:00Z' }] });
  const rv = fakeReviewer({});
  f.hive.setMergeReviewer(rv);
  f.repos.commit();
  rv.status[f.repos.tip()] = { state: 'clean' };
  const body = { id: 'c', humanQAAppend: { q: `${Q}\n\n${approveReplyLine({ branch: BRANCH, target: TARGET, head: TIP })}` }, approveAction: { type: 'merge', repo: REPO, worktree: WT, branch: BRANCH, target: TARGET, head: TIP } };
  const r = f.hive.applyTaskMessage('god-1', 'task-patch', JSON.stringify(body));
  await settle();
  assert.equal(r.ok, true, String(r.reason));
  assert.equal(r.reason, undefined);
  assert.equal((f.get().humanQA ?? []).filter((e) => e.q?.startsWith('**Merge the feature?**')).length, 1, 'the released ask is on the card once');
});
