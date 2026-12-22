'use strict';

// A newer done on a card whose review is still open keeps that review card: same id, reviewer and place in the queue.
// Only what it reviews moves (head, title, description). A reviewer already working it is told the head moved.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const filedDigest = require('../test-support/boss-digest.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { planPoolClaim } = loadTs('src/main/poolAssignment.ts');
const { computeWaitingOn } = loadTs('src/shared/waitingOn.ts');
const { judgedFindingIds, owedVerdictFindings } = loadTs('src/main/reviewVerdicts.ts');
Object.assign(process.env, { GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.com' });

const TARGET = 'lime/local';
const BRANCH = 'w1/feature';
const ID = 'task-20261208210014-rv2441';
const REVIEWER = 'sprig';
// The card declares net higher: the hold the harness can see in a fixture repo (it cannot render this repo's prompts to measure growth).
const TOKENS = { net: 'higher', adds: 'prompt text on every turn', removes: 'nothing', payer: 'worker', reason: 'fixture' };
const CLEAN = { ok: true, skipped: false, blocking: [], nonBlocking: [], findings: [] };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond, what, ms = 30_000) {
  const end = Date.now() + ms;
  while (Date.now() < end && !cond()) await sleep(50);
  assert.ok(cond(), 'timed out waiting for ' + what);
}
// Waits for the router and every job it started to settle, so a "nothing happened" check does not depend on box speed.
async function quiet(f) {
  const h = f.hive;
  h.routeOnce();
  for (let i = 0; i < 20; i++) {
    await h.routeSettled();
    await h.approvedRunsIdle();
    await Promise.all([...h.suiteLaneLanding.values()]);
    await h.routeSettled();
    if (h.approvedRuns.size === 0 && h.campSuitePending === 0 && h.runningSuites.size === 0 && h.suiteJobInFlight.size === 0) return;
    await sleep(50);
  }
  assert.fail('the floor never went quiet');
}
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
};
const CARD = {
  id: ID, title: 'Card under review', assignee: 'w1', status: 'doing', project: 'PokeCamp', branch: BRANCH, kind: 'code',
  steps: [{ title: 'work', kind: 'code' }], tokens: TOKENS, dependsOn: [], createdAt: '2026-12-08T09:00:00Z',
  description: 'Work:\n1. Add feature.txt', brief: 'x', notes: '', result: ''
};

// The worker's done as the harness stores it on the card while the review runs (review.done), replayed on an accept.
const DONE_STORED = { from: 'w1', subject: ID + ' done', body: 'Branch: ' + BRANCH + '\nnode --test test/ok.test.cjs: 1 passed, 0 failed' };

async function floor(t, { card = {}, reviewer = true, rev = CLEAN, failing = false, noBranch = false } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-rvkeep-'));
  t.after(() => rmTree(tmp));
  const repo = path.join(tmp, 'main-repo');
  const scratch = path.join(tmp, 'scratch');
  const wt = path.join(scratch, 'w1', 'MD-worker');
  git('init', '-q', '-b', TARGET, repo);
  commit(repo, 'base.txt', 'base\n');
  commit(repo, 'test/ok.test.cjs', "require('node:test')('ok', () => {});\n");
  // The failing suite is on the base: a red test the branch itself adds is now refused at its done (done precheck), before any review.
  if (failing) commit(repo, 'test/bad.test.cjs', "require('node:test')('bad', () => { throw new Error('regression'); });\n");
  git('-C', repo, 'branch', BRANCH);
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  git('-C', repo, 'worktree', 'add', '-q', wt, BRANCH);
  if (!noBranch) commit(wt, 'src/main/messageTemplates.ts', 'export const T = "' + 'prompt text that grows every turn '.repeat(8) + '";\n');
  const home = path.join(tmp, 'home');
  fs.mkdirSync(home);
  const state = { rev };
  const open = async () => {
    const hive = new HiveManager(() => home);
    await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
    // A real floor lists every card project; the reviewer's review card is a PokeCamp card.
    fs.writeFileSync(path.join(hive.root(), 'projects.json'), JSON.stringify([{ name: 'PokeCamp', repo: null }]));
    await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
    if (reviewer) await hive.ensureAgent({ id: REVIEWER, name: 'Sprigatito', provider: 'claude', cwd: home, role: 'Code Reviewer' });
    if (reviewer === 'archived') hive.setArchived(REVIEWER, true, { caller: 'card-close', reason: 'test fixture' });
    hive.setFfMergeDeps({ repos: { Camp: repo, GT: path.join(home, 'no-gt'), HoHo: path.join(home, 'no-hoho') }, scratchRoot: scratch });
    hive.setApprovedMergeDeps({ scratchRoot: scratch, cleanup: () => false });
    hive.setMergeReviewer({ reviewBranch: async () => state.rev });
    return hive;
  };
  const f = { tmp, repo, wt, home, state, open };
  f.hive = await open();
  f.hive.writeTasks([{ ...CARD, ...(noBranch ? { branch: undefined } : {}), ...card }]);
  const root = () => path.join(home, 'hive');
  const writeOut = (agent, msg) => {
    const dir = path.join(root(), 'agents', agent, 'outbox');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'm-' + Date.now() + '-' + Math.random().toString(36).slice(2) + '.json'), JSON.stringify(msg));
    f.hive.routeOnce();
  };
  f.done = () => writeOut('w1', {
    to: 'boss', act: 'done', subject: ID + ' done', cardId: ID,
    body: 'Branch: ' + BRANCH + '\nnode --test test/ok.test.cjs: 1 passed, 0 failed\nTokens: adds prompt text on every turn, removes nothing, net: higher because the template grows.'
  });
  f.ledger = () => f.hive.readLedger();
  f.card = (id = ID) => f.ledger().find((c) => c.id === id);
  f.reviewCards = () => f.ledger().filter((c) => c && c.kind === 'review' && c.reviewOf && c.reviewOf.card === ID);
  f.openReview = () => f.reviewCards().find((c) => c.status !== 'done');
  f.report = (review, extra = {}) => {
    const rc = f.openReview() || f.reviewCards().slice(-1)[0];
    writeOut(REVIEWER, { to: 'boss', act: 'done', cardId: rc && rc.id, subject: 'review ' + ID + ' @' + String(review.head).slice(0, 7) + ': ' + review.verdict, body: 'typed review attached', review, ...extra });
  };
  f.head = () => git('-C', wt, 'rev-parse', 'HEAD');
  f.tip = () => git('-C', repo, 'rev-parse', TARGET);
  f.base = f.tip();
  f.inbox = (agent) => {
    const dir = path.join(root(), 'agents', agent, 'inbox');
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir).filter((x) => x.endsWith('.json')).sort().map((x) => JSON.parse(fs.readFileSync(path.join(dir, x), 'utf8')));
  };
  // A Boss wake about this card: any inbox mail naming it. Digest lines are filed, never typed in as a wake.
  f.bossMail = () => f.inbox('god-1').filter((m) => JSON.stringify(m).includes(ID));
  f.bossDigest = () => filedDigest(f.hive, 'god-1').filter((m) => JSON.stringify(m).includes(ID));
  f.accept = (extra = {}) => ({ card: ID, head: f.head(), verdict: 'accept', fixes: [], escalate: false, coverage: [{ step: 1, evidence: 'feature.txt added' }], tokens: TOKENS, leftovers: [], ...extra });
  f.sendBack = (extra = {}) => ({ card: ID, head: f.head(), verdict: 'send_back', fixes: [{ where: 'feature.txt:1', scenario: 'an empty feature file', expected: 'a guard that refuses the empty file' }], escalate: false, coverage: [], tokens: TOKENS, leftovers: [], ...extra });
  f.waitReview = () => waitFor(() => !!f.openReview(), 'the review card');
  f.writeOut = writeOut;
  f.reportFrom = (agent, review, cardId) => writeOut(agent, { to: 'boss', act: 'done', cardId: cardId || (f.openReview() || {}).id, subject: 'review ' + ID + ' @' + String(review.head).slice(0, 7) + ': ' + review.verdict, body: 'typed review attached', review });
  f.log = () => {
    f.hive.appends.flushSync(); // appendLog is queued off-thread; unflushed rows read as missing under load
    const p = path.join(root(), 'log.jsonl');
    return fs.existsSync(p) ? fs.readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return {}; } }) : [];
  };
  f.movedMail = () => [REVIEWER, 'sprig2'].flatMap((a) => f.inbox(a)).filter((m) => /moved to/.test(String(m.subject)));
  return f;
}



const superseded = (f) => f.reviewCards().filter((c) => c.status === 'done' && /superseded/.test(String(c.result)));

test('a newer done at a new head keeps the open review card and moves it to that head (exists)', async (t) => {
  const f = await floor(t);
  f.done();
  await f.waitReview();
  const first = f.openReview();
  commit(f.wt, 'feature.txt', 'more work\n');
  const head = f.head();
  assert.notEqual(head, first.reviewOf.head);
  f.done();
  await waitFor(() => f.openReview() && f.openReview().reviewOf.head === head, 'the review card at the new head');
  const now = f.openReview();
  assert.equal(now.id, first.id, 'the same review card');
  assert.equal(now.createdAt, first.createdAt, 'its place in the queue is kept');
  assert.equal(now.assignee, first.assignee);
  assert.equal(f.reviewCards().length, 1, 'no second review card');
  assert.equal(superseded(f).length, 0, 'nothing was closed as superseded');
  assert.equal(now.title, 'Review: Card under review (round 1)', 'the title names the parent work, not the sha');
  assert.match(now.description, new RegExp(head));
  assert.equal(f.card().review.reviewCard, first.id);
  assert.equal(f.card().review.head, head);
});

test('the same done sent twice leaves the open review card as it was (exists)', async (t) => {
  const f = await floor(t);
  f.done();
  await f.waitReview();
  const first = f.openReview();
  f.done();
  await quiet(f);
  assert.equal(f.reviewCards().length, 1);
  assert.deepEqual(f.openReview().reviewOf, first.reviewOf);
  assert.equal(f.openReview().id, first.id);
  assert.equal(f.inbox(REVIEWER).filter((m) => /moved to/.test(String(m.subject))).length, 0, 'no head-moved mail without a move');
});

test('a reviewer already working the card is told the head moved, its report on the old head is refused and its report on the new head is taken (exists; asserts both)', async (t) => {
  const f = await floor(t);
  f.done();
  await f.waitReview();
  const first = f.openReview();
  f.hive.patchTask(first.id, { status: 'doing' });
  const oldHead = f.head();
  commit(f.wt, 'feature.txt', 'more work\n');
  const head = f.head();
  f.done();
  await waitFor(() => f.openReview() && f.openReview().reviewOf.head === head, 'the review card at the new head');
  assert.equal(f.openReview().status, 'doing', 'the review stays in progress');
  const moved = f.inbox(REVIEWER).filter((m) => /moved to/.test(String(m.subject)));
  assert.equal(moved.length, 1, 'one head-moved mail');
  assert.match(moved[0].body, new RegExp(head));
  f.report(f.accept({ head: oldHead }));
  await quiet(f);
  assert.equal((f.card().reviewHistory || []).length, 0, 'a report on the old head is refused');
  f.report(f.accept());
  await waitFor(() => (f.card().reviewHistory || []).length === 1, 'the report on the new head');
  assert.equal(f.card().reviewHistory[0].head, head);
});

test('a newer done while the open review sits on a reviewer that went archived re-points that card to a live reviewer, no second card', async (t) => {
  const f = await floor(t);
  await f.hive.ensureAgent({ id: 'sprig2', name: 'Sprig Two', provider: 'claude', cwd: f.home, role: 'Code Reviewer' });
  f.done();
  await f.waitReview();
  const first = f.openReview();
  const gone = first.assignee;
  const live = gone === REVIEWER ? 'sprig2' : REVIEWER;
  // In progress, so requeueReviewCards (todo only) leaves it on the archived reviewer.
  f.hive.patchTask(first.id, { status: 'doing' });
  f.hive.setArchived(gone, true, { caller: 'card-close', reason: 'test fixture' });
  commit(f.wt, 'feature.txt', 'more work\n');
  const head = f.head();
  f.done();
  await waitFor(() => f.openReview() && f.openReview().reviewOf.head === head, 'the review card at the new head');
  const now = f.openReview();
  assert.equal(now.id, first.id, 'the same review card, re-pointed');
  assert.equal(now.assignee, live, 'handed to the live reviewer');
  assert.equal(now.status, 'todo', 'the live reviewer starts it fresh');
  assert.equal(f.reviewCards().length, 1, 'no second review card');
  assert.equal(superseded(f).length, 0, 'nothing superseded');
  assert.equal(f.card().review.reviewCard, first.id);
  assert.equal(f.card().review.by, live);
});


test('a reviewer going archived returns its todo review cards to the other reviewer (exists elsewhere)', async (t) => {
  const f = await floor(t);
  await f.hive.ensureAgent({ id: 'sprig2', name: 'Sprig Two', provider: 'claude', cwd: f.home, role: 'Code Reviewer' });
  f.done();
  await f.waitReview();
  const rc = f.openReview();
  const live = rc.assignee === REVIEWER ? 'sprig2' : REVIEWER;
  f.hive.setArchived(rc.assignee, true, { caller: 'card-close', reason: 'test fixture' });
  assert.equal(f.openReview().id, rc.id);
  assert.equal(f.openReview().assignee, live);
  assert.equal(f.card().review.by, live);
});

// Design rev 3 rows 5a-7e (card task-20261213030401-1452). Two reviewers; the first review card is put on a dead one.
async function onDeadReviewer(t, { status = 'doing', kill = 'archive', opts = {} } = {}) {
  const f = await floor(t, opts);
  await f.hive.ensureAgent({ id: 'sprig2', name: 'Sprig Two', provider: 'claude', cwd: f.home, role: 'Code Reviewer' });
  f.done();
  await f.waitReview();
  const first = f.openReview();
  const gone = first.assignee;
  const live = gone === REVIEWER ? 'sprig2' : REVIEWER;
  f.hive.patchTask(first.id, { status });
  if (kill === 'archive') f.hive.setArchived(gone, true, { caller: 'card-close', reason: 'test fixture' });
  else f.hive.setAgentOff((id) => id === gone);
  return { f, first, gone, live };
}
const newerDone = async (f) => {
  commit(f.wt, 'feature.txt', 'more work ' + Math.random() + '\n');
  const head = f.head();
  f.done();
  await waitFor(() => f.openReview() && f.openReview().reviewOf.head === head, 'the review card at the new head');
  return head;
};
const reuses = (f) => f.log().filter((e) => e.kind === 'review-kept' && e.requeuedFrom);

test('a newer done while the open review sits on a reviewer that went archived re-points that card to a live reviewer, no second card (a48d5e1a6) + no moved-to mail to either reviewer', async (t) => {
  const { f, first, gone, live } = await onDeadReviewer(t);
  await newerDone(f);
  assert.equal(f.openReview().id, first.id);
  assert.equal(f.openReview().assignee, live);
  assert.equal(f.movedMail().length, 0, 'no moved-to mail to either reviewer');
  await f.hive.appends.flush(); // flushSync skips the write already in flight
  const rows = reuses(f);
  assert.equal(rows.length, 1, 'one review-kept row with requeuedFrom');
  assert.equal(rows[0].requeuedFrom, gone);
  assert.equal(rows[0].moved, true);
});

test('5b: a newer done while the todo review sits on an OFF reviewer re-points that card to the live reviewer', async (t) => {
  const { f, first, live } = await onDeadReviewer(t, { status: 'todo', kill: 'off' });
  await newerDone(f);
  const now = f.openReview();
  assert.equal(now.id, first.id, 'the same review card');
  assert.equal(now.assignee, live);
  assert.equal(now.status, 'todo');
  assert.equal(f.reviewCards().length, 1);
  assert.equal(superseded(f).length, 0);
  assert.equal(f.card().review.by, live);
});

test('5c: with no live reviewer, a newer done re-points the open review card in place and keeps it todo; reviving a reviewer moves it there', async (t) => {
  const { f, first, gone, live } = await onDeadReviewer(t);
  f.hive.setArchived(live, true, { caller: 'card-close', reason: 'test fixture' });
  const head = await newerDone(f);
  const now = f.openReview();
  assert.equal(now.id, first.id, 'the same card, re-pointed in place');
  assert.equal(now.reviewOf.head, head);
  assert.equal(now.status, 'todo');
  assert.equal(now.assignee, gone, 'assignee unchanged with nobody to hand it to');
  assert.equal(f.reviewCards().length, 1);
  assert.equal(superseded(f).length, 0, 'nothing superseded');
  f.hive.setArchived(live, false, { caller: 'act:unarchive-agent', reason: 'test fixture' });
  f.hive.requeueReviewCards();
  assert.equal(f.openReview().assignee, live, 'handed to the revived reviewer');
});

test("after the re-point, a report from the archived reviewer on the reused card is refused and changes nothing; a card requeued A -> B -> A takes A's report and refuses B's", async (t) => {
  const { f, first, gone, live } = await onDeadReviewer(t);
  await newerDone(f);
  f.reportFrom(gone, f.accept(), first.id);
  await quiet(f);
  assert.equal((f.card().reviewHistory || []).length, 0, 'the old assignee\'s report is refused');
  assert.equal(f.openReview().id, first.id);
  assert.equal(f.openReview().assignee, live);
  f.reportFrom(live, f.accept(), first.id);
  await waitFor(() => (f.card().reviewHistory || []).length === 1, 'the current assignee\'s report');
});

test('a card requeued A -> B -> A takes A\'s report and refuses B\'s', async (t) => {
  const f = await floor(t);
  await f.hive.ensureAgent({ id: 'sprig2', name: 'Sprig Two', provider: 'claude', cwd: f.home, role: 'Code Reviewer' });
  f.done();
  await f.waitReview();
  const rc = f.openReview();
  const a = rc.assignee;
  const b = a === REVIEWER ? 'sprig2' : REVIEWER;
  f.hive.setAgentOff((id) => id === a);
  f.hive.requeueReviewCards();
  assert.equal(f.openReview().assignee, b);
  f.hive.setAgentOff((id) => id === b);
  f.hive.requeueReviewCards();
  assert.equal(f.openReview().assignee, a);
  f.hive.setAgentOff(() => false);
  f.reportFrom(b, f.accept(), rc.id);
  await quiet(f);
  assert.equal((f.card().reviewHistory || []).length, 0, 'B no longer holds the card');
  f.reportFrom(a, f.accept(), rc.id);
  await waitFor(() => (f.card().reviewHistory || []).length === 1, 'A\'s report');
});

test('5e: the reused card carries the new head and findings, no old brief or result, the same round, and src.reviewSendBacks unchanged', async (t) => {
  const { f, first } = await onDeadReviewer(t);
  f.hive.patchTask(first.id, { brief: 'old brief', result: 'half a review' });
  f.hive.patchTask(ID, { reviewSendBacks: 1 });
  const head = await newerDone(f);
  const now = f.openReview();
  assert.equal(now.id, first.id);
  assert.equal(now.reviewOf.head, head);
  assert.match(now.description, new RegExp(head));
  assert.ok(!now.brief, 'old brief cleared');
  assert.ok(!now.result, 'old result cleared');
  assert.equal(now.reviewOf.round, first.reviewOf.round, 'same round');
  assert.equal(f.card().reviewSendBacks, 1, 'send-back count untouched');
});

test('6a: the same done sent again after the re-point changes nothing and sends no mail', async (t) => {
  const { f, first } = await onDeadReviewer(t);
  await newerDone(f);
  const before = f.openReview();
  f.done();
  await quiet(f);
  assert.equal(f.openReview().id, first.id);
  assert.deepEqual(f.openReview().reviewOf, before.reviewOf);
  assert.equal(f.openReview().assignee, before.assignee);
  assert.equal(f.reviewCards().length, 1);
  assert.equal(f.movedMail().length, 0);
  await f.hive.appends.flush();
  assert.equal(reuses(f).length, 1, 'no second reuse row');
});

test("with src.review.by left on the archived reviewer, replaying the done sets it to the card's assignee and opens nothing", async (t) => {
  const { f, first, gone, live } = await onDeadReviewer(t, { status: 'todo' });
  f.hive.requeueReviewCards();
  assert.equal(f.openReview().assignee, live);
  f.hive.patchTask(ID, { review: { ...f.card().review, by: gone } });
  f.done();
  await waitFor(() => f.card().review.by === live, 'src.review.by back on the assignee');
  assert.equal(f.reviewCards().length, 1);
  assert.equal(f.openReview().id, first.id);
});

test('two open review cards on dead reviewers are both superseded and one new card opens (regression guard)', async (t) => {
  const { f, first, gone, live } = await onDeadReviewer(t);
  const twin = { ...first, id: first.id + 'b', assignee: gone, status: 'doing' };
  f.hive.writeTasks([...f.ledger(), twin]);
  commit(f.wt, 'feature.txt', 'more work\n');
  const head = f.head();
  f.done();
  await waitFor(() => f.openReview() && f.openReview().reviewOf.head === head, 'a review card at the new head');
  assert.equal(superseded(f).length, 2, 'both old cards superseded');
  const open = f.reviewCards().filter((c) => c.status !== 'done');
  assert.equal(open.length, 1);
  assert.notEqual(open[0].id, first.id);
  assert.notEqual(open[0].id, twin.id);
  assert.equal(open[0].assignee, live);
});

test('7b: a newer done on a closed card opens and re-points nothing', async (t) => {
  const { f, first } = await onDeadReviewer(t);
  f.hive.patchTask(ID, { status: 'done' });
  const before = f.ledger().find((c) => c.id === first.id);
  commit(f.wt, 'feature.txt', 'more work\n');
  f.done();
  await quiet(f);
  assert.equal(f.reviewCards().length, 1);
  assert.deepEqual(f.ledger().find((c) => c.id === first.id).reviewOf, before.reviewOf);
  assert.equal(f.ledger().find((c) => c.id === first.id).assignee, before.assignee);
});

for (const [name, mk] of [
  ['send_back', (f) => f.sendBack()],
  ['needs_boss', (f) => f.accept({ needs_boss: { reason: 'a question for the Boss' } })]
]) {
  test('one test per verdict: after a ' + name + ' review, the next done opens a new review card and the judged card keeps status done and its result', async (t) => {
    const f = await floor(t);
    f.done();
    await f.waitReview();
    const judged = f.openReview();
    f.report(mk(f));
    await waitFor(() => f.ledger().find((c) => c.id === judged.id).status === 'done', 'the judged review card closed');
    const closed = f.ledger().find((c) => c.id === judged.id);
    assert.notEqual(f.card().status, 'done', 'src still open');
    f.hive.patchTask(ID, { status: 'doing', assignee: 'w1' });
    commit(f.wt, 'feature.txt', 'fixed\n');
    const head = f.head();
    f.done();
    await waitFor(() => f.openReview() && f.openReview().reviewOf.head === head, 'a new review card');
    assert.notEqual(f.openReview().id, judged.id);
    assert.equal(f.openReview().reviewOf.round, judged.reviewOf.round + 1);
    const after = f.ledger().find((c) => c.id === judged.id);
    assert.equal(after.status, 'done');
    assert.equal(after.result, closed.result);
  });
}

test('one test per verdict: after a send_back, a needs_boss and a pass (src still open) review, the next done opens a new review card and the judged card keeps status done and its result', async (t) => {
  const f = await floor(t, { failing: true });
  f.done();
  await f.waitReview();
  const judged = f.openReview();
  f.report(f.accept());
  await waitFor(() => f.ledger().find((c) => c.id === judged.id).status === 'done', 'the judged review card closed');
  const closed = f.ledger().find((c) => c.id === judged.id);
  assert.notEqual(f.card().status, 'done', 'src still open (its merge gate failed)');
  f.hive.patchTask(ID, { status: 'doing', assignee: 'w1' });
  git('-C', f.wt, 'rm', '-q', 'test/bad.test.cjs');
  git('-C', f.wt, 'commit', '-qm', 'fix');
  f.done();
  await quiet(f);
  // What a pass leads to next is the accept path's business; this row only guards that the judged card is never reused.
  const after = f.ledger().find((c) => c.id === judged.id);
  assert.equal(after.status, 'done');
  assert.equal(after.result, closed.result);
  assert.ok(!f.openReview() || f.openReview().id !== judged.id, 'the judged card is not reopened');
});

test('7d: a newer done re-points an escalated open review card and keeps its escalation', async (t) => {
  const { f, first, live } = await onDeadReviewer(t);
  const escalation = { reason: 'reviewer model could not judge it', by: 'harness', at: '2026-12-12T23:00:00Z', tier: 'top' };
  f.hive.patchTask(first.id, { escalation });
  await newerDone(f);
  const now = f.openReview();
  assert.equal(now.id, first.id);
  assert.equal(now.assignee, live);
  assert.deepEqual(now.escalation, escalation);
});

test('a blocked review card on a dead reviewer is superseded and one new card opens; after a refused report, a newer done reuses the card', async (t) => {
  const { f, first, live } = await onDeadReviewer(t, { status: 'blocked' });
  commit(f.wt, 'feature.txt', 'more work\n');
  const head = f.head();
  f.done();
  await waitFor(() => f.openReview() && f.openReview().reviewOf.head === head, 'a review card at the new head');
  assert.equal(f.ledger().find((c) => c.id === first.id).status, 'done');
  assert.equal(superseded(f).length, 1);
  assert.notEqual(f.openReview().id, first.id);
  assert.equal(f.openReview().assignee, live);
});

test('after a refused report, a newer done reuses the card', async (t) => {
  const { f, first, gone, live } = await onDeadReviewer(t);
  f.reportFrom(gone, f.accept({ head: 'deadbeef'.repeat(5) }), first.id);
  await quiet(f);
  assert.equal((f.card().reviewHistory || []).length, 0, 'the bad report gave no verdict');
  await newerDone(f);
  assert.equal(f.openReview().id, first.id);
  assert.equal(f.openReview().assignee, live);
  assert.equal(f.reviewCards().length, 1);
});
