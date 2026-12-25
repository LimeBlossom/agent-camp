'use strict';

// Card task-20261224032902-765: a send-back is answered by the head a merge was made from, not by the commit that landed.

require('../test-support/fixture-identity.cjs');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { CARD, git, addCommit, BRANCH, mergedCard, rows, sendBack, assertStillSentBack } = require('../test-support/sent-back-fixture.cjs');

/** A card whose work commit sits unmerged on its branch, sent back there; the target has since moved. */
async function sentBeforeLanding(t) {
  const f = await mergedCard(t);
  const work = addCommit(f.repo, BRANCH, 'work.txt');
  f.hive.writeTasks([{ ...f.card(), merges: [] }]);
  await sendBack(f);
  assert.equal(f.card().sentBackHead?.head, work, JSON.stringify(f.card()));
  addCommit(f.repo, 'lime/local', 'moved.txt');
  return { ...f, work };
}

function pick(f, ...heads) {
  git(f.repo, 'checkout', '-q', 'lime/local');
  git(f.repo, 'cherry-pick', ...heads);
  return git(f.repo, 'rev-parse', 'HEAD');
}

/** Everything the harness does toward a close once a merge is on record. */
function tryClose(f) {
  f.hive.recordReviewerVerdicts(f.card(), { [f.finding]: 'fixed' }, 'sprig');
  f.hive.closeAfterMerge('harness', f.card(), true, false);
}

/** Lands `heads` cherry-picked onto the target, as a merge that was already running does, then tries the close. */
function cherryLand(f, ...heads) {
  const landed = pick(f, ...heads);
  f.hive.recordCardMerge(CARD, { sha: landed, repo: f.repo, target: 'lime/local', source: heads.at(-1) });
  tryClose(f);
  return landed;
}

// Review send-back 2: the landed hash is new, the work is not.
test('a cherry-picked landing of the sent-back head does not answer the send-back', async (t) => {
  const f = await sentBeforeLanding(t);
  assert.notEqual(cherryLand(f, f.work), f.work);
  assert.equal(f.card().status, 'todo', JSON.stringify(f.card()));
  assert.ok(rows(f, 'close-refused-sent-back').length > 0);
});

test('a new commit landed cherry-picked answers the send-back', async (t) => {
  const f = await sentBeforeLanding(t);
  const fixed = addCommit(f.repo, BRANCH, 'finding-fix.txt');
  cherryLand(f, f.work, fixed);
  assert.equal(f.card().status, 'done', JSON.stringify(f.card()) + rows(f, 'close-refused-sent-back').join());
});

test('a landing the merge gate resolved from the sent-back head does not answer the send-back', async (t) => {
  const f = await sentBeforeLanding(t);
  git(f.repo, 'branch', `${BRANCH}-resolved`, 'lime/local');
  const resolved = addCommit(f.repo, `${BRANCH}-resolved`, 'resolved.txt');
  f.hive.writeTasks([{ ...f.card(), gateResolutions: [{ resolved, original: f.work, verdict: { ok: true, why: 'kept both' } }] }]);
  cherryLand(f, resolved);
  assert.equal(f.card().status, 'todo', JSON.stringify(f.card()));
});

const LINES = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`);
function editLine(f, branch, n) {
  git(f.repo, 'checkout', '-q', branch);
  const at = path.join(f.repo, 'lines.txt');
  const now = fs.readFileSync(at, 'utf8').split('\n');
  now[n - 1] += ` changed on ${branch}`;
  fs.writeFileSync(at, now.join('\n'));
  git(f.repo, 'commit', '-qam', `line ${n}`);
  const head = git(f.repo, 'rev-parse', 'HEAD');
  git(f.repo, 'checkout', '-q', 'lime/local');
  return head;
}

/** Sent back at `work`; the target has since edited a line inside the context of the work's own hunk, so the work lands
 *  with another patch id. */
async function sentBesideTargetEdit(t, { send = true } = {}) {
  const f = await mergedCard(t);
  fs.writeFileSync(path.join(f.repo, 'lines.txt'), LINES.join('\n') + '\n');
  git(f.repo, 'add', 'lines.txt');
  git(f.repo, 'commit', '-qm', 'lines');
  git(f.repo, 'branch', '-f', BRANCH, 'lime/local');
  const work = editLine(f, BRANCH, 2);
  f.hive.writeTasks([{ ...f.card(), merges: [] }]);
  if (send) {
    await sendBack(f);
    assert.equal(f.card().sentBackHead?.head, work, JSON.stringify(f.card()));
  }
  editLine(f, 'lime/local', 5);
  return { ...f, work };
}

const mergeOf = (f, sha) => (f.card().merges ?? []).find((m) => m.sha === sha);
const UNKNOWN = 'send-back-answer-unknown';

// Send-back 3: the source head decides, never a comparison of the landed commit.
test('merge route: the sent-back head landed beside a target edit keeps the card open', async (t) => {
  const f = await sentBesideTargetEdit(t);
  const landed = pick(f, f.work);
  assert.match(git(f.repo, 'cherry', f.work, landed, `${landed}~1`), /^\+/, 'the landing has a patch id of its own');
  f.hive.recordAutoMergeSuccess('tepig', f.hive.registry().godId, { repo: f.repo, branch: BRANCH, head: landed, source: f.work, target: 'lime/local', testLine: '# pass 1', cardId: CARD });
  tryClose(f);
  assertStillSentBack(f);
  assert.equal(mergeOf(f, landed)?.source, f.work);
});

test('passed-review route: the sent-back head cherry-picked beside a target edit keeps the card open', async (t) => {
  const f = await sentBesideTargetEdit(t);
  const landed = pick(f, f.work);
  const rp = { repo: f.repo, worktree: '', branch: BRANCH, target: 'lime/local', head: f.work };
  f.hive.finishReviewPassed(CARD, rp, 'tepig', { kind: 'merged', head: landed, mode: 'cherry-pick' });
  assert.equal(mergeOf(f, landed)?.source, f.work, 'a refused close still records what landed');
  tryClose(f);
  assertStillSentBack(f);
});

test('a closeout records the source head it was given', async (t) => {
  const f = await sentBesideTargetEdit(t);
  const landed = pick(f, f.work);
  f.hive.postMergeCloseout({ repo: f.repo, worktree: '', branch: BRANCH, target: 'lime/local', head: landed, source: f.work, workerId: 'tepig', picked: true }, 'review-passed-cleanup', CARD);
  tryClose(f);
  assertStillSentBack(f);
});

test('a gate rebase that moves the worker branch does not make the sent-back head newer', async (t) => {
  const f = await sentBesideTargetEdit(t);
  const plan = { repo: f.repo, base: '', target: 'lime/local', branch: BRANCH, worktree: '.', candidate: f.work };
  const out = await f.hive.resolveConflictAtGate(plan, await f.hive.prepareSuiteOffMain(plan), CARD, 'tepig');
  assert.equal(git(f.repo, 'rev-parse', BRANCH), out.candidate, JSON.stringify(out));
  assert.notEqual(out.candidate, f.work);
  git(f.repo, 'merge', '-q', '--ff-only', BRANCH);
  f.hive.recordCardMerge(CARD, { sha: out.candidate, repo: f.repo, target: 'lime/local', source: out.candidate });
  tryClose(f);
  assertStillSentBack(f);
});

test('the merge gate stores the worker head a scratch rebase was made from', async (t) => {
  const f = await sentBesideTargetEdit(t, { send: false });
  const base = git(f.repo, 'rev-parse', 'lime/local');
  const candidate = pick(f, f.work);
  git(f.repo, 'reset', '-q', '--hard', base);
  f.hive.setMergeReviewer({ reviewBranch: async () => ({ ok: true, skipped: false, blocking: [], nonBlocking: [] }) });
  f.hive.reviewWaitingOnMerge = () => false;
  const god = f.hive.registry().godId;
  const done = { id: 'm1', from: 'tepig', to: god, act: 'done', cardId: CARD, subject: `${CARD} done`, body: `Branch ${BRANCH} @ ${f.work}.`, timestamp: new Date().toISOString() };
  await f.hive.runPreMergeReviewAndFinish('tepig', god, done, { repo: f.repo, branch: BRANCH, head: candidate, target: 'lime/local', testLine: '# pass 1', cardId: CARD },
    f.hive.readLedger(), [{ id: god, name: 'Boss' }, { id: 'tepig', name: 'Tepig' }], false, { repo: f.repo, base, candidate, rebasedFrom: f.work, result: { ok: true, line: '# pass 1' } });
  assert.equal(git(f.repo, 'rev-parse', 'lime/local'), candidate, 'the scratch rebase landed');
  assert.equal(mergeOf(f, candidate)?.source, f.work, JSON.stringify(f.card()));
});

test('a merge with no source head that git cannot place keeps the card open and logs one row', async (t) => {
  const f = await sentBesideTargetEdit(t);
  const landed = pick(f, f.work);
  f.hive.recordCardMerge(CARD, { sha: landed, repo: f.repo, target: 'lime/local' });
  tryClose(f);
  tryClose(f);
  assertStillSentBack(f);
  const said = rows(f, UNKNOWN).map((l) => JSON.parse(l));
  assert.equal(said.length, 1);
  assert.deepEqual([said[0].id, said[0].head, said[0].sentBackHead], [CARD, landed, f.work]);
});

test('a merge with no source head that builds on the sent-back head answers it', async (t) => {
  const f = await mergedCard(t);
  await sendBack(f);
  const fixed = addCommit(f.repo, BRANCH, 'finding-fix.txt');
  git(f.repo, 'merge', '-q', '--ff-only', BRANCH);
  f.hive.recordCardMerge(CARD, { sha: fixed, repo: f.repo, target: 'lime/local' });
  tryClose(f);
  assert.equal(f.card().status, 'done', JSON.stringify(f.card()));
  assert.equal(rows(f, UNKNOWN).length, 0);
});

test('a merge first linked without its source head gains it from the next record', async (t) => {
  const f = await sentBesideTargetEdit(t);
  const link = { sha: pick(f, f.work), repo: f.repo, target: 'lime/local' };
  f.hive.recordCardMerge(CARD, link);
  f.hive.recordCardMerge(CARD, { ...link, source: f.work });
  f.hive.recordCardMerge(CARD, link);
  assert.deepEqual(f.card().merges, [{ ...link, source: f.work }]);
});
