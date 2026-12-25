'use strict';

// A card started by one worker and finished by another on the first worker's branch closed "nothing to merge" with that
// branch unmerged: task-20261222005727-600 (12-22: done at d553f6858, accept at 5031e0995) and task-20261222084432-635.
// The parked done was lost, so its review opened with no branch and no head, and any accept closed the card.
require('../test-support/fixture-identity.cjs');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { until } = require('../test-support/wait.cjs');
const { logRows } = require('../test-support/hive-log.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { PENDING_GRACE_MS } = loadTs('src/main/reviewWaitRoute.ts');

const ID = 'task-20261222005727-600';
const STARTER = 'grookey-a1';
const FINISHER = 'charmander-b2';
const REVIEWER = 'sprig';
const BRANCH = `grookey/${ID}`;
const TOKENS = { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'worker', reason: 'fixture' };
const CLEAN = { ok: true, skipped: false, blocking: [], nonBlocking: [], findings: [] };

const git = (...args) => {
  const r = spawnSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error('git ' + args.join(' ') + ': ' + (r.stderr || r.stdout));
  return r.stdout.trim();
};
const commit = (dir, rel, text) => {
  const full = path.join(dir, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, text);
  git('-C', dir, 'add', rel);
  git('-C', dir, 'commit', '-qm', rel);
  return git('-C', dir, 'rev-parse', 'HEAD');
};

/** A WWR repo on master with the starter's branch two commits ahead: the first draft, then the finisher's rework. */
async function floor(t, card = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-handed-off-accept-'));
  t.after(() => rmTree(tmp));
  const repo = path.join(tmp, 'project-repo');
  const scratch = path.join(tmp, 'scratch');
  const home = path.join(tmp, 'home');
  fs.mkdirSync(home);
  git('init', '-q', '-b', 'master', repo);
  commit(repo, 'base.txt', 'base\n');
  commit(repo, 'test/ok.test.cjs', "require('node:test')('ok', () => {});\n");
  const wt = path.join(scratch, STARTER, 'work');
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  git('-C', repo, 'worktree', 'add', '-q', '-b', BRANCH, wt);
  const draft = commit(wt, 'src/draft.txt', 'draft\n');
  const tip = commit(wt, 'src/rework.txt', 'rework\n');

  const hive = new HiveManager(() => home);
  t.after(() => hive.stopRouter?.());
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  const root = path.join(home, 'hive');
  fs.writeFileSync(path.join(root, 'projects.json'), JSON.stringify([{ name: 'WWR', repo, base: 'master' }]));
  await hive.ensureAgent({ id: STARTER, name: 'Grookey', provider: 'claude', cwd: home });
  await hive.ensureAgent({ id: FINISHER, name: 'Charmander', provider: 'claude', cwd: home });
  await hive.ensureAgent({ id: REVIEWER, name: 'Sprigatito', provider: 'claude', cwd: home, role: 'Code Reviewer' });
  hive.gateConflictResolver = async () => ({ ok: false, reason: 'no resolver in the fixture', files: [], rounds: 0, durationMs: 0 });
  hive.gtSuiteRunner = async () => ({ ok: true, line: 'wwr gate green' });
  hive.setFfMergeDeps({ scratchRoot: scratch });
  hive.setApprovedMergeDeps({ scratchRoot: scratch, cleanup: () => false });
  hive.setMergeReviewer({ reviewBranch: async () => CLEAN });
  hive.writeTasks([{
    id: ID, title: 'Handed-off card', assignee: FINISHER, status: 'doing', project: 'WWR', kind: 'code', steps: [{ title: 'work', kind: 'code' }],
    tokens: TOKENS, dependsOn: [], createdAt: '2026-12-22T06:57:27Z', description: 'Work:\n1. Add the file', brief: 'x', notes: '', result: '', ...card
  }]);

  const f = { hive, repo, wt, draft, tip };
  f.card = () => hive.readLedger().find((c) => c.id === ID);
  f.openReview = () => hive.readLedger().find((c) => c.reviewOf?.card === ID && c.status !== 'done');
  f.landed = (sha) => spawnSync('git', ['-C', repo, 'merge-base', '--is-ancestor', sha, 'refs/heads/master']).status === 0;
  f.closedNothing = () => f.card().status === 'done' && /nothing to merge/i.test(String(f.card().result));
  f.report = (head) => ({ card: ID, head, verdict: 'accept', fixes: [], escalate: false, coverage: [{ step: 1, evidence: 'file added' }], tokens: TOKENS, leftovers: [] });
  f.done = () => ({
    id: 'done-1', from: FINISHER, to: 'god-1', act: 'done', subject: `${ID} done`, cardId: ID, timestamp: new Date().toISOString(),
    body: `Branch: ${BRANCH} @ ${tip}\nnode --test test/ok.test.cjs: 1 passed, 0 failed\nTokens: adds nothing, removes nothing, net: same.`
  });
  /** The reviewer's typed report through its outbox; resolves once the router has archived it. */
  f.send = async (head) => {
    const dir = path.join(root, 'agents', REVIEWER, 'outbox');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `report-${head.slice(0, 7)}.json`);
    fs.writeFileSync(file, JSON.stringify({ to: 'boss', act: 'done', cardId: f.openReview().id, subject: `review ${ID}`, body: 'typed review attached', review: f.report(head) }));
    await until(async () => { await hive.routeSettled(); return !fs.existsSync(file); });
  };
  /** Past the grace window the sweep hands a parked done's wait to a reviewer. */
  f.sweep = () => {
    hive.patchTask(ID, { review: { ...f.card().review, requestedAt: new Date(Date.now() - PENDING_GRACE_MS - 60000).toISOString() } });
    hive.rerouteBareReviews();
  };
  return f;
}

test('the replayed 600 sequence: the review opens at the head the done names, and only an accept of it merges and closes', async (t) => {
  const f = await floor(t);
  f.hive.autoBlockOnDone(FINISHER, f.done());
  assert.equal(f.card().review?.cause, 'done-auto-block', 'the done parked the card');
  assert.match(String(f.card().review?.done?.body), new RegExp(BRANCH), 'the park keeps its done');

  f.sweep();
  const rc = f.openReview();
  assert.ok(rc, 'the sweep opened a review');
  assert.equal(rc.reviewOf.branch, BRANCH);
  assert.equal(rc.reviewOf.head, f.tip);

  await f.send(f.draft);
  assert.notEqual(f.card().status, 'done', 'an accept of the head before the rework closes nothing');
  assert.equal(f.card().reviewPassed, undefined);
  assert.equal(f.landed(f.draft), false, 'and merges nothing');
  assert.equal(f.openReview()?.reviewOf.head, f.tip, 'the review of the tip stays open');

  await f.send(f.tip);
  await until(async () => { await f.hive.routeSettled(); return f.card().status === 'done'; });
  assert.equal(f.closedNothing(), false, String(f.card().result));
  assert.ok(f.landed(f.tip), 'the accepted branch is on master');
});

test('the 635 case: a wait that lost its done still opens at the card\'s one unmerged branch', async (t) => {
  const f = await floor(t, { review: { by: 'camp-route', cause: 'gate-lost', requestedAt: '2026-12-22T13:00:00.000Z' } });
  f.hive.rerouteBareReviews();
  assert.equal(f.openReview()?.reviewOf.branch, BRANCH);
  assert.equal(f.openReview()?.reviewOf.head, f.tip);
});

for (const [name, withDone] of [['a done that names the branch', true], ['no done kept', false]]) {
  test(`an accept on a review opened with no head, ${name}: another head neither closes nor merges the card`, async (t) => {
    const f = await floor(t);
    const { from, subject, body } = f.done();
    const reviewOf = { card: ID, round: 1, findings: [] };
    const rc = { id: 'rv-headless', title: 'Review', kind: 'review', assignee: REVIEWER, status: 'done', project: 'WWR', dependsOn: [], createdAt: '2026-12-22T11:32:00Z', reviewOf };
    f.hive.writeTasks([...f.hive.readLedger(), rc]);
    f.hive.patchTask(ID, { review: { by: REVIEWER, requestedAt: '2026-12-22T11:32:00Z', stage: 'reviewer', round: 1, reviewCard: rc.id, ...(withDone ? { done: { from, subject, body } } : {}) } });
    f.hive.replayReviewedDone = () => {}; // the merge itself is the first test's; this one reads what the accept recorded

    f.hive.reviewAccept(f.card(), rc, f.report(f.draft), REVIEWER);
    assert.notEqual(f.card().status, 'done');
    assert.equal(f.card().reviewPassed, undefined, 'no head the reviewer did not judge is passed');
    const next = f.openReview();
    assert.equal(next?.reviewOf.branch, BRANCH);
    assert.equal(next?.reviewOf.head, f.tip, 'a review of the unmerged head opens instead');

    f.hive.reviewAccept(f.card(), rc, f.report(f.tip), REVIEWER);
    assert.notEqual(f.card().status, 'done', 'the accept of the tip merges; it does not close over the branch');
    assert.equal(f.card().branch, BRANCH);
    assert.equal(f.card().reviewPassed?.head, f.tip);
  });
}

test('a card whose handed-off branch already landed still closes as nothing to merge', async (t) => {
  const f = await floor(t);
  git('-C', f.repo, 'merge', '-q', '--ff-only', BRANCH);
  const rc = { id: 'rv-headless', reviewOf: { card: ID, round: 1, findings: [] } };
  f.hive.reviewAccept(f.card(), rc, f.report(f.tip), REVIEWER);
  assert.equal(f.closedNothing(), true, String(f.card().status));
});

/** A second worker's branch for the card: from master (diverged from the starter's), or on top of it (stacked).
 *  Its done names both. */
function secondBranch(f, from) {
  const branch = `bulbasaur/${ID}`;
  const wt = path.join(path.dirname(path.dirname(f.wt)), 'second');
  git('-C', f.repo, 'worktree', 'add', '-q', '-b', branch, wt, from);
  const head = commit(wt, 'src/second.txt', 'second\n');
  return { branch, head, done: alsoNames(f, branch, head) };
}
function alsoNames(f, branch, head) {
  const done = f.done();
  const [starter, ...rest] = done.body.split('\n');
  return { ...done, body: [starter, `Branch: ${branch} @ ${head}`, ...rest].join('\n') };
}

for (const [name, from] of [['two diverged branches', 'master'], ['a branch stacked on the one reviewed', BRANCH]]) {
  test(`a done that names ${name}: the accept holds the card, naming the branch it would leave, and merges neither`, async (t) => {
    const f = await floor(t);
    const two = secondBranch(f, from);
    f.hive.autoBlockOnDone(FINISHER, two.done);
    f.sweep();
    assert.equal(f.openReview()?.reviewOf.head, f.tip);

    await f.send(f.tip);
    await until(async () => { await f.hive.routeSettled(); return !!f.card().bossTriage || f.card().status === 'done'; });
    assert.notEqual(f.card().status, 'done', String(f.card().result));
    assert.equal(f.landed(f.tip), false, 'nothing merged');
    assert.equal(f.landed(two.head), false);
    assert.equal(f.card().reviewPassed, undefined);
    const held = logRows(f.hive).filter((e) => e.kind === 'review-held-unmerged');
    assert.deepEqual(held.at(-1)?.branches, [two.branch], 'the hold names the branch left behind');
  });
}

test('a done that also names a branch the accepted head contains: the accept lands both', async (t) => {
  const f = await floor(t);
  const lower = `bulbasaur/${ID}`;
  git('-C', f.repo, 'branch', lower, f.draft);
  f.hive.autoBlockOnDone(FINISHER, alsoNames(f, lower, f.draft));
  f.sweep();
  assert.equal(f.openReview()?.reviewOf.head, f.tip);

  await f.send(f.tip);
  await until(async () => { await f.hive.routeSettled(); return f.card().status === 'done'; });
  assert.ok(f.landed(f.tip) && f.landed(f.draft), 'both branches are on master');
});
