'use strict';

// Card 5585: an accepted review at head H still counts after the branch is rebased onto a moved target with the same
// patches; a Camp start replays an accepted done once per head; a branch that re-runs the full suite at unchanged
// patches logs one suite-repeat row. A changed patch set still needs a new review.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { cardReviewPassedAtTip, patchKeyOf } = loadTs('src/main/harnessFfMerge.ts');
const { HiveManager } = loadTs('src/main/hive.ts');

const BRANCH = 'worker/five-five-eight-five';
const TARGET = 'lime/local';

function git(repo, ...args) {
  return execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-C', repo, ...args], { encoding: 'utf8' }).trim();
}

/** A repo with a target and a branch of two commits; `moveTarget` lands an unrelated commit on the target; `rebase` rebases the branch onto it. */
function repoFloor(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'review-accept-5585-'));
  t.after(() => rmTree(root));
  const repo = path.join(root, 'camp');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', TARGET);
  fs.writeFileSync(path.join(repo, 'base.txt'), 'base\n');
  git(repo, 'add', 'base.txt');
  git(repo, 'commit', '-qm', 'base');
  git(repo, 'checkout', '-q', '-b', BRANCH);
  for (const n of ['one', 'two']) {
    fs.writeFileSync(path.join(repo, n + '.txt'), n + '\n');
    git(repo, 'add', n + '.txt');
    git(repo, 'commit', '-qm', n);
  }
  const f = { repo, root, deps: { repos: { Camp: repo } } };
  f.tip = () => git(repo, 'rev-parse', 'refs/heads/' + BRANCH);
  f.head0 = f.tip();
  f.moveTarget = (name = 'moved') => {
    git(repo, 'checkout', '-q', TARGET);
    fs.writeFileSync(path.join(repo, name + '.txt'), name + '\n');
    git(repo, 'add', name + '.txt');
    git(repo, 'commit', '-qm', name);
    git(repo, 'checkout', '-q', BRANCH);
  };
  f.rebase = () => git(repo, 'rebase', '-q', TARGET);
  f.card = (extra = {}) => ({
    id: 'card-5585', project: 'PokeCamp', branch: BRANCH, assignee: 'w1', status: 'doing',
    reviewPassed: { repo, worktree: repo, branch: BRANCH, target: TARGET, head: f.head0, coverage: [], tokens: {} }, ...extra
  });
  return f;
}

// ---- patchKeyOf -------------------------------------------------------------

test('helper test: rebase onto moved target = same key; changed patch/added/dropped/reordered commit = different key; empty range, unresolved target, git failure = undefined', async (t) => {
  await t.test('a rebase onto a moved target keeps the key', (t) => {
  const f = repoFloor(t);
  const before = patchKeyOf(f.repo, f.tip(), TARGET);
  assert.ok(before);
  f.moveTarget();
  f.rebase();
  assert.notEqual(f.tip(), f.head0);
  assert.equal(patchKeyOf(f.repo, f.tip(), TARGET), before);
  });

  await t.test('an evil merge added after the accept changes the key', (t) => {
  const f = repoFloor(t);
  const before = patchKeyOf(f.repo, f.tip(), TARGET);
  f.moveTarget();
  git(f.repo, 'merge', '--no-ff', '--no-commit', TARGET);
  fs.writeFileSync(path.join(f.repo, 'evil.txt'), 'evil\n');
  git(f.repo, 'add', 'evil.txt');
  git(f.repo, 'commit', '-qm', 'merge with extra content');
  assert.notEqual(patchKeyOf(f.repo, f.tip(), TARGET), before);
  });

  await t.test('a changed, added or reordered commit gives another key', (t) => {
  const f = repoFloor(t);
  const before = patchKeyOf(f.repo, f.tip(), TARGET);
  fs.writeFileSync(path.join(f.repo, 'three.txt'), 'three\n');
  git(f.repo, 'add', 'three.txt');
  git(f.repo, 'commit', '-qm', 'three');
  const added = patchKeyOf(f.repo, f.tip(), TARGET);
  assert.notEqual(added, before);
  git(f.repo, 'reset', '-q', '--hard', f.head0);
  fs.writeFileSync(path.join(f.repo, 'two.txt'), 'two changed\n');
  git(f.repo, 'commit', '-qam', 'edit two');
  assert.notEqual(patchKeyOf(f.repo, f.tip(), TARGET), before);
  // Reordered: two commits with the same patches in the other order.
  git(f.repo, 'reset', '-q', '--hard', f.head0);
  const [second, first] = git(f.repo, 'rev-list', '-2', 'HEAD').split('\n');
  git(f.repo, 'reset', '-q', '--hard', TARGET);
  git(f.repo, 'cherry-pick', second);
  git(f.repo, 'cherry-pick', first);
  assert.notEqual(patchKeyOf(f.repo, f.tip(), TARGET), before);
  });

  await t.test('an empty range, an unresolved target, a missing tip or a git failure is undefined and never throws', (t) => {
  const f = repoFloor(t);
  assert.equal(patchKeyOf(f.repo, TARGET, TARGET), undefined);
  assert.equal(patchKeyOf(f.repo, f.tip(), 'no-such-target'), undefined);
  assert.equal(patchKeyOf(f.repo, 'a'.repeat(40), TARGET), undefined);
  const { defaultGit } = loadTs('src/main/harnessFfMerge.ts');
  const failing = (repo, args, input) => (args[0] === 'patch-id' ? { status: 1, stdout: '', stderr: 'boom' } : defaultGit(repo, args, input));
  assert.equal(patchKeyOf(f.repo, f.tip(), TARGET, failing), undefined);
  });
});

// ---- cardReviewPassedAtTip ----------------------------------------------------

test('accept at the exact tip still counts', (t) => {
  const f = repoFloor(t);
  assert.equal(cardReviewPassedAtTip(f.card(), f.deps), true);
});

test('accept at H counts after a rebase onto a moved target with the same patches, for a record with no stored ids', (t) => {
  const f = repoFloor(t);
  f.moveTarget();
  f.rebase();
  assert.notEqual(f.tip(), f.head0);
  assert.equal(cardReviewPassedAtTip(f.card(), f.deps), true);
  assert.equal(cardReviewPassedAtTip(JSON.parse(JSON.stringify(f.card())), { repos: f.deps.repos }), true);
});

test('a changed patch, an added commit or a dropped commit after the accept needs a new review', (t) => {
  const f = repoFloor(t);
  f.moveTarget();
  f.rebase();
  fs.writeFileSync(path.join(f.repo, 'three.txt'), 'three\n');
  git(f.repo, 'add', 'three.txt');
  git(f.repo, 'commit', '-qm', 'three');
  assert.equal(cardReviewPassedAtTip(f.card(), f.deps), false, 'added commit');
  git(f.repo, 'reset', '-q', '--hard', 'HEAD~2');
  assert.equal(cardReviewPassedAtTip(f.card(), f.deps), false, 'dropped commit');
  git(f.repo, 'reset', '-q', '--hard', f.head0);
  fs.writeFileSync(path.join(f.repo, 'two.txt'), 'two changed\n');
  git(f.repo, 'commit', '-qam', 'edit two');
  assert.equal(cardReviewPassedAtTip(f.card(), f.deps), false, 'changed patch');
});

test('a whitespace-only or binary-only change after the accept needs a new review (send-back 4)', (t) => {
  const ws = repoFloor(t);
  ws.moveTarget();
  ws.rebase();
  assert.equal(cardReviewPassedAtTip(ws.card(), ws.deps), true, 'rebase alone keeps the credit');
  fs.writeFileSync(path.join(ws.repo, 'two.txt'), 't w o\n');
  git(ws.repo, 'commit', '-q', '--amend', '-a', '--no-edit');
  assert.equal(cardReviewPassedAtTip(ws.card(), ws.deps), false, 'space inside a line');
  fs.writeFileSync(path.join(ws.repo, 'two.txt'), '  two\n');
  git(ws.repo, 'commit', '-q', '--amend', '-a', '--no-edit');
  assert.equal(cardReviewPassedAtTip(ws.card(), ws.deps), false, 'indentation');

  const bin = repoFloor(t);
  const binAt = (bytes) => {
    fs.writeFileSync(path.join(bin.repo, 'blob.bin'), Buffer.from(bytes));
    git(bin.repo, 'add', 'blob.bin');
  };
  binAt([0, 1, 2]);
  git(bin.repo, 'commit', '-qm', 'blob');
  const accepted = bin.tip();
  const card = bin.card({ reviewPassed: { ...bin.card().reviewPassed, head: accepted } });
  bin.moveTarget();
  bin.rebase();
  assert.equal(cardReviewPassedAtTip(card, bin.deps), true, 'rebased binary commit keeps the credit');
  binAt([0, 1, 3]);
  git(bin.repo, 'commit', '-q', '--amend', '--no-edit');
  assert.equal(cardReviewPassedAtTip(card, bin.deps), false, 'changed binary content');
});

test('a rebased tip with identical patches on another branch name is not credited', (t) => {
  const f = repoFloor(t);
  f.moveTarget();
  f.rebase();
  const card = f.card();
  card.reviewPassed.branch = 'worker/other';
  assert.equal(cardReviewPassedAtTip(card, f.deps), false);
});

test('tests: each case false; both-empty case false; rp.head already in target false', (t) => {
  const f = repoFloor(t);
  f.moveTarget();
  f.rebase();
  const gone = f.card();
  gone.reviewPassed.head = 'b'.repeat(40);
  assert.equal(cardReviewPassedAtTip(gone, f.deps), false);
  const { defaultGit } = loadTs('src/main/harnessFfMerge.ts');
  const failing = (repo, args, input) => (args[0] === 'patch-id' ? { status: 1, stdout: '', stderr: 'boom' } : defaultGit(repo, args, input));
  assert.equal(cardReviewPassedAtTip(f.card(), { ...f.deps, git: failing }), false);
  // The accepted head is already on the target: both ranges are empty and [] == [] must not grant credit to a different tip.
  const g = repoFloor(t);
  git(g.repo, 'checkout', '-q', TARGET);
  git(g.repo, 'merge', '-q', '--ff-only', BRANCH);
  git(g.repo, 'checkout', '-q', BRANCH);
  git(g.repo, 'commit', '-q', '--allow-empty', '-m', 'empty tip');
  assert.notEqual(g.tip(), g.head0);
  assert.equal(cardReviewPassedAtTip(g.card(), g.deps), false);
});

test('tests: accept H1, decline(head H1), rebased tip same patches = false; no decline = true; stale replayDecline with head H0 != rp.head = true', (t) => {
  const f = repoFloor(t);
  f.moveTarget();
  f.rebase();
  const declined = f.card({ replayDecline: { head: f.head0, reason: 'suite failed' } });
  assert.equal(cardReviewPassedAtTip(declined, f.deps), false);
  const stale = f.card({ replayDecline: { head: 'e'.repeat(40), reason: 'older suite failure' } });
  assert.equal(cardReviewPassedAtTip(stale, f.deps), true, 'a decline of another head does not block patch-id matching');
  assert.equal(cardReviewPassedAtTip(f.card(), f.deps), true, 'no decline');
  const accepted = f.card({ reviewPassed: { ...f.card().reviewPassed, head: f.tip() }, replayDecline: undefined });
  assert.equal(cardReviewPassedAtTip(accepted, f.deps), true);
  // A new accept at H3 that is later rebased counts again: the earlier decline is cleared when the accept is written.
  const h3 = f.tip();
  f.moveTarget('moved-again');
  f.rebase();
  assert.equal(cardReviewPassedAtTip({ ...accepted, reviewPassed: { ...accepted.reviewPassed, head: h3 } }, f.deps), true);
});

// ---- hive: replay once per head, suite-repeat -------------------------------------

async function hiveFloor(t, tasks) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-5585-'));
  t.after(() => rmTree(home));
  fs.mkdirSync(path.join(home, 'hive'), { recursive: true });
  fs.writeFileSync(path.join(home, 'hive', 'projects.json'), JSON.stringify([{ name: 'PokeCamp', repo: null }, { name: 'WWR', repo: null }]));
  const open = async () => {
    const hive = new HiveManager(() => home);
    await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
    await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
    hive.stopRouter?.();
    return hive;
  };
  const f = { home, hive: await open(), open };
  f.hive.writeTasks(tasks);
  f.reopen = async () => { f.hive.appends.flushSync(); f.hive = await open(); };
  f.card = (id) => f.hive.reviewLedger().find((c) => c.id === id);
  f.rows = (kind) => {
    f.hive.appends.flushSync();
    const file = path.join(home, 'hive', 'log.jsonl');
    return (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []).filter((r) => r.kind === kind);
  };
  return f;
}

const ACCEPTED = (head) => ({
  id: 'card-r', title: 'Accepted', assignee: 'w1', status: 'blocked', project: 'WWR', dependsOn: [], createdAt: '2026-12-12T00:00:00.000Z',
  review: { by: 'rev', head, round: 1, stage: 'reviewer', requestedAt: '2026-12-12T00:00:00Z', done: { from: 'w1', subject: 'card-r done', body: '' } },
  reviewPassed: { repo: '/nowhere', worktree: '/nowhere', branch: 'worker/r', target: TARGET, head, coverage: [], tokens: {} }
});

test('replay once per head: restarts replay an accepted done once per head', async (t) => {
  const f = await hiveFloor(t, [ACCEPTED('a'.repeat(40))]);
  await f.hive.resumeReviewWaits();
  assert.equal(f.rows('review-accept-replayed').length, 1);
  f.hive.markCardMerged('card-r', 'a'.repeat(40), TARGET); // the replayed done merged
  await f.hive.resumeReviewWaits();
  await f.reopen();
  await f.hive.resumeReviewWaits();
  await f.hive.resumeReviewWaits();
  assert.equal(f.rows('review-accept-replayed').length, 1, 'same head: no second replay, also after a restart');
  assert.equal(f.card('card-r').replayedHead, 'a'.repeat(40));
});

test('a new accept at another head replays again', async (t) => {
  const f = await hiveFloor(t, [ACCEPTED('a'.repeat(40))]);
  await f.hive.resumeReviewWaits();
  f.hive.writeTasks([{ ...f.card('card-r'), ...ACCEPTED('c'.repeat(40)), replayedHead: 'a'.repeat(40) }]);
  await f.reopen();
  await f.hive.resumeReviewWaits();
  assert.equal(f.rows('review-accept-replayed').length, 2);
});

test('a card with the same head returning after its accept was cleared and re-written replays again', async (t) => {
  const f = await hiveFloor(t, [ACCEPTED('a'.repeat(40))]);
  await f.hive.resumeReviewWaits();
  f.hive.markCardMerged('card-r', 'a'.repeat(40), TARGET);
  assert.equal(f.card('card-r').replayedHead, 'a'.repeat(40));
  f.hive.patchTask('card-r', { reviewPassed: undefined });
  assert.equal(f.card('card-r').replayedHead, undefined, 'clearing the accept clears the replay marker');
  f.hive.patchTask('card-r', ACCEPTED('a'.repeat(40)));
  await f.reopen();
  await f.hive.resumeReviewWaits();
  assert.equal(f.rows('review-accept-replayed').length, 2, 'the re-written accept at the same head replays again');
});

test('a Camp restart mid-suite or mid-merge (replay not concluded) replays again, never strands the card', async (t) => {
  const f = await hiveFloor(t, [ACCEPTED('a'.repeat(40))]);
  await f.hive.resumeReviewWaits();
  assert.equal(f.card('card-r').replayedHead, undefined, 'no marker until the replayed done concluded');
  await f.reopen();
  await f.hive.resumeReviewWaits();
  assert.equal(f.rows('review-accept-replayed').length, 2);
});

test('a red suite, a rebase failure or a restart after a green suite but before the merge replays again; only the merge marks the head', async (t) => {
  const f = await hiveFloor(t, [ACCEPTED('a'.repeat(40))]);
  await f.hive.resumeReviewWaits();
  // The suite ends (red, rebase failure, or green with the merge still to run): only suiteRan records it.
  f.hive.suiteRan('card-r', BRANCH, 'key-a');
  assert.equal(f.card('card-r').replayedHead, undefined, 'the suite end does not mark the head');
  await f.reopen();
  await f.hive.resumeReviewWaits();
  assert.equal(f.rows('review-accept-replayed').length, 2, 'restart before the merge replays again');
  f.hive.markCardMerged('card-r', 'b'.repeat(40), TARGET); // merged at a rebased head
  assert.equal(f.card('card-r').replayedHead, 'a'.repeat(40), 'the accept head is marked');
  await f.reopen();
  await f.hive.resumeReviewWaits();
  assert.equal(f.rows('review-accept-replayed').length, 2, 'after the merge no Camp start replays');
});

test('test: 2 runs, new Hive instance over the same ledger, 3rd run logs suite-repeat (none on the 4th)', async (t) => {
  const f = await hiveFloor(t, [{ id: 'card-s', title: 'Suite', assignee: 'w1', status: 'doing', project: 'PokeCamp', dependsOn: [], createdAt: '2026-12-12T00:00:00.000Z' }]);
  f.hive.suiteRan('card-s', BRANCH, 'key-a');
  await f.reopen();
  f.hive.suiteRan('card-s', BRANCH, 'key-a');
  assert.equal(f.rows('suite-repeat').length, 0);
  await f.reopen();
  f.hive.suiteRan('card-s', BRANCH, 'key-a');
  const rows = f.rows('suite-repeat');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id ?? rows[0].card, 'card-s');
  f.hive.suiteRan('card-s', BRANCH, 'key-a');
  assert.equal(f.rows('suite-repeat').length, 1, '4th run is silent');
});

test('suiteRan: a changed patch key restarts the count; an undefined key counts nothing; a failing or declined run keeps the count', async (t) => {
  const f = await hiveFloor(t, [{ id: 'card-s', title: 'Suite', assignee: 'w1', status: 'doing', project: 'PokeCamp', dependsOn: [], createdAt: '2026-12-12T00:00:00.000Z' }]);
  f.hive.suiteRan('card-s', BRANCH, 'key-a');
  f.hive.suiteRan('card-s', BRANCH, 'key-a');
  f.hive.suiteRan('card-s', BRANCH, undefined);
  f.hive.suiteRan('card-s', BRANCH, 'key-b');
  f.hive.suiteRan('card-s', BRANCH, 'key-b');
  assert.equal(f.rows('suite-repeat').length, 0, 'key changed: count restarted at 1');
  f.hive.suiteRan('card-s', BRANCH, 'key-b');
  assert.equal(f.rows('suite-repeat').length, 1);
  // A decline (replayDecline set on a suite failure) does not reset the count.
  f.hive.patchTask('card-s', { replayDecline: { head: 'd'.repeat(40), reason: 'suite failed' } });
  assert.equal(f.card('card-s').suiteRuns.runs, 3);
});

test('test: merge then a new cycle at the same key logs again at its 3rd run', async (t) => {
  const f = await hiveFloor(t, [{ id: 'card-s', title: 'Suite', assignee: 'w1', status: 'doing', project: 'PokeCamp', dependsOn: [], createdAt: '2026-12-12T00:00:00.000Z' }]);
  for (let i = 0; i < 3; i++) f.hive.suiteRan('card-s', BRANCH, 'key-a');
  assert.equal(f.rows('suite-repeat').length, 1);
  f.hive.clearSuiteRuns('card-s');
  assert.equal(f.card('card-s').suiteRuns, undefined);
  for (let i = 0; i < 3; i++) f.hive.suiteRan('card-s', BRANCH, 'key-a');
  assert.equal(f.rows('suite-repeat').length, 2);
});

test('test: decline H1, new accept H3 written, rebased H3 tip = true; reviewer-reject path: reviewPassed cleared, no replayDecline set', (t) => {
  const f = repoFloor(t);
  const declined = f.card({ replayDecline: { head: f.head0, reason: 'suite failed' } });
  fs.writeFileSync(path.join(f.repo, 'three.txt'), 'three\n');
  git(f.repo, 'add', 'three.txt');
  git(f.repo, 'commit', '-qm', 'three');
  const h3 = f.tip();
  const next = { ...declined, reviewPassed: { ...declined.reviewPassed, head: h3 } }; // the decline is of H1; H3 is a new accept
  f.moveTarget();
  f.rebase();
  assert.equal(cardReviewPassedAtTip(next, f.deps), true);
});

test('per caller: replayDecline.head === rp.head with a rebased tip = false (merge loop opens review, gate refuses, routeOnce opens review, held done not replayed); without decline = true', async (t) => {
  const f = repoFloor(t);
  f.moveTarget();
  f.rebase();
  const fl = await hiveFloor(t, [f.card()]);
  fl.hive.setFfMergeDeps(f.deps);
  assert.equal(fl.hive.reviewerPassedAtTip('card-5585'), true, 'no decline: the rebased accept is credited');
  fl.hive.writeTasks([f.card({ replayDecline: { head: f.head0, reason: 'suite failed' } })]);
  assert.equal(fl.hive.reviewerPassedAtTip('card-5585'), false, 'declined at this head: exact sha only');
});

test('hive test: loop run 3 times with a stubbed suite while lime/local moves between runs (rebased tip sha differs, patch key same): one suite-repeat row on the 3rd, none on the 4th; changed patch resets', async (t) => {
  const f = repoFloor(t);
  const fl = await hiveFloor(t, [{ id: 'card-s', title: 'Suite', assignee: 'w1', status: 'doing', project: 'PokeCamp', dependsOn: [], createdAt: '2026-12-12T00:00:00.000Z' }]);
  const keyNow = () => patchKeyOf(f.repo, f.tip(), TARGET);
  const tips = new Set();
  for (let run = 1; run <= 4; run++) {
    tips.add(f.tip());
    fl.hive.suiteRan('card-s', BRANCH, keyNow());
    f.moveTarget('moved-' + run);
    f.rebase();
    assert.equal(fl.rows('suite-repeat').length, run >= 3 ? 1 : 0, 'after run ' + run);
  }
  assert.equal(tips.size, 4, 'the rebased tip sha differed on every run');
  fs.writeFileSync(path.join(f.repo, 'extra.txt'), 'extra\n');
  git(f.repo, 'add', 'extra.txt');
  git(f.repo, 'commit', '-qm', 'extra');
  for (let run = 0; run < 2; run++) fl.hive.suiteRan('card-s', BRANCH, keyNow());
  assert.equal(fl.rows('suite-repeat').length, 1, 'a changed patch set restarts the count');
});

for (const [name, patch, back] of [
  ['close', { status: 'done' }, { status: 'doing' }],
  ['requeue', { status: 'todo' }, { status: 'doing' }],
  ['reassign', { assignee: 'w2' }, {}],
]) {
  test(`test: 2 runs at key K, ${name}, 1 more run in the same process: runs is 1 and nothing logged`, async (t) => {
    const f = await hiveFloor(t, [{ id: 'card-s', title: 'Suite', assignee: 'w1', status: 'doing', project: 'PokeCamp', dependsOn: [], createdAt: '2026-12-12T00:00:00.000Z' }]);
    f.hive.suiteRan('card-s', BRANCH, 'key-a');
    f.hive.suiteRan('card-s', BRANCH, 'key-a');
    assert.equal(f.card('card-s').suiteRuns.runs, 2);
    f.hive.patchTask('card-s', patch);
    assert.equal(f.card('card-s').suiteRuns, undefined, 'cleared at the transition');
    if (Object.keys(back).length) f.hive.patchTask('card-s', back);
    f.hive.suiteRan('card-s', BRANCH, 'key-a');
    assert.equal(f.rows('suite-repeat').length, 0, 'no early suite-repeat');
    assert.equal(f.card('card-s').suiteRuns.runs, 1);
  });
}
