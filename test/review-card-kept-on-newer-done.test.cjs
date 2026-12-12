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
  git('-C', repo, 'branch', BRANCH);
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  git('-C', repo, 'worktree', 'add', '-q', wt, BRANCH);
  if (!noBranch) commit(wt, 'src/main/messageTemplates.ts', 'export const T = "' + 'prompt text that grows every turn '.repeat(8) + '";\n');
  if (failing) commit(wt, 'test/bad.test.cjs', "require('node:test')('bad', () => { throw new Error('regression'); });\n");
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
    if (reviewer === 'archived') hive.setArchived(REVIEWER, true);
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
  f.sendBack = (extra = {}) => ({ card: ID, head: f.head(), verdict: 'send_back', fixes: [{ where: 'feature.txt:1', scenario: 'an empty feature file', expected: 'a guard that refuses the empty file' }], escalate: false, coverage: [], leftovers: [], ...extra });
  f.waitReview = () => waitFor(() => !!f.openReview(), 'the review card');
  return f;
}



const superseded = (f) => f.reviewCards().filter((c) => c.status === 'done' && /superseded/.test(String(c.result)));

test('a newer done at a new head keeps the open review card and moves it to that head', async (t) => {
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
  assert.match(now.title, new RegExp(head.slice(0, 7)));
  assert.match(now.description, new RegExp(head));
  assert.equal(f.card().review.reviewCard, first.id);
  assert.equal(f.card().review.head, head);
});

test('the same done sent twice leaves the open review card as it was', async (t) => {
  const f = await floor(t);
  f.done();
  await f.waitReview();
  const first = f.openReview();
  f.done();
  await sleep(1500);
  f.hive.routeOnce();
  assert.equal(f.reviewCards().length, 1);
  assert.deepEqual(f.openReview().reviewOf, first.reviewOf);
  assert.equal(f.openReview().id, first.id);
  assert.equal(f.inbox(REVIEWER).filter((m) => /moved to/.test(String(m.subject))).length, 0, 'no head-moved mail without a move');
});

test('a reviewer already working the card is told the head moved, and its report on the new head is taken', async (t) => {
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
  await sleep(500);
  assert.equal((f.card().reviewHistory || []).length, 0, 'a report on the old head is refused');
  f.report(f.accept());
  await waitFor(() => (f.card().reviewHistory || []).length === 1, 'the report on the new head');
  assert.equal(f.card().reviewHistory[0].head, head);
});
