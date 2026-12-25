'use strict';

// An accept on a released card that names no worker (assignee '', handedOff.by null, no releasedBy) used to set
// reviewPassed and then drop the replay without a log, a mail or a merge (12 cards, Dec 11). The replay now goes out
// under the done's sender; with no worker at all the Boss is told; a restart re-runs an accept that was left unapplied.

const test = require('node:test');
const { describe } = test;
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const filedDigest = require('../test-support/boss-digest.cjs');
const { logText } = require('../test-support/hive-log.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
// Fixed commit dates: two fixture repos built the same way get the same shas, so dedupe keys compare across floors.
Object.assign(process.env, {
  GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.com',
  GIT_AUTHOR_DATE: '2026-12-01T10:00:00Z', GIT_COMMITTER_DATE: '2026-12-01T10:00:00Z'
});

const ID = 'task-20261213180004-m1240';
const REVIEWER = 'sprig';
const TOKENS = { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'worker', reason: 'fixture' };
const CLEAN = { ok: true, skipped: false, blocking: [], nonBlocking: [], findings: [] };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const git = (...args) => {
  const r = spawnSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error('git ' + args.join(' ') + ': ' + (r.stderr || r.stdout));
  return r.stdout.trim();
};
const gitOk = (...args) => spawnSync('git', args, { encoding: 'utf8' }).status === 0;
const commit = (dir, rel, text) => {
  const full = path.join(dir, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, text);
  git('-C', dir, 'add', rel);
  git('-C', dir, 'commit', '-qm', rel);
};

const DEMAKE = 'ChillSeekersDemake';
const A = 'w1/task-a';
const B = 'w1/task-b';

/**
 * One hive floor: a main repo (base branch), worker branches in their own worktrees, projects.json, a reviewer.
 * opts: project, base, entryBase (what projects.json says; undefined = no base key), legacy (WWR on master),
 * typed (card.branch set so the review opens on a head), kind, steps, fence, branches [{name, commits}],
 * doneBranches (names the done claims), pin (pin a repos map without the project), entries (override projects.json).
 */
async function floor(t, opts = {}) {
  const project = opts.project ?? (opts.legacy ? 'WWR' : DEMAKE);
  const base = opts.base ?? (opts.legacy ? 'master' : 'main');
  const branches = opts.branches ?? [{ name: A, commits: 1 }];
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-1240-rv-'));
  t.after(() => rmTree(tmp));
  const repo = path.join(tmp, 'project-repo');
  const scratch = path.join(tmp, 'scratch');
  const home = path.join(tmp, 'home');
  fs.mkdirSync(home);
  git('init', '-q', '-b', base, repo);
  commit(repo, 'base.txt', 'base\n');
  commit(repo, 'test/ok.test.cjs', "require('node:test')('ok', () => {});\n");
  const wts = {};
  for (const b of branches) {
    git('-C', repo, 'branch', b.name);
    const wt = path.join(scratch, 'w1', b.name.replace(/\//g, '-'));
    fs.mkdirSync(path.dirname(wt), { recursive: true });
    git('-C', repo, 'worktree', 'add', '-q', wt, b.name);
    for (let i = 0; i < (b.commits ?? 1); i++) commit(wt, 'src/' + b.name.replace(/\//g, '-') + '-' + i + '.txt', b.name + ' ' + i + '\n');
    wts[b.name] = wt;
  }
  const doneBranches = opts.doneBranches ?? branches.map((b) => b.name);
  const f = { tmp, repo, home, scratch, wts, project, base, branches };
  const root = () => path.join(home, 'hive');
  f.entriesFor = (repoPath, extra = {}) => {
    const e = [
      { name: 'WWR', repo: null }, { name: 'HoverboardHostile', repo: null }, { name: 'PokeCamp', repo: null }, { name: 'Studio', repo: null }
    ];
    const mine = { name: project, repo: repoPath, ...(opts.entryBase === null ? {} : { base: opts.entryBase ?? base }), ...extra };
    const i = e.findIndex((x) => x.name === project);
    if (i >= 0) e[i] = mine; else e.push(mine);
    return e;
  };
  f.writeProjects = (entries) => fs.writeFileSync(path.join(root(), 'projects.json'), JSON.stringify(entries, null, 2));
  f.state = { rev: CLEAN };
  f.wire = (hive) => {
    // A conflicting branch must never start a real resolver agent: the gate declines at once.
    hive.gateConflictResolver = async () => ({ ok: false, reason: 'no resolver in the fixture', files: [], rounds: 0, durationMs: 0 });
    hive.gtSuiteRunner = async () => ({ ok: true, line: 'wwr gate green' });
    hive.setFfMergeDeps({ scratchRoot: scratch, ...(opts.pin ? { repos: { GT: '', HoHo: '', Camp: '' } } : {}) });
    hive.setApprovedMergeDeps({ scratchRoot: scratch, cleanup: () => false });
    hive.setMergeReviewer({ reviewBranch: async () => f.state.rev });
  };
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  f.writeProjects(opts.entries ? opts.entries(repo) : f.entriesFor(repo));
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  await hive.ensureAgent({ id: REVIEWER, name: 'Sprigatito', provider: 'claude', cwd: home, role: 'Code Reviewer' });
  f.wire(hive);
  f.hive = hive;
  const kind = opts.kind ?? 'code';
  f.hive.writeTasks([{
    id: ID, title: 'Card under review', assignee: 'w1', status: 'doing', project, kind, steps: [{ title: 'work', kind }],
    ...(opts.typed ? { branch: branches[0].name } : {}), ...(opts.fence ? { fence: opts.fence } : {}),
    tokens: TOKENS, dependsOn: [], createdAt: '2026-12-08T09:00:00Z', description: 'Work:\n1. Add the file', brief: 'x', notes: '', result: ''
  }]);
  f.restart = async () => {
    await hive.flushWrites();
    const h = new HiveManager(() => home);
    f.wire(h);
    f.hive = h;
    return h;
  };
  const writeOut = (agent, msg) => {
    const dir = path.join(root(), 'agents', agent, 'outbox');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'm-' + Date.now() + '-' + Math.random().toString(36).slice(2) + '.json'), JSON.stringify(msg));
    f.hive.routeOnce();
  };
  f.writeOut = writeOut;
  f.doneBody = (names = doneBranches) =>
    names.map((n) => 'Branch: ' + n).join('\n') + (names.length ? '\n' : '') + 'node --test test/ok.test.cjs: 1 passed, 0 failed\nTokens: adds nothing, removes nothing, net: same.';
  f.done = (names) => writeOut('w1', { to: 'boss', act: 'done', subject: ID + ' done', cardId: ID, body: f.doneBody(names) });
  f.ledger = () => f.hive.readLedger();
  f.card = () => f.ledger().find((c) => c.id === ID);
  f.reviewCards = () => f.ledger().filter((c) => c && c.kind === 'review' && c.reviewOf && c.reviewOf.card === ID);
  f.openReview = () => f.reviewCards().find((c) => c.status !== 'done');
  f.head = (name = branches[0] && branches[0].name) => git('-C', repo, 'rev-parse', 'refs/heads/' + name);
  f.tip = (ref = base) => git('-C', repo, 'rev-parse', 'refs/heads/' + ref);
  f.onBase = (sha) => gitOk('-C', repo, 'merge-base', '--is-ancestor', sha, 'refs/heads/' + base);
  f.accept = (extra = {}) => {
    const rc = f.openReview() || f.reviewCards().slice(-1)[0];
    const head = (rc && rc.reviewOf && rc.reviewOf.head) || (branches[0] ? f.head() : undefined);
    return { card: ID, head, verdict: 'accept', fixes: [], escalate: false, coverage: [{ step: 1, evidence: 'file added' }], tokens: TOKENS, leftovers: [], ...extra };
  };
  f.sendBack = () => ({ card: ID, head: f.accept().head, verdict: 'send_back', fixes: [{ where: 'file.txt:1', scenario: 'an empty file', expected: 'a guard' }], escalate: false, coverage: [], leftovers: [] });
  f.report = (review) => {
    const rc = f.openReview() || f.reviewCards().slice(-1)[0];
    writeOut(REVIEWER, { to: 'boss', act: 'done', cardId: rc && rc.id, subject: 'review ' + ID + ' @' + String(review.head).slice(0, 7) + ': ' + review.verdict, body: 'typed review attached', review });
  };
  f.inbox = (agent) => {
    const dir = path.join(root(), 'agents', agent, 'inbox');
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir).filter((x) => x.endsWith('.json')).sort().map((x) => JSON.parse(fs.readFileSync(path.join(dir, x), 'utf8')));
  };
  const text = (ms) => ms.map((m) => (m.subject || '') + '\n' + (m.body || '')).join('\n---\n');
  f.bossMails = () => [...f.inbox('god-1'), ...filedDigest(f.hive, 'god-1')].filter((m) => JSON.stringify(m).includes(ID));
  f.bossText = () => text(f.bossMails());
  f.workerText = () => text(f.inbox('w1'));
  f.rebaseSignal = async () => f.workerText() + '\n' + f.bossText() + '\n' + String((f.card() || {}).notes) + '\n' + (await f.logs()).map((r) => r.reason || '').join('\n');
  f.logs = async () => {
    await f.hive.flushWrites();
    return logText(f.hive).split('\n').filter(Boolean).map((l) => JSON.parse(l));
  };
  f.unmergedMails = async () => (await f.logs()).filter((r) => r.kind === 'review-boss-exception' && r.exception === 'unmerged' && r.id === ID);
  f.heldRows = async () => (await f.logs()).filter((r) => r.kind === 'review-held-unmerged');
  f.isDone = () => (f.card() || {}).status === 'done';
  f.closedNothing = () => f.isDone() && /nothing to merge/i.test(String((f.card() || {}).result));
  f.until = async (cond, what, ms = 30000) => {
    const end = Date.now() + ms;
    let n = 0;
    while (Date.now() < end && !(await cond())) { await sleep(50); if (++n % 10 === 0) { try { await f.hive.routeSettled(); } catch { /* keep polling */ } } }
    assert.ok(await cond(), 'timed out waiting for ' + what);
  };
  // Waits for the accept to land: the card closes, or a hold / a mail / a rebase request shows. Returns without
  // failing on a quiet floor so the test's own assertions name the wrong behaviour.
  f.settled = async (ms = 12000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      try { await f.hive.routeSettled(); } catch { /* keep polling */ }
      if (f.isDone() || (await f.unmergedMails()).length || /changed since|moved since|gone since|rebase|CONFIG|projects\.json/i.test(f.bossText() + f.workerText())) break;
      await sleep(100);
    }
    await sleep(400);
    try { await f.hive.routeSettled(); } catch { /* quiet */ }
    await f.hive.flushWrites();
  };
  // done -> (review opens -> accept) ; a floor whose done is refused before any review just settles.
  f.drive = async (names) => {
    f.done(names);
    // Card 3523: a released card whose merge declines goes back to the pool with the decline in its notes, no mail.
    const pooledDecline = () => { const c = f.card() || {}; return c.status === 'todo' && !c.assignee && /declined/.test(String(c.notes)); };
    await f.until(() => !!f.openReview() || f.bossText().length > 0 || f.isDone() || pooledDecline(), 'a review card, a Boss mail, a close or a pooled decline', 10000);
    if (f.openReview()) f.report(f.accept());
    await f.settled();
  };
  f.driveToReview = async (names) => {
    f.done(names);
    // Condition-driven, no wall-clock deadline: a 10 s cap flaked under heavy machine load. The runner's
    // --test-timeout still bounds a review card that never opens.
    while (!f.openReview()) {
      try { await f.hive.routeSettled(); } catch { /* next pass */ }
      await sleep(50);
    }
  };
  // Hold the accept's replay so the test can change the world between the accept and the replay (T8).
  f.holdReplay = () => { f.hive.replayReviewedDone = () => {}; };
  f.release = () => { delete f.hive.replayReviewedDone; f.hive.replayReviewedDone(ID); };
  f.reaccept = (head) => {
    const rc = f.reviewCards().slice(-1)[0];
    f.hive.reaccept = undefined;
    return f.hive.reviewAccept(f.card(), rc, f.accept(head ? { head } : {}), REVIEWER);
  };
  f.bossPatch = (body) => {
    f.writeOut('god-1', { to: 'harness', act: 'task-patch', body: { id: ID, ...body } });
  };
  f.unmergedKeys = () => (f.card().bossExceptions || []).filter((e) => e.kind === 'unmerged').map((e) => e.key);
  return f;
}


// The state the stuck cards were in: released to the pool, no author anywhere but the done under review.
const orphan = (f, extra = () => ({})) => {
  f.hive.writeTasks(f.ledger().map((c) => (c.id === ID ? { ...c, assignee: '', assignment: 'pool', handedOff: { at: new Date().toISOString(), by: null }, releasedBy: undefined, ...extra(c) } : c)));
};

test('an accept on a card that names no worker merges through the done sender', async (t) => {
  const f = await floor(t, { legacy: true, typed: true });
  const head = f.head();
  await f.driveToReview();
  orphan(f, () => ({}));
  f.report(f.accept());
  await f.until(() => f.isDone(), 'the card to close', 30000);
  assert.ok(f.onBase(head), 'the accepted branch merged');
  assert.equal(f.card().assignee, 'w1', 'the closed card is attributed to the done sender');
});

test('an accept on a card with no worker at all tells the Boss instead of going quiet', async (t) => {
  const f = await floor(t, { legacy: true, typed: true });
  const head = f.head();
  await f.driveToReview();
  const reg = f.hive.registry(); reg.agents.w1.archived = true; fs.writeFileSync(path.join(f.hive.root(), 'registry.json'), JSON.stringify(reg)); // the done's own branch is w1/..., so w1 must be gone for the card to have no worker
  orphan(f, (c) => ({ review: { ...c.review, done: { ...c.review.done, from: undefined } } }));
  f.report(f.accept());
  await f.until(async () => (await f.logs()).some((r) => r.kind === 'review-boss-exception' && r.id === ID), 'a Boss exception', 15000);
  assert.ok(!f.onBase(head), 'nothing merged');
  assert.match(f.bossText(), /no worker to replay/);
});

test('a restart re-runs an accept that set nothing and merges once', async (t) => {
  const f = await floor(t, { legacy: true, typed: true });
  const head = f.head();
  await f.driveToReview();
  orphan(f, () => ({}));
  f.holdReplay();
  f.report(f.accept());
  await f.until(() => !!(f.card().reviewHistory || []).length && !f.openReview(), 'the accept to land', 15000);
  f.hive.writeTasks(f.ledger().map((c) => (c.id === ID ? { ...c, reviewPassed: undefined } : c)));
  f.hive.stopRouter?.();
  const h = await f.restart();
  await h.resumeReviewWaits();
  await f.until(() => f.isDone(), 'the card to close after the restart', 30000);
  assert.ok(f.onBase(head), 'the accepted branch merged');
  const again = await f.restart();
  await again.resumeReviewWaits();
  await again.flushWrites();
  assert.equal((await f.logs()).filter((r) => r.kind === 'review-accept-reapplied' && r.id === ID).length, 1, 'reapplied once');
});

// Lime's approval is for one branch: the same patch ids reviewed on another branch are not covered, so the accept asks the Boss.
for (const [name, approvedBranch, held] of [['another branch', 'w1/other-branch', true], ['the same branch', A, false]]) {
  test(`an accept with Lime's approval recorded for ${name} ${held ? 'holds for the Boss' : 'is covered'}`, async (t) => {
    const { patchIds } = loadTs('src/main/approvedMerge.ts');
    const f = await floor(t, { legacy: true, typed: true });
    const head = f.head();
    await f.driveToReview();
    // Quiesce first: no router tick or in-flight pass may still hold a stale ledger when the approval is written.
    f.hive.stopRouter?.();
    try { await f.hive.routeSettled(); } catch { /* quiet */ }
    await f.hive.flushWrites();
    const ids = patchIds(f.repo, `${f.base}..${head}`);
    assert.ok(ids && ids.length, 'the branch has patch ids');
    const at = new Date().toISOString();
    f.hive.writeTasks(f.ledger().map((c) => (c.id === ID ? {
      ...c, approvalRequired: true, approvalHeldAt: new Date(Date.now() - 1000).toISOString(),
      limeApproval: { head, patchIds: ids, answeredAt: at, branch: approvedBranch, repo: f.repo, target: f.base }
    } : c)));
    f.hive.stopRouter?.();
    await f.reaccept();
    await f.hive.flushWrites();
    const routed = (await f.logs()).some((r) => r.kind === 'boss-hold-routed' && r.id === ID && r.cause === 'approval');
    assert.equal(routed, held, held ? 'the mismatched approval did not cover the accept' : 'the matching approval covered the accept');
  });
}

// A pool card is released when its done goes to review. An ask to rebuild or resend gives it back to the sender, or the
// sender cannot report again (lo9ji7 and 691, Dec 24).
async function pooled(t, { batch = false, ...opts } = {}) {
  const f = await floor(t, { typed: true, ...opts });
  await f.hive.ensureAgent({ id: 'w2', name: 'Other', provider: 'claude', cwd: f.home });
  f.hive.writeTasks(f.ledger().map((c) => (c.id === ID ? { ...c, assignment: 'pool', ...(batch ? { claimId: 'batch-1' } : {}) } : c)));
  // A small batch is one claim on two cards; the pool releases neither until both are handed off.
  if (batch) f.hive.writeTasks([...f.ledger(), { id: 'next-card', title: 'Next', status: 'doing', assignee: 'w1', assignment: 'pool', claimId: 'batch-1', project: f.project }]);
  await f.driveToReview();
  assert.equal(f.card().assignee, batch ? 'w1' : '', batch ? 'the batch kept its worker' : 'the done released the card');
  return f;
}
const heldByW1 = (f) => {
  const c = f.card();
  assert.deepEqual({ assignee: c.assignee, status: c.status, review: c.review }, { assignee: 'w1', status: 'todo', review: undefined });
};
const mailText = (f, agent) => f.inbox(agent).map((m) => m.subject + '\n' + m.body).join('\n---\n');
const quiet = async (f) => { for (let i = 0; i < 3; i++) await f.hive.routeSettled(); await f.hive.flushWrites(); };

test('a merge declined because the target moved gives the card back, and the rebased done is accepted', async (t) => {
  const f = await pooled(t);
  commit(f.repo, 'other.txt', 'another card landed\n');
  f.report(f.accept());
  await f.until(() => /Rebuild on top of main/.test(mailText(f, 'w1') + (f.card().notes || '')), 'the rebuild ask');
  await quiet(f);
  heldByW1(f);
  git('-C', f.wts[A], 'rebase', '-q', 'main');
  const head = f.head();
  f.done();
  await f.until(() => f.isDone() || !!f.openReview(), 'the rebased done to be taken');
  if (!f.isDone()) { f.report(f.accept()); await f.until(() => f.isDone(), 'the card to close'); }
  assert.ok(f.onBase(head), 'the rebased head merged');
});

test('a branch that moved after review gives the card back to the sender of the done', async (t) => {
  const f = await pooled(t);
  f.holdReplay();
  f.report(f.accept());
  await f.until(() => !!f.card().reviewPassed, 'the accept to land');
  await quiet(f);
  commit(f.wts[A], 'late.txt', 'a commit after the review\n');
  // The replayed done meets the moved branch at the merge itself, as it did on 691 once its suite had finished.
  f.hive.autoFfMergeOnDone('w1', { to: 'boss', act: 'done', cardId: ID, subject: ID + ' done', body: f.doneBody(), replay: true });
  await quiet(f);
  assert.match(mailText(f, 'w1') + (f.card().notes || ''), /moved since review/);
  heldByW1(f);
});

test('a branch that moved after review on a card that names nobody goes back to the sender of the done', async (t) => {
  const f = await pooled(t);
  f.holdReplay();
  f.report(f.accept());
  await f.until(() => !!f.card().reviewPassed, 'the accept to land');
  await quiet(f);
  orphan(f, () => ({ releasedBy: 'w1' })); // what the replay writes on a card that names nobody; it is not an owner
  commit(f.wts[A], 'late.txt', 'a commit after the review\n');
  // The branch moved while the replayed done's suite ran, so the merge itself meets it.
  f.hive.autoFfMergeOnDone('w1', { to: 'boss', act: 'done', cardId: ID, subject: ID + ' done', body: f.doneBody(), replay: true });
  await quiet(f);
  assert.match(mailText(f, 'w1') + (f.card().notes || ''), /moved since review/);
  heldByW1(f);
});

// The sender has moved on to another card by the time the ask lands. The pool takes a todo card off a busy worker, but
// not one that was given back for that worker's done: neither the ask nor a later sweep may re-queue it. A batch card
// still names its worker when the ask lands, the one case where it was still a pool card.
for (const [name, opts, extra] of [
  ['whose hand-off names the sender', {}, null],
  ['that names nobody', {}, () => ({})],
  ['of a small batch', { batch: true }, null]
]) {
  test(`a busy sender keeps a card ${name} when asked for a fresh done`, async (t) => {
    const f = await pooled(t, opts);
    if (!opts.batch) f.hive.writeTasks([...f.ledger(), { id: 'next-card', title: 'Next', status: 'doing', assignee: 'w1', project: f.project }]);
    f.hive.setLiveAgentSource(() => ['w1']);
    if (extra) orphan(f, extra);
    commit(f.repo, 'other.txt', 'another card landed\n');
    f.report(f.accept());
    await f.until(() => /Rebuild on top of main/.test(mailText(f, 'w1') + (f.card().notes || '')), 'the rebuild ask');
    await quiet(f);
    heldByW1(f);
    f.hive.reclaimUnavailablePoolCards();
    heldByW1(f);
  });
}

test('a head that moved before the accept gives the card back to the sender of the done', async (t) => {
  const f = await pooled(t);
  const review = f.accept();
  commit(f.wts[A], 'late.txt', 'a commit during the review\n');
  f.report(review);
  await f.until(() => /has moved to/.test(String(f.card().notes)), 'the moved ask');
  await quiet(f);
  heldByW1(f);
  // The stamp still named the worker: the ask is a card move, never mail into a live session (card 2478).
  assert.doesNotMatch(mailText(f, 'w1'), /has moved to/);
});

const declined = { cause: 'merge', repo: 'r', branch: A, target: 'main', reason: 'main tree is dirty', cardId: ID };

test('a rebuild ask on a card another worker holds keeps the claim and mails the holder', async (t) => {
  const f = await floor(t, { typed: true });
  await f.hive.ensureAgent({ id: 'w2', name: 'Other', provider: 'claude', cwd: f.home });
  f.hive.writeTasks(f.ledger().map((c) => (c.id === ID ? { ...c, assignee: 'w2' } : c)));
  f.hive.declineToCard(declined, 'w1', '');
  await quiet(f);
  assert.equal(f.card().assignee, 'w2');
  assert.match(mailText(f, 'w2'), /Merge of/);
  assert.doesNotMatch(mailText(f, 'w1'), /Merge of/);
});

test('a rebuild ask never gives the card to an archived worker', async (t) => {
  const f = await pooled(t);
  const reg = f.hive.registry(); reg.agents.w1.archived = true; fs.writeFileSync(path.join(f.hive.root(), 'registry.json'), JSON.stringify(reg));
  f.hive.declineToCard(declined, 'w1', '');
  await quiet(f);
  assert.notEqual(f.card().assignee, 'w1');
  assert.doesNotMatch(mailText(f, 'w1'), /Merge of/);
});

test('a Boss assignment on a card still stamped for review sticks', async (t) => {
  const f = await pooled(t);
  f.bossPatch({ assignee: 'w1' });
  await quiet(f);
  heldByW1(f);
  assert.equal(f.hive.openReviewCardsOf(ID).length, 0, 'the review the assignment ended can merge nothing');
});

// A send that skips the step leaves a released card with nobody: every card move for harness work is named here.
test('no rebuild or resend ask moves a card outside the shared step', () => {
  const dir = path.join(__dirname, '../src/main');
  const movers = {};
  for (const name of fs.readdirSync(dir).filter((n) => n.endsWith('.ts'))) {
    const calls = fs.readFileSync(path.join(dir, name), 'utf8').match(/\b(this|hive)\.cardMove\(/g);
    if (calls) movers[name] = calls.length;
  }
  assert.deepEqual(movers, {
    'hiveAutoMerge.ts': 1, // the no-visual-PASS hold names the sender's own card; the review that follows the done hands it back
    'hiveRework.ts': 1, // askForFreshDone itself
    'hiveMerge.ts': 1, // the approved-merge rebase names its own owner and keeps it
    'hiveTaskMessages.ts': 1 // a Unity job's result, which asks for no done
  }, 'ask for a rebuild or a fresh done with askForFreshDone');
});
