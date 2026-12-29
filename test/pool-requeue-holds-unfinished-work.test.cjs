'use strict';

/**
 * Card camp-answered-ask-drops-unfinished-work: every re-queue of a pool card holds it for the worker whose
 * checkout alone has its work. requeuePoolCard applies the hold itself, so no caller can forget it.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { planPoolClaim } = loadTs('src/main/poolAssignment.ts');
const { reservedFor } = loadTs('src/shared/poolCard.ts');

const PROJECT = 'PokeCamp';
const BASE = 'lime/local';
const NOW = new Date().toISOString();

const git = (...args) => {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
};

const base = { dependsOn: [], priority: 'high', createdAt: NOW, project: PROJECT, kind: 'code', assignment: 'pool' };
const waiting = { ...base, id: 'c-unity', title: 'Unity card', status: 'blocked', assignee: 'w1', claimId: 'k', claimedAt: NOW, claimStartedAt: NOW, startedAt: NOW };
const other = { ...base, id: 'other', title: 'Other card', status: 'doing', assignee: 'w1' };
const result = { id: 'run-1', kind: 'unity', ok: true, summary: 'passed', logPath: null, resultPath: '/nowhere/result.json', finishedAt: NOW };

const worker = (id, extra = {}) => ({ id, dormant: true, restorable: true, role: 'Developer', kinds: ['code'], projects: [PROJECT], ...extra });
const midTurn = () => worker('w1', { dormant: false, live: true, idle: false });

async function floor(t, { work, othersWork = 'none', unavailable = [] } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-requeue-hold-'));
  t.after(() => rmTree(home));
  const scratch = path.join(home, 'scratch');
  const before = process.env.MD_HIVE_SCRATCH_ROOT;
  process.env.MD_HIVE_SCRATCH_ROOT = scratch;
  t.after(() => { if (before === undefined) delete process.env.MD_HIVE_SCRATCH_ROOT; else process.env.MD_HIVE_SCRATCH_ROOT = before; });
  const repo = path.join(home, 'repo');
  git('init', '-q', '-b', BASE, repo);
  fs.writeFileSync(path.join(repo, 'base.txt'), 'base\n');
  git('-C', repo, 'add', '.');
  git('-C', repo, 'commit', '-qm', 'base');
  const checkout = (id, branch, state) => {
    const clone = path.join(scratch, id, 'repo-c-unity');
    git('-C', repo, 'worktree', 'add', '-q', '-b', branch, clone, BASE);
    if (state === 'dirty' || state === 'unmerged') fs.writeFileSync(path.join(clone, 'fix.txt'), 'fix\n');
    if (state === 'unmerged') { git('-C', clone, 'add', '.'); git('-C', clone, 'commit', '-qm', 'fix'); }
  };
  checkout('w1', 'worker1/c-unity', work);
  if (othersWork !== 'none') checkout('w2', 'worker2/c-unity', othersWork);
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker1', provider: 'claude', cwd: home, role: 'Developer' });
  await hive.ensureAgent({ id: 'w2', name: 'Worker2', provider: 'claude', cwd: home, role: 'Developer' });
  fs.writeFileSync(path.join(hive.root(), 'projects.json'), JSON.stringify([{ name: PROJECT, repo, base: BASE }]));
  hive.setLiveAgentSource(() => ['w1']);
  hive.setPoolWorkerUnavailableSource((id) => unavailable.includes(id));
  hive.setFreshStartHook(() => {});
  return { hive, card: () => hive.tasks().tasks.find((c) => c.id === 'c-unity') };
}

const asked = { ...waiting, status: 'todo', claimId: undefined, humanQA: [{ q: 'A or B?', a: 'B', answeredAt: NOW }] };
const answer = (hive) => hive.routeHumanAnswer('c-unity', 'A or B?', 'B');
const claimWhileBusy = (hive) => planPoolClaim(hive.tasks().tasks, { workers: [midTurn(), worker('w2')] });

for (const work of ['dirty', 'unmerged']) {
  test(`an answered ask on a busy worker's card with ${work} work is held for them`, async (t) => {
    const { hive, card } = await floor(t, { work });
    hive.writeTasks([asked, other]);
    answer(hive);
    assert.equal(card().assignee, '');
    assert.equal(reservedFor(card(), Date.now()), 'w1');
    assert.notEqual(claimWhileBusy(hive)?.cardId, 'c-unity', 'nobody else takes it while w1 is mid-turn');
  });
}

test('an answered ask on a clean card frees it', async (t) => {
  const { hive, card } = await floor(t, { work: 'none' });
  hive.writeTasks([asked, other]);
  answer(hive);
  assert.equal(reservedFor(card(), Date.now()), null);
  assert.equal(claimWhileBusy(hive)?.assignee, 'w2');
});

test('an answered ask for an unavailable worker frees the card', async (t) => {
  const { hive, card } = await floor(t, { work: 'dirty', unavailable: ['w1'] });
  hive.writeTasks([asked]);
  answer(hive);
  assert.equal(card().assignee, '');
  assert.equal(reservedFor(card(), Date.now()), null);
});

// A handed-off card has no assignee, only handedOff.by (card 3523). Lime's change request on its merge ask spends the
// approve action, so the card stops waiting and goes back to the pool.
const CHANGE = 'change the color to red';
const released = {
  ...asked, assignee: undefined, handedOff: { by: 'w1', at: NOW }, humanQA: [{ q: 'A or B?', a: CHANGE, answeredAt: NOW }],
  approveAction: { type: 'merge', repo: '/r', worktree: '/w', branch: 'worker1/c-unity', target: BASE, head: 'abc1234', q: 'A or B?', tokensAtAsk: null }
};

test('a change request on a handed-off card with unfinished work holds it for its author', async (t) => {
  const { hive, card } = await floor(t, { work: 'dirty' });
  hive.writeTasks([released, other]);
  hive.routeHumanAnswer('c-unity', 'A or B?', CHANGE);
  assert.equal(card().assignee, '');
  assert.equal(reservedFor(card(), Date.now()), 'w1');
});

// releasedBy names the worker the harness released a card from.
const dropped = { ...asked, assignee: undefined, releasedBy: 'w1' };

for (const archived of [false, true]) {
  test(`a re-queue with no hold argument ${archived ? 'holds nothing for an archived worker' : 'holds the card'}`, async (t) => {
    const { hive, card } = await floor(t, { work: 'dirty' });
    if (archived) assert.equal(hive.setArchived('w1', true, { caller: 'done-release', reason: 'gone' }), true);
    hive.writeTasks([dropped, other]);
    assert.equal(hive.requeuePoolCard('c-unity', 'back'), true);
    assert.equal(reservedFor(card(), Date.now()), archived ? null : 'w1');
  });
}

test("a caller's own reservation is kept, not cut to the park window", async (t) => {
  const { hive, card } = await floor(t, { work: 'dirty' });
  hive.writeTasks([asked, other]);
  const until = new Date(Date.now() + 24 * 3600_000).toISOString();
  hive.requeuePoolCard('c-unity', 'declined', { preferredAssignee: 'w1', preferredUntil: until });
  assert.equal(card().preferredUntil, until);
});

test('the reclaim sweep leaves a boss-held card and its held done alone', async (t) => {
  const { hive, card } = await floor(t, { work: 'dirty' });
  const review = { by: 'boss', stage: 'boss-held', head: 'abc123', done: { act: 'done', from: 'w1' } };
  // Written past writeTasks, which releases a waiting card: the assigned shape must survive the sweep too.
  hive.writeTasks([asked, other]);
  const file = path.join(hive.root(), 'tasks.json');
  const ledger = JSON.parse(fs.readFileSync(file, 'utf8'));
  Object.assign(ledger.tasks.find((c) => c.id === 'c-unity'), { assignee: 'w1', heldAnswer: true, review, bossTriage: { waitingOn: 'boss' } });
  fs.writeFileSync(file, JSON.stringify(ledger));
  assert.deepEqual(hive.reclaimUnavailablePoolCards(), []);
  assert.equal(card().assignee, 'w1');
  assert.deepEqual(card().review, review);
});

test("a Boss rework that names another worker than the card's author holds the card for the one with the work", async (t) => {
  const { hive, card } = await floor(t, { work: 'none', othersWork: 'dirty' });
  hive.writeTasks([{ ...asked, assignee: undefined, releasedBy: 'w1', humanQA: undefined }]);
  const out = hive.applyRework('god-1', hive.normalize({ to: 'w2', act: 'inform', subject: 'Rework', body: 'x', rework: 'c-unity', escalate: false }, 'god-1'));
  assert.ok(out.ok, out.reason);
  assert.equal(reservedFor(card(), Date.now()), 'w2');
});

// The only trace of the author: the done under review, or the branch's namespace.
for (const [trace, fields] of [
  ['done under review', { review: { by: 'boss', done: { act: 'done', from: 'w1' } } }],
  ['branch namespace', { branch: 'worker1/c-unity', review: { by: 'boss' } }]
]) {
  test(`a review wait routed to the pool holds the card for the worker traced by the ${trace}`, async (t) => {
    const { hive, card } = await floor(t, { work: 'dirty' });
    // Written past writeTasks, so the ownerless waiting card keeps exactly this shape.
    hive.writeTasks([other]);
    const file = path.join(hive.root(), 'tasks.json');
    const ledger = JSON.parse(fs.readFileSync(file, 'utf8'));
    ledger.tasks.push({ ...asked, assignee: undefined, humanQA: undefined, ...fields });
    fs.writeFileSync(file, JSON.stringify(ledger));
    assert.equal(hive.routeReviewWait('c-unity', { cause: 'tests-ready' }), 'pool');
    assert.equal(card().review, undefined);
    assert.equal(reservedFor(card(), Date.now()), 'w1');
    assert.notEqual(claimWhileBusy(hive)?.cardId, 'c-unity');
  });
}
