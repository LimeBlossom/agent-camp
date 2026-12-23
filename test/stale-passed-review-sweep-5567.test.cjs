'use strict';

// Card 5567: Hive.settleStalePassedReviews runs in the pool pass before planPoolClaim. It closes landed reviews in one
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

test('a landed review on its last step closes the card, cleans its worktree and clears the marker', async (t) => {
  const { f, hive, get, logs } = await floor(t, (f) => { f.land(); return [card('landed', f.rp, { workerWait: { since: NOW } }), card('dep', undefined, { dependsOn: ['landed'] }), card('held', undefined, { status: 'blocked', blockedReason: 'dependsOn', dependsOn: ['landed'] }), card('rev', undefined, { assignment: undefined, reviewOf: { card: 'landed', findings: [] } })]; });
  await hive.settleStalePassedReviews();
  const c = get('landed');
  assert.equal(c.status, 'done');
  assert.equal(c.reviewPassed, undefined);
  assert.equal(c.passedReviewCloseout, undefined, 'marker cleared after closeout');
  assert.match(String(c.notes ?? ''), /5567/);
  assert.equal(fs.existsSync(f.wt), false, 'worktree removed');
  assert.equal(git(f.repo, 'branch', '--list', f.rp.branch), '', 'branch removed');
  assert.equal(logs('passed-review-landed').filter((r) => r.id === 'landed').length, 1);
  assert.equal(poolWorkError(get('dep')), undefined, 'the dependent is pool work once its dependency is done');
  assert.equal(get('held').status, 'todo', 'a card blocked on the landed card is unblocked, as a normal close does');
  assert.ok(c.doneAt, 'the close stamps doneAt as patchTask does');
  assert.equal(c.workerWait, undefined, 'a closed card waits on nothing');
  assert.equal(get('rev').status, 'done', 'an open review card of the closed card is closed');
});

test('a branch reset to base after a passed review at an unlanded head is not closed and keeps its branch', async (t) => {
  const { f, hive, get, logs } = await floor(t, (f) => { f.resetToBase(); return [card('reset', f.rp)]; });
  await hive.settleStalePassedReviews();
  const c = get('reset');
  assert.equal(c.status, 'todo');
  assert.equal(c.passedReviewCloseout, undefined);
  assert.equal(logs('passed-review-landed').length, 0);
  assert.notEqual(git(f.repo, 'branch', '--list', f.rp.branch), '', 'branch kept');
  assert.equal(git(f.repo, 'cat-file', '-t', f.head), 'commit', 'the reviewed head is still reachable');
});

test('a legacy landed review on a stepped card is cleared and the card is claimable, not closed', async (t) => {
  const { hive, get } = await floor(t, (f) => {
    f.land();
    return [card('legacy', f.rp, { tests: undefined, steps: TWO_STEPS, testsReady: { branch: f.rp.branch, worktree: f.wt, head: f.base, then: 'handoff', uncovered: [], declaredAt: NOW } })];
  });
  await hive.settleStalePassedReviews();
  const c = get('legacy');
  assert.equal(c.status, 'todo');
  assert.equal(c.reviewPassed, undefined);
  assert.equal(poolWorkError(c), undefined);
});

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

test('a review whose agent is not a known worker leaves preferredAssignee unset', async (t) => {
  const { hive, get } = await floor(t, (f) => [card('ghost', { ...f.rp, worktree: path.join(f.scratch, 'ghost', 'camp-5567') })]);
  await hive.settleStalePassedReviews();
  assert.equal(get('ghost').reviewPassed, undefined);
  assert.equal(get('ghost').preferredAssignee, undefined);
});

test('a branch and head that are both gone clear the review on the first pass', async (t) => {
  const { hive, get, logs } = await floor(t, (f) => { f.deleteBranch(); return [card('gone', { ...f.rp, head: PRUNED_HEAD })]; });
  await hive.settleStalePassedReviews();
  assert.equal(get('gone').reviewPassed, undefined);
  assert.equal(get('gone').status, 'todo');
  assert.match(String(get('gone').notes ?? ''), /gone/);
  assert.equal(logs('passed-review-gone').length, 1);
});

test('a card changed between classify and write is skipped by the compare-and-set', async (t) => {
  let hiveRef = null;
  let fresh = null;
  let fired = false;
  const racing = (cwd, args) => {
    if (!fired && hiveRef) {
      fired = true;
      const tasks = hiveRef.tasks().tasks.map((c) => c.id === 'repatched' ? { ...c, reviewPassed: fresh, updatedAt: '2026-12-12T16:05:00Z' }
        : c.id === 'claimed' ? { ...c, status: 'doing', assignee: 'w2', claimId: 'claim-x', updatedAt: '2026-12-12T16:05:00Z' } : c);
      hiveRef.writeTasks(tasks);
    }
    return gitRunner(cwd, args);
  };
  const { f, hive, get, logs } = await floor(t, (f) => { f.land(); return [card('repatched', f.rp), card('claimed', f.rp)]; }, { git: racing });
  fresh = { ...f.rp, head: f.head, step: 1 };
  hiveRef = hive;
  await hive.settleStalePassedReviews();
  assert.deepEqual(get('repatched').reviewPassed, fresh, "the Boss's fresh review survives");
  assert.equal(get('claimed').status, 'doing', 'a claimed card is not closed');
  assert.equal(get('claimed').assignee, 'w2');
  assert.ok(logs('passed-review-sweep-skipped').length >= 2);
});

test('a git error leaves the card for the next pass, which settles it', async (t) => {
  let broken = true;
  const flaky = (cwd, args) => { if (broken) throw new Error('index.lock exists'); return gitRunner(cwd, args); };
  const { f, hive, get } = await floor(t, (f) => { f.land(); return [card('flaky', f.rp)]; }, { git: flaky });
  await hive.settleStalePassedReviews();
  assert.deepEqual(get('flaky').reviewPassed, f.rp, 'untouched while git fails');
  broken = false;
  await hive.settleStalePassedReviews();
  assert.equal(get('flaky').status, 'done');
});

test('a restart after the close write reruns the closeout from the marker', async (t) => {
  const { f, home } = await floor(t, (f) => [card('marked', undefined, { status: 'done', notes: "passed review's commits already in lime/local (card 5567)", passedReviewCloseout: { ...f.rp } })]);
  f.land();
  const hive = await openHive(home, f);
  const { get } = views(home, hive);
  await hive.settleStalePassedReviews();
  assert.equal(get('marked').passedReviewCloseout, undefined);
  assert.equal(fs.existsSync(f.wt), false, 'worktree cleaned on the retry');
  assert.equal((String(get('marked').notes).match(/5567/g) ?? []).length, 1, 'no second done note');
});

test('a marker on a worktree an open card now uses keeps the worktree and the marker, so the next pass retries', async (t) => {
  const { f, hive, get, logs } = await floor(t, (f) => [
    card('marked', undefined, { status: 'done', passedReviewCloseout: { ...f.rp } }),
    card('reuser', undefined, { status: 'doing', assignee: 'w1', brief: 'Branch ' + f.rp.branch + ' (worktree ' + f.wt + ')', branch: f.rp.branch })
  ]);
  await hive.settleStalePassedReviews();
  assert.deepEqual(get('marked').passedReviewCloseout, f.rp, 'marker kept until the branch is removed');
  assert.equal(fs.existsSync(f.wt), true, 'worktree kept');
  assert.equal(logs('passed-review-closeout-kept').length, 1);
});

test('a kept closeout whose merge the card already records writes no ledger, and is not tried again on the next pass', async (t) => {
  const { f, hive, get, logs } = await floor(t, (f) => [
    card('marked', undefined, { status: 'done', passedReviewCloseout: { ...f.rp }, merges: [{ sha: f.head, repo: f.repo, target: TARGET }] }),
    card('reuser', undefined, { status: 'doing', assignee: 'w1', brief: 'Branch ' + f.rp.branch + ' (worktree ' + f.wt + ')', branch: f.rp.branch })
  ]);
  let ledgerWrites = 0;
  hive.onPoolLedgerChange(() => { ledgerWrites++; });
  await hive.settleStalePassedReviews();
  assert.equal(ledgerWrites, 0, 'a write here schedules another pass, which would write again');
  assert.equal(get('marked').updatedAt, NOW);
  assert.deepEqual(get('marked').passedReviewCloseout, f.rp);
  await hive.settleStalePassedReviews();
  assert.equal(logs('passed-review-closeout-kept').length, 1, 'the second pass leaves the kept worktree alone');
  hive.keptCloseoutAt.clear();
  await hive.settleStalePassedReviews();
  assert.equal(logs('passed-review-closeout-kept').length, 2, 'it is tried again once the wait is over');
});

test('a repeat pass writes nothing, and the stall mail lists no passed-review group', async (t) => {
  const { hive } = await floor(t, (f) => [card('stale', f.rp), card('also', f.rp, { id: 'also' })]);
  assert.ok(poolStallCauses(hive.tasks().tasks, STATE).some((c) => /passed review/.test(c)), 'the group is listed before the sweep');
  await hive.settleStalePassedReviews();
  const after = JSON.stringify(hive.tasks().tasks);
  await hive.settleStalePassedReviews();
  assert.equal(JSON.stringify(hive.tasks().tasks), after);
  assert.equal(poolStallCauses(hive.tasks().tasks, STATE).filter((c) => /passed review/.test(c)).length, 0);
});

test('assigned, doing and blocked cards keep their passed review', async (t) => {
  const { f, hive, get } = await floor(t, (f) => { f.land(); return [
    card('assigned', f.rp, { assignee: 'w2' }),
    card('doing', f.rp, { status: 'doing', assignee: 'w2', claimId: 'c1' }),
    card('blocked', f.rp, { status: 'blocked' })
  ]; });
  await hive.settleStalePassedReviews();
  for (const id of ['assigned', 'doing', 'blocked']) assert.deepEqual(get(id).reviewPassed, f.rp, id);
});

test("a Boss patch of reviewPassed on a stepped card stamps the card's current step", async (t) => {
  const { f, home, hive, get } = await floor(t, (f) => [card('stamp', undefined, { status: 'doing', assignee: 'w1', tests: undefined, steps: TWO_STEPS, testsReady: { branch: f.rp.branch, worktree: f.wt, head: f.head, then: 'handoff', uncovered: [], declaredAt: NOW } })]);
  const out = path.join(home, 'hive', 'agents', 'god', 'outbox');
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, 'rp.json'), JSON.stringify({ to: 'harness', act: 'task-patch', body: { id: 'stamp', reviewPassed: f.rp } }));
  await hive.routeSettled();
  assert.equal(get('stamp').reviewPassed?.head, f.head, 'the Boss patch landed');
  assert.equal(get('stamp').reviewPassed.step, 2);
});
