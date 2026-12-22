'use strict';

// Card 950: a review opens at the branch the worker's done names, never at a stale resolvedBranch behind it; an accept naming a descendant head re-points the review and is refused.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const filedDigest = require('../test-support/boss-digest.cjs');

// Every HiveManager prunes os.tmpdir()'s done-precheck-* dirs older than 10 min (DonePrechecks ctor), so in a shared tmp the
// floors this file builds delete a long-running gate run's live precheck worktree. A private TMPDIR leaves that sweep only this file's own dirs.
const SHARED_TMP = os.tmpdir();
const TMP = fs.mkdtempSync(path.join(SHARED_TMP, 'review-head-done-wins-950-'));
process.env.TMPDIR = TMP;
test.after(() => rmTree(TMP));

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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const CLEAN = { ok: true, skipped: false, blocking: [], nonBlocking: [], findings: [] };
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
const realGit = (cwd, args) => { const r = spawnSync('git', args, { cwd, encoding: 'utf8' }); return { status: r.status ?? 1, stdout: r.stdout || '', stderr: r.stderr || '' }; };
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
    hive.setFfMergeDeps({ repos: { Camp: repo, GT: path.join(home, 'no-gt'), HoHo: path.join(home, 'no-hoho') }, scratchRoot: scratch, git: (cwd, args) => state.git ? state.git(cwd, args, realGit) : realGit(cwd, args) });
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
  f.refusals = () => fs.readFileSync(path.join(root(), 'log.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.kind === 'review-report' && e.ok === false);
  f.logKinds = (kind) => fs.readFileSync(path.join(root(), 'log.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.kind === kind);
  f.waitRefusal = (n) => waitFor(() => f.refusals().length >= n, 'refusal ' + n);
  f.waitReview = () => waitFor(() => !!f.openReview(), 'the review card');
  return f;
}


const STALE = 'w1/stale-' + ID; // the stale resolvedBranch: a branch of the sender's sitting at the merge-base, named by the done as well so the merge route runs
const FAILING_ANCESTRY = ['exit128', 'throws'];
const ancestryFake = (mode) => (cwd, args, real) => {
  if (args[0] === 'merge-base' && args.includes('--is-ancestor')) {
    if (mode === 'throws') throw new Error('git blew up');
    return { status: 128, stdout: '', stderr: 'fatal: Not a valid commit name' };
  }
  return real(cwd, args);
};
const commitOn = (repo, parent, msg) => git('-C', repo, 'commit-tree', (parent || TARGET) + '^{tree}', ...(parent ? ['-p', parent] : []), '-m', msg);
const TAIL = '\nnode --test test/ok.test.cjs: 1 passed, 0 failed\nTokens: adds prompt text on every turn, removes nothing, net: higher because the template grows.';
function doneNaming(f, branches) {
  const dir = path.join(f.home, 'hive', 'agents', 'w1', 'outbox');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'm-' + Date.now() + '-' + Math.random().toString(36).slice(2) + '.json'), JSON.stringify({ to: 'boss', act: 'done', subject: ID + ' done', cardId: ID, body: branches.map((b) => 'Branch: ' + b).join('\n') + TAIL }));
  f.hive.routeOnce();
}
// A card whose resolvedBranch STALE is typed on it while the worker's done names BRANCH.
async function staleFloor(t, { sha, card = {}, ...rest } = {}) {
  const f = await floor(t, { card: { branch: STALE, resolvedBranch: STALE, ...card }, ...rest });
  const at = typeof sha === 'function' ? sha(f) : (sha ?? f.base);
  if (at) git('-C', f.repo, 'branch', STALE, at);
  f.done = () => doneNaming(f, [STALE, BRANCH]);
  return f;
}
const reviewOpensAs = (f) => { const rc = f.openReview(); return { branch: rc.reviewOf.branch, head: rc.reviewOf.head }; };

test("review opens at the done's branch head, not a stale resolvedBranch (asserts branch+head)", async (t) => {
  const f = await staleFloor(t);
  f.done();
  await f.waitReview();
  assert.deepEqual(reviewOpensAs(f), { branch: BRANCH, head: f.head() });
  assert.equal(f.reviewCards().length, 1);
});

test("review opens at the done's branch head when the merge review has findings (merge-time call site)", async (t) => {
  const f = await staleFloor(t, { rev: { ok: true, skipped: false, blocking: [], nonBlocking: [{ file: 'src/main/messageTemplates.ts', note: 'wording' }], findings: [{ file: 'src/main/messageTemplates.ts', note: 'wording' }] } });
  f.done();
  await f.waitReview();
  assert.deepEqual(reviewOpensAs(f), { branch: BRANCH, head: f.head() });
});

test("review opens at the done's branch head when the merge review could not run (review-failed call site)", async (t) => {
  const f = await staleFloor(t, { rev: { ok: false, infra: true, skipped: false, blocking: [], nonBlocking: [], findings: [] } });
  f.done();
  await f.waitReview();
  assert.deepEqual(reviewOpensAs(f), { branch: BRANCH, head: f.head() });
});

test("review keeps resolvedBranch when done's branch does not descend (diverged, ancestor)", async (t) => {
  for (const mode of ['diverged', 'ancestor']) {
    const f = await staleFloor(t, { sha: (x) => mode === 'diverged' ? commitOn(x.repo, null, 'side') : commitOn(x.repo, x.head(), 'above') });
    const stale = git('-C', f.repo, 'rev-parse', STALE);
    f.done();
    await f.waitReview();
    assert.deepEqual(reviewOpensAs(f), { branch: STALE, head: stale }, mode);
  }
});

test('review keeps resolvedBranch at equal tips', async (t) => {
  const f = await staleFloor(t, { sha: (x) => x.head() });
  f.done();
  await f.waitReview();
  assert.deepEqual(reviewOpensAs(f), { branch: STALE, head: f.head() });
});

test('review ignores a done branch the sender does not own (both)', async (t) => {
  for (const other of ['w2/' + ID, 'main']) {
    const f = await staleFloor(t);
    git('-C', f.repo, 'branch', other, f.head());
        const done = { to: 'boss', act: 'done', subject: ID + ' done', cardId: ID, body: 'Branch: ' + other + '\nnode --test test/ok.test.cjs: 1 passed, 0 failed\nTokens: adds prompt text on every turn, removes nothing, net: higher because the template grows.' };
    const dir = path.join(f.home, 'hive', 'agents', 'w1', 'outbox');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'm-' + Date.now() + '.json'), JSON.stringify(done));
    f.hive.routeOnce();
    await f.waitReview();
    assert.equal(reviewOpensAs(f).branch, STALE, other);
  }
});

test('review keeps resolvedBranch when the done names no resolvable branch (3 sub-cases)', async (t) => {
  const send = (f, body) => {
    const dir = path.join(f.home, 'hive', 'agents', 'w1', 'outbox');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'm-' + Date.now() + '.json'), JSON.stringify({ to: 'boss', act: 'done', subject: ID + ' done', cardId: ID, body }));
    f.hive.routeOnce();
  };
  const tail = '\nnode --test test/ok.test.cjs: 1 passed, 0 failed\nTokens: adds prompt text on every turn, removes nothing, net: higher because the template grows.';
  for (const sub of ['no-branch', 'missing-ref', 'resolved-unresolvable']) {
    const f = await staleFloor(t, sub === 'resolved-unresolvable' ? { card: { resolvedBranch: 'w9/gone-' + ID }, sha: null } : {});
    send(f, sub === 'missing-ref' ? 'Branch: w1/never-created-' + ID + tail : sub === 'no-branch' ? 'no branch named' + tail : 'Branch: ' + BRANCH + tail);
    await f.waitReview();
    await f.hive.routeSettled(); // no second review card can open after routing settles: a state read, not a fixed window
    await f.hive.flushWrites();
    assert.equal(f.reviewCards().length, 1, sub + ': review card opened once');
    if (sub !== 'resolved-unresolvable') assert.equal(f.openReview().reviewOf.branch, STALE, sub);
  }
});

test('review keeps resolvedBranch and logs when the ancestry check errors', async (t) => {
  for (const mode of FAILING_ANCESTRY) {
    const f = await staleFloor(t);
    f.state.git = ancestryFake(mode);
    f.done();
    await f.waitReview();
    assert.equal(reviewOpensAs(f).branch, STALE, mode);
    assert.equal(f.reviewCards().length, 1, mode);
    await waitFor(() => f.logKinds('review-head-ancestry-unknown').length >= 1, mode + ': Boss-notice log line (the log append is async)');
  }
});

// Part B: the accept at hiveReview.ts:388.
async function reviewed(t, opts = {}) {
  const f = await floor(t, opts);
  f.done();
  await f.waitReview();
  f.h1 = f.head();
  commit(f.wt, 'src/more.txt', 'more\n');
  f.h2 = f.head();
  f.rc = () => f.card(f.openReview()?.id ?? f.reviewCards().slice(-1)[0].id);
  f.rcId = f.openReview().id;
  f.reviewOf = () => f.card(f.rcId).reviewOf;
  return f;
}
const historyAt = (f, head) => (f.card().reviewHistory || []).filter((e) => e.head === head);

test('accept naming a descendant head re-points the review and refuses without merging', async (t) => {
  const f = await reviewed(t);
  f.report(f.accept({ head: f.h2 }));
  await f.waitRefusal(1);
  assert.equal(f.reviewOf().head, f.h2);
  assert.equal((f.card().reviewHistory || []).length, 0, 'no history entry');
  assert.notEqual(f.card().status, 'done', 'source card not closed');
  assert.equal(f.tip(), f.base, 'nothing merged');
  assert.match(f.refusals().pop().reason, new RegExp('review ' + f.h2.slice(0, 7) + ' and report again'));
});

test('an H1 approve is never reused at H2 (merge fake not called, history unchanged)', async (t) => {
  const f = await reviewed(t);
  const seeded = { round: f.reviewOf().round, head: f.h1, verdict: 'accept', by: REVIEWER, at: new Date().toISOString(), leftoverCards: [] };
  f.hive.patchTask(ID, { reviewHistory: [seeded] });
  f.report(f.accept({ head: f.h2 }));
  await f.waitRefusal(1);
  assert.equal(f.reviewOf().head, f.h2);
  assert.equal(historyAt(f, f.h2).length, 0, 'no entry at H2');
  assert.equal(f.card().reviewHistory.length, 1, 'history unchanged');
  assert.equal(f.tip(), f.base, 'nothing merged');
});

test('a report at the re-pointed head is accepted (merge fake called once at H2; reviewHistory has one entry, head H2)', async (t) => {
  const f = await reviewed(t);
  f.report(f.accept({ head: f.h2 }));
  await f.waitRefusal(1);
  f.report(f.accept({ head: f.h2 }));
  await waitFor(() => historyAt(f, f.h2).length === 1, 'the accept at H2 recorded');
  assert.equal((f.card().reviewHistory || []).length, 1);
  // The fixture card is net-higher, so the merge route holds for approval at H2 instead of landing: that hold is the proof the accept proceeded at H2.
  await waitFor(() => f.logKinds('boss-hold-routed').some((e) => e.head === f.h2), 'the approved route reached at H2');
  assert.equal(f.tip(), f.base, 'held, not merged at H1');
});

test('accept naming an older ancestor is refused', async (t) => {
  const f = await reviewed(t);
  f.hive.patchTask(f.rcId, { reviewOf: { ...f.reviewOf(), head: f.h2 } });
  f.report(f.accept({ head: f.h1 }));
  await f.waitRefusal(1);
  assert.equal(f.reviewOf().head, f.h2);
  assert.equal((f.card().reviewHistory || []).length, 0);
});

test('unrelated head still refused', async (t) => {
  const f = await reviewed(t);
  const orphan = git('-C', f.repo, 'commit-tree', '4b825dc642cb6eb9a060e54bf8d69288fbee4904', '-m', 'orphan');
  f.report(f.accept({ head: orphan }));
  await f.waitRefusal(1);
  assert.equal(f.reviewOf().head, f.h1);
});

test('failing ancestry check refuses and does not re-point', async (t) => {
  for (const mode of FAILING_ANCESTRY) {
    const f = await reviewed(t);
    f.state.git = ancestryFake(mode);
    f.report(f.accept({ head: f.h2 }));
    await f.waitRefusal(1);
    assert.equal(f.reviewOf().head, f.h1, mode);
    assert.equal((f.card().reviewHistory || []).length, 0, mode);
  }
});

test('accept on a closed review card does not re-point', async (t) => {
  const f = await reviewed(t);
  f.hive.patchTask(f.rcId, { status: 'done', result: 'superseded' });
  f.report(f.accept({ head: f.h2 }));
  // Card 453: closing the card settles its record, so the late accept is not refused; it still must not re-point or merge.
  await f.hive.routeSettled();
  assert.equal(f.reviewOf().head, f.h1);
  assert.equal(f.logKinds('review-repointed').length, 0);
  assert.equal(f.tip(), f.base, 'nothing merged');
});

test('accept on a closed/merged source card does not re-point', async (t) => {
  const f = await reviewed(t);
  f.hive.patchTask(ID, { status: 'done' });
  f.report(f.accept({ head: f.h2 }));
  await f.waitRefusal(1);
  assert.equal(f.reviewOf().head, f.h1);
  assert.equal(f.tip(), f.base, 'nothing merged');
});

test('accept naming a descendant that is not on the review branch does not re-point', async (t) => {
  const f = await reviewed(t);
  const x = git('-C', f.repo, 'commit-tree', f.h1 + '^{tree}', '-p', f.h1, '-m', 'off branch');
  f.report(f.accept({ head: x }));
  await f.waitRefusal(1);
  assert.equal(f.reviewOf().head, f.h1);
  assert.equal(f.logKinds('review-repointed').length, 0);
  assert.equal(f.tip(), f.base, 'nothing merged');
});

test('non-assignee accept does not re-point', async (t) => {
  const f = await reviewed(t);
  f.hive.patchTask(f.rcId, { assignee: 'someone-else' });
  f.report(f.accept({ head: f.h2 }));
  await f.waitRefusal(1);
  assert.equal(f.reviewOf().head, f.h1);
});

test('existing 1167 suite', async (t) => {
  const f = await floor(t);
  f.done();
  await f.waitReview();
  f.report(f.accept());
  await waitFor(() => (f.card().reviewHistory || []).length === 1, 'the accept at the review head recorded');
  assert.equal(f.card().reviewHistory[0].head, f.head());
});

test('building a floor sweeps the private TMPDIR, never the shared tmp', async (t) => {
  // The prune keys on owner and cwd, so a legacy-named dir in the shared tmp is fair game for any concurrent process and cannot be asserted on.
  // Assert the sweep's root instead: an ownerless legacy dir in the private TMPDIR is swept by the ctor, so the sweep reads TMPDIR, not SHARED_TMP.
  assert.notEqual(os.tmpdir(), SHARED_TMP);
  const orphan = fs.mkdtempSync(path.join(TMP, 'done-precheck-950-'));
  t.after(() => rmTree(orphan));
  await floor(t);
  assert.ok(!fs.existsSync(orphan), 'the HiveManager ctor sweep ran over the private TMPDIR');
});
