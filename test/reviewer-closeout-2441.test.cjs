'use strict';

// Card 2441: a dedicated reviewer agent owns close-out review and the harness acts on its typed verdict, so the
// Boss is out of the review loop. A worker's done opens a review card for the reviewer (card, repo, branch, head,
// worktree and target filled in by the harness); accept merges and closes, send_back reworks the same worker,
// leftovers become pool cards, and the Boss gets one mail only for the exceptions (needs_boss, a third send-back,
// a merge failure the worker cannot fix, a close that needs Lime, no reviewer registered). Design table: card brief.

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
const TOKENS = { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'worker', reason: 'fixture' };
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
    body: 'Branch: ' + BRANCH + '\nnode --test test/ok.test.cjs: 1 passed, 0 failed\nTokens: no change to turns, wakes, mails, nudges or prompt text, net: same because only feature code changed.'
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

// ---- step 1: routing -------------------------------------------------------

test('T3: a worker done opens a review card for the reviewer with card, repo, branch, head, worktree and target filled in; the Boss gets nothing', async (t) => {
  const f = await floor(t);
  const head = f.head();
  f.done();
  await f.waitReview();
  const rc = f.openReview();
  assert.equal(rc.assignee, REVIEWER);
  assert.ok((rc.related || []).includes(ID), 'the review card is related to the source card');
  assert.equal(rc.reviewOf.card, ID);
  assert.equal(fs.realpathSync(rc.reviewOf.repo), fs.realpathSync(f.repo));
  assert.equal(rc.reviewOf.branch, BRANCH);
  assert.equal(rc.reviewOf.head, head);
  assert.equal(fs.realpathSync(rc.reviewOf.worktree), fs.realpathSync(f.wt));
  assert.equal(rc.reviewOf.target, TARGET);
  assert.match(rc.description, /"review" field[\s\S]*"verdict"[\s\S]*"coverage"/, 'the review card tells the reviewer the report shape');
  const src = f.card();
  assert.equal(src.review.by, REVIEWER);
  assert.equal(src.review.head, head);
  assert.ok(computeWaitingOn(src, f.ledger()).some((w) => w.kind === 'review'), 'the source card shows a typed review wait');
  assert.equal(f.tip(), f.base, 'nothing merges before the reviewer accepts');
  assert.deepEqual(f.bossMail(), [], 'the worker done is never routed to the Boss');
});

test('T4: a tests-first done at its testsReady head goes to the reviewer, not to the Boss', async (t) => {
  const f = await floor(t);
  const head = f.head();
  const steps = [{ title: 'tests', kind: 'code' }, { title: 'implement', kind: 'code' }];
  f.hive.writeTasks([{ ...CARD, steps, testsReady: { branch: BRANCH, worktree: f.wt, head, uncovered: [] } }]);
  f.done();
  await f.waitReview();
  assert.equal(f.openReview().reviewOf.head, head);
  assert.deepEqual(f.bossMail(), [], 'the awaits-review hold no longer goes to the Boss');
});

test('T2: blocking merge-review findings send the card back to its worker with no review card and no Boss wake', async (t) => {
  const f = await floor(t, { rev: { ok: true, skipped: false, blocking: [{ text: 'missing null check in feature.txt' }], nonBlocking: [], findings: [] } });
  f.done();
  await waitFor(() => (f.card().sendBacks || 0) === 1, 'the merge-review send-back');
  // Card 3523: the send-back is a pool card; its author is the hint.
  assert.ok(!f.card().assignee);
  assert.equal(f.card().preferredAssignee, 'w1');
  assert.equal(f.reviewCards().length, 0, 'the reviewer is not spent on a head merge review already refused');
  assert.deepEqual(f.bossMail(), []);
});

test('T3b: a merge review that fails still opens the review card; the Boss is not mailed', async (t) => {
  const f = await floor(t, { rev: { ok: false, skipped: false, blocking: [], nonBlocking: [], findings: [], error: 'timed out' } });
  f.done();
  await f.waitReview();
  assert.deepEqual(f.bossMail(), []);
});

test('T23: a done with nothing to merge is reviewed and an accept closes it with no merge', async (t) => {
  const f = await floor(t, { noBranch: true, card: { kind: 'research', steps: [{ title: 'write up', kind: 'research' }] } });
  f.done();
  await f.waitReview();
  f.report(f.accept());
  await waitFor(() => f.card().status === 'done', 'the close');
  assert.equal(f.tip(), f.base);
  assert.deepEqual(f.bossMail(), []);
});

test('T23b: a done that names an unmerged branch is never closed as nothing to merge on an accept', async (t) => {
  const f = await floor(t, { card: { branch: undefined } });
  const head = f.head();
  f.done();
  await f.waitReview();
  f.report(f.accept());
  await waitFor(() => f.card().status === 'done' || f.tip() !== f.base, 'the close or the merge');
  await sleep(300);
  assert.notEqual(f.card().result, 'The reviewer (' + REVIEWER + ') accepted; nothing to merge.', 'not closed over the unmerged branch');
  assert.equal(git('-C', f.repo, 'merge-base', '--is-ancestor', head, TARGET) === '', true, 'the accepted branch landed on the target');
});

// ---- step 2: accept --------------------------------------------------------

test('T5: a reviewer accept merges and closes the card with no Boss message, recording the reviewer\'s Coverage and Tokens', async (t) => {
  const f = await floor(t);
  const head = f.head();
  f.done();
  await f.waitReview();
  f.report(f.accept());
  await waitFor(() => f.card().status === 'done', 'the close after merge');
  const c = f.card();
  assert.equal(git('-C', f.repo, 'merge-base', '--is-ancestor', head, TARGET) === '', true, 'the reviewed head is on the target');
  assert.equal(c.reviewReport.head, head, 'the accepted report names the merged head');
  assert.deepEqual(c.coverage, [{ step: 1, evidence: 'feature.txt added' }]);
  assert.equal(c.tokens.net, 'same');
  assert.equal(c.reviewReport.by, REVIEWER);
  assert.ok(f.reviewCards().every((rc) => rc.status === 'done'), 'the review card is closed');
  assert.deepEqual(f.bossMail(), [], 'no Boss wake for an accepted, merged card');
  assert.ok(f.bossDigest().length <= 1, 'at most one digest line');
});

test('T5b: merge-review findings reach the review card and the reviewer\'s verdicts are recorded as the reviewer\'s', async (t) => {
  const finding = { id: 'aaaaaaaaa#1', text: 'feature.txt has no newline guard' };
  const f = await floor(t, { rev: { ok: true, skipped: false, blocking: [], nonBlocking: [finding], findings: [finding] } });
  f.done();
  await f.waitReview();
  assert.ok(JSON.stringify(f.openReview().reviewOf.findings || []).includes(finding.id), 'the review card lists the finding');
  f.report(f.accept({ reviewVerdicts: { [finding.id]: 'false' } }));
  await waitFor(() => f.card().status === 'done', 'the close');
  assert.equal(f.card().reviewVerdicts[finding.id], 'false');
  assert.equal(f.card().reviewVerdictsBy, REVIEWER);
});

test('T5c: the reviewer\'s accept writes its verdicts to merge-review-verdicts.json, so no finding stays owed after the merge', async (t) => {
  const finding = { id: 'bbbbbbbbb#1', text: 'feature.txt is never read back' };
  const f = await floor(t, { rev: { ok: true, skipped: false, blocking: [], nonBlocking: [finding], findings: [finding] } });
  const root = path.join(f.home, 'hive');
  fs.writeFileSync(path.join(root, 'merge-review-scorecard.json'), JSON.stringify([{ ...finding, head: f.head() }]));
  f.done();
  await f.waitReview();
  assert.equal(owedVerdictFindings(f.card(), judgedFindingIds(root)).length, 1, 'the finding is owed before the review');
  f.report(f.accept({ reviewVerdicts: { [finding.id]: 'false' } }));
  await waitFor(() => f.card().status === 'done', 'the close');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, 'merge-review-verdicts.json'), 'utf8')), { [finding.id]: { verdict: 'false' } });
  assert.deepEqual(owedVerdictFindings(f.card(), judgedFindingIds(root)), [], 'no verdict is owed once the reviewer judged it');
  assert.deepEqual(f.bossMail(), []);
});

test('T6: an accept for a head the branch has moved past merges nothing and asks the worker for a done at the tip', async (t) => {
  const f = await floor(t);
  f.done();
  await f.waitReview();
  const reviewed = f.head();
  commit(f.wt, 'later.txt', 'later\n');
  f.report(f.accept({ head: reviewed }));
  await waitFor(() => f.reviewCards().every((rc) => rc.status === 'done'), 'the stale review card to close');
  assert.equal(f.tip(), f.base, 'nothing merged');
  assert.notEqual(f.card().status, 'done');
  // Card 2478: the instruction is on the card (todo, fresh session), not in the worker's inbox.
  assert.ok(/send a done/i.test(String(f.card().notes)) && String(f.card().notes).includes(f.head().slice(0, 7)), 'the card tells the worker to send a done at the tip');
  assert.equal(f.card().status, 'todo');
  assert.deepEqual(f.bossMail(), []);
});

test('T7a: an accept on a card whose close needs Lime holds the merge and asks Lime, with no Boss mail', async (t) => {
  const f = await floor(t, { card: { approvalRequired: true } });
  f.done();
  await f.waitReview();
  assert.deepEqual(f.bossMail(), [], 'the reviewer sees it before the Boss hears of it');
  f.report(f.accept());
  await waitFor(() => Array.isArray(f.card().humanQA) && f.card().humanQA.length > 0, 'the Lime ask');
  await sleep(300);
  f.hive.routeOnce();
  assert.deepEqual(f.bossMail(), []);
  assert.equal(f.tip(), f.base);
  const kinds = computeWaitingOn(f.card(), f.ledger()).map((w) => w.kind);
  assert.ok(kinds.includes('lime') && !kinds.includes('boss-triage'), 'the card waits on Lime, not the Boss: ' + kinds.join());
});

test('T7b: an accept whose Tokens net is higher goes to Lime\'s approval as an ask, with no Boss mail', async (t) => {
  const f = await floor(t);
  f.done();
  await f.waitReview();
  f.report(f.accept({ tokens: { net: 'higher', adds: 'a reviewer session per review', removes: 'nothing', payer: 'worker', reason: 'fixture' } }));
  await waitFor(() => Array.isArray(f.card().humanQA) && f.card().humanQA.length > 0, 'the net-higher ask');
  assert.deepEqual(f.bossMail(), []);
  assert.equal(f.card().approvalRequired, true);
  assert.equal(f.card().humanQA.at(-1).tokensAsk, true);
  assert.equal(f.tip(), f.base);
});

test('T7c: a card Lime already approved still waits for the reviewer\'s accept before it merges', async (t) => {
  const f = await floor(t, { card: { tokens: { ...TOKENS, net: 'higher', adds: 'a reviewer session per review', limeApproval: 'yes, 12-08 17:00 CST' } } });
  const head = f.head();
  f.done();
  await f.waitReview();
  await sleep(500);
  f.hive.routeOnce();
  assert.equal(f.tip(), f.base, 'Lime\'s approval does not stand in for the review');
  f.report(f.accept({ tokens: { ...TOKENS, net: 'higher', adds: 'a reviewer session per review' } }));
  await waitFor(() => f.card().status === 'done', 'the close after the accept');
  assert.equal(git('-C', f.repo, 'merge-base', '--is-ancestor', head, TARGET), '');
  assert.deepEqual(f.bossMail(), []);
});

test('T8a: a merge failure the worker cannot fix after an accept mails the Boss once', async (t) => {
  const f = await floor(t);
  f.done();
  await f.waitReview();
  const report = f.accept();
  fs.renameSync(f.repo, f.repo + '-moved');
  f.report(report);
  await waitFor(() => f.bossMail().length > 0, 'the merge-failure mail');
  await sleep(300);
  f.hive.routeOnce();
  assert.equal(f.bossMail().length, 1);
  assert.notEqual(f.card().status, 'done');
});

test('T8b: a failing Camp suite goes back to the worker and never wakes the Boss', async (t) => {
  const f = await floor(t, { failing: true });
  f.done();
  await waitFor(() => !!f.openReview() || !!f.card().suiteDecline, 'the suite result or the review card');
  if (f.openReview()) f.report(f.accept());
  // Card 2478: the decline goes back on the card, not into the worker's inbox.
  await waitFor(() => f.card().status === 'todo' && /suite|regress/i.test(String(f.card().notes)), 'the decline back on the card');
  assert.equal(f.tip(), f.base);
  assert.deepEqual(f.bossMail(), []);
});

// ---- step 3: send back -----------------------------------------------------

test('T9: a send back reaches the same worker on the same card with the fix list and the reviewer\'s escalate', async (t) => {
  const f = await floor(t);
  f.done();
  await f.waitReview();
  f.report(f.sendBack({ escalate: { reason: 'the same guard was missed twice' } }));
  await waitFor(() => (f.card().sendBacks || 0) === 1, 'the send-back');
  const c = f.card();
  assert.ok(!c.assignee, 'back to the pool (card 3523)');
  assert.equal(c.preferredAssignee, 'w1', 'the author is the hint');
  assert.ok(['todo', 'doing'].includes(c.status));
  // The rework path (the one a Boss rework takes): card 2478 puts the fix list on the card, not in mail.
  assert.match(String(c.notes), /a guard that refuses the empty file/, 'the card carries the fix list');
  assert.equal(f.inbox('w1').filter((m) => m.rework === ID).length, 0, 'no rework mail');
  assert.match(JSON.stringify(c.sendBackHistory || []), /a guard that refuses the empty file/, 'the fix list is in the card\'s send-back history');
  assert.match(String(c.escalation && c.escalation.reason), /the same guard was missed twice/);
  assert.equal(c.review, undefined, 'the review wait is cleared');
  assert.ok(f.reviewCards().every((rc) => rc.status === 'done'));
  assert.equal(f.tip(), f.base);
  assert.deepEqual(f.bossMail(), []);
});

test('T9b: a send back on a card with no assignee ends the review wait and mails the Boss once with the fix list', async (t) => {
  const f = await floor(t);
  f.done();
  await f.waitReview();
  // The worker let go of the card while the review ran: nobody is there to take the fixes.
  f.hive.writeTasks(f.ledger().map((c) => (c && c.id === ID ? { ...c, assignee: undefined, handedOff: { ...c.handedOff, by: null } } : c)));
  f.report(f.sendBack());
  await waitFor(() => f.bossMail().length > 0, 'the no-assignee exception');
  const c = f.card();
  assert.equal(c.review, undefined, 'review.by and review.stage are cleared');
  assert.match(String(c.bossTriage && c.bossTriage.reason), /no assignee/);
  assert.equal(f.bossMail().length, 1);
  assert.match(String(f.bossMail()[0].body), /a guard that refuses the empty file/, 'the Boss gets the fix list');
  assert.ok(f.reviewCards().every((rc) => rc.status === 'done'));
  assert.ok(!f.inbox('w1').some((m) => m.rework === ID), 'no rework mail goes out');
  assert.equal(f.tip(), f.base);
});

test('T10: the third send-back on one card mails the Boss once, and a replayed report does not mail again', async (t) => {
  const f = await floor(t, { card: { sendBacks: 2, reviewSendBacks: 2 } });
  f.done();
  await f.waitReview();
  const r = f.sendBack();
  f.report(r);
  await waitFor(() => f.bossMail().length > 0, 'the third-send-back mail');
  f.report(r);
  await sleep(300);
  f.hive.routeOnce();
  assert.equal(f.bossMail().length, 1);
  assert.ok(!f.card().assignee, 'the held card is not requeued to anyone (card 3523: the hand-off released it)');
});

test('T16: a done at a head the reviewer sent back opens no new review and tells the worker', async (t) => {
  const f = await floor(t);
  f.done();
  await f.waitReview();
  f.report(f.sendBack());
  await waitFor(() => (f.card().sendBacks || 0) === 1, 'the send-back');
  const before = f.inbox('w1').length;
  f.done();
  await waitFor(() => f.inbox('w1').length > before, 'the refusal to the worker');
  await sleep(300);
  assert.equal(f.openReview(), undefined, 'no review at a head already sent back');
  // Card 3523: the send-back returned the card to the pool, so the refusal names that.
  assert.match(JSON.stringify(f.inbox('w1').slice(before)), /sent back|send-back/i);
  assert.deepEqual(f.bossMail(), []);
});

// ---- step 4: leftovers -----------------------------------------------------

test('T12: each reviewer leftover becomes its own pool card related to the source card, filed once', async (t) => {
  const f = await floor(t);
  f.done();
  await f.waitReview();
  const r = f.accept({ leftovers: [{ title: 'Tidy the feature loader', scenario: 'loading an empty feature file returns the wrong flag' }, { title: 'Rename the feature flag', scenario: 'a flag named twice shadows the first' }] });
  f.report(r);
  await waitFor(() => f.card().status === 'done', 'the close');
  f.report(r);
  const left = () => f.ledger().filter((c) => c && ['Tidy the feature loader', 'Rename the feature flag'].includes(c.title));
  assert.equal(left().length, 2);
  for (const c of left()) {
    assert.equal(c.assignee || undefined, undefined, 'a pool card has no assignee');
    assert.equal(c.status, 'todo');
    assert.ok((c.related || []).includes(ID));
    assert.equal(c.priority, 'low', 'a leftover is low priority whatever the reviewed card was');
    assert.equal(c.leftoverOf, ID);
    assert.match(c.description, /Scenario: /);
  }
  assert.equal(f.card().description, CARD.description, 'leftovers are never folded into the source card');
});

test('T12b: a leftover card\'s own review files no leftover cards; the titles go onto its notes', async (t) => {
  const f = await floor(t, { card: { leftoverOf: 'task-parent' } });
  f.done();
  await f.waitReview();
  f.report(f.accept({ leftovers: [{ title: 'Second-level defect', scenario: 'input X returns Y today' }] }));
  await waitFor(() => f.card().status === 'done', 'the close');
  assert.equal(f.ledger().filter((c) => c && c.title === 'Second-level defect').length, 0);
  assert.match(String(f.card().notes), /Second-level defect/);
});

// ---- step 5: exceptions ----------------------------------------------------

test('T11: needs_boss holds the card, merges nothing and mails the Boss once with the reason', async (t) => {
  const f = await floor(t);
  f.done();
  await f.waitReview();
  f.report(f.accept({ needs_boss: { reason: 'this overlaps card 2450 scope' } }));
  await waitFor(() => f.bossMail().length > 0, 'the needs_boss mail');
  await sleep(300);
  f.hive.routeOnce();
  assert.equal(f.bossMail().length, 1);
  assert.match(JSON.stringify(f.bossMail()[0]), /overlaps card 2450 scope/);
  assert.equal(f.tip(), f.base);
  assert.notEqual(f.card().status, 'done');
  assert.ok(computeWaitingOn(f.card(), f.ledger()).some((w) => w.kind === 'boss-triage'));
});

test('T20: with the reviewer seat archived the done waits in a typed review wait and the Boss is mailed once', async (t) => {
  const f = await floor(t, { reviewer: 'archived' });
  f.done();
  await waitFor(() => f.bossMail().length > 0, 'the no-reviewer mail');
  f.done();
  await sleep(300);
  f.hive.routeOnce();
  assert.equal(f.bossMail().filter((m) => m.act !== 'done').length, 1);
  assert.ok(f.bossMail().every((m) => m.act !== 'done'), 'the done itself still does not go to the Boss');
  assert.ok(computeWaitingOn(f.card(), f.ledger()).some((w) => w.kind === 'review'));
  assert.equal(f.tip(), f.base);
});

// ---- stale and superseded reports ------------------------------------------

test('T13: an invalid report (send_back with no fixes) is refused to the reviewer and changes nothing', async (t) => {
  const f = await floor(t);
  f.done();
  await f.waitReview();
  f.report(f.sendBack({ fixes: [] }));
  await waitFor(() => f.inbox(REVIEWER).some((m) => /fix/i.test(m.body || '')), 'the refusal');
  assert.equal(f.card().sendBacks || 0, 0);
  assert.ok(f.openReview(), 'the review card stays open for a corrected report');
  assert.deepEqual(f.bossMail(), []);
});

test('T13b: an accept with an invalid Tokens value is refused to the reviewer, not the worker, and nothing merges', async (t) => {
  const f = await floor(t);
  f.done();
  await f.waitReview();
  const workerMail = f.inbox('w1').length;
  f.report(f.accept({ tokens: { ...TOKENS, net: 'cheaper' } }));
  await waitFor(() => f.inbox(REVIEWER).some((m) => /tokens\.net/.test(m.body || '')), 'the tokens refusal to the reviewer');
  f.hive.routeOnce();
  assert.equal(f.inbox('w1').length, workerMail, 'the worker is not asked to fix the reviewer\'s paperwork');
  assert.equal(f.tip(), f.base);
  assert.notEqual(f.card().status, 'done');
  assert.ok(f.openReview(), 'the review card stays open for a corrected report');
  assert.deepEqual(f.bossMail(), []);
});

test('T13c: an accept whose reviewVerdicts name an unknown finding is refused to the reviewer; nothing merges or is written', async (t) => {
  const f = await floor(t);
  f.done();
  await f.waitReview();
  f.report(f.accept({ reviewVerdicts: { 'nope00000#9': 'false' } }));
  await waitFor(() => f.inbox(REVIEWER).some((m) => /reviewVerdicts: unknown finding nope00000#9/.test(m.body || '')), 'the verdicts refusal');
  assert.equal(f.tip(), f.base);
  assert.notEqual(f.card().status, 'done');
  assert.equal(f.card().reviewVerdicts, undefined);
  assert.equal(fs.existsSync(path.join(f.home, 'hive', 'merge-review-verdicts.json')), false);
  assert.ok(f.openReview(), 'the review card stays open for a corrected report');
  assert.deepEqual(f.bossMail(), []);
});

test('T13d: a typed review sent without its review card id is refused to the reviewer, never routed to the Boss', async (t) => {
  const f = await floor(t);
  f.done();
  await f.waitReview();
  const rc = f.openReview();
  f.report(f.accept(), { cardId: undefined });
  await waitFor(() => f.inbox(REVIEWER).some((m) => (m.body || '').includes(rc.id)), 'the refusal naming the open review card');
  f.hive.routeOnce();
  assert.equal(f.tip(), f.base);
  assert.notEqual(f.card().status, 'done');
  assert.ok(f.openReview(), 'the review card stays open');
  assert.deepEqual(f.bossMail(), [], 'the stray report never reaches the Boss');
});

test('T14: a report naming another head is dropped and the reviewer told; nothing merges', async (t) => {
  const f = await floor(t);
  f.done();
  await f.waitReview();
  f.report(f.accept({ head: 'f'.repeat(40) }));
  await waitFor(() => f.inbox(REVIEWER).some((m) => (m.body || '').includes(f.head().slice(0, 7))), 'the stale-report notice');
  assert.equal(f.tip(), f.base);
  assert.notEqual(f.card().status, 'done');
  assert.ok(f.openReview());
  assert.deepEqual(f.bossMail(), []);
});

test('T14b: a report naming only a prefix of the reviewed head is refused; the full SHA is required', async (t) => {
  const f = await floor(t);
  f.done();
  await f.waitReview();
  f.report(f.accept({ head: f.head().slice(0, 7) }));
  await waitFor(() => f.inbox(REVIEWER).some((m) => /full SHA/.test(m.body || '')), 'the full-SHA refusal');
  assert.equal(f.tip(), f.base);
  assert.notEqual(f.card().status, 'done');
  assert.ok(f.openReview());
  assert.deepEqual(f.bossMail(), []);
});

test('T15: a new worker done during a review moves the open review card to the new head', async (t) => {
  const f = await floor(t);
  f.done();
  await f.waitReview();
  const first = f.openReview().id;
  commit(f.wt, 'more.txt', 'more\n');
  f.done();
  await waitFor(() => f.openReview() && f.openReview().reviewOf.head === f.head(), 'the review card at the new head');
  assert.equal(f.openReview().id, first, 'the same review card is kept');
  assert.equal(f.reviewCards().length, 1);
  assert.deepEqual(f.bossMail(), []);
});

test('T17: the Boss dropping the card mid-review closes the review card and a later accept merges nothing', async (t) => {
  const f = await floor(t);
  f.done();
  await f.waitReview();
  const rc = f.openReview().id;
  const out = path.join(f.home, 'hive', 'agents', 'god-1', 'outbox');
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, 'drop.json'), JSON.stringify({ to: 'harness', act: 'task-patch', body: { id: ID, status: 'done', merge: false, result: 'dropped' } }));
  f.hive.routeOnce();
  await waitFor(() => f.card(rc).status === 'done', 'the superseded review card');
  f.report(f.accept());
  await sleep(500);
  f.hive.routeOnce();
  assert.equal(f.tip(), f.base);
});

// ---- restart and reviewer availability ------------------------------------

test('T18b: a Camp restart with a review card open loses nothing; the accept merges and closes from stored state', async (t) => {
  const f = await floor(t);
  f.done();
  await f.waitReview();
  f.hive = await f.open();
  f.report(f.accept());
  await waitFor(() => f.card().status === 'done', 'the close after restart');
  assert.deepEqual(f.bossMail(), []);
});

test('T18a: a restart while the merge review ran reruns it and opens the review card', async (t) => {
  const f = await floor(t);
  const head = f.head();
  f.hive.writeTasks([{ ...CARD, review: { by: REVIEWER, head, round: 1, stage: 'merge-review', requestedAt: '2026-12-08T23:00:00Z', done: DONE_STORED } }]);
  f.hive = await f.open();
  await f.hive.resumeReviewWaits();
  await f.waitReview();
  assert.equal(f.openReview().reviewOf.head, head);
});

test('T18c: a restart after an accept but before the merge resumes the merge and closes the card', async (t) => {
  const f = await floor(t);
  const head = f.head();
  const report = f.accept();
  f.hive.writeTasks([{ ...CARD, review: { by: REVIEWER, head, round: 1, stage: 'reviewer', requestedAt: '2026-12-08T23:00:00Z', done: DONE_STORED },
    reviewPassed: { repo: f.repo, worktree: f.wt, branch: BRANCH, target: TARGET, head, coverage: report.coverage, tokens: report.tokens }, reviewReport: { ...report, by: REVIEWER, round: 1 }, coverage: report.coverage }]);
  f.hive = await f.open();
  await f.hive.resumeReviewWaits();
  await waitFor(() => f.card().status === 'done', 'the resumed merge');
  assert.ok(git('-C', f.repo, 'merge-base', '--is-ancestor', head, TARGET) === '');
  assert.deepEqual(f.bossMail(), []);
});

test('T18e: a restart with the accepted head already on the target closes the card and opens no review', async (t) => {
  const f = await floor(t);
  const head = f.head();
  const report = f.accept();
  git('-C', f.repo, 'merge', '-q', '--ff-only', BRANCH);
  f.hive.writeTasks([{ ...CARD, review: { by: REVIEWER, head, round: 1, stage: 'reviewer', requestedAt: '2026-12-08T23:00:00Z', done: DONE_STORED },
    reviewPassed: { repo: f.repo, worktree: f.wt, branch: BRANCH, target: TARGET, head, coverage: report.coverage, tokens: report.tokens }, reviewReport: { ...report, by: REVIEWER, round: 1 }, coverage: report.coverage }]);
  f.hive = await f.open();
  await f.hive.resumeReviewWaits();
  await waitFor(() => f.card().status === 'done', 'the close of the already-merged card');
  assert.equal(f.reviewCards().length, 0, 'no review card opens for work that is accepted and merged');
  assert.match(String(f.card().result), /was already on/);
  assert.deepEqual(f.bossMail(), []);
});

test('T18f: an accepted done declined for lacking a test line is not replayed at the next restart', async (t) => {
  const f = await floor(t);
  const head = f.head();
  const report = f.accept();
  const accepted = { ...CARD, review: { by: REVIEWER, head, round: 1, stage: 'reviewer', requestedAt: '2026-12-08T23:00:00Z', done: DONE_STORED },
    reviewPassed: { repo: f.repo, worktree: f.wt, branch: BRANCH, target: TARGET, head, coverage: report.coverage, tokens: report.tokens }, reviewReport: { ...report, by: REVIEWER, round: 1 }, coverage: report.coverage };
  f.hive.writeTasks([{ ...accepted, replayDecline: { head, reason: 'done message is missing a verbatim test result line' } }]);
  f.hive = await f.open();
  await f.hive.resumeReviewWaits();
  await sleep(1500);
  f.hive.routeOnce();
  assert.equal(f.card().status, 'todo', 'nothing was replayed: still handed off to review (card 3390 stores it todo)');
  assert.equal(f.tip(), f.base, 'nothing merged');
  assert.equal(f.reviewCards().length, 0);
  assert.equal(f.inbox('w1').length, 0, 'the worker is not mailed again');
  // A decline recorded at an older head does not hold back the accept at the current one.
  f.hive.writeTasks([{ ...accepted, replayDecline: { head: f.base, reason: 'old' } }]);
  await f.hive.resumeReviewWaits();
  await waitFor(() => f.card().status === 'done', 'the replay at a head with no recorded decline');
});

test('T18d: a reviewer archived after its accept does not strand the card: the resumed merge still runs and closes it', async (t) => {
  const f = await floor(t, { reviewer: 'archived' });
  const head = f.head();
  const report = f.accept();
  f.hive.writeTasks([{ ...CARD, review: { by: REVIEWER, head, round: 1, stage: 'reviewer', requestedAt: '2026-12-08T23:00:00Z', done: DONE_STORED },
    reviewPassed: { repo: f.repo, worktree: f.wt, branch: BRANCH, target: TARGET, head, coverage: report.coverage, tokens: report.tokens }, reviewReport: { ...report, by: REVIEWER, round: 1 }, coverage: report.coverage }]);
  await f.hive.resumeReviewWaits();
  await waitFor(() => f.card().status === 'done', 'the resumed merge');
  assert.ok(git('-C', f.repo, 'merge-base', '--is-ancestor', head, TARGET) === '');
  assert.notEqual((f.card().review || {}).stage, 'no-reviewer', 'an accepted card never enters the no-reviewer wait');
  assert.deepEqual(f.bossMail(), []);
});

test('T19: an unavailable reviewer leaves the review card waiting on it: never pool-claimed, never sent to the Boss', async (t) => {
  const f = await floor(t);
  f.done();
  await f.waitReview();
  const rc = f.openReview();
  const claim = planPoolClaim(f.ledger(), { workers: [{ id: 'w2', dormant: false, live: true, idle: true, restorable: true, kinds: ['code', 'review'], projects: ['PokeCamp'] }] });
  assert.notEqual(claim && claim.cardId, rc.id, 'a pool worker never claims a review card');
  assert.equal(f.openReview().assignee, REVIEWER);
  const wait = computeWaitingOn(f.card(), f.ledger()).find((w) => w.kind === 'review');
  assert.ok(wait, 'typed review wait');
  assert.deepEqual(f.bossMail(), []);
});

test('T22: merge-review findings landing on an open card under review join its review card, not the Boss inbox', async (t) => {
  const f = await floor(t);
  f.done();
  await f.waitReview();
  const sha = f.head();
  f.hive.writeTasks(f.ledger().map((c) => (c.id === ID ? { ...c, merges: [{ sha, repo: f.repo, target: TARGET }] } : c)));
  fs.writeFileSync(path.join(f.home, 'hive', 'merge-review-scorecard.json'), JSON.stringify([{ id: sha.slice(0, 9) + '#1', head: sha, repo: f.repo, text: 'landed finding' }]));
  f.hive.recordLandedFindings([{ id: sha.slice(0, 9) + '#1', text: 'landed finding' }]);
  assert.ok(JSON.stringify(f.openReview().reviewOf.findings || []).includes(sha.slice(0, 9) + '#1'));
  assert.deepEqual(f.bossMail(), []);
});

// ---- card 2446: the role's limits are enforced ----

test('2446: a reviewer done on its review card with no review object is refused to the reviewer, listing what is missing', async (t) => {
  const f = await floor(t);
  f.done();
  await f.waitReview();
  const rc = f.openReview();
  f.report({ head: f.head(), verdict: 'accept' }, { review: undefined, body: 'looks fine to me' });
  await waitFor(() => f.inbox(REVIEWER).some((m) => /typed review object/.test(m.body || '')), 'the refusal');
  assert.notEqual(f.card().status, 'done');
  assert.equal(f.openReview().id, rc.id);
  assert.deepEqual(f.bossMail(), []);
});

test('2446: an empty needs_boss reason is refused to the reviewer and nothing merges', async (t) => {
  const f = await floor(t);
  f.done();
  await f.waitReview();
  f.report(f.accept({ needs_boss: { reason: '' } }));
  await waitFor(() => f.inbox(REVIEWER).some((m) => /needs_boss/.test(m.body || '')), 'the refusal of an empty reason');
  assert.equal(f.tip(), f.base);
});

test('2446: the router drops the reviewer\'s mail to a worker with a drop row naming the rule; mail to the Boss is delivered', async (t) => {
  const f = await floor(t);
  f.done();
  await f.waitReview();
  f.report(f.accept(), { to: 'w1', act: 'inform', cardId: undefined, subject: 'a word with the worker' });
  const logRows = () => fs.readFileSync(path.join(f.home, 'hive', 'log.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  await waitFor(() => logRows().some((r) => r.kind === 'drop' && /reviewer-mail-boss-only/.test(r.reason || '')), 'the drop row');
  assert.deepEqual(f.inbox('w1').filter((m) => m.subject === 'a word with the worker'), []);
  f.report(f.accept(), { to: 'boss', act: 'inform', cardId: undefined, subject: 'a word with the boss' });
  await waitFor(() => f.inbox('god-1').some((m) => m.subject === 'a word with the boss'), 'mail to the Boss');
});

test('1213: a reviewer outbox file with a rework field is refused to the reviewer, naming patch_card and that nothing moved', async (t) => {
  const f = await floor(t);
  f.done();
  await f.waitReview();
  f.report(f.accept(), { to: 'w1', act: 'inform', cardId: undefined, subject: 'a send back', rework: 'some-card' });
  await waitFor(() => f.inbox(REVIEWER).some((m) => /patch_card/.test(m.body || '') && /not moved/.test(m.body || '')), 'the refusal naming patch_card');
  assert.deepEqual(f.inbox('w1').filter((m) => m.subject === 'a send back'), []);
});

// ---- card 3393: reports carried only in the body (no top-level cardId or review) ------------------

const BODY_FORMS = {
  'REVIEW_JSON line inside prose': (rc, r) => 'Verdict: ' + r.verdict + '. Reviewed by diff.\nREVIEW_JSON: ' + JSON.stringify(r),
  'body JSON {review}': (rc, r) => JSON.stringify({ review: r }),
  'body JSON {cardId, review}': (rc, r) => JSON.stringify({ cardId: rc.id, review: r })
};
for (const [name, make] of Object.entries(BODY_FORMS)) {
  test('T3393: ' + name + ' accept merges and closes with no Boss mail; coverage steps may be labelled', async (t) => {
    const f = await floor(t);
    f.done();
    await f.waitReview();
    const rc = f.openReview();
    const r = f.accept({ coverage: [{ step: '1 work: add feature', evidence: 'feature.txt added' }] });
    const dir = path.join(f.home, 'hive', 'agents', REVIEWER, 'outbox');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'm-body.json'), JSON.stringify({ to: 'boss', act: 'done', subject: 'review ' + ID + ': ACCEPT', body: make(rc, r) }));
    f.hive.routeOnce();
    await waitFor(() => f.card().status === 'done', 'the accept to close the card');
    assert.notEqual(f.tip(), f.base, 'the branch merged');
    assert.equal(f.reviewCards().every((c) => c.status === 'done'), true);
    assert.deepEqual(f.bossMail(), []);
  });
}

test('T3393b: a send_back carried in the body reworks the worker with no Boss mail', async (t) => {
  const f = await floor(t);
  f.done();
  await f.waitReview();
  const rc = f.openReview();
  const dir = path.join(f.home, 'hive', 'agents', REVIEWER, 'outbox');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'm-body.json'), JSON.stringify({ to: 'boss', act: 'done', subject: 'review ' + ID + ': SEND BACK', body: JSON.stringify({ cardId: rc.id, review: f.sendBack() }) }));
  f.hive.routeOnce();
  await waitFor(() => (f.card().sendBacks || 0) === 1, 'the send-back');
  assert.deepEqual(f.bossMail(), []);
});

// ---- card 4166: the real archived reviewer verdicts, replayed through the closeout path ------------------
// Each fixture is a reviewer done as the Boss once received it as plain mail (no typed review, body only). Real card
// ids and heads are rewritten to the floor's card and branch tip; the coverage steps are kept verbatim, so the floor
// card gets one step per coverage entry.

// Inline, not a fixtures dir: the red-on-base check runs the test file alone against the base.
// Source: hive/agents/god/inbox/.done/send-{c9bd74a4,140fe704,4844c5bd,fa26736f}*.json (reviewer dones sent to the Boss 12-09/12-10).
const REAL_MSGS = {
  "2491-json-body-review.json": {
    "subject": "review task-20261208234002-2491 @61964fd: ACCEPT (round 2, tests step)",
    "body": "{\"review\":{\"card\":\"task-20261208234002-2491\",\"head\":\"61964fdf2a76c77049fddfb1bfc2ddd31be1a448\",\"verdict\":\"accept\",\"fixes\":[],\"escalate\":false,\"coverage\":[{\"step\":\"1 code: tests\",\"evidence\":\"61964fdf2 adds KillScrapTests.Total_BossNode_PaysNothing_IncludingAddsSpawnedInTheFight: FuzzClaw+Bull+boss Bull with bossNode:true must be 0 (non-vacuous: current rule would give 9). Red is CS1739, an expected compile red for the new param; diff is 14 lines in Core.Tests only.\"},{\"step\":\"2 code: implement\",\"evidence\":\"Not yet done; worker brief lists the plan (Total bossNode param, RunController.EmitBattleEnded passes it, doc edits at KillScrap.cs:12/21/35). Wiring has no test; worker flagged it in uncovered.\"}],\"tokens\":{\"net\":\"same\",\"adds\":\"none\",\"removes\":\"none\",\"payer\":\"worker\",\"reason\":\"Core scoring rule only, no Camp turns/mails/prompts\"},\"leftovers\":[{\"title\":\"Decide whether ShownFor corpse popup hides adds on a boss node\",\"scenario\":\"archived finding: a real input gives the wrong result today\"},{\"title\":\"Decide whether BattleSimulator BattleResult.KillScrap should thread bossNode\",\"scenario\":\"archived finding: a real input gives the wrong result today\"}],\"reviewVerdicts\":{\"53a14085c#5\":\"real\"},\"note\":\"The round-1 helper brief claimed the branch and sha were absent; they exist (commit verified). That send_back was invalid and is superseded.\"}}"
  },
  "3861-json-body-cardid-review.json": {
    "subject": "review 3861 @51abed3: ACCEPT",
    "body": "{\"cardId\":\"task-20261210061807-rvrw9r\",\"review\":{\"card\":\"task-20261210120505-3861\",\"head\":\"51abed3bcb9b5fb6d0e8f857934d39090190900f\",\"verdict\":\"accept\",\"fixes\":[],\"escalate\":false,\"coverage\":[{\"step\":1,\"evidence\":\"test/worker-tools-2480.test.cjs: new test 'finish_card for card B from a worktree on card A branch refuses...' asserts isError, message, no commit, no outbox files, nothing sent\"},{\"step\":2,\"evidence\":\"workerTools.ts finishCard: branchCarries/typed branch/resolvedBranch check placed before dirty check, commit and patch queue; refusal ends 'Nothing was committed or sent.'; worker-tools-2480 14/14 re-run by me at 51abed3\"}],\"tokens\":{\"net\":\"same\",\"adds\":\"none\",\"removes\":\"none\",\"payer\":\"none\",\"reason\":\"one local branch check in a tool; no turns, wakes or mails added\"},\"leftovers\":[],\"reviewVerdicts\":{}}}"
  },
  "lo3dkx-json-body-cardid-review.json": {
    "subject": "Review accept: task-20261209233324-lo3dkx @ 4368831",
    "body": "{\"cardId\":\"task-20261210060540-rvxrd7\",\"review\":{\"card\":\"task-20261209233324-lo3dkx\",\"head\":\"436883173d29af46b1e8260c71c2e3e9fae5def6\",\"verdict\":\"accept\",\"fixes\":[],\"escalate\":false,\"coverage\":[{\"step\":1,\"evidence\":\"test/design-review-real-hive.test.cjs: 4 tests on a real HiveManager (sendDesignBack->applyRework reopen/notes/sendBacks, blocking review through createDesignReview, refusals no such card/not recipient/card is done, refused send-back notifies Boss). I ran it at 4368831: 4 pass, 0 fail.\"},{\"step\":2,\"evidence\":\"Test-only change by design (pin lane, green on base); one file, 97 insertions, no src change. Card title names followUpFromDesignReview which does not exist; the real symbols sendDesignBack/createDesignReview are what is covered.\"}],\"tokens\":{\"net\":\"same\",\"adds\":\"none\",\"removes\":\"none\",\"payer\":\"none\",\"reason\":\"test-only, no model turns, wakes or mails\"},\"leftovers\":[{\"title\":\"Test createDesignReview clean/passed path (advance) against a real HiveManager\",\"scenario\":\"archived finding: a real input gives the wrong result today\"}],\"reviewVerdicts\":{}}}"
  },
  "lomfki-review-json-line.json": {
    "subject": "review lomfki @f9ed8bd: ACCEPT",
    "body": "Verdict: ACCEPT. Reviewed by diff only (git show -w); not compiled or run (Unity not launched). Iterator try/finally with yield and no catch is valid C#; an exception in the body runs the finally inline, so the reset holds. ReplayRenderer uses OnDestroy rather than finally (only reachable on object destroy), acceptable. Compile via broker still owed.\nREVIEW_JSON: {\"card\":\"task-20261208202209-lomfki\",\"head\":\"f9ed8bdb305d8919933e2573f91f97a0503a06b7\",\"verdict\":\"accept\",\"fixes\":[],\"escalate\":false,\"coverage\":[{\"step\":\"FireBoltCapture: reset in finally\",\"evidence\":\"f9ed8bdb: Start body wrapped in try/finally; contact hoisted above try so the Exit after finally still sees it\"},{\"step\":\"TrashHeapCinematicCapture: reset in finally\",\"evidence\":\"f9ed8bdb: HEAP_CINE_VIDEO branch in try/finally; yield inside try/finally is legal C# (no catch), Exit stays after finally\"},{\"step\":\"UnitFullResCapture: reset in finally\",\"evidence\":\"f9ed8bdb: try opens after Time.captureFramerate set, covers the Fail yield-break and Exit paths; braces balance (extra close ends Start)\"},{\"step\":\"ReplayRenderer: reset\",\"evidence\":\"f9ed8bdb: new OnDestroy (no duplicate in file) unsubscribes and resets; Quit already reset. Covers play-mode exit after an exception, not a literal finally\"}],\"tokens\":{\"net\":\"same\",\"adds\":\"none\",\"removes\":\"none\",\"payer\":\"worker\",\"reason\":\"editor capture harness code only, no Camp flow change\"},\"leftovers\":[{\"title\":\"Compile check of the four capture files via the Poke Camp broker (owed by worker, not run in this review)\",\"scenario\":\"archived finding: a real input gives the wrong result today\"},{\"title\":\"BattleUiCapture captureFramerate sites outside this card: confirm all reset in finally\",\"scenario\":\"archived finding: a real input gives the wrong result today\"}],\"reviewVerdicts\":{}}"
  }
};
const REAL = Object.keys(REAL_MSGS);

function replayReal(file, rc, head) {
  const raw = REAL_MSGS[file];
  const realCard = /task-\d{14}-[a-z0-9]+/.exec(raw.body.match(/"card"\s*:\s*"([^"]+)"/)[1])[0];
  const realHead = raw.body.match(/"head"\s*:\s*"([0-9a-f]{40})"/)[1];
  const reviewCardId = (raw.body.match(/"cardId"\s*:\s*"([^"]+)"/) || [])[1];
  let body = raw.body.split(realHead).join(head).split(realCard).join(ID);
  if (reviewCardId) body = body.split(reviewCardId).join(rc.id);
  const subject = raw.subject.replace(realCard, ID).replace(/@[0-9a-f]{7}/, '@' + head.slice(0, 7));
  return { subject, body };
}

for (const file of REAL) {
  test('T4166: real archived verdict ' + file + ' is handled by the harness closeout with no Boss mail', async (t) => {
    const raw = REAL_MSGS[file];
    const n = (raw.body.match(/"evidence"/g) || []).length;
    // The merge review's findings named by the verdict exist on the floor, as they did when the reviewer judged them.
    const findings = Object.keys(JSON.parse(raw.body.slice(raw.body.indexOf('{'), raw.body.lastIndexOf('}') + 1)).review?.reviewVerdicts || {}).map((id) => ({ id, text: 'finding ' + id }));
    const rev = { ok: true, skipped: false, blocking: [], nonBlocking: findings, findings };
    const f = await floor(t, { rev, card: { steps: Array.from({ length: n }, (_, i) => ({ title: 'step ' + (i + 1), kind: 'code' })) } });
    f.done();
    await f.waitReview();
    const rc = f.openReview();
    const m = replayReal(file, rc, f.head());
    const dir = path.join(f.home, 'hive', 'agents', REVIEWER, 'outbox');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'm-real.json'), JSON.stringify({ to: 'boss', act: 'done', subject: m.subject, body: m.body }));
    f.hive.routeOnce();
    if (findings.length) {
      // 2491's accept judges a finding "real" with no missed flag or follow-up card; the live rule refuses that,
      // so the harness answers the reviewer (no Boss mail) and the review card stays open.
      await waitFor(() => f.inbox(REVIEWER).some((x) => /a real finding needs missed:true, or its follow-up card with an outOfScope reason/.test(x.body || '')), 'the refusal to the reviewer');
      assert.equal(f.tip(), f.base);
      assert.deepEqual(f.bossMail(), []);
      return;
    }
    await waitFor(() => f.card().status === 'done', 'the real accept to close the card');
    assert.notEqual(f.tip(), f.base, 'the branch merged');
    assert.equal(f.reviewCards().every((c) => c.status === 'done'), true);
    assert.deepEqual(f.bossMail(), []);
  });
}

// An unnumbered coverage label that names no step title is credited by list position.
test('T4166: typed accept with unnumbered labels that name no step is credited by position', async (t) => {
  const f = await floor(t, { card: { steps: [{ title: 'step 1', kind: 'code' }, { title: 'step 2', kind: 'code' }] } });
  f.done();
  await f.waitReview();
  f.report(f.accept({ coverage: [{ step: 'implement: wiring', evidence: 'feature.txt added' }, { step: 'tests: unit', evidence: 'ok.test.cjs ran' }] }));
  await waitFor(() => f.card().status === 'done', 'the position-credited accept to close the card');
  assert.notEqual(f.tip(), f.base);
  assert.deepEqual(f.bossMail(), []);
});

// lo39wz: a label that names another step's title sits in the wrong slot, so position must not credit it.
test('lo39wz: typed accept whose unnumbered labels name the wrong steps is refused to the reviewer and nothing merges', async (t) => {
  const f = await floor(t, { card: { steps: [{ title: 'Write failing tests', kind: 'code' }, { title: 'Wire the feature', kind: 'code' }] } });
  f.done();
  await f.waitReview();
  f.report(f.accept({ coverage: [{ step: 'Wire the feature: done', evidence: 'feature.txt added' }, { step: 'write failing tests', evidence: 'ok.test.cjs ran' }] }));
  await waitFor(() => f.inbox(REVIEWER).some((x) => /names step 2/.test(x.body || '')), 'the refusal naming the swapped step');
  assert.equal(f.tip(), f.base);
  assert.notEqual(f.card().status, 'done');
});

test('T4166: typed accept missing a step is refused to the reviewer and nothing merges', async (t) => {
  const f = await floor(t, { card: { steps: [{ title: 'step 1', kind: 'code' }, { title: 'step 2', kind: 'code' }] } });
  f.done();
  await f.waitReview();
  f.report(f.accept({ coverage: [{ step: '1 tests', evidence: 'ok.test.cjs ran' }] }));
  await waitFor(() => f.inbox(REVIEWER).some((x) => /coverage|step/i.test(x.body || '')), 'the refusal naming the missing step');
  assert.equal(f.tip(), f.base);
  assert.notEqual(f.card().status, 'done');
});
