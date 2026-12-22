'use strict';

// Card 417: a review, send-back or hold about to act on a card whose branch is already on the target closes the card
// as merged instead. The base is worked out from the card's createdAt (the target as of then), never stored. Every test
// goes through a real caller (runPreMergeReviewAndFinish, openReviewCard, reviewSendBack) on a temp git repo, and every
// test ends on a close, so each fails on the parent (which has no landed close).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');

const CARD = 'landed-417';
const BRANCH = 'bulbasaur/landed-417';
const TARGET = 'main';
const BASE_AT = '2026-12-20T08:00:00Z';
const CREATED_AT = '2026-12-20T09:00:00.000Z';
const WORK_AT = '2026-12-20T10:00:00Z';
const LANDED_AT = '2026-12-20T11:00:00Z';
const LATER_AT = '2026-12-20T12:00:00Z';
const TOKENS = { net: 'same', adds: 'none', removes: 'none', payer: 'worker', reason: 'no extra turns' };

function git(repo, at, ...args) {
  const env = { ...process.env, GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at };
  return execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-C', repo, ...args], { encoding: 'utf8', env }).trim();
}
function commit(repo, at, rel, text) {
  fs.writeFileSync(path.join(repo, rel), text);
  git(repo, at, 'add', rel);
  git(repo, at, 'commit', '-qm', rel);
  return git(repo, at, 'rev-parse', 'HEAD');
}

/** main holds base (dated before the card); BRANCH forks from it with two commits dated after. `shape` decides how main
 *  holds them: 'ancestor' fast-forwards them, 'picked' cherry-picks them (new shas, same patches), 'new' takes only
 *  the first, 'empty' gives the branch no commit of its own. `card` replaces the card fields (a legacy card passes only
 *  what an old card had). */
async function floor(t, shape, card) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'landed-417-'));
  t.after(() => rmTree(root));
  const home = path.join(root, 'home');
  const repo = path.join(root, 'repo');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });
  git(repo, BASE_AT, 'init', '-q', '-b', TARGET);
  const base = commit(repo, BASE_AT, 'base.txt', 'base\n');
  // 'lateEmpty': the target moves after the card was created and the branch is cut from the new tip, with no commits.
  if (shape === 'lateEmpty') commit(repo, WORK_AT, 'moved.txt', 'moved\n');
  git(repo, WORK_AT, 'checkout', '-q', '-b', BRANCH);
  const own = [];
  if (shape !== 'empty' && shape !== 'lateEmpty') { own.push(commit(repo, WORK_AT, 'a.txt', 'a\n')); own.push(commit(repo, WORK_AT, 'b.txt', 'b\n')); }
  const tip = git(repo, WORK_AT, 'rev-parse', 'HEAD');
  git(repo, LANDED_AT, 'checkout', '-q', TARGET);
  if (shape === 'ancestor') git(repo, LANDED_AT, 'merge', '--ff-only', '-q', BRANCH);
  else if (shape === 'picked') { commit(repo, LANDED_AT, 'other.txt', 'other\n'); for (const c of own) git(repo, LANDED_AT, 'cherry-pick', c); }
  else if (shape === 'new') git(repo, LANDED_AT, 'cherry-pick', own[0]);
  commit(repo, LATER_AT, 'later.txt', 'target moved on\n');

  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'bulbasaur', name: 'Bulbasaur', provider: 'claude', cwd: home });
  hive.setFfMergeDeps({ repos: { HoHo: repo } });
  let reviews = 0;
  hive.setMergeReviewer({ reviewBranch: async () => { reviews += 1; return { ok: true, skipped: false, blocking: [], nonBlocking: [] }; } });
  hive.writeTasks([card ?? {
    id: CARD, title: 'landed card', assignee: 'bulbasaur', status: 'todo', project: 'HoHo', branch: BRANCH, dependsOn: [],
    createdAt: CREATED_AT, steps: [{ title: 'work', kind: 'code' }], tokens: TOKENS, notes: 'bulbasaur: done sent'
  }]);
  const cardNow = () => hive.readLedger().find((c) => c.id === CARD);
  const closes = () => hive.logTail(500).filter((r) => r.kind === 'landed-close' && r.id === CARD);
  const done = { id: 'm1', from: 'bulbasaur', to: 'god', act: 'done', subject: 'Done ' + CARD, body: 'Implemented on ' + BRANCH + ' @ ' + tip.slice(0, 8), timestamp: new Date().toISOString(), writtenAt: Date.now() };
  const preMerge = () => hive.runPreMergeReviewAndFinish('bulbasaur', 'god', done,
    { repo, branch: BRANCH, head: tip, target: TARGET, testLine: '# pass 1', cardId: CARD },
    hive.readLedger(), [{ id: 'god', name: 'Boss' }, { id: 'bulbasaur', name: 'Bulbasaur' }], false);
  const sendBack = () => hive.reviewSendBack(cardNow(), { fixes: [{ where: 'a.txt', scenario: 's', expected: 'e' }], escalate: false }, 'reviewer', tip);
  const openReview = () => hive.openReviewCard(CARD, { repo, branch: BRANCH, head: tip, target: TARGET });
  /** Lands what the branch still has off the target, so a card that stayed open must now close. */
  const landRest = () => git(repo, LATER_AT, 'cherry-pick', own[1]);
  return { hive, repo, base, tip, own, cardNow, closes, preMerge, sendBack, openReview, landRest, reviews: () => reviews };
}
const mergedLines = (c) => String(Array.isArray(c.notes) ? c.notes.join('\n') : c.notes ?? '').split('\n').filter((l) => /^merged [0-9a-f]{8} into /.test(l));

function assertClosed(f) {
  const c = f.cardNow();
  assert.equal(c.status, 'done', 'the landed card closes as merged');
  assert.equal(c.review?.merged?.head, f.tip, 'the merge record names the landed head');
  assert.equal(mergedLines(c).length, 1, 'one merged note');
  assert.equal(f.closes().length, 1, 'one landed-close row');
}

test('a fast-forwarded head closes at the pre-merge review with no review run', async (t) => {
  const f = await floor(t, 'ancestor');
  await f.preMerge();
  await f.hive.flushWrites();
  assert.equal(f.reviews(), 0, 'no model review ran');
  assertClosed(f);
});

test('a cherry-picked equivalent closes when a review card would open', async (t) => {
  const f = await floor(t, 'picked');
  assert.equal(f.openReview(), undefined, 'no review card opens');
  assertClosed(f);
});

test('one new commit still reviews and is sent back; once it lands the card closes', async (t) => {
  const f = await floor(t, 'new');
  await f.preMerge();
  await f.hive.flushWrites();
  assert.equal(f.reviews(), 1, 'the head with a new commit is reviewed');
  f.hive.patchTask(CARD, { status: 'todo' });
  f.sendBack();
  assert.equal(f.cardNow().reviewSendBacks, 1, 'the send-back went through');
  assert.notEqual(f.cardNow().status, 'done');
  assert.equal(f.closes().length, 0);
  f.landRest();
  f.sendBack();
  assertClosed(f);
  assert.equal(f.cardNow().reviewSendBacks, 1, 'the landed send-back is not counted');
});

test('a legacy card held for the Boss (no steps, tokens or stored base) closes at the send-back', async (t) => {
  const f = await floor(t, 'ancestor', {
    id: CARD, title: 'legacy card', assignee: 'bulbasaur', status: 'blocked', project: 'HoHo', branch: BRANCH, createdAt: CREATED_AT,
    bossTriage: { at: '2026-12-16T09:00:00.000Z', reason: 'held after 2 send-backs' }
  });
  f.sendBack();
  assertClosed(f);
  assert.equal(f.cardNow().bossTriage, undefined, 'the hold ends with the close');
});

test('a mid-step card stays open; at its last step it closes', async (t) => {
  const f = await floor(t, 'ancestor', {
    id: CARD, title: 'stepped card', assignee: 'bulbasaur', status: 'todo', project: 'HoHo', branch: BRANCH, dependsOn: [], createdAt: CREATED_AT,
    steps: [{ title: 'design', kind: 'design' }, { title: 'implement', kind: 'code' }], tokens: TOKENS
  });
  f.openReview();
  assert.notEqual(f.cardNow().status, 'done', 'a card with steps left still opens a review');
  assert.notEqual(f.cardNow().status, 'done');
  assert.equal(f.closes().length, 0);
  f.hive.patchTask(CARD, { stepsDone: [{ step: 1, summary: 'designed', at: CREATED_AT }], review: undefined });
  assert.equal(f.openReview(), undefined);
  assertClosed(f);
});

test('a head with no work past the base, or a card older than the target, stays open', async (t) => {
  const empty = await floor(t, 'empty');
  empty.openReview();
  assert.notEqual(empty.cardNow().status, 'done', 'a branch with no commits of its own still reviews');
  assert.equal(empty.closes().length, 0);
  const late = await floor(t, 'lateEmpty');
  late.openReview();
  assert.notEqual(late.cardNow().status, 'done', 'a branch cut from a moved target with no commits still reviews');
  assert.equal(late.closes().length, 0);
  const old = await floor(t, 'ancestor');
  old.hive.patchTask(CARD, { createdAt: '2026-12-19T09:00:00.000Z' });
  old.openReview();
  assert.notEqual(old.cardNow().status, 'done', 'no target commit before createdAt: fails closed');
  assert.equal(old.closes().length, 0);
  old.hive.patchTask(CARD, { createdAt: CREATED_AT, review: undefined });
  assert.equal(old.openReview(), undefined);
  assertClosed(old);
});
