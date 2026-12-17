'use strict';

// Card task-20261213-done-gate-tests-step: a done that arrives while the tests-to-implement checkpoint for its testsReady
// head has not settled opens no review, whatever files the commit touched (card 1247: a Rust tests commit had to add
// stubs and wiring, so a path check let it through). The done is held until the checkpoint settles: a settle with no
// restart (the head holds the fix, every step uncovered) routes it, an implement restart refuses it.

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

async function floor(t, { then = 'implement', checkpoint, kind, tests, files = { 'test/b.test.cjs': '// red by design\n' } } = {}) {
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
  for (const [rel, text] of Object.entries(files)) put(wt, rel, text);
  git(wt, 'add', '.');
  git(wt, 'commit', '-qm', 'failing tests');
  const head = git(wt, 'rev-parse', 'HEAD');
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'reviewer', name: 'Reviewer', provider: 'claude', cwd: home, role: 'Code Reviewer' });
  await hive.ensureAgent({ id: WORKER, name: 'Bulbasaur', provider: 'claude', cwd: home });
  hive.writeTasks([{
    id: CARD, title: 'Tests step', assignee: WORKER, status: 'doing', project: 'WWR', dependsOn: [],
    createdAt: '2026-12-11T15:00:00.000Z', branch: BRANCH, ...(kind ? { kind } : {}), ...(tests !== undefined ? { tests } : {}),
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


// The tests commit from card 1247, in Rust: tests, a stub module the tests call, and the crate wiring.
const RUST = {
  'tests/camera_tests.rs': 'use game::camera::follow;\n#[test]\nfn follows() { assert_eq!(follow(1.0), 1.0); }\n',
  'src/camera.rs': 'pub fn follow(_x: f32) -> f32 { todo!() }\n',
  'src/lib.rs': 'pub mod camera;\n'
};
const fixInHead = (head) => `Checkpoint: testsReady head ${head.slice(0, 8)} already holds the fix; no implement session. The card goes to review on the worker's done.`;
const allUncovered = (head) => `Checkpoint: testsReady head ${head.slice(0, 8)} declares every step uncovered; no implement session. The worker continues on the card.`;
const IMPLEMENT = 'Checkpoint: failing tests committed; implementing on Bulbasaur\'s current model in a fresh session.';

test('a Rust tests commit with stubs and an immediate done opens no review before the checkpoint settles', async (t) => {
  const f = await floor(t, { files: RUST });
  await f.sendDone('done-rust.json');
  const tail = JSON.stringify(f.hive.logTail(30));
  assert.equal(f.reviewOpened(), false, tail);
  assert.doesNotMatch(f.godMail(), /tests-step-done done/, 'the done reached the Boss before the checkpoint settled');
});

test('the done is held, not refused, while the checkpoint is unsettled', async (t) => {
  const f = await floor(t, { files: RUST });
  await f.sendDone('done-rust.json');
  await f.hive.routeSettled();
  const tail = JSON.stringify(f.hive.logTail(30));
  assert.equal(f.reviewOpened(), false, tail);
  assert.equal(f.rows('done-refused-tests-step').length, 0, 'the done was refused before the checkpoint said how it settles');
  assert.doesNotMatch(f.workerMail(), /Done refused/, tail);
});

test('a checkpoint that settles with the fix in the head routes the held done to review', async (t) => {
  const f = await floor(t, { files: RUST });
  await f.sendDone('done-rust.json');
  assert.equal(f.reviewOpened(), false);
  f.hive.settleTestsCheckpoint(CARD, fixInHead(f.head));
  await f.hive.routeSettled();
  const tail = JSON.stringify(f.hive.logTail(30));
  assert.equal(f.reviewOpened(), true, tail);
  assert.equal(f.rows('done-refused-tests-step').length, 0, tail);
});

test('a checkpoint that settles with every step uncovered routes the held done', async (t) => {
  const f = await floor(t);
  await f.sendDone('done.json');
  assert.equal(f.reviewOpened(), false);
  f.hive.settleTestsCheckpoint(CARD, allUncovered(f.head));
  await f.hive.routeSettled();
  const tail = JSON.stringify(f.hive.logTail(30));
  assert.equal(f.reviewOpened(), true, tail);
  assert.equal(f.rows('done-refused-tests-step').length, 0, tail);
});

test('a checkpoint that settles into an implement restart refuses the held done once and opens no review', async (t) => {
  const f = await floor(t, { files: RUST });
  await f.sendDone('done-rust.json');
  f.hive.settleTestsCheckpoint(CARD, IMPLEMENT);
  await f.hive.routeSettled();
  await f.hive.routeSettled();
  const tail = JSON.stringify(f.hive.logTail(30));
  assert.equal(f.reviewOpened(), false, tail);
  assert.equal(f.rows('done-refused-tests-step').length, 1, tail);
  assert.match(f.workerMail(), /still on the tests step/, tail);
});

test('Rust test files count as test files', () => {
  const { onlyTestFiles } = loadTs('src/main/testsCheckpoint.ts');
  assert.equal(onlyTestFiles(['tests/camera_tests.rs']), true, 'tests/ dir');
  assert.equal(onlyTestFiles(['src/camera_tests.rs']), true, '_tests.rs');
  assert.equal(onlyTestFiles(['src/camera_test.rs']), true, '_test.rs');
  assert.equal(onlyTestFiles(['crates/game/tests/follow.rs']), true, 'nested tests/ dir');
  assert.equal(onlyTestFiles(['src/camera.rs']), false, 'a source file');
  assert.equal(onlyTestFiles(['src/contest.rs']), false, 'a name that only contains test');
});

test('card 868: a done at a head past testsReady.head with no checkpoint is not held and reaches review', async (t) => {
  const f = await floor(t, { files: RUST });
  f.commit('src/impl.ts');
  await f.sendDone('done-impl.json');
  await f.hive.routeSettled();
  const tail = JSON.stringify(f.hive.logTail(30));
  assert.equal(f.reviewOpened(), true, tail);
  assert.equal(f.rows('done-refused-tests-step').length, 0, tail);
});


test('card 797: a done on a rebased tests-only branch is held, not routed to review', async (t) => {
  const f = await floor(t, { files: RUST });
  const repo = path.join(path.dirname(f.wt), 'repo');
  put(repo, 'base.txt', 'moved\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'base moves');
  git(f.wt, 'rebase', '-q', 'main');
  await f.sendDone('done-rebased.json');
  await f.hive.routeSettled();
  const tail = JSON.stringify(f.hive.logTail(30));
  assert.equal(f.reviewOpened(), false, tail);
  assert.equal(f.rows('done-refused-tests-step').length, 0, 'held, not refused, while the checkpoint is unsettled');
});

test('card 797: a done on an amended tests-only head (stubs unchanged) is held', async (t) => {
  const f = await floor(t, { files: RUST });
  put(f.wt, 'tests/camera_tests.rs', '#[test]\nfn amended() { assert!(false); }\n');
  git(f.wt, 'add', '.');
  git(f.wt, 'commit', '-q', '--amend', '-m', 'failing tests, amended');
  await f.sendDone('done-amended.json');
  await f.hive.routeSettled();
  assert.equal(f.reviewOpened(), false, JSON.stringify(f.hive.logTail(30)));
});

// Card 839 (the 792 sequence): testsReady recorded at the head that already holds the fix, then the Boss patches tests:false.
test('a card patched tests:false does not refuse the done from the stored testsReady head', async (t) => {
  const f = await floor(t, { files: RUST, tests: false });
  await f.sendDone('done-off.json');
  await f.hive.routeSettled();
  const tail = JSON.stringify(f.hive.logTail(30));
  assert.equal(f.rows('done-refused-tests-step').length, 0, tail);
  assert.doesNotMatch(f.workerMail(), /still on the tests step/, tail);
  assert.equal(f.reviewOpened(), true, tail);
});

test('the same card with the tests step on still holds the done at the tests head', async (t) => {
  const f = await floor(t, { files: RUST, tests: true, checkpoint: { state: 'done', outcome: 'restart', assignee: WORKER, note: 'x' } });
  await f.sendDone('done-on.json');
  assert.equal(f.reviewOpened(), false);
});
