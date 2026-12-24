'use strict';

// Card 615 (Lime 12-20): fix cards record where the bug came from. A commit-to-card index built from the typed merge
// links (card.merges) names the card, agent, model and step kind behind each candidate commit; the root cause step
// confirms one; only the harness writes the field. Camp never blocks or delays a fix card on its origin.

require('../test-support/fixture-identity.cjs');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const origin = () => loadTs('src/main/bugOrigin.ts');
const { HiveManager } = loadTs('src/main/hive.ts');
const { planStepDone } = loadTs('src/main/taskPatchFields.ts');

const FILE = 'test/b.test.cjs';
const TEST_NAME = 'b reads the shared counter';

// A fake git: ancestry is a table. Every method is synchronous, like the real reader (defaultOriginGit).
function fakeGit(over = {}) {
  const anc = over.ancestry ?? {};
  return {
    ancestors: (repo, sha) => anc[sha] ?? [sha],
    addedIn: () => over.added ?? null,
    touching: () => over.touching ?? [],
    isAncestor: (repo, sha) => (over.isAncestor ? over.isAncestor(sha) : true)
  };
}

const sha = (c) => c.repeat(40);

test('commit index gives a commit to the earliest overlapping merge link', () => {
  const { buildCommitIndex } = origin();
  // Card A merged at a; card B merged later at b, whose range contains A's commits 0 and a.
  const git = fakeGit({ ancestry: { [sha('a')]: [sha('0'), sha('a')], [sha('b')]: [sha('0'), sha('a'), sha('b')] } });
  const index = buildCommitIndex([
    { cardId: 'card-b', sha: sha('b'), repo: '/r', target: 'main' },
    { cardId: 'card-a', sha: sha('a'), repo: '/r', target: 'main' }
  ], git);
  assert.equal(index.cardOf(sha('a')), 'card-a');
  assert.equal(index.cardOf(sha('0')), 'card-a', 'the shared ancestor goes to the link with fewest ancestors');
  assert.equal(index.cardOf(sha('b')), 'card-b');
});

test('commit in no merge link has a candidate with a null card', () => {
  const { buildCommitIndex, originCandidates } = origin();
  const index = buildCommitIndex([], fakeGit());
  assert.equal(index.cardOf(sha('c')), null);
  const r = originCandidates({ repo: '/r', target: 'main', testFile: FILE, productFiles: [], git: fakeGit({ added: sha('c') }), index, cardInfo: () => null });
  assert.equal(r.candidates.length, 1);
  assert.deepEqual(r.candidates[0], { sha: sha('c'), card: null, agent: null, model: null, stepKind: null });
});

test('origin candidates put touching commits first, newest first, the test-adding commit last, capped', () => {
  const { buildCommitIndex, originCandidates, MAX_ORIGIN_CANDIDATES } = origin();
  const many = Array.from({ length: MAX_ORIGIN_CANDIDATES + 5 }, (_, i) => i.toString(16).padStart(40, 'e'));
  const index = buildCommitIndex([], fakeGit());
  const r = originCandidates({ repo: '/r', target: 'main', testFile: FILE, productFiles: ['src/x.ts'], git: fakeGit({ added: sha('9'), touching: many }), index, cardInfo: () => null });
  assert.equal(r.candidates[0].sha, many[0]);
  assert.equal(r.candidates[1].sha, many[1]);
  const small = originCandidates({ repo: '/r', target: 'main', testFile: FILE, productFiles: [], git: fakeGit({ added: sha('9'), touching: [sha('9'), sha('8')] }), index, cardInfo: () => null });
  assert.deepEqual(small.candidates.map((c) => c.sha), [sha('8'), sha('9')], 'the test-adding commit is listed once, after the others');
  assert.equal(r.candidates.length, MAX_ORIGIN_CANDIDATES);
});

// --- fix cards against a real git repo ---------------------------------------------------------------------------

function git(cwd, ...args) { return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim(); }

/** Card A adds a leaking static; card B adds a test that fails on it. Both merged to main, in that order. */
function repoFixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-bug-origin-615-'));
  t.after(() => rmTree(home));
  const repo = path.join(home, 'repo');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'test'), { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'README.md'), 'x\n'); git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'base');
  fs.writeFileSync(path.join(repo, 'src', 'counter.ts'), 'export let leak = 0;\n'); git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'counter');
  const a = git(repo, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(repo, FILE), '// exercises src/counter.ts\ntest("' + TEST_NAME + '")\n'); git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'b test');
  const b = git(repo, 'rev-parse', 'HEAD');
  return { home, repo, a, b };
}

const cardA = (f) => ({ id: 'task-a', title: 'A', status: 'done', assignee: 'bulbasaur', dependsOn: [], priority: 'high', merges: [{ sha: f.a, repo: f.repo, target: 'main' }] });
const cardB = (f) => ({ id: 'task-b', title: 'B', status: 'doing', assignee: 'squirtle', branch: 'w/b', dependsOn: [], priority: 'high', merges: [{ sha: f.b, repo: f.repo, target: 'main' }] });

function floor(t, f, tasks) {
  fs.mkdirSync(path.join(f.home, 'hive'), { recursive: true });
  const ledger = path.join(f.home, 'hive', 'tasks.json');
  fs.writeFileSync(ledger, JSON.stringify({ tasks }));
  const hive = new HiveManager(() => f.home);
  hive.send = () => ({ ok: true });
  // The seam: where the harness finds the repo and target a fix card's origin is searched in.
  hive.originSource = () => ({ repo: f.repo, target: 'main' });
  hive.appendLog({ kind: 'model-pick', agentId: 'bulbasaur', card: 'task-a', step: { number: 2, total: 3, title: 'implement', kind: 'code' }, chosen: 'claude/claude-opus-5-5' });
  const all = () => JSON.parse(fs.readFileSync(ledger, 'utf8')).tasks;
  return { hive, all, card: (id) => all().find((c) => c.id === id) };
}

test('fix card origin lists the card that introduced the leaking static first', (t) => {
  const f = repoFixture(t);
  const h = floor(t, f, [cardA(f), cardB(f)]);
  h.hive.suiteFlakeSeen('task-b', { file: FILE, test: TEST_NAME });
  const fix = h.all().find((c) => String(c.title).startsWith('Deflake '));
  assert.ok(fix, 'the deflake card is filed');
  const cands = fix.bugOrigin.candidates;
  assert.ok(cands.length >= 1);
  const leak = cands.find((c) => c.sha === f.a);
  assert.ok(leak, 'commits touching the named files are candidates');
  assert.deepEqual(leak, { sha: f.a, card: 'task-a', agent: 'bulbasaur', model: 'claude/claude-opus-5-5', stepKind: 'code' });
  assert.equal(cands[0].sha, f.a, 'the commit that touched the code under test comes before the one that added the test');
  assert.equal(cands[1].sha, f.b);
  assert.ok(!cands.some((c) => c.sha !== f.a && c.sha !== f.b), 'the test names src/counter.ts, so unrelated commits are not candidates');
});

test('known-red fix card attaches origin candidates from the declined card repo', (t) => {
  const f = repoFixture(t);
  const h = floor(t, f, [cardA(f), cardB(f)]);
  h.hive.originSource = undefined; // only the decline's own repo and target are known
  const failing = [FILE + ': ' + TEST_NAME];
  h.hive.returnDeclinedToPool({ branch: 'w/b', reason: 'regressions', cardId: 'task-b', head: f.b, failing, redOnTarget: failing, repo: f.repo, target: 'main', cause: 'camp-suite' }, 'squirtle');
  const fix = h.all().find((c) => c.id !== 'task-a' && c.id !== 'task-b');
  assert.ok(fix);
  assert.equal(fix.bugOrigin.declinedCard, 'task-b');
  assert.ok(fix.bugOrigin.candidates.some((c) => c.sha === f.a && c.card === 'task-a'));
});

test('a first-time merge card\'s flake origin comes from the gate repo', (t) => {
  const f = repoFixture(t);
  const other = repoFixture(t);
  // task-new has no merge link yet, and the newest link on the ledger is another repo's.
  const h = floor(t, f, [cardA(f), cardB(other), { id: 'task-new', title: 'first merge', status: 'doing' }]);
  delete h.hive.originSource; // the real one, not the floor's seam
  h.hive.suiteFlakeSeen('task-new', { file: FILE, test: TEST_NAME }, { repo: f.repo, target: 'main' });
  const fix = h.all().find((c) => String(c.title).startsWith('Deflake '));
  assert.equal(fix.bugOrigin.repo, f.repo);
});

test('a flake with no gate repo records an unknown origin, never another card\'s repo', (t) => {
  const f = repoFixture(t);
  // Absent altogether, and each half alone: half a gate answer is not one.
  for (const where of [undefined, { repo: f.repo }, { target: 'main' }]) {
    const h = floor(t, f, [cardB(f), { id: 'task-new', title: 'first merge', status: 'doing' }]);
    delete h.hive.originSource;
    h.hive.suiteFlakeSeen('task-new', { file: FILE, test: TEST_NAME }, where);
    const fix = h.all().find((c) => String(c.title).startsWith('Deflake '));
    assert.deepEqual(fix.bugOrigin.candidates, []);
    assert.equal(fix.bugOrigin.repo, undefined);
    assert.match(fix.bugOrigin.unknown, /no origin source/);
  }
});

test('origin lookup failure files the fix card with unknown and a reason', (t) => {
  const f = repoFixture(t);
  const h = floor(t, f, [cardA(f), cardB(f)]);
  h.hive.originSource = () => { throw new Error('no repo here'); };
  h.hive.suiteFlakeSeen('task-b', { file: FILE, test: TEST_NAME });
  const fix = h.all().find((c) => String(c.title).startsWith('Deflake '));
  assert.ok(fix, 'the card is still filed');
  assert.equal(fix.status, 'todo');
  assert.deepEqual(fix.bugOrigin.candidates, []);
  assert.equal(typeof fix.bugOrigin.unknown, 'string');
  assert.ok(fix.bugOrigin.unknown.length > 0);
  assert.equal(fix.bugOrigin.confirmed, undefined);
});

// --- the root cause step -----------------------------------------------------------------------------------------

const TABLE = (originPath) => ['| State | Path | Test |', '|---|---|---|',
  '| b fails: it reads a shared counter | cause class: product design; fix: remove the module static | `b reads the shared counter` |',
  ...(originPath === null ? [] : ['| origin | ' + originPath + ' | `b reads the shared counter` |'])].join('\n').replace(/`/g, '\u0060');

function rootCard(over = {}) {
  return { id: 'fix-1', title: 'Deflake x', status: 'doing', assignee: 'grookey', dependsOn: [], priority: 'high',
    steps: [{ title: 'root cause', kind: 'design' }, { title: 'fix', kind: 'code' }],
    bugOrigin: { candidates: [], repo: '/r', target: 'main' }, ...over };
}
const sd = (card, originPath, g) => planStepDone(card, { stepDone: { step: 1, summary: 'root cause found' }, brief: TABLE(originPath) }, 'grookey', '2026-12-21T00:00:00.000Z', false, g);

test('root cause stepDone copies the origin row to bugOrigin confirmed', () => {
  const r = sd(rootCard(), sha('a'), fakeGit());
  assert.equal(typeof r, 'object', String(r));
  assert.equal(r.bugOrigin.confirmed, sha('a'));
  assert.equal(r.bugOrigin.unknown, undefined);
});

test('root cause stepDone accepts a pre-existing unknown origin row', () => {
  const r = sd(rootCard(), 'pre-existing/unknown: predates the merge index', fakeGit({ isAncestor: () => { throw new Error('git must not be asked'); } }));
  assert.equal(typeof r, 'object', String(r));
  assert.equal(r.bugOrigin.unknown, 'predates the merge index');
  assert.equal(r.bugOrigin.confirmed, undefined);
});

test('root cause stepDone does not refuse when the ancestor check errors', () => {
  const r = sd(rootCard(), sha('a'), fakeGit({ isAncestor: () => { throw new Error('git: spawn failed'); } }));
  assert.equal(typeof r, 'object', String(r));
  assert.equal(r.bugOrigin.unknown, 'ancestor check unavailable');
  assert.equal(r.bugOrigin.confirmed, undefined);
});

test('re-sent root cause stepDone with an unknown origin clears the earlier confirmed', () => {
  const card = rootCard({ bugOrigin: { candidates: [], repo: '/r', target: 'main', confirmed: sha('a') } });
  const unknownRow = sd(card, 'pre-existing/unknown: not from this repo', fakeGit());
  assert.equal(unknownRow.bugOrigin.confirmed, undefined);
  assert.equal(unknownRow.bugOrigin.unknown, 'not from this repo');
  const gitError = sd(card, sha('b'), fakeGit({ isAncestor: () => { throw new Error('boom'); } }));
  assert.equal(gitError.bugOrigin.confirmed, undefined, 'a git error never leaves the old sha standing');
  assert.equal(gitError.bugOrigin.unknown, 'ancestor check unavailable');
});

test('re-sent root cause stepDone going from unknown to a sha clears unknown', () => {
  const card = rootCard({ bugOrigin: { candidates: [], repo: '/r', target: 'main', unknown: 'predates the merge index' } });
  const r = sd(card, sha('c'), fakeGit());
  assert.equal(r.bugOrigin.confirmed, sha('c'));
  assert.equal(r.bugOrigin.unknown, undefined, 'a confirmed origin carries no unknown reason');
});

test('root cause stepDone refuses an origin commit that is not on the target', () => {
  const card = rootCard({ bugOrigin: { candidates: [], repo: '/r', target: 'main', confirmed: sha('a') } });
  const r = sd(card, sha('d'), fakeGit({ isAncestor: () => false }));
  assert.equal(typeof r, 'string');
  assert.match(r, /not on (the )?(main|target)/i);
  assert.equal(card.bugOrigin.confirmed, sha('a'), 'the card is left as it was');
});

test('root cause stepDone refuses a table with no origin row', () => {
  const r = sd(rootCard(), null, fakeGit());
  assert.equal(typeof r, 'string');
  assert.match(r, /origin row/i);
});

test('root cause stepDone accepts a legacy card with no origin row', () => {
  const legacy = rootCard(); delete legacy.bugOrigin;
  const r = sd(legacy, null, fakeGit());
  assert.equal(typeof r, 'object', String(r));
  assert.equal(r.bugOrigin, undefined, 'a card filed before the change gains no bugOrigin');
});

test('root cause prompts name no agent or model', () => {
  const { rootCauseBrief } = loadTs('src/main/flakeCard.ts');
  const { designReviewPrompt } = loadTs('src/main/designReview.ts');
  const { parseDesignTable } = loadTs('src/shared/designTable.ts');
  const brief = rootCauseBrief('intro', ['t1']);
  assert.match(brief, /origin/i, 'the brief asks for an origin row');
  const p = designReviewPrompt('c1', TABLE(sha('a')), parseDesignTable(TABLE(sha('a'))).rows, { rootCause: true });
  assert.match(p, /origin/i, 'the review checks the origin row');
  for (const text of [brief, p]) assert.doesNotMatch(text, /\b(agent|model|bulbasaur|squirtle|grookey|opus|sonnet|haiku|gpt)\b/i);
});

test('task patch refuses bugOrigin from worker and boss', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-bug-origin-patch-615-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'worker-1', name: 'Creed', provider: 'claude', cwd: home });
  hive.writeTasks([
    { id: 'legacy', title: 'Legacy fix', assignee: 'worker-1', status: 'doing', dependsOn: [], priority: 'high' },
    { id: 'fixed', title: 'Fix', assignee: 'worker-1', status: 'doing', dependsOn: [], priority: 'high', bugOrigin: { candidates: [], unknown: 'x' } }
  ]);
  const card = (id) => hive.tasks().tasks.find((c) => c.id === id);
  const root = path.join(home, 'hive');
  const send = (agent, msg) => { fs.writeFileSync(path.join(root, 'agents', agent, 'outbox', Math.random().toString(36).slice(2) + '.json'), JSON.stringify(msg), 'utf8'); return hive.routeOnce(); };
  send('worker-1', { to: 'harness', act: 'task-patch', body: { id: 'legacy', bugOrigin: { candidates: [], unknown: 'forced' } } });
  send('worker-1', { to: 'harness', act: 'task-patch', body: { id: 'fixed', bugOrigin: { candidates: [], confirmed: sha('f') } } });
  send('god-1', { to: 'harness', act: 'task-patch', body: { id: 'fixed', bugOrigin: { candidates: [], confirmed: sha('f') } } });
  assert.equal(card('legacy').bugOrigin, undefined, 'a worker cannot add bugOrigin to a legacy card');
  assert.equal(card('fixed').bugOrigin.confirmed, undefined, 'neither worker nor boss can set confirmed');
});
