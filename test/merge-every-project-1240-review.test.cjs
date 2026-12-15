'use strict';

// Card 1240: every projects.json project with a repo merges through the harness, not only WWR, HoverboardHostile and
// PokeCamp. A ChillSeekersDemake card's review used to open "@ no code" and an accept closed it "nothing to merge"
// while its branch sat unmerged. These tests drive the HiveManager floor: done -> review card -> reviewer report ->
// accept -> merge / hold / replay. Message text is matched loosely (key words, branch names, paths).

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
    const file = path.join(root(), 'log.jsonl');
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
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
    await f.until(() => !!f.openReview(), 'the review card', 10000);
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

const nothingToMerge = (f) => assert.ok(!f.closedNothing(), 'the card was closed "nothing to merge" while its branch is unmerged: ' + JSON.stringify((f.card() || {}).result));

// ---- control: the legacy WWR card runs the same flow today -------------------------------------------------------

test('T4-control legacy WWR card, typed branch: review -> accept -> ff-merged into master and closed', async (t) => {
  const f = await floor(t, { legacy: true, typed: true });
  const head = f.head();
  await f.drive();
  await f.until(() => f.isDone(), 'the card to close', 30000);
  assert.equal(f.tip('master'), head);
});

// ---- T4: derived kind merges --------------------------------------------------------------------------------------

test('T4 ChillSeekersDemake card: main + w1/task-a one commit ahead is ff-merged and the card closes', async (t) => {
  const f = await floor(t, { typed: true });
  const head = f.head();
  const before = f.tip();
  assert.notEqual(head, before);
  await f.drive();
  await f.until(() => f.isDone(), 'the demake card to close', 30000);
  assert.equal(f.tip(), head, 'main fast-forwarded to the reviewed head');
  assert.doesNotMatch(String(f.card().result), /nothing to merge/i);
});

test('T4c done prose "branch all" is not a branch claim: the real branch still ff-merges (card 856)', async (t) => {
  const f = await floor(t, { doneBranches: ['all', A] });
  const head = f.head();
  await f.drive();
  await f.until(() => f.isDone(), 'the demake card to close', 30000);
  assert.equal(f.tip(), head);
  assert.equal((await f.unmergedMails()).length, 0);
});

test('T4b ChillSeekersDemake branch that conflicts with main: nothing merged, a rebase request, card open', async (t) => {
  const f = await floor(t, { typed: true });
  commit(f.repo, 'src/w1-task-a-0.txt', 'main wrote the same file\n');
  const before = f.tip();
  await f.drive();
  await f.settled(15000);
  assert.equal(f.tip(), before, 'main is untouched');
  assert.ok(!f.isDone(), 'the card is not closed');
  assert.match(await f.rebaseSignal(), /rebase|rebuild on top/i, 'the worker is asked to rebase');
});

test('T4b-control legacy WWR branch that conflicts with master: nothing merged, a rebase request, card open', async (t) => {
  const f = await floor(t, { legacy: true, typed: true });
  commit(f.repo, 'src/w1-task-a-0.txt', 'master wrote the same file\n');
  const before = f.tip('master');
  await f.drive();
  await f.settled(15000);
  assert.equal(f.tip('master'), before);
  assert.ok(!f.isDone());
  assert.match(await f.rebaseSignal(), /rebase|rebuild on top/i);
});

test('T4d projects.json repo missing on disk: held, naming the project and projects.json, nothing closed', async (t) => {
  const missing = path.join(os.tmpdir(), 'md-1240-gone-' + Math.random().toString(36).slice(2), 'Demake');
  const f = await floor(t, { entries: (repo) => [{ name: 'WWR', repo: null }, { name: 'PokeCamp', repo: null }, { name: DEMAKE, repo: missing, base: 'main' }] });
  await f.drive();
  nothingToMerge(f);
  assert.ok(!f.isDone(), 'the card stays open');
  const text = f.bossText();
  assert.match(text, new RegExp(DEMAKE));
  assert.match(text, /projects\.json/);
});

test('T4e projects.json entry with no base: held, the mail says to add a base', async (t) => {
  const f = await floor(t, { typed: true, entryBase: null });
  await f.drive();
  nothingToMerge(f);
  assert.ok(!f.isDone(), 'the card stays open');
  assert.equal(f.tip(), f.tip('main'));
  assert.ok(!f.onBase(f.head()), 'nothing merged');
  assert.match(f.bossText(), /\badd\b[^\n]*"?base"?|base[^\n]*\badd\b/i);
});

// ---- T2b / T5: the accept replays a done whose card has no typed branch -------------------------------------------

test('T2b projects.json edited between review open and accept: the accept uses the new entry and merges', async (t) => {
  const missing = path.join(os.tmpdir(), 'md-1240-gone-' + Math.random().toString(36).slice(2), 'Demake');
  const f = await floor(t, { entries: () => [{ name: 'WWR', repo: null }, { name: 'PokeCamp', repo: null }, { name: DEMAKE, repo: missing, base: 'main' }] });
  const head = f.head();
  await f.driveToReview();
  f.writeProjects(f.entriesFor(f.repo));
  f.report(f.accept());
  await f.settled();
  await f.until(() => f.isDone() || f.onBase(head), 'the merge', 30000);
  assert.ok(f.onBase(head), 'the branch merged into main through the edited entry');
  nothingToMerge(f);
});

test('T5 demake card, done names an unmerged branch, no typed branch: merged or held, never closed "nothing to merge"', async (t) => {
  const f = await floor(t);
  const head = f.head();
  await f.drive();
  await f.settled(15000);
  nothingToMerge(f);
  const held = (await f.unmergedMails()).length > 0;
  assert.ok(f.onBase(head) || held, 'the branch is on main or the Boss was told it is held');
});

// ---- T6: the backstop holds ----------------------------------------------------------------------------------------

test('T6 project registered but missing from a pinned repo map, done names a branch: held, mail names branch and reason', async (t) => {
  const f = await floor(t, { pin: true });
  await f.drive();
  nothingToMerge(f);
  assert.ok(!f.isDone());
  assert.equal((await f.unmergedMails()).length, 1, 'one unmerged mail');
  assert.equal((await f.heldRows()).length >= 1, true, 'a review-held-unmerged log row');
  assert.match(f.bossText(), new RegExp(A));
  assert.ok(!f.onBase(f.head()));
});

test('T6a branch the done names is not in the repo: held, reason "not found", branch named', async (t) => {
  const f = await floor(t, { doneBranches: ['w1/ghost'] });
  await f.drive();
  nothingToMerge(f);
  assert.ok(!f.isDone());
  assert.match(f.bossText(), /w1\/ghost/);
  assert.match(f.bossText(), /not found/i);
  assert.equal((await f.unmergedMails()).length, 1);
});

test('T6b projects.json repo missing on disk, no typed branch: held, repo problem named', async (t) => {
  const missing = path.join(os.tmpdir(), 'md-1240-gone-' + Math.random().toString(36).slice(2), 'Demake');
  const f = await floor(t, { entries: () => [{ name: 'WWR', repo: null }, { name: 'PokeCamp', repo: null }, { name: DEMAKE, repo: missing, base: 'main' }] });
  await f.drive();
  nothingToMerge(f);
  assert.ok(!f.isDone());
  assert.equal((await f.unmergedMails()).length, 1);
  assert.match(f.bossText(), new RegExp(A));
  assert.match(f.bossText(), /missing|does not exist|not exist|not on disk/i);
});

for (const [label, bad] of [['relative repo path', { repo: '../demake' }], ['~ repo path', { repo: '~/demake' }], ['no repo key', {}]]) {
  test('T6k ' + label + ' in projects.json: held, the entry named, never nothing to merge (card 862)', async (t) => {
    const f = await floor(t, { entries: () => [{ name: 'WWR', repo: null }, { name: 'PokeCamp', repo: null }, { name: DEMAKE, base: 'main', ...bad }] });
    await f.drive();
    nothingToMerge(f);
    assert.ok(!f.isDone());
    assert.equal((await f.unmergedMails()).length, 1);
    assert.match(f.bossText(), new RegExp(A));
    assert.match(f.bossText(), /absolute|"repo"/i);
  });
}

test('T6c project with no base: held, the mail says to add a base', async (t) => {
  const f = await floor(t, { entryBase: null });
  await f.drive();
  nothingToMerge(f);
  assert.ok(!f.isDone());
  assert.equal((await f.unmergedMails()).length, 1);
  assert.match(f.bossText(), /base/i);
  assert.match(f.bossText(), new RegExp(A));
});

test('T6j the ancestor check fails with git exit 128 (base ref invalid): held, git stderr quoted', async (t) => {
  const f = await floor(t, { entryBase: 'nosuchbase' });
  await f.drive();
  nothingToMerge(f);
  assert.ok(!f.isDone());
  assert.equal((await f.unmergedMails()).length, 1);
  assert.match(f.bossText(), /nosuchbase|not a valid|fatal/i);
});

test('T6d Boss reassigns the held card (todo): triage cleared, card not closed', async (t) => {
  const f = await floor(t, { pin: true });
  await f.drive();
  assert.ok(f.card().bossTriage, 'the hold sets bossTriage');
  f.bossPatch({ status: 'todo', assignee: 'w1' });
  await f.until(() => !f.card().bossTriage, 'the triage to clear');
  assert.ok(!f.isDone());
  assert.equal((await f.unmergedMails()).length, 1, 'no further mail');
});

test('T6i Boss sets done directly on a held card: done, triage cleared, no further unmerged mail', async (t) => {
  const f = await floor(t, { pin: true });
  await f.drive();
  assert.ok(f.card().bossTriage, 'the hold sets bossTriage');
  f.bossPatch({ status: 'done', result: 'Boss closed it by hand' });
  await f.until(() => f.isDone(), 'the Boss close');
  assert.ok(!f.card().bossTriage);
  assert.equal((await f.unmergedMails()).length, 1);
});

test('T6e after the project gets its base, a new done opens a new review, the accept merges, no second mail', async (t) => {
  const f = await floor(t, { entryBase: null });
  await f.drive();
  assert.ok(!f.isDone());
  assert.equal((await f.unmergedMails()).length, 1);
  const firstRc = f.reviewCards()[0].id;
  const head = f.head();
  f.writeProjects(f.entriesFor(f.repo, { base: 'main' }));
  f.done();
  await f.until(() => !!f.openReview() && f.openReview().id !== firstRc, 'a new review card');
  f.report(f.accept());
  await f.settled();
  await f.until(() => f.isDone() || f.onBase(head), 'the merge', 30000);
  assert.ok(f.onBase(head), 'the branch merged');
  assert.equal((await f.unmergedMails()).length, 1, 'still the one mail');
});

test('T6f same accept twice: one mail; head moved: a second mail; merged elsewhere: closes, no mail', async (t) => {
  const f = await floor(t, { pin: true });
  await f.drive();
  assert.equal((await f.unmergedMails()).length, 1);
  f.reaccept();
  await f.settled(3000);
  assert.equal((await f.unmergedMails()).length, 1, 'same state, one mail');
  commit(f.wts[A], 'more.txt', 'more\n');
  f.reaccept();
  await f.settled(3000);
  assert.equal((await f.unmergedMails()).length, 2, 'a changed head mails again');
  git('-C', f.repo, 'merge', '--ff-only', A);
  f.reaccept();
  await f.until(() => f.closedNothing(), 'the close once the branch is on main', 15000);
  assert.equal((await f.unmergedMails()).length, 2, 'no mail for the close');
});

test('T6g reviewer send-back on a card with an unmerged claimed branch: rework path, no unmerged mail', async (t) => {
  const f = await floor(t, { pin: true });
  await f.driveToReview();
  f.report(f.sendBack());
  await f.until(() => (f.card().reviewHistory || []).length === 1, 'the send-back recorded');
  await sleep(500);
  assert.equal((await f.unmergedMails()).length, 0);
  assert.ok(!f.isDone());
});

test('T6h accept on a card that is already done is a no-op: no mail, stays done', async (t) => {
  const f = await floor(t, { pin: true });
  await f.drive();
  f.bossPatch({ status: 'done', result: 'closed by hand' });
  await f.until(() => f.isDone(), 'the Boss close');
  const before = (await f.unmergedMails()).length;
  const fields = () => JSON.stringify({ coverage: f.card().coverage, tokens: f.card().tokens, reviewPassed: f.card().reviewPassed });
  const was = fields();
  f.reaccept();
  await sleep(500);
  assert.equal((await f.unmergedMails()).length, before);
  assert.ok(f.isDone());
  assert.equal(fields(), was, 'an accept on a closed card writes no coverage, tokens or reviewPassed');
});

test('T6k restart: the hold persists in tasks.json and the same accept after a restart mails nothing new', async (t) => {
  const f = await floor(t, { pin: true });
  await f.drive();
  assert.equal(f.unmergedKeys().length, 1, 'the hold is recorded on the card');
  const key = f.unmergedKeys()[0];
  await f.restart();
  assert.deepEqual(f.unmergedKeys(), [key]);
  f.reaccept();
  await f.settled(3000);
  assert.equal((await f.unmergedMails()).length, 1, 'no duplicate mail after the restart');
  assert.ok(!f.isDone());
});

// ---- T7: closes that stay as today --------------------------------------------------------------------------------

test('T7a null-repo project (Studio), done names a branch: closes "nothing to merge" as today', async (t) => {
  const f = await floor(t, { project: 'Studio', entries: () => [{ name: 'Studio', repo: null }, { name: 'PokeCamp', repo: null }] });
  await f.drive();
  await f.until(() => f.closedNothing(), 'the nothing-to-merge close');
  assert.equal((await f.unmergedMails()).length, 0);
});

test('T7b demake card whose done names no branch: closes "nothing to merge"', async (t) => {
  const f = await floor(t, { doneBranches: [] });
  await f.drive();
  await f.until(() => f.closedNothing(), 'the nothing-to-merge close');
  assert.equal((await f.unmergedMails()).length, 0);
});

test('T7c demake branch already an ancestor of base: closes "nothing to merge", no mail', async (t) => {
  const f = await floor(t, { branches: [{ name: A, commits: 0 }] });
  await f.drive();
  await f.until(() => f.closedNothing(), 'the nothing-to-merge close');
  assert.equal((await f.unmergedMails()).length, 0);
});

test('T7d non-code card (research) with a registered project and a branch claim: closes "nothing to merge"', async (t) => {
  const f = await floor(t, { kind: 'research' });
  await f.drive();
  await f.until(() => f.closedNothing(), 'the nothing-to-merge close');
  assert.equal((await f.unmergedMails()).length, 0);
});

test('T7e claude-config fenced PokeCamp card with a branch claim: closes "nothing to merge", never the backstop', async (t) => {
  const f = await floor(t, { project: 'PokeCamp', base: 'main', fence: ['~/.claude/rules/x.md'] });
  await f.drive();
  await f.until(() => f.closedNothing(), 'the nothing-to-merge close');
  assert.equal((await f.unmergedMails()).length, 0);
});

describe(`T7f done names A (ancestor) and B (not merged) -> held, body names B "not merged", A not listed; T7g same with B named first -> same hold, same dedupe key; T7h A ancestor, B not found in repo -> held naming B "not found"; T7i A and B both ancestors -> closes "nothing to merge", no mail`, () => {
  test('T7f done names A (ancestor) then B (not merged): held, B named "not merged", A not listed', async (t) => {
    const f = await floor(t, { branches: [{ name: A, commits: 0 }, { name: B, commits: 1 }] });
    await f.drive();
    assert.ok(!f.isDone());
    assert.equal((await f.unmergedMails()).length, 1);
    const text = f.bossText();
    assert.match(text, /w1\/task-b/);
    assert.match(text, /not merged/i);
    assert.doesNotMatch(text, /w1\/task-a/);
  });

  test('T7g done names B then A: same hold; reordering the claims gives the same dedupe key (one mail)', async (t) => {
    const mk = (order) => floor(t, { branches: [{ name: A, commits: 0 }, { name: B, commits: 1 }], doneBranches: order });
    const f1 = await mk([B, A]);
    await f1.drive();
    const f2 = await mk([A, B]);
    await f2.drive();
    for (const f of [f1, f2]) {
      assert.ok(!f.isDone());
      assert.equal((await f.unmergedMails()).length, 1);
      assert.match(f.bossText(), /w1\/task-b/);
      assert.doesNotMatch(f.bossText(), /w1\/task-a/);
    }
    const norm = (f) => f.unmergedKeys().map((k) => k.split(f.reviewCards()[0].id).join('RC'));
    assert.deepEqual(norm(f1), norm(f2), 'the key does not depend on the order the done names the branches');
  });

  test('T7h done names A (ancestor) and a branch not in the repo: held naming it "not found"', async (t) => {
    const f = await floor(t, { branches: [{ name: A, commits: 0 }], doneBranches: [A, 'w1/ghost'] });
    await f.drive();
    assert.ok(!f.isDone());
    assert.match(f.bossText(), /w1\/ghost/);
    assert.match(f.bossText(), /not found/i);
    assert.doesNotMatch(f.bossText(), /w1\/task-a/);
  });

  test('T7i done names A and B, both ancestors of base: closes "nothing to merge", no mail', async (t) => {
    const f = await floor(t, { branches: [{ name: A, commits: 0 }, { name: B, commits: 0 }] });
    await f.drive();
    await f.until(() => f.closedNothing(), 'the nothing-to-merge close');
    assert.equal((await f.unmergedMails()).length, 0);
  });
});

// ---- T8: replay against live config -------------------------------------------------------------------------------

/** Typed demake card, accepted with the replay held: reviewPassed is on the card, nothing merged yet. */
async function accepted(t, opts = {}) {
  const f = await floor(t, { typed: true, ...opts });
  f.reviewed = f.head();
  f.before = f.tip();
  await f.driveToReview();
  f.holdReplay();
  f.report(f.accept());
  await f.until(() => !!(f.card() || {}).reviewPassed, 'reviewPassed on the card after the accept (the review must open on the demake branch head)', 4000);
  assert.equal(f.card().reviewPassed.head, f.reviewed);
  assert.equal(f.card().reviewPassed.target, f.base);
  return f;
}

const heldText = (f) => f.bossText() + '\n' + f.workerText();

test('T8-control legacy WWR card: accept with the replay held, then the replay merges master and closes', async (t) => {
  const f = await accepted(t, { legacy: true });
  assert.equal(f.tip('master'), f.before, 'held: nothing merged yet');
  f.release();
  await f.until(() => f.isDone(), 'the replay to close the card', 30000);
  assert.equal(f.tip('master'), f.reviewed);
});

test('T8a base edited between accept and replay: held "changed since review", target unchanged', async (t) => {
  const f = await accepted(t);
  git('-C', f.repo, 'branch', 'develop', 'main');
  f.writeProjects(f.entriesFor(f.repo, { base: 'develop' }));
  f.release();
  await f.settled();
  assert.ok(!f.isDone());
  assert.equal(f.tip('main'), f.before);
  assert.equal(f.tip('develop'), f.before);
  assert.match(heldText(f), /changed since review/i);
});

test('T8d repo path now a symlink to the same repo: the replay merges and closes, not held "changed since review"', async (t) => {
  const f = await accepted(t);
  const link = path.join(f.tmp, 'repo-link');
  fs.symlinkSync(f.repo, link);
  f.writeProjects(f.entriesFor(link));
  f.release();
  await f.until(() => f.isDone(), 'the replay to close the card', 30000);
  assert.equal(f.tip('main'), f.reviewed);
});

test('T8b repo path edited between accept and replay: held, nothing merged', async (t) => {
  const f = await accepted(t);
  const other = path.join(f.tmp, 'other-repo');
  git('clone', '-q', f.repo, other);
  f.writeProjects(f.entriesFor(other));
  f.release();
  await f.settled();
  assert.ok(!f.isDone());
  assert.equal(f.tip('main'), f.before);
  assert.equal(git('-C', other, 'rev-parse', 'origin/main'), f.before);
  assert.equal(git('-C', other, 'rev-parse', 'main'), f.before);
  assert.match(heldText(f), /changed since review/i);
});

test('T8c project set to a null repo between accept and replay: held, nothing merged', async (t) => {
  const f = await accepted(t);
  f.writeProjects(f.entriesFor(null));
  f.release();
  await f.settled();
  assert.ok(!f.isDone());
  assert.equal(f.tip('main'), f.before);
  assert.match(heldText(f), /changed since review/i);
});

test('T8d projects.json entry removed between accept and replay: held, nothing merged', async (t) => {
  const f = await accepted(t);
  f.writeProjects(f.entriesFor(f.repo).filter((e) => e.name !== DEMAKE));
  f.release();
  await f.settled();
  assert.ok(!f.isDone());
  assert.equal(f.tip('main'), f.before);
  assert.match(heldText(f), /changed since review/i);
});

test('T8e unchanged config at replay: merges the reviewed head and closes', async (t) => {
  const f = await accepted(t);
  f.release();
  await f.until(() => f.isDone(), 'the replay to close the card', 30000);
  assert.equal(f.tip('main'), f.reviewed);
});

test('T8f branch moved after the accept: the unreviewed commit never reaches main', async (t) => {
  const f = await accepted(t);
  commit(f.wts[A], 'unreviewed.txt', 'not reviewed\n');
  const moved = f.head();
  assert.notEqual(moved, f.reviewed);
  f.release();
  await f.settled(15000);
  assert.ok(!f.onBase(moved), 'the unreviewed head is not on main');
  const main = f.tip('main');
  const mergedReviewed = main === f.reviewed;
  const reReviewed = !f.isDone() && !!f.openReview() && f.openReview().reviewOf.head === moved;
  assert.ok(mergedReviewed || reReviewed || (!f.isDone() && /moved since review/i.test(heldText(f))), 'main == reviewed head, a new review card for the moved head, or held "branch moved since review"');
});

test('T8g branch deleted after the accept: held "branch gone since review", main unchanged', async (t) => {
  const f = await accepted(t);
  git('-C', f.repo, 'worktree', 'remove', '--force', f.wts[A]);
  git('-C', f.repo, 'branch', '-D', A);
  f.release();
  await f.settled();
  assert.ok(!f.isDone());
  assert.equal(f.tip('main'), f.before);
  assert.match(heldText(f), /gone since review/i);
});

// ---- T9: restart replay ------------------------------------------------------------------------------------------

test('T9-control legacy WWR pending reviewPassed already on master: a restarted hive closes, no new commit', async (t) => {
  const f = await accepted(t, { legacy: true });
  git('-C', f.repo, 'merge', '--ff-only', A);
  const tip = f.tip('master');
  const h = await f.restart();
  await h.resumeReviewWaits();
  await f.until(() => f.isDone(), 'the restarted replay to close the card', 30000);
  assert.equal(f.tip('master'), tip);
});

test('T9a pending reviewPassed already on main: a restarted hive closes once, no new commit, no hold', async (t) => {
  const f = await accepted(t);
  git('-C', f.repo, 'merge', '--ff-only', A);
  const tip = f.tip('main');
  assert.equal(tip, f.reviewed);
  const h = await f.restart();
  await h.resumeReviewWaits();
  await f.until(() => f.isDone(), 'the restarted replay to close the card', 30000);
  assert.equal(f.tip('main'), tip, 'no new commit on main');
  assert.equal((await f.unmergedMails()).length, 0);
  assert.doesNotMatch(heldText(f), /changed since|moved since|gone since/i);
});

test('T9b replaying twice closes once: the Boss gets one done mail', async (t) => {
  const f = await accepted(t);
  git('-C', f.repo, 'merge', '--ff-only', A);
  const h = await f.restart();
  await h.resumeReviewWaits();
  await f.until(() => f.isDone(), 'the close', 30000);
  await f.settled(2000);
  // The held-done close files no Boss mail today (the legacy WWR path neither), so "closes once" is the one close row.
  const first = f.bossMails().length;
  const closes = async () => (await f.logs()).filter((r) => r.kind === 'review-held-done-closed' && r.id === ID).length;
  assert.equal(await closes(), 1, 'the card closed once');
  h.replayReviewedDone(ID);
  await h.resumeReviewWaits();
  await f.settled(2000);
  assert.equal(f.bossMails().length, first, 'no second done mail');
  assert.equal(await closes(), 1, 'no second close');
  assert.equal(f.tip('main'), f.reviewed);
});

test('T7f legacy Camp code card (also in projects.json) whose done names a branch merged then deleted: closes "nothing to merge", never held', async (t) => {
  const f = await floor(t, { project: 'PokeCamp', base: 'lime/local', doneBranches: ['w1/merged-then-deleted'] });
  await f.drive();
  await f.until(() => f.closedNothing(), 'the nothing-to-merge close');
  assert.equal((await f.unmergedMails()).length, 0);
});

test('T7j legacy WWR card whose done names merged branch A and unmerged branch B: B replays into master and the card closes, never held', async (t) => {
  const f = await floor(t, { legacy: true, branches: [{ name: A, commits: 0 }, { name: B, commits: 1 }] });
  const head = f.head(B);
  await f.drive();
  await f.until(() => f.isDone(), 'the card to close', 30000);
  assert.equal(f.tip('master'), head);
  assert.equal((await f.unmergedMails()).length, 0);
});
