'use strict';

// Shared floor for the reviewer-closeout-2441 test files. The tests are split across files so no one file nears the
// gate's per-file --test-timeout under load.
// Card 2441: a dedicated reviewer agent owns close-out review and the harness acts on its typed verdict, so the
// Boss is out of the review loop. A worker's done opens a review card for the reviewer (card, repo, branch, head,
// worktree and target filled in by the harness); accept merges and closes, send_back reworks the same worker,
// leftovers become pool cards, and the Boss gets one mail only for the exceptions (needs_boss, a third send-back,
// a merge failure the worker cannot fix, a close that needs Lime, no reviewer registered). Design table: card brief.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('./load-ts.cjs');
const rmTree = require('./rm-tree.cjs');
const filedDigest = require('./boss-digest.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { planPoolClaim } = loadTs('src/main/poolAssignment.ts');
const { computeWaitingOn } = loadTs('src/shared/waitingOn.ts');
const { judgedFindingIds, owedVerdictFindings } = loadTs('src/main/reviewVerdicts.ts');
const { MergeEvalHost } = loadTs('src/main/mergeEvalHost.ts');
// One merge evaluation child for the whole test file, as one Camp has. A child per floor loads the TypeScript sources
// again before that floor's first merge, the biggest cost of a merging case.
const mergeEval = new MergeEvalHost();
Object.assign(process.env, { GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.com' });

const TARGET = 'lime/local';
const BRANCH = 'w1/feature';
const ID = 'task-20261208210014-rv2441';
const REVIEWER = 'sprig';
const TOKENS = { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'worker', reason: 'fixture' };
const CLEAN = { ok: true, skipped: false, blocking: [], nonBlocking: [], findings: [] };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond, what, ms = 30_000) {
  const end = Date.now() + ms;
  while (Date.now() < end && !cond()) await sleep(50);
  assert.ok(cond(), 'timed out waiting for ' + what);
}
// No work left in flight: routed to the end, no approved-merge run, suite job or landing pending. Replaces fixed sleeps
// before a "nothing else happened" assertion, so the check no longer depends on how fast the box is.
const jobsIdle = (h) => h.approvedRuns.size === 0 && h.queueReviews.size === 0 && h.campSuitePending === 0 && h.runningSuites.size === 0 && h.suiteJobInFlight.size === 0;
// Drives the floor until `cond` holds. Each round settles the hive's own in-flight work (routing, git reads, suite and
// merge jobs) and there is no wall-clock budget of its own: a done under load takes as long as its real suite run
// takes, and a fixed 30s window flaked on that. A condition that never holds ends at the test runner's timeout.
// `what` names the wait for a reader of the call site.
async function settled(f, cond, _what) {
  for (;;) {
    // writeOut's routeOnce is started un-awaited; routeSettled may not know it yet, so await it directly.
    await Promise.all(f.sends);
    await f.hive.routeSettled();
    await f.hive.approvedRunsIdle();
    // suiteLaneLanding keeps one settled promise per lane, so it is awaited, not counted.
    await Promise.all([...f.hive.suiteLaneLanding.values()]);
    await f.hive.routeSettled();
    if (cond()) return;
    await sleep(50);
  }
}
const quiet = (f) => settled(f, () => jobsIdle(f.hive), 'the floor to go quiet');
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
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-rv2441-'));
  t.after(() => rmTree(tmp));
  const repo = path.join(tmp, 'main-repo');
  const scratch = path.join(tmp, 'scratch');
  const wt = path.join(scratch, 'w1', 'MD-worker');
  git('init', '-q', '-b', TARGET, repo);
  commit(repo, 'base.txt', 'base\n');
  commit(repo, 'test/ok.test.cjs', "require('node:test')('ok', () => {});\n");
  // The failing suite is on the base: a red test the branch itself adds is now refused at its done (done precheck), before the merge suite.
  if (failing) commit(repo, 'test/bad.test.cjs', "require('node:test')('bad', () => { throw new Error('regression'); });\n");
  git('-C', repo, 'branch', BRANCH);
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  git('-C', repo, 'worktree', 'add', '-q', wt, BRANCH);
  if (!noBranch) commit(wt, 'feature.txt', 'feature\n');
  const home = path.join(tmp, 'home');
  fs.mkdirSync(home);
  const state = { rev };
  const open = async () => {
    const hive = new HiveManager(() => home);
    hive.mergeEval = mergeEval;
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
  const f = { tmp, repo, wt, home, state, open, sends: [] };
  f.hive = await open();
  f.hive.writeTasks([{ ...CARD, ...(noBranch ? { branch: undefined } : {}), ...card }]);
  const root = () => path.join(home, 'hive');
  const writeOut = (agent, msg) => {
    const dir = path.join(root(), 'agents', agent, 'outbox');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'm-' + Date.now() + '-' + Math.random().toString(36).slice(2) + '.json'), JSON.stringify(msg));
    f.sends.push(Promise.resolve(f.hive.routeOnce()));
  };
  f.done = (extra = {}) => writeOut('w1', {
    to: 'boss', act: 'done', subject: ID + ' done', cardId: ID,
    body: 'Branch: ' + BRANCH + '\nnode --test test/ok.test.cjs: 1 passed, 0 failed\nTokens: no change to turns, wakes, mails, nudges or prompt text, net: same because only feature code changed.',
    ...extra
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
  f.waitReview = () => settled(f, () => !!f.openReview(), 'the review card');
  f.settled = (cond, what) => settled(f, cond, what);
  return f;
}

module.exports = { HiveManager, planPoolClaim, computeWaitingOn, judgedFindingIds, owedVerdictFindings, TARGET, BRANCH, ID, REVIEWER, TOKENS, sleep, waitFor, quiet, git, commit, CARD, DONE_STORED, floor };
