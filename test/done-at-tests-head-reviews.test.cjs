'use strict';

// Card camp-done-at-tests-head-stalls-silently: the fix sits in the tests commit, so the worker's done names the testsReady
// head. Once the checkpoint has resolved, that done is finished work and goes to review; a skip that leaves the card with
// no reviewer and no assignee mails the Boss once; a card already stuck this way is picked up at start.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { stageCampSuite } = require('../test-support/camp-merge-suite.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');

Object.assign(process.env, { GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' });

const CARD = 'tests-head-done';
const WORKER = 'bulbasaur';
const BRANCH = 'bulbasaur/tests-head-done';

function git(cwd, ...args) {
  return execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-C', cwd, ...args], { encoding: 'utf8' }).trim();
}
function put(dir, rel, text) {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
}
function readAll(dir) {
  if (!fs.existsSync(dir)) return '';
  return fs.readdirSync(dir, { recursive: true }).map((f) => {
    const p = path.join(dir, String(f));
    return fs.statSync(p).isFile() ? fs.readFileSync(p, 'utf8') : '';
  }).join('\n');
}

// Resolved well before any done the test writes, so file-time coarseness cannot reorder them.
const RESOLVED_AT = '2026-12-11T15:21:00.000Z';

async function floor(t, { card = {}, reviewer = true, resolved = true, fix = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'md-done-tests-head-'));
  t.after(() => rmTree(root));
  const home = path.join(root, 'home');
  const repo = path.join(root, 'repo');
  const wt = path.join(root, 'bulbasaur-wt');
  fs.mkdirSync(home, { recursive: true });
  git(root, 'init', '-q', '-b', 'lime/local', repo);
  stageCampSuite(repo);
  put(repo, 'a.txt', 'a\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'base');
  git(repo, 'worktree', 'add', '-q', '-b', BRANCH, wt, 'lime/local');
  put(wt, 'test/b.test.cjs', '// covers the fix\n');
  if (fix) put(wt, 'b.js', 'module.exports = 1;\n');
  git(wt, 'add', '.');
  git(wt, 'commit', '-qm', 'tests and fix');
  const head = git(wt, 'rev-parse', 'HEAD');
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  if (reviewer) await hive.ensureAgent({ id: 'reviewer', name: 'Reviewer', provider: 'claude', cwd: home, role: 'Code Reviewer' });
  await hive.ensureAgent({ id: WORKER, name: 'Bulbasaur', provider: 'claude', cwd: home });
  hive.setFfMergeDeps({ repos: { Camp: repo } });
  hive.writeTasks([{
    id: CARD, title: 'Fix in the tests commit', assignee: WORKER, status: 'doing', project: 'PokeCamp', tokens: { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'boss', reason: 'fixture' }, dependsOn: [], kind: 'code',
    createdAt: '2026-12-11T15:00:00.000Z', branch: BRANCH, brief: 'Fix and test are in one commit.',
    testsReady: { branch: BRANCH, worktree: wt, head, then: 'implement', uncovered: [] },
    testsCheckpoint: resolved
      ? { state: 'done', outcome: 'restart', head, assignee: WORKER, askedAt: RESOLVED_AT, resolvedAt: RESOLVED_AT }
      : { state: 'pending', head, assignee: WORKER, askedAt: RESOLVED_AT },
    ...(typeof card === 'function' ? card(head) : card)
  }]);
  let sent = 0;
  const sendDone = async (report = 'Fix on ' + BRANCH + ' @ ' + head + '.\n# tests 1\n# pass 1\n# fail 0') => {
    const outbox = path.join(home, 'hive', 'agents', WORKER, 'outbox');
    fs.mkdirSync(outbox, { recursive: true });
    fs.writeFileSync(path.join(outbox, `done-${++sent}.json`), JSON.stringify({ to: 'god', act: 'done', subject: CARD + ' done', body: report, cardId: CARD }));
    await hive.routeSettled();
  };
  const ledger = () => JSON.parse(fs.readFileSync(path.join(home, 'hive', 'tasks.json'), 'utf8')).tasks;
  const reviews = () => ledger().filter((c) => c.reviewOf?.card === CARD);
  const rows = (kind) => [...new Set(hive.logTail(500).filter((r) => r.kind === kind && (r.id === CARD || r.cardId === CARD || r.card === CARD)).map((r) => JSON.stringify(r)))];
  const boss = () => ledger().find((c) => c.id === CARD).bossExceptions ?? [];
  return { hive, wt, head, sendDone, reviews, rows, boss, ledger };
}

const SMALL = { lane: 'small', tests: false };
const tail = (f) => JSON.stringify(f.hive.logTail(40));

for (const [name, card] of [['a small-lane card', SMALL], ['a card with a tests step', {}]]) {
  test(`a done at the testsReady head after the checkpoint restart opens a review: ${name}`, async (t) => {
    const f = await floor(t, { card });
    await f.sendDone();
    assert.equal(f.reviews().length, 1, tail(f));
    assert.equal(f.rows('done-refused-tests-step').length, 0, tail(f));
  });
}

for (const [name, report] of [['no counts', 'ready.'], ['a quoted red-first run beside the green one', 'Before the fix: # fail 2. After: # pass 2 # fail 0.']]) {
  test(`a done at a tests head that holds the fix opens a review with ${name}`, async (t) => {
    const f = await floor(t, {});
    await f.sendDone(report);
    assert.equal(f.reviews().length, 1, tail(f));
    assert.equal(f.rows('done-refused-tests-step').length, 0, tail(f));
  });
}

test('a done that declares no green run stays refused when the tests head holds only tests', async (t) => {
  const f = await floor(t, { fix: false });
  await f.sendDone('ready.');
  assert.equal(f.reviews().length, 0, tail(f));
  assert.equal(f.rows('done-refused-tests-step').length, 1, tail(f));
});

test('a no-restart checkpoint that declared a red run keeps a done at a source-bearing tests head refused', async (t) => {
  const f = await floor(t, {
    card: (head) => ({
      result: '# tests 2\n# pass 0\n# fail 2',
      testsCheckpoint: { state: 'done', outcome: 'no-restart', head, assignee: WORKER, askedAt: RESOLVED_AT, resolvedAt: RESOLVED_AT }
    })
  });
  await f.sendDone();
  assert.equal(f.reviews().length, 0, tail(f));
  assert.equal(f.rows('done-refused-tests-step').length, 1, tail(f));
});

test('a testsReady with no done opens no review', async (t) => {
  const f = await floor(t, { card: SMALL });
  await f.hive.routeSettled();
  f.hive.recoverStuckTestsHeadDones();
  assert.equal(f.reviews().length, 0, tail(f));
});

test('a done written before the checkpoint resolved is not finished work', async (t) => {
  const f = await floor(t, { card: { ...SMALL }, resolved: false });
  await f.sendDone();
  assert.equal(f.reviews().length, 0, tail(f));
  assert.equal(f.boss().length, 0, 'the checkpoint still owes this done an answer');
});

test('a skip that leaves the card with no reviewer and no assignee mails the Boss once', async (t) => {
  const f = await floor(t, { card: SMALL, reviewer: false });
  await f.sendDone();
  await f.sendDone();
  assert.equal(f.boss().filter((e) => e.kind === 'done-held').length, 1, tail(f));
});

test('a card stuck this way is picked up at start, once', async (t) => {
  const f = await floor(t, {
    card: {
      ...SMALL, status: 'todo', assignee: undefined,
      review: { by: 'camp-route', cause: 'done-auto-block', requestedAt: '2026-12-11T15:30:00.000Z', done: { from: WORKER, subject: CARD + ' done', body: 'ready.' } }
    }
  });
  f.hive.recoverStuckTestsHeadDones();
  f.hive.recoverStuckTestsHeadDones();
  assert.equal(f.reviews().length, 1, tail(f));
});
