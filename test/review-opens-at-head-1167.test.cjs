'use strict';

// Card 1167: a review of a card with commits on its branch opens at the branch head; a head-less accept on such a card is refused.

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
const ID = 'task-20261208210014-rv2441';
const BRANCH = 'w1/' + ID; // the worker's own <sender>/<cardId> branch, as in card 5582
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

test('a done that names its branch while the card has no typed branch opens the review at the branch head', async (t) => {
  const f = await floor(t, { card: { branch: undefined } });
  f.done();
  await f.waitReview();
  const rc = f.openReview();
  assert.equal(rc.reviewOf.head, f.head(), 'review opens at the branch head, not at no code');
  assert.equal(rc.reviewOf.branch, BRANCH);
  assert.doesNotMatch(rc.title, /no code/);
});

test('an accept with no head on a card whose branch has commits is refused and re-pointed at the head', async (t) => {
  const f = await floor(t);
  f.done();
  await f.waitReview();
  const rc = f.openReview();
  const { head, ...rest } = rc.reviewOf;
  f.hive.patchTask(rc.id, { reviewOf: rest });
  assert.equal(f.card(rc.id).reviewOf.head, undefined, 'fixture: head-less review');
  f.report(f.accept());
  await sleep(1500);
  assert.equal((f.card().reviewHistory || []).length, 0, 'no accept recorded');
  assert.notEqual(f.card(rc.id).status, 'done', 'review card stays open');
  assert.equal(f.card(rc.id).reviewOf.head, f.head(), 're-pointed at the branch head');
  f.report(f.accept());
  await waitFor(() => (f.card().reviewHistory || []).length === 1, 'the accept at the head recorded');
  assert.equal(f.card().reviewHistory[0].head, f.head());
});

test('openReviewCard with no head on a card whose own branch has commits opens the review at the branch head', async (t) => {
  const f = await floor(t, { card: { branch: undefined } });
  const id = f.hive.openReviewCard(ID, { done: DONE_STORED });
  assert.ok(id, 'review opened');
  const rc = f.card(id);
  assert.equal(rc.reviewOf.head, f.head(), 'opened at the branch head, not head-less');
});

test('the 5582 case: a done held for typed tokens, replayed when they land, opens its review at the branch head', async (t) => {
  const f = await floor(t, { card: { tokens: undefined, branch: undefined } });
  const dir = path.join(f.home, 'hive', 'agents', 'w1', 'outbox');
  fs.mkdirSync(dir, { recursive: true });
  // No Tokens line and no typed tokens: the harness holds this done for the piece.
  fs.writeFileSync(path.join(dir, 'a-done.json'), JSON.stringify({ to: 'boss', act: 'done', subject: ID + ' done', cardId: ID, body: 'Branch: ' + BRANCH + '\nnode --test test/ok.test.cjs: 1 passed, 0 failed' }));
  f.hive.routeOnce();
  await waitFor(() => { f.hive.routeOnce(); return f.hive.pieceHeldDones.has(ID); }, 'done held for a piece');
  assert.equal(f.reviewCards().length, 0, 'held, no review yet');
  fs.writeFileSync(path.join(dir, 'b-tokens.json'), JSON.stringify({ to: 'harness', act: 'task-patch', body: { id: ID, tokens: TOKENS } }));
  await waitFor(() => { f.hive.routeOnce(); return f.openReview(); }, 'the replayed done opens a review');
  assert.match(f.card().notes || '', /held done replayed/);
  assert.equal(f.openReview().reviewOf.head, f.head(), 'review opens at the branch head');
  f.report(f.accept());
  await waitFor(() => (f.card().reviewHistory || []).length === 1, 'accept recorded');
  assert.equal(f.card().reviewHistory[0].head, f.head());
});
