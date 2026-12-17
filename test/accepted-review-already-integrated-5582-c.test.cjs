'use strict';

// Card 5582 (part c): see test-support/accepted-review-5582-fixture.cjs.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { CARD, TOKENS, git, floor, seedReviews, addCommit, floorOpen, loopMails, reviewCount, closeReviews, HiveManager, REVIEW_LOOP_LIMIT } = require('../test-support/accepted-review-5582-fixture.cjs');

// by 'rev-parse --git-dir' and the accept head still on the merged head); a git error is neither, it never closes.
const cp = require('node:child_process');
const OP_ROW = 'accept-close-skipped-git-error';

// Intercepts spawnSync only for the guard helpers (tipOnMerged, acceptedHeadOnMerged); rule(argv) -> result | undefined = real git.
function stubGuard(t, rule) {
  const real = cp.spawnSync;
  const calls = [];
  cp.spawnSync = (cmd, args, opts) => {
    const stack = new Error().stack || '';
    if (cmd === 'git' && /tipOnMerged|acceptedHeadOnMerged/.test(stack)) {
      calls.push(args);
      const r = rule(args);
      if (r) return { stdout: '', stderr: '', pid: 0, output: [], signal: null, ...r };
    }
    return real(cmd, args, opts);
  };
  t.after(() => { cp.spawnSync = real; });
  return calls;
}

const refOf = (b) => 'refs/heads/' + b + '^{commit}';
const onRef = (args, b) => args.includes('rev-parse') && args.includes(refOf(b));
const onAncestor = (args) => args.includes('merge-base') && args.includes('--is-ancestor');

function skipRows(f) {
  f.hive.flushWritesSync();
  const file = path.join(f.home, 'hive', 'log.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r.kind === OP_ROW);
}

// A reassigned card: the accept is worker A's (tepig), the card's branch is worker B's (bulbasaur).
// The done names the sender's own branch, so worker B's branch is always live; only A's branch can be gone.
const B = 'bulbasaur/' + CARD;
function reassigned(f, extra = {}) {
  f.hive.writeTasks([{ ...f.card(), branch: B, ...extra }]);
}

// A commit on a side branch the merged head does not contain; returns its sha.
function unmergedCommit(f, name) {
  git(f.repo, 'checkout', '-q', '-b', 'side-' + name, 'lime/local~1');
  fs.writeFileSync(path.join(f.repo, name), name + '\n');
  git(f.repo, 'add', name);
  git(f.repo, 'commit', '-qm', name);
  const h = git(f.repo, 'rev-parse', 'HEAD');
  git(f.repo, 'checkout', '-q', 'lime/local');
  return h;
}

test('delete A with B on merged head closes; delete both closes (tip missing)', async (t) => {
  const f = await floor(t);
  reassigned(f);
  git(f.repo, 'branch', '-D', 'tepig/' + CARD);
  f.done();
  assert.equal(f.card().status, 'done', JSON.stringify(f.card()));
  assert.equal(skipRows(f).length, 0);
});

test('delete both: the card branch field names the deleted accepted branch and the done still closes', async (t) => {
  const f = await floor(t);
  git(f.repo, 'branch', '-D', 'tepig/' + CARD);
  f.done();
  assert.equal(f.card().status, 'done', JSON.stringify(f.card()));
});

test('is-ancestor status 1: not contained, no close (tip has newer commits)', async (t) => {
  const f = await floor(t);
  reassigned(f);
  stubGuard(t, (a) => onAncestor(a) ? { status: 1, stderr: '' } : undefined);
  f.done();
  assert.notEqual(f.card().status, 'done', JSON.stringify(f.card()));
  assert.equal(skipRows(f).length, 0);
});

test('delete A, B has newer commit: no close (tip missing, other tip newer)', async (t) => {
  const f = await floor(t);
  reassigned(f);
  git(f.repo, 'branch', '-D', 'tepig/' + CARD);
  addCommit(f.repo, B, 'b-newer.txt');
  f.done();
  assert.notEqual(f.card().status, 'done', JSON.stringify(f.card()));
});

test('accept.repo nonexistent: no close + log row accept-close-skipped-git-error', async (t) => {
  const f = await floor(t);
  const parent = git(f.repo, 'rev-parse', f.tip + '~1');
  reassigned(f, { reviewPassed: { ...f.card().reviewPassed, repo: path.join(f.home, 'nope'), head: parent } });
  f.done();
  assert.notEqual(f.card().status, 'done', JSON.stringify(f.card()));
  const rows = skipRows(f);
  assert.equal(rows.length, 1, JSON.stringify(rows));
  assert.equal(rows[0].op, 'accept-head');
});

test('T5 a spawn failure or timeout on the tip lookup never closes and logs one row', async (t) => {
  const f = await floor(t);
  reassigned(f);
  stubGuard(t, (a) => onRef(a, 'tepig/' + CARD) ? { status: null, signal: 'SIGTERM', error: new Error('ETIMEDOUT') } : undefined);
  f.done();
  assert.notEqual(f.card().status, 'done', JSON.stringify(f.card()));
  const rows = skipRows(f);
  assert.equal(rows.length, 1, JSON.stringify(rows));
  assert.equal(rows[0].op, 'tip');
  assert.equal(rows[0].branch, 'tepig/' + CARD);
});

test('tip sha absent from object db: is-ancestor error, no close + log row', async (t) => {
  const f = await floor(t);
  reassigned(f);
  stubGuard(t, (a) => onAncestor(a) ? { status: 128, stderr: 'fatal: Not a valid commit name' } : undefined);
  f.done();
  assert.notEqual(f.card().status, 'done', JSON.stringify(f.card()));
  const rows = skipRows(f);
  assert.equal(rows.length, 1, JSON.stringify(rows));
  assert.equal(rows[0].op, 'is-ancestor');
});

test('accept head is-ancestor error: acceptedHeadOnMerged false + log row, equal head still true', async (t) => {
  const f = await floor(t);
  const h = unmergedCommit(f, 'x.txt');
  reassigned(f, { reviewPassed: { ...f.card().reviewPassed, head: h } });
  const calls = stubGuard(t, (a) => onAncestor(a) ? { status: 128, stderr: 'fatal' } : undefined);
  f.done();
  assert.notEqual(f.card().status, 'done', JSON.stringify(f.card()));
  const rows = skipRows(f);
  assert.equal(rows.length, 1, JSON.stringify(rows));
  assert.equal(rows[0].op, 'accept-head');
  assert.equal(calls.filter((a) => a.includes('rev-parse')).length, 0);
});

test('T9 error on the accepted branch while the card branch is live with an accept at its tip: closes, one row', async (t) => {
  const f = await floor(t);
  reassigned(f, { reviewPassed: { ...f.card().reviewPassed, branch: B } });
  stubGuard(t, (a) => onRef(a, 'tepig/' + CARD) ? { status: 128, stderr: 'fatal: boom' } : undefined);
  f.done();
  const rows = skipRows(f);
  assert.equal(rows.length, 0, 'the accept names B, so the errored A tip is never read: ' + JSON.stringify(rows));
  assert.equal(f.card().status, 'done', JSON.stringify(f.card()));
});

test('T9b an errored card-branch tip with no accept at it never closes', async (t) => {
  const f = await floor(t);
  const h = unmergedCommit(f, 'y.txt');
  reassigned(f, { reviewPassed: { ...f.card().reviewPassed, head: h } });
  stubGuard(t, (a) => onRef(a, B) ? { status: 128, stderr: 'fatal: boom' } : undefined);
  f.done();
  assert.notEqual(f.card().status, 'done', JSON.stringify(f.card()));
});

test('T11 a declined merge result performs no tip lookup and writes no row', async (t) => {
  const f = await floor(t);
  reassigned(f);
  const calls = stubGuard(t, () => undefined);
  const msg = f.hive.normalize({ to: 'boss', act: 'done', subject: CARD + ' done', cardId: CARD, body: 'Branch bulbasaur/' + CARD + ' @ ' + f.tip + '.' }, 'bulbasaur');
  f.hive.presetFfResult = { result: { skipped: false, repo: f.repo, branch: B, target: 'lime/local', cardId: CARD, head: f.tip, ok: false, reason: 'declined' } };
  f.hive.autoFfMergeOnDone('bulbasaur', msg, undefined, false);
  assert.equal(calls.length, 0);
  assert.equal(skipRows(f).length, 0);
});

test('branch field unset: contained (unchanged)', async (t) => {
  const f = await floor(t);
  f.hive.writeTasks([{ ...f.card(), branch: undefined }]);
  f.done();
  assert.equal(f.card().status, 'done', JSON.stringify(f.card()));
});

test('T15 status 1 with empty stderr but a repo that fails --git-dir is an error, not missing', async (t) => {
  const f = await floor(t);
  reassigned(f);
  const calls = stubGuard(t, (a) => onRef(a, 'tepig/' + CARD) ? { status: 1, stderr: '' } : a.includes('--git-dir') ? { status: 128, stderr: 'fatal' } : undefined);
  f.done();
  assert.notEqual(f.card().status, 'done', JSON.stringify(f.card()));
  assert.ok(calls.some((a) => a.includes('--git-dir')), 'the repo was confirmed before trusting a missing tip');
  const rows = skipRows(f);
  assert.equal(rows.length, 1, JSON.stringify(rows));
  assert.equal(rows[0].op, 'tip');
});

test('T15b status 1 with empty stderr and a good repo is missing: closes with no row', async (t) => {
  const f = await floor(t);
  reassigned(f);
  stubGuard(t, (a) => onRef(a, 'tepig/' + CARD) ? { status: 1, stderr: '' } : a.includes('--git-dir') ? { status: 0, stdout: '.git\n' } : undefined);
  f.done();
  assert.equal(f.card().status, 'done', JSON.stringify(f.card()));
  assert.equal(skipRows(f).length, 0);
});

test('T15c status 1 with stderr text is an error', async (t) => {
  const f = await floor(t);
  reassigned(f);
  stubGuard(t, (a) => onRef(a, 'tepig/' + CARD) ? { status: 1, stderr: 'error: something' } : undefined);
  f.done();
  assert.notEqual(f.card().status, 'done', JSON.stringify(f.card()));
  assert.equal(skipRows(f).length, 1);
});

test('T16 accepted branch deleted and its accept head not on the merged head: no close', async (t) => {
  const f = await floor(t);
  const h = unmergedCommit(f, 'z.txt');
  reassigned(f, { reviewPassed: { ...f.card().reviewPassed, head: h } });
  git(f.repo, 'branch', '-D', 'tepig/' + CARD);
  f.done();
  assert.notEqual(f.card().status, 'done', JSON.stringify(f.card()));
  assert.equal(skipRows(f).length, 0);
});

test('T13 a persistent git error keeps the accept, logs every replay and the review loop limit stops it', async (t) => {
  const f = await floor(t);
  floorOpen(f);
  const branch = 'bulbasaur/' + CARD;
  f.hive.writeTasks([{ ...f.card(), status: 'doing', branch, reviewPassed: { repo: f.repo, worktree: '', branch, target: 'lime/local', head: f.tip } }]);
  stubGuard(t, (a) => onRef(a, branch) ? { status: 128, stderr: 'fatal: boom' } : undefined);
  for (let i = 0; i < REVIEW_LOOP_LIMIT + 1; i++) {
    await f.route();
    assert.ok(f.card().reviewPassed, 'accept retained after replay ' + i);
    closeReviews(f);
  }
  assert.equal(skipRows(f).length, REVIEW_LOOP_LIMIT + 1);
  assert.equal(reviewCount(f), REVIEW_LOOP_LIMIT);
});

test('T13c git recovering after an error closes on the next replay', async (t) => {
  const f = await floor(t);
  const branch = 'bulbasaur/' + CARD;
  f.hive.writeTasks([{ ...f.card(), branch, reviewPassed: { repo: f.repo, worktree: '', branch, target: 'lime/local', head: f.tip } }]);
  let bad = true;
  stubGuard(t, (a) => bad && onRef(a, branch) ? { status: 128, stderr: 'fatal: boom' } : undefined);
  f.done();
  assert.notEqual(f.card().status, 'done', JSON.stringify(f.card()));
  assert.ok(f.card().reviewPassed);
  bad = false;
  f.done();
  assert.equal(f.card().status, 'done', JSON.stringify(f.card()));
});

test('T14 the retained accept and the log row survive recreating the manager', async (t) => {
  const f = await floor(t);
  const branch = 'bulbasaur/' + CARD;
  f.hive.writeTasks([{ ...f.card(), branch, reviewPassed: { repo: f.repo, worktree: '', branch, target: 'lime/local', head: f.tip } }]);
  stubGuard(t, (a) => onRef(a, branch) ? { status: 128, stderr: 'fatal: boom' } : undefined);
  f.done();
  assert.equal(skipRows(f).length, 1);
  const again = new HiveManager(() => f.home);
  assert.ok(again.tasks().tasks.find((x) => x.id === CARD).reviewPassed);
  f.hive.flushWritesSync();
  assert.equal(skipRows(f).length, 1);
});

test('T13b error on the first done clears the accept, logs one row, and later replays hold no accept', async (t) => {
  const f = await floor(t);
  reassigned(f);
  let bad = true;
  stubGuard(t, (a) => bad && onRef(a, 'tepig/' + CARD) ? { status: 128, stderr: 'fatal: boom' } : undefined);
  f.done();
  bad = false;
  assert.notEqual(f.card().status, 'done', JSON.stringify(f.card()));
  assert.equal(f.card().reviewPassed, undefined, 'the first done reads and clears the accept');
  const rows = skipRows(f);
  assert.equal(rows.length, 1, JSON.stringify(rows));
  assert.equal(rows[0].op, 'tip');
  assert.equal(f.opened.length, 1, 'a review opens for the routed done');
  f.done();
  assert.notEqual(f.card().status, 'done', JSON.stringify(f.card()));
  assert.equal(skipRows(f).length, 1, 'git recovered: no second row');
});

// Card 919 (task-20261211011849-loc7mr): the accepted head was rebased away, so it is not an ancestor of the branch tip,
// but the branch the accept covers is itself already integrated: the replayed done closes the card, never loops.
test('card 919: a done on the accepted branch, already integrated, closes a card whose accepted head was rebased away', async (t) => {
  const f = await floor(t);
  // A real commit the branch no longer contains: the tip's tree under a new parentless commit.
  const rebasedAway = git(f.repo, 'commit-tree', `${f.tip}^{tree}`, '-m', 'pre-rebase head');
  f.hive.writeTasks([{ ...f.card(), reviewPassed: { ...f.card().reviewPassed, head: rebasedAway } }]);
  const msg = f.hive.normalize({ to: 'boss', act: 'done', subject: `${CARD} done`, cardId: CARD, body: `Branch tepig/${CARD} @ ${f.tip}.` }, 'bulbasaur');
  git(f.repo, 'branch', '-D', `bulbasaur/${CARD}`); // the done comes from the card's own branch, not a second worker's
  const rows = [];
  const appendLog = f.hive.appendLog.bind(f.hive);
  f.hive.appendLog = (e) => { rows.push(e); appendLog(e); };
  f.hive.autoFfMergeOnDone('bulbasaur', msg, f.hive.tasks().tasks, false);
  assert.equal(f.card().status, 'done', JSON.stringify(rows));
  assert.deepEqual(f.opened, [], 'no review opens');
});

