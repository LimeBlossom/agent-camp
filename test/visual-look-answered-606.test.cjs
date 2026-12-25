'use strict';

// Card task-20261222054637-606: Lime answered a visual ask "good", Snivy passed the look and a done was sent, yet Camp held the
// merge for that same look and asked again (wwr-vfx-r2-blunt-look, wwr-px-hit-move-vfx). On wwr-vfx-r2-firedash-look the
// approved ask showed only videos, so an older picture ask still spoke.

require('../test-support/fixture-identity.cjs');

const test = require('node:test');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { mergeBranch } = loadTs('src/main/campTools.ts');
const { needsLimeApproval, approvalHolds, visualApprovalCovers, reviewGateReason } = loadTs('src/main/harnessFfMerge.ts');

const ASKED = '2026-12-24T00:39:44Z';
const ANSWERED = '2026-12-24T04:13:02Z';
const BEFORE_ASK = '2026-12-23T13:28:16Z';
const BETWEEN = '2026-12-24T02:00:00Z';
const AFTER = '2026-12-24T04:14:41Z';
const BRANCH = 'w1/blunt';

const PICTURE_ASK = { q: '**Is the Lines hit good to merge?**\n\n![grid](/shots/lines.png)\n\n`/shots/lines.mp4`', answers: ['Good', 'Change it'], a: 'good', askedAt: ASKED, answeredAt: ANSWERED };
const SHIP_ASK = { q: '**Shock hit in the game: ship it?**\n\n![wrap](/shots/wrap.png)', answers: 'yes_no', a: 'good', askedAt: ASKED, answeredAt: ANSWERED };
const OLDER_PICK = { q: '**Which fire dash should go into the game?**\n\n![grid](/shots/dash.png)', answers: ['Fluid sim', 'Shader', 'Rework'], a: 'Fluid sim.  Be careful about lighting.', askedAt: BEFORE_ASK, answeredAt: BEFORE_ASK };
const VIDEO_ASK = { q: '**Is this fire dash good to go into the game?**\n\n`/shots/dash-normal.mp4`\n\n`/shots/dash-half.mp4`', answers: ['Good', 'Change it'], a: 'good', askedAt: ASKED, answeredAt: ANSWERED };

function git(repo, args, date) {
  const env = date ? { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : process.env;
  return execFileSync('git', ['-C', repo, ...args], { env, encoding: 'utf8' }).trim();
}
function commit(dir, file, date) {
  fs.writeFileSync(path.join(dir, file), file);
  git(dir, ['add', file]);
  git(dir, ['commit', '-qm', file], date);
}

/** master, and a worker branch whose work was committed before Lime was asked. */
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'md-look-606-'));
  t.after(() => rmTree(root));
  const repo = path.join(root, 'repo');
  const wt = path.join(root, 'wt');
  fs.mkdirSync(repo);
  git(repo, ['init', '-q', '-b', 'master']);
  commit(repo, 'base.txt', '2026-12-01T00:00:00Z');
  git(repo, ['worktree', 'add', '-q', '-b', BRANCH, wt, 'master']);
  commit(wt, 'hit.txt', BEFORE_ASK);
  return { root, repo, wt };
}
/** The branch takes in a moved master after Lime answered, as all three real branches did or could. */
function takeInMaster({ repo, wt }, date = AFTER) {
  commit(repo, 'moved.txt', date);
  git(wt, ['merge', '-q', '--no-ff', '--no-edit', 'master'], date);
}

const card = (humanQA, extra = {}) => ({
  id: 'wwr-vfx-blunt', title: 'Blunt hit', assignee: 'w1', status: 'doing', project: 'WWR', kind: 'visual-judgment', branch: BRANCH,
  steps: [{ title: 'polish it, then ask Lime', kind: 'visual-judgment' }, { title: 'port it', kind: 'code' }], humanQA, ...extra
});
const at = ({ repo }) => ({ repo, target: 'master', head: BRANCH });

/** The worker sends its done on a floor and the reviewer accepts it (an art card is reviewed before it merges); returns the
 *  asks written to the card after the ones it had, and whether master took the branch. */
async function sendDone(t, fx, humanQA, extra = {}) {
  const home = path.join(fx.root, 'home');
  const hive = new HiveManager(() => home);
  t.after(() => hive.flushWrites());
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  await hive.ensureAgent({ id: 'rev', name: 'Sprigatito', provider: 'claude', cwd: home, role: 'Code Reviewer' });
  hive.gtSuiteRunner = async () => ({ ok: true, line: 'wwr gate green' });
  hive.setFfMergeDeps({ repos: { GT: fx.repo, HoHo: fx.repo } });
  const tip = git(fx.repo, ['rev-parse', BRANCH]);
  // Snivy passed the look at this head, as on the real cards.
  const png = path.join(fx.root, 'judged.png');
  fs.writeFileSync(png, 'png');
  hive.writeTasks([card(humanQA, { visualVerdict: { verdict: 'PASS', by: 'snivy', head: tip, imagePath: png, imageSha256: crypto.createHash('sha256').update('png').digest('hex'), at: AFTER, question: 'Does it read?', depicts: 'none: a hit effect' }, ...extra })]);
  fs.writeFileSync(path.join(home, 'hive', 'agents', 'w1', 'outbox', 'done.json'), JSON.stringify({
    to: 'boss', act: 'done', subject: 'wwr-vfx-blunt done',
    body: `Branch ${BRANCH} (worktree ${fx.wt})\nHitTests verbatim: Passed!  - Failed:     0, Passed:    31, Skipped:     0, Total:    31`
  }));
  const settle = async () => { await hive.routeSettled(); await hive.campSuiteQueue; await hive.routeSettled(); await hive.flushWrites(); };
  await settle();
  const src = () => hive.tasks().tasks.find((c) => c.id === 'wwr-vfx-blunt');
  const review = hive.tasks().tasks.find((c) => c.reviewOf?.card === 'wwr-vfx-blunt');
  assert.ok(review, 'the done went on to a reviewer');
  fs.writeFileSync(path.join(home, 'hive', 'agents', 'rev', 'outbox', 'report.json'), JSON.stringify({
    to: 'boss', act: 'done', cardId: review.id, subject: 'accept', body: 'accept',
    review: { card: 'wwr-vfx-blunt', head: tip, verdict: 'accept', fixes: [], escalate: false, tokens: { net: 'same', adds: 'none', removes: 'none', payer: 'worker', reason: 'no model turns added' }, coverage: [{ step: 1, evidence: 'hit.txt' }, { step: 2, evidence: 'hit.txt' }] }
  }));
  // The accept replays the done, and the replay runs the suite before it merges: two rounds of routing.
  await settle();
  await settle();
  const after = hive.tasks().tasks.find((c) => c.id === 'wwr-vfx-blunt');
  let merged = true;
  try { git(fx.repo, ['merge-base', '--is-ancestor', tip, 'master']); } catch { merged = false; }
  return { asked: after.humanQA.slice(humanQA.length).map((e) => e.q), merged, log: hive.logTail(100) };
}

for (const [name, humanQA] of [
  ['wwr-vfx-r2-blunt-look (Good / Change it, no approve_answers)', [PICTURE_ASK]],
  ['wwr-px-hit-move-vfx (yes_no answered good)', [SHIP_ASK]],
  ['wwr-vfx-r2-firedash-look (video-only ask after a picture pick)', [OLDER_PICK, VIDEO_ASK]]
]) {
  test(`${name}: after the approving answer the done goes on, with no second question`, async (t) => {
    const fx = fixture(t);
    takeInMaster(fx);
    const r = await sendDone(t, fx, humanQA);
    assert.deepEqual(r.asked, []);
    assert.ok(!r.log.some((e) => e.kind === 'auto-merge-decline' && e.reason === 'approval pending'), 'not held for Lime');
    assert.equal(r.merged, true, 'merged once the reviewer accepted');
  });
}

test('the merge tool lets the looked-at head through', (t) => {
  const fx = fixture(t);
  takeInMaster(fx);
  const hive = path.join(fx.root, 'hive');
  fs.mkdirSync(hive);
  fs.writeFileSync(path.join(hive, 'tasks.json'), JSON.stringify({ tasks: [card([PICTURE_ASK])] }));
  const res = mergeBranch({ repo: fx.repo, branch: BRANCH, target: 'master', cardId: 'wwr-vfx-blunt', hiveRoot: hive });
  assert.doesNotMatch(res.error ?? '', /approval pending/);
});

test('the video ask answered good is the latest visual answer and covers the head', (t) => {
  const fx = fixture(t);
  const c = card([OLDER_PICK, VIDEO_ASK]);
  assert.ok(!approvalHolds(c).includes("Lime's latest visual answer is not an approval"));
  assert.equal(visualApprovalCovers(c, fx.repo, 'master', BRANCH), true);
  assert.equal(needsLimeApproval(c, at(fx)), false);
});

test('a video-only ask answered with a change holds a card an older picture ask approved', () => {
  const c = card([PICTURE_ASK, { ...VIDEO_ASK, a: 'Change it' }], { kind: 'code', steps: [] });
  assert.equal(needsLimeApproval(c), true);
});

const SPLAT = { kind: 'splat', steps: [{ title: 'paint it', kind: 'splat' }, { title: 'port it', kind: 'code' }] };

// task-20261206172210-2101 went accept, "art kind needs review", back to the reviewer three times on 12-15.
test('an art card merges once the reviewer accepted its head, not back to the reviewer', async (t) => {
  const r = await sendDone(t, fixture(t), [], SPLAT);
  assert.deepEqual(r.asked, []);
  assert.equal(r.merged, true, 'merged once the reviewer accepted');
});

test('an art card is held again when its branch gains work past the accepted head', (t) => {
  const fx = fixture(t);
  const c = card([], { ...SPLAT, reviewPassed: { repo: fx.repo, branch: BRANCH, target: 'master', head: git(fx.repo, ['rev-parse', BRANCH]) } });
  assert.equal(reviewGateReason(c, '', {}, 'w1', at(fx)), null);
  commit(fx.wt, 'more.txt', AFTER);
  assert.match(reviewGateReason(c, '', {}, 'w1', at(fx)), /art kind/);
});

test('the look hold stands without an approving answer, or without a head to check it against', (t) => {
  const fx = fixture(t);
  assert.equal(needsLimeApproval(card([PICTURE_ASK]), at(fx)), false);
  assert.equal(needsLimeApproval(card([PICTURE_ASK])), true);
  assert.equal(needsLimeApproval(card([]), at(fx)), true);
  assert.equal(needsLimeApproval(card([{ ...PICTURE_ASK, a: 'Change it' }]), at(fx)), true);
  assert.equal(needsLimeApproval(card([PICTURE_ASK], { approvalRequired: true }), at(fx)), true);
  assert.equal(needsLimeApproval(card([PICTURE_ASK, { q: 'Ship it?', askedAt: AFTER }]), at(fx)), true);
});

for (const [name, change] of [
  ['work committed after the answer', (fx) => commit(fx.wt, 'later.txt', AFTER)],
  ['work committed while the ask was waiting', (fx) => commit(fx.wt, 'unseen.txt', BETWEEN)],
  ['a hand edit inside the merge of master', (fx) => {
    commit(fx.repo, 'moved.txt', AFTER);
    git(fx.wt, ['merge', '-q', '--no-ff', '--no-commit', 'master']);
    fs.writeFileSync(path.join(fx.wt, 'hit.txt'), 'edited in the merge');
    git(fx.wt, ['add', 'hit.txt']);
    git(fx.wt, ['commit', '-qm', 'merge'], AFTER);
  }],
  ['a merge of a branch that is not on the target', (fx) => {
    git(fx.repo, ['branch', 'side', 'master']);
    const side = path.join(fx.root, 'side');
    git(fx.repo, ['worktree', 'add', '-q', side, 'side']);
    commit(side, 'side.txt', BEFORE_ASK);
    git(fx.wt, ['merge', '-q', '--no-ff', '--no-edit', 'side'], AFTER);
  }]
]) {
  test(`still held: ${name}`, (t) => {
    const fx = fixture(t);
    change(fx);
    assert.equal(needsLimeApproval(card([PICTURE_ASK]), at(fx)), true);
  });
}
