'use strict';

// Worker folders pile up: Unity reimport noise and gitignored generated output no longer pin a
// worktree, and a dropped card's clean folder is removed with its branch kept.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { realChangesSync } = loadTs('src/main/unityNoise.ts');
const { isRegenerable } = loadTs('src/main/worktreeCloseout.ts');
const { cleanupMergedWorktree } = loadTs('src/main/approvedMerge.ts');
const { removeCleanWorktree } = loadTs('src/main/worktreeRemove.ts');
const { scanLeftovers, LEFTOVER_IDLE_DAYS } = loadTs('src/main/leftovers.ts');
const { runReclaim, realReclaimDeps } = loadTs('src/main/scratchReclaim.ts');

const WORKER = 'w1-abc123';
const META = 'fileFormatVersion: 2\nguid: 862d59cedd5b4493bb1270109be9f460\n';
const LOCK = (source) => JSON.stringify({ dependencies: { 'com.unity.burst': { version: '1.0.0', depth: 0, source, dependencies: {} } } }, null, 2);

function git(cwd, ...args) {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-C', cwd, ...args], { encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}
function put(dir, rel, value = 'bytes\n') {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), value);
}
const run = (cwd) => (args) => {
  const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
  return r.status === 0 ? r.stdout : null;
};

/** A Unity-shaped repo with a bare origin, and one worker worktree on its own branch at the base commit. */
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-folders-'));
  t.after(() => rmTree(root));
  const remote = path.join(root, 'remote.git');
  const repo = path.join(root, 'Game');
  const scratch = path.join(root, 'scratch');
  git(root, 'init', '-q', '--bare', '-b', 'master', remote);
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'master');
  put(repo, '.gitignore', 'Library/\nLogs/\nUserSettings/\n.vscode/\n*.slnx\nAssets/_Project/Prefabs/BakedMaps/\n');
  put(repo, 'ProjectSettings/ProjectVersion.txt', 'm_EditorVersion: 6000.0.0\n');
  put(repo, 'Assets/Thing.cs', 'class Thing {}\n');
  put(repo, 'Assets/Thing.cs.meta', META);
  put(repo, 'Packages/manifest.json', '{"dependencies":{"com.unity.burst":"1.0.0"}}\n');
  put(repo, 'Packages/packages-lock.json', LOCK('registry'));
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'base');
  git(repo, 'remote', 'add', 'origin', remote);
  git(repo, 'push', '-q', 'origin', 'master');
  git(repo, 'remote', 'set-head', 'origin', 'master');
  git(repo, 'checkout', '-q', '-b', 'lime-side');
  git(repo, 'config', 'branch.lime-side.remote', 'origin');
  git(repo, 'config', 'branch.lime-side.merge', 'refs/heads/lime-side');
  const wt = path.join(scratch, WORKER, 'GT-card');
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  git(repo, 'worktree', 'add', '-q', '-b', 'card', wt, 'master');
  const opts = { repo, worktree: wt, branch: 'card', target: 'master', head: git(wt, 'rev-parse', 'HEAD'), workerId: WORKER, scratchRoot: scratch };
  return { root, remote, repo, scratch, wt, opts };
}

/** What Unity does to a tree on import: rewrites a .meta, embeds a package copy, rewrites the lock. */
function reimport(wt) {
  put(wt, 'Assets/Thing.cs.meta', `${META}AssetOrigin:\n  productId: 1\n`);
  put(wt, 'Packages/com.unity.burst/package.json', '{}\n');
  put(wt, 'Packages/com.unity.burst/Runtime/Burst.cs', 'class Burst {}\n');
  put(wt, 'Packages/packages-lock.json', LOCK('embedded'));
}

test('a worktree with only reimport noise has no real changes', (t) => {
  const f = fixture(t);
  reimport(f.wt);
  assert.deepEqual(realChangesSync(f.wt, run(f.wt)), []);
});

test('a real untracked .cs file stays a real change next to the noise', (t) => {
  const f = fixture(t);
  reimport(f.wt);
  put(f.wt, 'Assets/Probe.cs', 'class Probe {}\n');
  assert.deepEqual(realChangesSync(f.wt, run(f.wt)).map((c) => c.path), ['Assets/Probe.cs']);
});

test('a .meta whose guid changed, and an embedded package the lock does not resolve, are real changes', (t) => {
  const f = fixture(t);
  put(f.wt, 'Assets/Thing.cs.meta', META.replace('862d59', 'aaaaaa'));
  put(f.wt, 'Packages/com.lime.own/package.json', '{}\n');
  assert.deepEqual(realChangesSync(f.wt, run(f.wt)).map((c) => c.path).sort(), ['Assets/Thing.cs.meta', 'Packages/com.lime.own/package.json']);
});

test('noise rules apply to Unity trees only', (t) => {
  const f = fixture(t);
  fs.rmSync(path.join(f.wt, 'ProjectSettings'), { recursive: true });
  git(f.wt, 'add', '-A');
  reimport(f.wt);
  assert.ok(realChangesSync(f.wt, run(f.wt)).length > 0);
});

test('Unity generated output is regenerable in a Unity tree and nowhere else', (t) => {
  const f = fixture(t);
  for (const e of ['Logs/', '.vscode/', 'UserSettings/', 'Game.slnx', 'Assets/_Project/Prefabs/BakedMaps/', 'Assets/_Project/Prefabs/BakedMaps/Level1.prefab',
    'Assets/_Project/Scenes/BakeScenes/', 'Assets/_Project/Scenes/Bake_Attract.unity', 'Assets/_Project/Resources/BakedMapIndex.asset']) {
    assert.equal(isRegenerable(f.wt, e), true, e);
  }
  assert.equal(isRegenerable(f.wt, 'Assets/_Project/Prefabs/Hand.prefab'), false);
  fs.rmSync(path.join(f.wt, 'ProjectSettings', 'ProjectVersion.txt'));
  assert.equal(isRegenerable(f.wt, 'Logs/'), false);
});

test('closeout removes a merged worktree holding only reimport noise and ignored Unity output', (t) => {
  const f = fixture(t);
  reimport(f.wt);
  put(f.wt, 'Logs/Editor.log');
  put(f.wt, 'Assets/_Project/Prefabs/BakedMaps/Level1.prefab');
  const r = cleanupMergedWorktree(f.opts);
  assert.equal(r.removed, true, r.reason);
  assert.equal(fs.existsSync(f.wt), false);
  assert.ok(git(f.repo, 'rev-parse', '--verify', 'refs/heads/card'), 'the branch is kept');
});

test('closeout keeps a worktree with a real untracked .cs file', (t) => {
  const f = fixture(t);
  reimport(f.wt);
  put(f.wt, 'Assets/Probe.cs', 'class Probe {}\n');
  const r = cleanupMergedWorktree(f.opts);
  assert.equal(r.removed, false);
  assert.match(r.reason, /Probe\.cs/);
  assert.ok(fs.existsSync(path.join(f.wt, 'Assets/Probe.cs')));
});

test('removeCleanWorktree refuses a noise-plus-real tree and removes a noise-only one', (t) => {
  const f = fixture(t);
  reimport(f.wt);
  put(f.wt, 'Assets/Probe.cs', 'class Probe {}\n');
  assert.equal(removeCleanWorktree(f.repo, f.wt).ok, false);
  fs.unlinkSync(path.join(f.wt, 'Assets/Probe.cs'));
  assert.equal(removeCleanWorktree(f.repo, f.wt).ok, true);
});

test('a dropped card\'s worktree is removed once clean, keeping its branch and pushing nothing', (t) => {
  const f = fixture(t);
  put(f.wt, 'Assets/New.cs', 'class New {}\n');
  git(f.wt, 'add', '-A');
  git(f.wt, 'commit', '-qm', 'work');
  const tip = git(f.wt, 'rev-parse', 'HEAD');
  const o = { ...f.opts, head: '', dropped: true };
  put(f.wt, 'Assets/Probe.cs', 'class Probe {}\n');
  let r = cleanupMergedWorktree(o);
  assert.equal(r.removed, false);
  assert.match(r.reason, /uncommitted or untracked/);
  fs.unlinkSync(path.join(f.wt, 'Assets/Probe.cs'));
  r = cleanupMergedWorktree(o);
  assert.equal(r.removed, true, r.reason);
  assert.equal(fs.existsSync(f.wt), false);
  assert.equal(git(f.repo, 'rev-parse', 'refs/heads/card'), tip, 'the branch keeps the commits');
  assert.equal(spawnSync('git', ['-C', f.remote, 'rev-parse', '--verify', '-q', 'refs/heads/card']).status, 1, 'nothing was pushed');
});

const DAY = 86_400_000;
const scanDeps = (now) => ({
  git: (cwd, args) => Promise.resolve(run(cwd)(['--no-optional-locks', ...args])),
  sizeOf: () => Promise.resolve(1),
  now: () => now
});

async function reclaimPlan(f) {
  const now = Date.now() + (LEFTOVER_IDLE_DAYS + 2) * DAY;
  const list = await scanLeftovers([f.repo], [], {}, scanDeps(now));
  return runReclaim(list, { scratchRoot: f.scratch, hiveRoot: path.join(f.scratch, 'no-hive'), agents: [], tasks: [], cited: [], dryRun: true, nowMs: now, log: () => { throw new Error('a dry run logged'); } }, realReclaimDeps);
}

test('the scratch cleanup would remove an idle worktree holding only noise, and keeps one with a real file', async (t) => {
  const f = fixture(t);
  put(f.wt, 'Assets/New.cs', 'class New {}\n');
  git(f.wt, 'add', '-A');
  git(f.wt, 'commit', '-qm', 'work');
  const old = new Date(Date.now() - (LEFTOVER_IDLE_DAYS + 3) * DAY);
  const index = path.join(git(f.wt, 'rev-parse', '--absolute-git-dir'), 'index');
  const commitDate = `${Math.floor(old.getTime() / 1000)} +0000`;
  const amended = spawnSync('git', ['-C', f.wt, 'commit', '-q', '--amend', '--no-edit'], { encoding: 'utf8', env: { ...process.env, GIT_COMMITTER_DATE: commitDate, GIT_AUTHOR_DATE: commitDate, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
  assert.equal(amended.status, 0, amended.stderr);
  fs.utimesSync(index, old, old);
  reimport(f.wt);

  put(f.wt, 'Assets/Probe.cs', 'class Probe {}\n');
  let report = await reclaimPlan(f);
  assert.equal(report.removed.length, 0);
  assert.deepEqual(report.archived.map((a) => a.path), [f.wt], 'a real untracked file is archived, not removed as noise');
  assert.equal(report.archived[0].wip, true);

  fs.unlinkSync(path.join(f.wt, 'Assets/Probe.cs'));
  report = await reclaimPlan(f);
  assert.deepEqual(report.removed.map((r) => r.path), [f.wt]);
  assert.ok(fs.existsSync(f.wt), 'a dry run removes nothing');
});
