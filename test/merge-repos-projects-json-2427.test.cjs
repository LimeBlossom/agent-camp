'use strict';
const { indexSource } = require('../test-support/main-source.cjs');

// Card 2427: the harness merges each project into the repo <hive>/projects.json names for it, never a
// default built from GT_REPO_PATH, HOHO_REPO_PATH, MD_WORKSPACE_ROOT or the home folder. The packaged app
// starts without the launching shell's environment, so those defaults pointed WWR merges at a folder that
// does not exist. A merge repo missing from disk is a config error naming the project and projects.json.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { logText } = require('../test-support/hive-log.cjs');

// The packaged app's environment: none of the launch-shell variables the old defaults read.
for (const key of ['GT_REPO_PATH', 'HOHO_REPO_PATH', 'CAMP_REPO_PATH', 'MD_WORKSPACE_ROOT']) delete process.env[key];

const wp = loadTs('src/main/workspacePaths.ts');
const ff = loadTs('src/main/harnessFfMerge.ts');
const { looseEnds } = loadTs('src/main/dismissAsk.ts');
const { HiveManager } = loadTs('src/main/hive.ts');

const git = (...args) => {
  const r = spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr || r.stdout}`);
  return r.stdout.trim();
};

const commit = (dir, rel, text) => {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
  git('-C', dir, 'add', rel);
  git('-C', dir, 'commit', '-qm', rel);
};

const GREEN = 'SpiderTests verbatim: Passed!  - Failed:     0, Passed:    31, Skipped:     0, Total:    31';

const tempDir = (t, prefix) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => rmTree(dir));
  return dir;
};

const writeProjects = (hiveRoot, entries) => {
  fs.mkdirSync(hiveRoot, { recursive: true });
  fs.writeFileSync(path.join(hiveRoot, 'projects.json'), JSON.stringify(entries, null, 2));
};

/** A GravityTactics-like repo on master with worker/feature-1 one commit ahead in its own worktree. */
function wwrRepo(t) {
  const tmp = tempDir(t, 'md-2427-repo-');
  const mainRepo = path.join(tmp, 'GravityTactics');
  const wt = path.join(tmp, 'worktree');
  git('init', '-q', '-b', 'master', mainRepo);
  commit(mainRepo, 'base.txt', 'base');
  git('-C', mainRepo, 'worktree', 'add', '-q', '-b', 'worker/feature-1', wt, 'master');
  commit(wt, 'src/feature.txt', 'feature work');
  return { mainRepo, wt, tip: git('-C', wt, 'rev-parse', 'HEAD') };
}

/** A hive wired the way the app wires it: merge deps without a repo map, so the hive reads projects.json. */
async function wwrHive(t, wwrRepoPath) {
  const home = tempDir(t, 'md-2427-home-');
  const hive = new HiveManager(() => home);
  writeProjects(path.join(home, 'hive'), [
    { name: 'WWR', repo: wwrRepoPath, base: 'master' },
    { name: 'PokeCamp', repo: null }
  ]);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  // Card 3987: a WWR merge waits on Camp's suite; stub it green.
  hive.gtSuiteRunner = async () => ({ ok: true, line: 'wwr gate green' });
  hive.setFfMergeDeps({ localOnlyAgents: () => [] });
  hive.writeTasks([{ id: 'wwr-task-9', title: 'WWR work', assignee: 'w1', status: 'doing', project: 'WWR', brief: 'WWR work', branch: 'worker/feature-1', steps: [{ title: 'work', kind: 'code' }] }]);
  return { home, hive };
}

async function sendDone(home, hive, wt) {
  fs.writeFileSync(
    path.join(home, 'hive', 'agents', 'w1', 'outbox', 'done.json'),
    JSON.stringify({ to: 'boss', act: 'done', subject: 'wwr-task-9 done', body: `Branch worker/feature-1 (worktree ${wt})\n${GREEN}` })
  );
  await hive.routeSettled();
  await hive.campSuiteQueue;
  await hive.routeSettled();
  await hive.flushWrites();
}

const logRows = (hive) => logText(hive).split('\n').filter(Boolean).map((l) => JSON.parse(l));

test('mergeRepos takes each kind from its projects.json entry and ignores the old env variables', (t) => {
  const hiveRoot = path.join(tempDir(t, 'md-2427-hive-'), 'hive');
  writeProjects(hiveRoot, [
    { name: 'HoverboardHostile', repo: '/repos/hoho', base: 'main' },
    { name: 'WWR', repo: '/repos/gt', base: 'master' },
    { name: 'PokeCamp', repo: '/repos/camp', base: 'lime/local' },
    { name: 'Studio', repo: null }
  ]);
  const env = { GT_REPO_PATH: '/env/gt', HOHO_REPO_PATH: '/env/hoho', CAMP_REPO_PATH: '/env/camp', MD_WORKSPACE_ROOT: '/env/ws' };
  assert.deepEqual(wp.mergeRepos(hiveRoot, env), { GT: '/repos/gt', HoHo: '/repos/hoho', Camp: '/repos/camp' });
});

test('with no projects.json entry a kind has no merge repo, never a home-folder GameDev default', (t) => {
  const hiveRoot = path.join(tempDir(t, 'md-2427-hive-'), 'hive');
  writeProjects(hiveRoot, [{ name: 'WWR', repo: null }]);
  assert.deepEqual(wp.mergeRepos(hiveRoot), { GT: '', HoHo: '', Camp: '' });
  assert.deepEqual(wp.mergeRepos(null), { GT: '', HoHo: '', Camp: '' });
  assert.equal(wp.defaultMergeRepos, undefined, 'the env-and-home-folder default is gone');
});

test('a WWR done on a branch in the projects.json repo auto-merges with no GT_REPO_PATH or MD_WORKSPACE_ROOT', async (t) => {
  const { mainRepo, wt, tip } = wwrRepo(t);
  const { home, hive } = await wwrHive(t, mainRepo);
  await sendDone(home, hive, wt);
  assert.equal(git('-C', mainRepo, 'rev-parse', 'master'), tip, 'master fast-forwards to the worker branch');
  const refused = hive.inbox('god').filter((m) => /AUTO-MERGE REFUSED|CONFIG ERROR/i.test(m.subject ?? ''));
  assert.deepEqual(refused.map((m) => m.subject), []);
});

test('a projects.json repo missing from disk is a config error to the Boss naming the project and projects.json', async (t) => {
  const missing = path.join(tempDir(t, 'md-2427-gone-'), 'GravityTactics');
  const { wt } = wwrRepo(t);
  const { home, hive } = await wwrHive(t, missing);
  await sendDone(home, hive, wt);
  const boss = hive.inbox('god').filter((m) => /CONFIG ERROR/.test(m.subject ?? ''));
  assert.equal(boss.length, 1, 'the Boss gets one config-error mail');
  const text = `${boss[0].subject}\n${boss[0].body}`;
  assert.match(text, /WWR/);
  assert.match(text, /projects\.json/);
  assert.ok(text.includes(missing), 'the mail names the missing repo path');
  assert.doesNotMatch(text, /worker\/feature-1 does not exist/, 'the worker branch is not blamed');
  assert.doesNotMatch(text, /ask w1 to name it/i, 'the Boss is not told to chase the worker');
  assert.equal(hive.inbox('god').filter((m) => /AUTO-MERGE REFUSED/.test(m.subject ?? '')).length, 0);
  assert.deepEqual(hive.inbox('w1').filter((m) => /does not exist/.test(`${m.subject}\n${m.body}`)), [], 'the worker is not told its branch is missing');
  await hive.flushWrites();
  const row = logRows(hive).find((r) => r.kind === 'auto-merge-config-error');
  assert.ok(row, 'the log records a config error');
  assert.equal(row.project, 'WWR');
  assert.equal(row.repo, missing);
});

test('handleHarnessFfMerge: a project-scoped card whose repo is not on disk is a config error; no repo or an unscoped card is still ignored', (t) => {
  const tasks = [
    { id: 'wwr-1', title: 'WWR work', assignee: 'w1', status: 'doing', project: 'WWR', branch: 'w1/wwr-1' },
    { id: 'misc-1', title: 'tidy the GT notes', assignee: 'w1', status: 'doing', branch: 'w1/misc-1' }
  ];
  const missing = path.join(tempDir(t, 'md-2427-gone-'), 'GravityTactics');
  const wwrDone = { act: 'done', to: 'boss', subject: 'wwr-1 done', body: `branch w1/wwr-1\n${GREEN}` };
  const scoped = ff.handleHarnessFfMerge('w1', wwrDone, tasks, { repos: { GT: missing, HoHo: '', Camp: '' } });
  assert.ok(scoped && 'refused' in scoped && scoped.configError === true, `config error expected, got ${JSON.stringify(scoped)}`);
  assert.equal(scoped.project, 'WWR');
  assert.match(scoped.reason, /WWR/);
  assert.match(scoped.reason, /projects\.json/);
  assert.ok(scoped.reason.includes(missing), 'the reason names the missing repo');
  const none = { GT: '', HoHo: '', Camp: '' };
  // A null repo in projects.json is a project without one: nothing to merge into, as before.
  assert.equal(ff.handleHarnessFfMerge('w1', wwrDone, tasks, { repos: none }), null);
  const unscoped = ff.handleHarnessFfMerge('w1', { act: 'done', to: 'boss', subject: 'misc-1 done', body: `GT notes tidied\n${GREEN}` }, tasks, { repos: none });
  assert.equal(unscoped, null);
});

test('looseEnds finds a card branch in the projects.json repo when given only the hive root', (t) => {
  const { mainRepo } = wwrRepo(t);
  git('-C', mainRepo, 'branch', 'w1/wwr-task-9', 'master');
  const hiveRoot = path.join(tempDir(t, 'md-2427-hive-'), 'hive');
  writeProjects(hiveRoot, [{ name: 'WWR', repo: mainRepo, base: 'master' }]);
  const ends = looseEnds({ id: 'wwr-task-9' }, { hiveRoot });
  assert.deepEqual(ends.branches.map((b) => [b.repo, b.branch]), [[mainRepo, 'w1/wwr-task-9']]);
});

test('index.ts wires merge deps without a repo map, so every merge reads projects.json', () => {
  const ts = require('typescript');
  const file = path.join(__dirname, '..', 'src', 'main', 'index.ts');
  const src = ts.createSourceFile(file, indexSource(), ts.ScriptTarget.Latest, true);
  const calls = [];
  const visit = (n) => {
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === 'setFfMergeDeps') calls.push(n);
    ts.forEachChild(n, visit);
  };
  visit(src);
  assert.equal(calls.length, 1);
  const arg = calls[0].arguments[0];
  assert.ok(arg && ts.isObjectLiteralExpression(arg));
  const keys = arg.properties.map((p) => p.name && p.name.getText(src));
  assert.ok(!keys.includes('repos'), `setFfMergeDeps must not pin a repo map at module load (keys: ${keys.join(', ')})`);
});
