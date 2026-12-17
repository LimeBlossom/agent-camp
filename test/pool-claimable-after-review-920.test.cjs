'use strict';

// Card 920 rows (copied fixtures from card 5567): a late reviewPassed on a live pool card, whatever exit left it, is cleared by the pre-plan sweep. Card 5567: Hive.settleStalePassedReviews runs in the pool pass before planPoolClaim. It closes landed reviews in one
// compare-and-set ledger write that also leaves a passedReviewCloseout marker, cleans the worktree and branch, then
// clears the marker; every other waiting pool card holding reviewPassed goes back into the pool.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { stageCampSuite } = require('../test-support/camp-merge-suite.cjs');
const { TARGET, PRUNED_HEAD, git, gitRunner, campRepo } = require('../test-support/passed-review-5567.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { poolWorkError } = loadTs('src/shared/poolCard.ts');
const { poolStallCauses, planPoolClaim } = loadTs('src/main/poolAssignment.ts');

const NOW = '2026-12-12T16:00:00Z';
const TWO_STEPS = [{ title: 'tests', kind: 'code' }, { title: 'implement', kind: 'code' }];

function card(id, rp, extra = {}) {
  return { id, title: 'Card ' + id, status: 'todo', assignment: 'pool', project: 'PokeCamp', kind: 'code', tests: false, dependsOn: [], createdAt: NOW, updatedAt: NOW, reviewPassed: rp, ...extra };
}

async function floor(t, tasksOf, { git: gitDep } = {}) {
  const f = campRepo(t);
  const home = path.join(f.root, 'home');
  fs.mkdirSync(home);
  const hive = await openHive(home, f, gitDep);
  hive.writeTasks(tasksOf(f));
  return { f, home, hive, ...views(home, hive) };
}

async function openHive(home, f, gitDep) {
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker1', provider: 'claude', cwd: home, role: 'Developer' });
  await hive.ensureAgent({ id: 'w2', name: 'Worker2', provider: 'claude', cwd: home, role: 'Developer' });
  // The hive's own auto-commit is not under test and stalls under load.
  rmTree(path.join(home, 'hive', '.git'));
  hive.setLiveAgentSource(() => ['w1', 'w2']);
  hive.setFfMergeDeps({ repos: { Camp: f.repo }, ...(gitDep ? { git: gitDep } : {}) });
  hive.setApprovedMergeDeps({ scratchRoot: f.scratch, cleanup: () => true });
  return hive;
}

function views(home, hive) {
  const get = (id) => hive.tasks().tasks.find((c) => c.id === id);
  const logs = (kind) => {
    const p = path.join(home, 'hive', 'log.jsonl');
    if (!fs.existsSync(p)) return [];
    return fs.readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return {}; } }).filter((r) => r.kind === kind);
  };
  return { get, logs };
}

const WORKER = { kinds: ['code', 'research'], projects: ['PokeCamp'], needs: [], dormant: true, restorable: true };
const STATE = { workers: [{ id: 'w1', ...WORKER }, { id: 'w2', ...WORKER }] };

test('a stale review is cleared, pooled with the live worker preferred, and planPoolClaim picks it', async (t) => {
  const { hive, get, logs } = await floor(t, (f) => [card('stale', f.rp)]);
  await hive.settleStalePassedReviews();
  const c = get('stale');
  assert.equal(c.status, 'todo');
  assert.equal(c.reviewPassed, undefined);
  assert.equal(c.preferredAssignee, 'w1');
  assert.equal(logs('passed-review-cleared').filter((r) => r.id === 'stale').length, 1);
  const plan = planPoolClaim(hive.tasks().tasks, STATE);
  assert.ok(JSON.stringify(plan).includes('stale'), 'the pool claims it: ' + JSON.stringify(plan));
});

test('moved-on card cleared and planPoolClaim picks it; at-tip card gets preferredAssignee of a live worker; removed agent worktree: no preferredAssignee', async (t) => {
  const { hive, get } = await floor(t, (f) => {
    const atTip = { ...f.rp };
    f.moveOn();
    return [
      card('moved', atTip),
      card('removed', { ...atTip, worktree: path.join(f.scratch, 'ghost', 'camp-5567') }),
      card('tip', { ...atTip, head: git(f.wt, 'rev-parse', 'HEAD') })
    ];
  });
  await hive.settleStalePassedReviews();
  for (const id of ['moved', 'removed', 'tip']) assert.equal(get(id).reviewPassed, undefined, id);
  assert.equal(get('tip').preferredAssignee, 'w1');
  assert.equal(get('removed').preferredAssignee, undefined);
  assert.ok(JSON.stringify(planPoolClaim(hive.tasks().tasks, STATE)).includes('moved'), 'the pool claims the moved-on card');
});

