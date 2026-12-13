'use strict';

// Card camp-done-at-tests-step-opens-review: a done sent at the testsReady head while the tests-to-implement checkpoint
// has not settled yet is refused with one line (the checkpoint restarts the worker for the implement step). It opens no
// review card and no merge review. After the checkpoint settles, and on handoff or coverage cards, a done routes as before.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');

Object.assign(process.env, { GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' });

const CARD = 'tests-step-done';
const WORKER = 'bulbasaur';
const BRANCH = 'bulbasaur/tests-step-done';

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

async function floor(t, { then = 'implement', checkpoint, kind } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'md-done-tests-step-'));
  t.after(() => rmTree(root));
  const home = path.join(root, 'home');
  const repo = path.join(root, 'repo');
  const wt = path.join(root, 'bulbasaur-wt');
  fs.mkdirSync(home, { recursive: true });
  git(root, 'init', '-q', '-b', 'main', repo);
  put(repo, 'a.txt', 'a\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'base');
  git(repo, 'worktree', 'add', '-q', '-b', BRANCH, wt, 'main');
  put(wt, 'test/b.test.cjs', '// red by design\n');
  git(wt, 'add', '.');
  git(wt, 'commit', '-qm', 'failing tests');
  const head = git(wt, 'rev-parse', 'HEAD');
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'reviewer', name: 'Reviewer', provider: 'claude', cwd: home, role: 'Code Reviewer' });
  await hive.ensureAgent({ id: WORKER, name: 'Bulbasaur', provider: 'claude', cwd: home });
  hive.writeTasks([{
    id: CARD, title: 'Tests step', assignee: WORKER, status: 'doing', project: 'WWR', dependsOn: [],
    createdAt: '2026-12-11T15:00:00.000Z', branch: BRANCH, ...(kind ? { kind } : {}),
    testsReady: { branch: BRANCH, worktree: wt, head, then, uncovered: 'none', declaredAt: '2026-12-11T15:20:00.000Z' },
    ...(checkpoint ? { testsCheckpoint: checkpoint } : {})
  }]);
  const sendDone = async (name) => {
    const outbox = path.join(home, 'hive', 'agents', WORKER, 'outbox');
    fs.mkdirSync(outbox, { recursive: true });
    fs.writeFileSync(path.join(outbox, name), JSON.stringify({ to: 'god', act: 'done', subject: CARD + ' done', body: 'ready.', cardId: CARD }));
    await hive.routeSettled();
  };
  const commit = (rel) => {
    put(wt, rel, 'export const x = 1;\n');
    git(wt, 'add', '.');
    git(wt, 'commit', '-qm', 'implement');
  };
  // logTail can return a row twice while its append is being flushed (file tail plus the unwritten buffer): count distinct rows.
  const rows = (kind) => [...new Set(hive.logTail(500).filter((r) => r.kind === kind && (r.id === CARD || r.cardId === CARD || r.card === CARD)).map((r) => JSON.stringify(r)))];
  const reviewOpened = () => hive.logTail(500).some((r) => r.kind === 'review-open' || r.kind === 'done-to-reviewer');
  const workerMail = () => readAll(path.join(home, 'hive', 'agents', WORKER, 'inbox'));
  const godMail = () => readAll(path.join(home, 'hive', 'agents', 'god', 'inbox'));
  return { hive, wt, head, sendDone, commit, rows, reviewOpened, workerMail, godMail };
}

test('a done at the testsReady head before the checkpoint settles opens no review and is refused once', async (t) => {
  const f = await floor(t);
  await f.sendDone('done-tests-step.json');
  const tail = JSON.stringify(f.hive.logTail(30));
  assert.equal(f.reviewOpened(), false, tail);
  assert.equal(f.rows('done-refused-tests-step').length, 1, tail);
  assert.match(f.workerMail(), /checkpoint restarts you .*implement step/);
  assert.doesNotMatch(f.godMail(), /tests-step-done done/);
});

test('once the checkpoint settles, a done at a later head opens the review as before', async (t) => {
  const f = await floor(t);
  await f.sendDone('done-tests-step.json');
  f.hive.settleTestsCheckpoint(CARD, 'Checkpoint: implementing.');
  f.commit('src/fix.ts');
  await f.sendDone('done-implemented.json');
  const tail = JSON.stringify(f.hive.logTail(30));
  assert.equal(f.reviewOpened(), true, tail);
  assert.equal(f.rows('done-refused-tests-step').length, 1, tail);
});

test('a done on a settled checkpoint is not refused', async (t) => {
  const f = await floor(t, { checkpoint: { state: 'done', askedAt: '2026-12-11T15:21:00.000Z', resolvedAt: '2026-12-11T15:21:00.000Z' } });
  f.commit('src/fix.ts');
  await f.sendDone('done.json');
  assert.equal(f.rows('done-refused-tests-step').length, 0);
  assert.equal(f.reviewOpened(), true, JSON.stringify(f.hive.logTail(30)));
});

test('a handoff testsReady done still goes to review (the Boss reviews the tests)', async (t) => {
  const f = await floor(t, { then: 'handoff' });
  await f.sendDone('done.json');
  assert.equal(f.rows('done-refused-tests-step').length, 0, JSON.stringify(f.hive.logTail(30)));
});

test('a coverage card ends its single tests step in a done', async (t) => {
  const f = await floor(t, { kind: 'coverage' });
  await f.sendDone('done.json');
  assert.equal(f.rows('done-refused-tests-step').length, 0, JSON.stringify(f.hive.logTail(30)));
});
