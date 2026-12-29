'use strict';

/**
 * Card camp-unity-result-keeps-worker: a job result moves a pool card back to todo while the worker who
 * submitted the run is not free. If that worker's worktree for the card holds uncommitted changes or unmerged
 * commits, the card is reserved for them (preferredUntil), so no one else starts it on a clean checkout.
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
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-unity-keeps-worker-'));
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
  await hive.ensureAgent({ id: 'w1', name: 'Worker1', provider: 'claude', cwd: home, role: 'Developer' });
  await hive.ensureAgent({ id: 'w2', name: 'Worker2', provider: 'claude', cwd: home, role: 'Developer' });
  fs.writeFileSync(path.join(hive.root(), 'projects.json'), JSON.stringify([{ name: PROJECT, repo, base: BASE }]));
  hive.setLiveAgentSource(() => ['w1']);
  hive.setPoolWorkerUnavailableSource((id) => unavailable.includes(id));
  hive.setFreshStartHook(() => {});
  return { hive, card: () => hive.tasks().tasks.find((c) => c.id === 'c-unity') };
}

const finish = (hive) => assert.equal(hive.recordJobResult({ agentId: 'w1', cardId: 'c-unity', entry: result, move: true }), 'moved');

for (const work of ['dirty', 'unmerged']) {
  test(`a result for a busy worker with ${work} work is held for them and started once their turn ends`, async (t) => {
    const { hive, card } = await floor(t, { work });
    hive.writeTasks([waiting, other]);
    finish(hive);
    assert.equal(card().status, 'todo');
    assert.equal(reservedFor(card(), Date.now()), 'w1');
    const busy = planPoolClaim(hive.tasks().tasks, { workers: [midTurn(), worker('w2')] });
    assert.notEqual(busy?.cardId, 'c-unity', 'nobody else takes it while w1 is mid-turn');
    const ended = hive.tasks().tasks.map((c) => (c.id === 'other' ? { ...c, status: 'done' } : c));
    const claim = planPoolClaim(ended, { workers: [worker('w1', { dormant: false, live: true, idle: true }), worker('w2')] });
    assert.equal(claim?.cardId, 'c-unity');
    assert.equal(claim?.assignee, 'w1');
  });
}

test('the sweep reserves too when the worker turns busy after the result', async (t) => {
  const { hive, card } = await floor(t, { work: 'dirty' });
  hive.writeTasks([waiting]);
  finish(hive);
  assert.equal(card().assignee, 'w1');
  hive.writeTasks([card(), other]);
  assert.deepEqual(hive.reclaimUnavailablePoolCards(), ['c-unity']);
  assert.equal(reservedFor(card(), Date.now()), 'w1');
});

test('an unavailable worker holds nothing', async (t) => {
  const { hive, card } = await floor(t, { work: 'dirty', unavailable: ['w1'] });
  hive.writeTasks([waiting]);
  finish(hive);
  assert.ok(!card().assignee);
  assert.equal(reservedFor(card(), Date.now()), null);
});

test('a clean worktree with nothing unmerged goes to whoever is free', async (t) => {
  const { hive, card } = await floor(t, { work: 'none' });
  hive.writeTasks([waiting, other]);
  finish(hive);
  assert.equal(reservedFor(card(), Date.now()), null);
  assert.equal(planPoolClaim(hive.tasks().tasks, { workers: [midTurn(), worker('w2')] })?.assignee, 'w2');
});

for (const othersWork of ['dirty', 'unmerged']) {
  test(`another worker's ${othersWork} work for the card does not hold it for the submitter`, async (t) => {
    const { hive, card } = await floor(t, { work: 'none', othersWork });
    hive.writeTasks([waiting, other]);
    finish(hive);
    assert.equal(card().status, 'todo');
    assert.equal(card().preferredAssignee, undefined);
    assert.equal(card().preferredUntil, undefined);
  });
}

// The second route (Boss note): a merge-review rework with escalation re-queued a card while its worker was still
// mid-turn on the fix, and another worker was started on it.
const inReview = { ...waiting, status: 'doing', review: { head: 'abc1234' } };
const rework = { id: 'r1', from: 'harness', to: 'w1', act: 'inform', subject: 'review found issues', body: 'fix them', rework: 'c-unity', escalate: { reason: 'wrong approach' } };

for (const work of ['dirty', 'unmerged', 'none']) {
  test(`a rework that re-queues a card with ${work} work ${work === 'none' ? 'holds it for nobody' : 'keeps it with its worker'}`, async (t) => {
    const { hive, card } = await floor(t, { work });
    hive.writeTasks([inReview, other]);
    assert.equal(hive.applyRework('harness', rework).requeued, true);
    assert.equal(card().escalation.reason, 'wrong approach');
    const holder = work === 'none' ? null : 'w1';
    assert.equal(reservedFor(card(), Date.now()), holder);
    const busy = planPoolClaim(hive.tasks().tasks, { workers: [midTurn(), worker('w2')] });
    assert.equal(busy?.cardId === 'c-unity' ? busy.assignee : null, work === 'none' ? 'w2' : null);
    if (!holder) return;
    const ended = hive.tasks().tasks.map((c) => (c.id === 'other' ? { ...c, status: 'done' } : c));
    const claim = planPoolClaim(ended, { workers: [worker('w1', { dormant: false, live: true, idle: true }), worker('w2')] });
    assert.equal(claim?.assignee, holder);
  });
}
