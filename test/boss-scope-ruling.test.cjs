'use strict';
// A Boss scope ruling in a card patch reaches the verdicts file before the patch's merge ask is judged.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { MergeReviewer } = loadTs('src/main/mergeReview.ts');
const { approveReplyLine, setApprovedGit } = loadTs('src/main/approvedMerge.ts');
const { memoryHiveStore, fakeGitRunner } = loadTs('src/main/hiveSeams.ts');

const BRANCH = 'w1/feature';
const TIP = '0123456789abcdef0123456789abcdef01234567';
const REPO = '/main-repo';
const WT = '/scratch/w1/MD-worker';
const FINDING = TIP.slice(0, 8) + '#1';
const SECOND = TIP.slice(0, 8) + '#2';
const RULING = { [FINDING]: { verdict: 'real', card: 'follow', outOfScope: 'another subsystem' } };
const TOKENS = { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'boss', reason: 'fixture' };
const settle = async () => { for (let i = 0; i < 60; i++) await Promise.resolve(); };

async function floor(t, card = {}, { reviewer = true, findings = 1, tip = () => TIP } = {}) {
  const git = fakeGitRunner([[/^rev-parse/, () => tip() + '\n'], [/^merge-base --is-ancestor/, { status: 0 }]]);
  t.after(setApprovedGit(git));
  const store = memoryHiveStore();
  const hive = new HiveManager(() => '/floor');
  hive.setStore(store);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: '/floor', isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: '/floor' });
  if (reviewer) await hive.ensureAgent({ id: 'sprig', name: 'Sprig', role: 'Code Reviewer', provider: 'claude', cwd: '/floor' });
  hive.setFfMergeDeps({ repos: { GT: '/floor/no-gt', HoHo: '/floor/no-hoho' }, git });
  hive.setApprovedMergeDeps({ scratchRoot: '/scratch', cleanup: () => false });
  const verdictsFile = path.join(hive.root(), 'merge-review-verdicts.json');
  const verdicts = () => { try { return JSON.parse(store.readText(verdictsFile)); } catch { return {}; } };
  store.writeText(path.join(hive.root(), 'merge-review-scorecard.json'), JSON.stringify([{ id: FINDING }]));
  hive.mergeReviewer = new MergeReviewer({
    loadState: () => ({ reviews: [{ repo: REPO, head: TIP, ok: true }], findingList: [FINDING, SECOND].slice(0, findings).map((id) => ({ id, repo: REPO, head: TIP, severity: 'blocking', text: 'blocking finding' })) }),
    verdicts
  });
  const base = { project: 'PokeCamp', steps: [{ title: 'work', kind: 'code' }], dependsOn: [], createdAt: '2026-12-10T00:00:00Z' };
  hive.writeTasks([
    { ...base, id: 'c', title: 'Card', assignee: 'w1', status: 'todo', brief: 'feature on w1/feature', notes: 'worker done', tokens: TOKENS, ...card },
    { ...base, id: 'follow', title: 'Follow-up', status: 'todo' }
  ]);
  const get = () => hive.tasks().tasks.find((x) => x.id === 'c');
  const openAsks = () => (get().humanQA ?? []).filter((e) => !e.a && !e.dismissedAt);
  const patch = async (body, sender = 'god-1') => { const r = hive.applyTaskMessage(sender, 'task-patch', { id: 'c', ...body }); await settle(); return r; };
  const ask = {
    humanQAAppend: { q: `**Merge the feature?**\n\nIt adds the feature.\n\n${approveReplyLine({ branch: BRANCH, target: 'lime/local', head: TIP })}` },
    approveAction: { type: 'merge', repo: REPO, branch: BRANCH, head: TIP, worktree: WT, target: 'lime/local' }
  };
  return { hive, get, openAsks, patch, ask, verdicts, store, verdictsFile };
}

const HELD = { heldAsk: { entry: { q: '**Old ask**', askedBy: 'god-1' }, action: { type: 'merge', repo: REPO, branch: BRANCH, head: TIP, worktree: WT, target: 'lime/local' }, since: '2026-12-10T00:00:00Z' } };

test('a scope ruling in the same patch as a new ask puts the ask on ASK ME with no send-back', async (t) => {
  const f = await floor(t, HELD);
  const r = await f.patch({ ...f.ask, reviewVerdicts: RULING });
  assert.equal(r.ok, true, r.reason);
  assert.equal(f.openAsks().length, 1, 'the ask is on ASK ME');
  assert.match(f.openAsks()[0].q, /Merge the feature/, 'it is the new ask, not the held one');
  assert.equal(f.get().heldAsk, undefined, 'nothing is left held');
  assert.equal(f.get().sendBacks, undefined);
  assert.equal(f.verdicts()[FINDING].card, 'follow');
  assert.equal(f.get().reviewVerdicts, undefined, 'the close gate still counts only the reviewer');
  assert.match(f.get().notes, /Boss ruled .* outside this card \(follow-up follow\): another subsystem/);
});

test('a ruling on its own frees a held ask', async (t) => {
  const f = await floor(t, HELD);
  const r = await f.patch({ reviewVerdicts: RULING });
  assert.equal(r.ok, true, r.reason);
  assert.equal(f.openAsks().length, 1);
  assert.equal(f.get().sendBacks, undefined);
});

test('the Boss records no "false", "fixed", unscoped or unknown verdict', async (t) => {
  const f = await floor(t);
  const bad = [
    { [FINDING]: 'false' }, { [FINDING]: 'fixed' }, { [FINDING]: { verdict: 'real', missed: true } },
    { [FINDING]: { verdict: 'real', card: 'nope', outOfScope: 'x' } },
    { [FINDING]: { verdict: 'real', card: 'c', outOfScope: 'x' } },
    { 'ffffffff#9': RULING[FINDING] }
  ];
  for (const reviewVerdicts of bad) {
    const r = await f.patch({ ...f.ask, reviewVerdicts });
    assert.equal(r.ok, false, JSON.stringify(reviewVerdicts));
    assert.match(r.reason, /Nothing was changed/);
  }
  assert.deepEqual(f.verdicts(), {});
  assert.equal(f.openAsks().length, 0);
  assert.equal(f.get().heldAsk, undefined);
});

test('a worker patch and a rework with verdicts are refused', async (t) => {
  const f = await floor(t);
  const worker = await f.patch({ notesAppend: 'n', reviewVerdicts: RULING }, 'w1');
  assert.equal(worker.ok, false);
  assert.match(worker.reason, /reviewVerdicts/);
  const rework = await f.patch({ rework: { fixes: 'fix it', escalate: false }, reviewVerdicts: RULING });
  assert.equal(rework.ok, false);
  assert.match(rework.reason, /patch of their own/);
  assert.deepEqual(f.verdicts(), {});
});

test('a ruling that clears only one of two findings keeps the ask held', async (t) => {
  const f = await floor(t, { heldAsk: { ...HELD.heldAsk, blockedHead: TIP } }, { findings: 2 });
  const r = await f.patch({ reviewVerdicts: RULING });
  assert.equal(r.ok, true, r.reason);
  assert.equal(f.openAsks().length, 0);
  assert.equal(f.get().heldAsk.entry.q, '**Old ask**');
  assert.equal(f.get().sendBacks, undefined);
});

test('a ruling on a closed card releases nothing', async (t) => {
  const f = await floor(t, HELD);
  const r = await f.patch({ status: 'done', merge: false, reviewVerdicts: RULING });
  assert.equal(r.ok, true, r.reason);
  assert.equal(f.get().status, 'done');
  assert.equal(f.openAsks().length, 0);
});

test('a ruling on work sent back since the ask was held releases nothing', async (t) => {
  const sentBackHead = { head: TIP, at: '2026-12-11T00:00:00Z', by: 'god-1' };
  const f = await floor(t, { heldAsk: { ...HELD.heldAsk, sentBackMark: '0:' }, sendBacks: 1, sentBackHead });
  const r = await f.patch({ reviewVerdicts: RULING });
  assert.equal(r.ok, true, r.reason);
  assert.equal(f.openAsks().length, 0);
});

test('a ruling does not release over commits the review has not judged', async (t) => {
  const f = await floor(t, HELD, { tip: () => 'f'.repeat(40) });
  const r = await f.patch({ reviewVerdicts: RULING });
  assert.equal(r.ok, true, r.reason);
  assert.equal(f.openAsks().length, 0);
});

test('a ruling does not take the card from the worker holding it', async (t) => {
  const f = await floor(t, { ...HELD, status: 'doing' });
  const r = await f.patch({ reviewVerdicts: RULING });
  assert.equal(r.ok, true, r.reason);
  assert.equal(f.openAsks().length, 0);
  assert.ok(f.get().heldAsk);
});

test('after a restart the sweep releases an ask whose ruling is already in the file', async (t) => {
  const f = await floor(t, HELD);
  f.store.writeText(f.verdictsFile, JSON.stringify(RULING));
  await f.hive.sweepHeldAsks(0);
  await settle();
  assert.equal(f.openAsks().length, 1);
  assert.equal(f.get().heldAsk, undefined);
});

test('with no reviewer the Boss verdict reaches the file and frees the ask', async (t) => {
  const f = await floor(t, HELD, { reviewer: false });
  const r = await f.patch({ reviewVerdicts: { [FINDING]: 'false' } });
  assert.equal(r.ok, true, r.reason);
  assert.equal(f.verdicts()[FINDING].verdict, 'false');
  assert.equal(f.openAsks().length, 1);
  assert.equal(f.get().reviewVerdicts[FINDING], 'false');
});

test('with no reviewer a close keeps its verdicts on the card and in the file', async (t) => {
  const f = await floor(t, {}, { reviewer: false });
  const r = await f.patch({ status: 'done', merge: false, reviewVerdicts: { [FINDING]: 'false' } });
  assert.equal(r.ok, true, r.reason);
  assert.equal(f.get().reviewVerdicts[FINDING], 'false');
  assert.equal(f.verdicts()[FINDING].verdict, 'false');
});

test('a new ask that needs no hold replaces the held one, and the sweep does not bring the old one back', async (t) => {
  const f = await floor(t, HELD);
  f.store.writeText(f.verdictsFile, JSON.stringify(RULING));
  const r = await f.patch(f.ask);
  assert.equal(r.ok, true, r.reason);
  await f.hive.sweepHeldAsks(0);
  await settle();
  assert.equal(f.openAsks().length, 1);
  assert.match(f.openAsks()[0].q, /Merge the feature/);
  assert.equal(f.get().heldAsk, undefined);
});

test('a ruling after Lime declined the held ask drops it instead of releasing it', async (t) => {
  const cost = { answers: ['Approve', 'Hold'], tokensAsk: true };
  const f = await floor(t, {
    heldAsk: { ...HELD.heldAsk, entry: { ...HELD.heldAsk.entry, ...cost } },
    humanQA: [{ q: 'Approve the cost?', ...cost, a: 'Hold', answeredAt: '2026-12-11T00:00:00Z' }]
  });
  const r = await f.patch({ reviewVerdicts: RULING });
  assert.equal(r.ok, true, r.reason);
  assert.equal(f.get().heldAsk, undefined);
  assert.equal(f.openAsks().length, 0);
});
