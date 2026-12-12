'use strict';

// refuseDoneOnTypeError: a worker's done whose testsReady worktree fails `npm run typecheck` is refused back to the
// worker with the tsc output, before it reaches the Boss; a clean worktree is not refused for typecheck.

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

const CARD = 'wt-typecheck-done';
const WORKER = 'bulbasaur';
const BRANCH = 'bulbasaur/wt-typecheck-done';

function git(cwd, ...args) {
  return execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-C', cwd, ...args], { encoding: 'utf8' }).trim();
}
function put(dir, rel, text) {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
}

/** A repo whose typecheck script stands in for tsc: it fails with a TS2322 line while src/b.ts carries TYPE_ERROR.
 *  The worker's worktree adds src/b.ts with `typeText` on BRANCH and declares that commit as its red-tests head. */
async function floorWithWorktree(t, { typeText }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'md-done-typecheck-'));
  t.after(() => rmTree(root));
  const home = path.join(root, 'home');
  const repo = path.join(root, 'repo');
  const wt = path.join(root, 'bulbasaur-wt');
  fs.mkdirSync(home, { recursive: true });
  git(root, 'init', '-q', '-b', 'main', repo);
  put(repo, '.gitignore', 'node_modules\n');
  put(repo, 'a.txt', 'a\n');
  put(repo, 'node_modules/typescript/index.js', 'module.exports = {};');
  put(repo, 'check-types.cjs', "const fs = require('node:fs'); if (fs.readFileSync('src/b.ts', 'utf8').includes('TYPE_ERROR')) { console.error('src/b.ts: TS2322 stand-in'); process.exit(2); }");
  put(repo, 'package.json', JSON.stringify({ name: 'x', scripts: { typecheck: 'node check-types.cjs' } }));
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'base');
  git(repo, 'worktree', 'add', '-q', '-b', BRANCH, wt, 'main');
  put(wt, 'src/b.ts', typeText);
  git(wt, 'add', '.');
  git(wt, 'commit', '-qm', 'red tests');
  const head = git(wt, 'rev-parse', 'HEAD');

  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: WORKER, name: 'Bulbasaur', provider: 'claude', cwd: home });
  hive.writeTasks([{
    id: CARD,
    title: 'Worktree typecheck',
    assignee: WORKER,
    status: 'doing',
    project: 'WWR',
    dependsOn: [],
    createdAt: '2026-12-06T04:00:00.000Z',
    branch: BRANCH,
    testsReady: { branch: BRANCH, worktree: wt, head, then: 'handoff', uncovered: 'none', declaredAt: '2026-12-06T03:00:00.000Z' }
  }]);

  /** The worker's done, written into its own outbox the way an agent sends it, then routed once. */
  const sendDone = (name) => {
    const outbox = path.join(home, 'hive', 'agents', WORKER, 'outbox');
    fs.mkdirSync(outbox, { recursive: true });
    fs.writeFileSync(path.join(outbox, name), JSON.stringify({ to: 'god', act: 'done', subject: `${CARD} done`, body: 'Tests committed; ready for merge.', cardId: CARD }));
    hive.routeOnce();
  };
  /** The typecheck runs in the background: route until it has settled, however long a loaded machine takes. */
  const settle = async () => {
    await hive.routeSettled();
    const outbox = path.join(home, 'hive', 'agents', WORKER, 'outbox');
    assert.deepEqual(fs.readdirSync(outbox).filter((f) => f.endsWith('.json')), [], 'the done left the outbox');
  };
  const logRows = (kind) => hive.logTail(500).filter((r) => r.kind === kind && r.id === CARD);
  const workerMail = () => {
    const dir = path.join(home, 'hive', 'agents', WORKER, 'inbox');
    if (!fs.existsSync(dir)) return '';
    return fs.readdirSync(dir, { recursive: true }).map((f) => {
      const p = path.join(dir, String(f));
      return fs.statSync(p).isFile() ? fs.readFileSync(p, 'utf8') : '';
    }).join('\n');
  };
  return { hive, home, sendDone, settle, logRows, workerMail };
}

test('a done whose worktree fails npm run typecheck is refused back to the worker with the tsc output', async (t) => {
  const f = await floorWithWorktree(t, { typeText: 'TYPE_ERROR' });
  f.sendDone('done-bad.json');
  await f.settle();

  const refused = f.logRows('done-refused-typecheck');
  assert.equal(refused.length, 1, JSON.stringify(f.hive.logTail(20)));
  assert.match(refused[0].reason, /does not typecheck/);
  assert.match(refused[0].reason, /TS2322 stand-in/);
  assert.match(f.workerMail(), /Done held on wt-typecheck-done: typecheck fails/);
  assert.match(f.workerMail(), /TS2322 stand-in/);
});

test('the first pass leaves the done in the outbox while its typecheck runs, refusing nothing yet', async (t) => {
  const f = await floorWithWorktree(t, { typeText: 'TYPE_ERROR' });
  f.sendDone('done-pending.json');
  assert.ok(fs.existsSync(path.join(f.home, 'hive', 'agents', WORKER, 'outbox', 'done-pending.json')));
  assert.deepEqual(f.logRows('done-refused-typecheck'), []);
  await f.settle();
  assert.equal(f.logRows('done-refused-typecheck').length, 1);
});

test('a clean worktree is not refused for typecheck, and the refused done is not routed to the Boss', async (t) => {
  const f = await floorWithWorktree(t, { typeText: 'export const b = 1;' });
  f.sendDone('done-good.json');
  await f.settle();
  assert.deepEqual(f.logRows('done-refused-typecheck'), []);
  assert.doesNotMatch(f.workerMail(), /typecheck fails/);
});
