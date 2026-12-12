'use strict';

require('../test-support/fixture-identity.cjs');

/**
 * camp-clone-submodule-hold-scope: a submodule error holds only the worktree the card takes, and
 * only while a submodule is still unusable; a foreign holder's submodules are never checked for it.
 * A queued Unity run counts for a worktree when the broker would place its project there (the same
 * resolveProjectInWorkspace rules: ~, relative to the worktree, symlinks, '..'); the hive wiring is
 * the exported queuedRunsFor(hiveRoot) that hive.ts calls.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { ensureCardClone, unityQueuedRuns, queuedRunsFor } = loadTs('src/main/cardClone.ts');
const { submoduleVerdict } = loadTs('src/main/worktreeSubmodules.ts');

const git = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: 'pipe', encoding: 'utf8' }).trim();
const real = (p) => fs.realpathSync(p);
const mkTmp = (t, prefix) => { const d = real(fs.mkdtempSync(path.join(os.tmpdir(), prefix))); t.after(() => rmTree(d)); return d; };

function repoWithSubmodule(tmp) {
  const sub = path.join(tmp, 'lib');
  fs.mkdirSync(sub);
  git(sub, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(sub, 'lib.txt'), 'lib\n');
  git(sub, 'add', 'lib.txt');
  git(sub, 'commit', '-q', '-m', 'Lib');
  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'lime/local');
  git(repo, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub, 'Assets/Lib');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
  git(repo, 'add', 'a.txt');
  git(repo, 'commit', '-q', '-m', 'Base');
  const scratch = path.join(tmp, 'scratch');
  fs.mkdirSync(scratch);
  return { repo, scratch };
}

/** Break the submodule of `wt` for good: its own .git link gone, and the main module store unusable. */
function breakSubmodule(repo, wt) {
  fs.rmSync(path.join(wt, 'Assets', 'Lib', '.git'), { force: true });
  const store = path.join(repo, '.git', 'modules', 'Assets/Lib');
  fs.rmSync(store, { recursive: true, force: true });
  fs.mkdirSync(store);
  fs.writeFileSync(path.join(store, 'HEAD'), 'ref: refs/heads/main\n');
  // The worktree's own module store must not rescue it either.
  const own = git(wt, 'rev-parse', '--absolute-git-dir');
  fs.rmSync(path.join(own, 'modules'), { recursive: true, force: true });
}

test('an existing card worktree whose submodule cannot be repaired is held, naming the submodule', async (t) => {
  const tmp = mkTmp(t, 'md-hold-own-');
  const { repo, scratch } = repoWithSubmodule(tmp);
  const own = path.join(scratch, 'fx-1');
  fs.mkdirSync(own);
  const dir = path.join(own, 'repo-Fx');
  const req = { repo, base: 'lime/local', own, scratchRoots: [scratch], dir, cardId: 'card-a', branch: 'fx/card-a' };
  assert.ok('cwd' in await ensureCardClone(req));
  breakSubmodule(repo, dir);
  const got = await ensureCardClone(req);
  assert.ok(!('cwd' in got), 'the unrepairable submodule holds the card');
  assert.equal(got.hold, true);
  assert.match(got.error, /Assets\/Lib/);
});

test('a foreign holder with a broken submodule does not hold a card taking another worktree', async (t) => {
  const tmp = mkTmp(t, 'md-hold-foreign-');
  const { repo, scratch } = repoWithSubmodule(tmp);
  const holder = path.join(scratch, 'fx-2', 'repo-Fx');
  fs.mkdirSync(path.dirname(holder), { recursive: true });
  git(repo, 'worktree', 'add', '-q', '-b', 'fx/card-b', holder, 'lime/local');
  git(repo, 'submodule', 'update', '--init', '-q', '--', 'Assets/Lib');
  // Only the holder's submodule is broken: its own .git link is gone and its module folder is junk, so a
  // repair from the main store cannot land there. The main store stays intact for the card's own worktree.
  fs.rmSync(path.join(holder, 'Assets', 'Lib', '.git'), { force: true });
  const holderModules = path.join(git(holder, 'rev-parse', '--absolute-git-dir'), 'modules', 'Assets', 'Lib');
  fs.rmSync(holderModules, { recursive: true, force: true });
  fs.mkdirSync(holderModules, { recursive: true });
  fs.writeFileSync(path.join(holderModules, 'junk.txt'), 'x\n');
  const own = path.join(scratch, 'fx-1');
  fs.mkdirSync(own);
  const got = await ensureCardClone({ repo, base: 'lime/local', own, scratchRoots: [scratch], dir: path.join(own, 'repo-Fx'), cardId: 'card-b', branch: 'fx/card-b' });
  assert.ok('cwd' in got, JSON.stringify(got));
  assert.equal(git(got.cwd, 'rev-parse', '--abbrev-ref', 'HEAD'), 'fx/card-b');
});

test('a submodule that is usable after repair is a warning, not a hold', async (t) => {
  const tmp = mkTmp(t, 'md-hold-verdict-');
  const { repo, scratch } = repoWithSubmodule(tmp);
  const own = path.join(scratch, 'fx-1');
  fs.mkdirSync(own);
  const dir = path.join(own, 'repo-Fx');
  const got = await ensureCardClone({ repo, base: 'lime/local', own, scratchRoots: [scratch], dir, cardId: 'card-a', branch: 'fx/card-a' });
  assert.ok('cwd' in got, JSON.stringify(got));
  const report = { worktree: got.cwd, fixed: [], skipped: [], errors: ['Assets/Lib: pinned commit could not be fetched'] };
  const v = await submoduleVerdict(got.cwd, report);
  assert.deepEqual(v.blocking, [], 'a usable submodule does not block');
  assert.deepEqual(v.warnings, ['Assets/Lib: pinned commit could not be fetched']);
  breakSubmodule(repo, got.cwd);
  const v2 = await submoduleVerdict(got.cwd, report);
  assert.equal(v2.blocking.length, 1, 'an unusable submodule blocks');
});

function queueWith(agentDir, requests) {
  const q = path.join(agentDir, 'unity-requests');
  fs.mkdirSync(q, { recursive: true });
  requests.forEach((r, i) => fs.writeFileSync(path.join(q, `r${i}.json`), typeof r === 'string' ? r : JSON.stringify(r)));
  return agentDir;
}

test('project paths: ~, relative, symlinked and .. resolve the way the broker resolves them', (t) => {
  const tmp = mkTmp(t, 'md-hold-paths-');
  const wt = path.join(tmp, 'Repo-x');
  fs.mkdirSync(path.join(wt, 'Game'), { recursive: true });
  const outside = path.join(tmp, 'outside');
  fs.mkdirSync(path.join(outside, 'Game'), { recursive: true });
  fs.symlinkSync(path.join(wt, 'Game'), path.join(outside, 'link'));
  const home = path.join(tmp, 'home');
  fs.mkdirSync(path.join(home, 'wtdir'), { recursive: true });
  const savedHome = process.env.HOME;
  process.env.HOME = home;
  t.after(() => { process.env.HOME = savedHome; });
  fs.symlinkSync(wt, path.join(home, 'wtdir', 'Repo'));
  const cases = {
    relative: ['Game'],
    absolute: [path.join(wt, 'Game')],
    symlinkIntoWorktree: [path.join(outside, 'link')],
    dotdotInside: ['Game/../Game'],
    dotdotEscapes: ['../outside/Game'],
    tilde: ['~/wtdir/Repo/Game'],
  };
  for (const [name, [project]] of Object.entries(cases)) {
    const agent = queueWith(path.join(tmp, 'agents', name), [{ project }]);
    const expected = !['dotdotEscapes'].includes(name);
    assert.equal(unityQueuedRuns(agent, wt), expected ? 1 : 0, name);
  }
});

test('an empty, non-string or unplaceable project blocks nothing (the broker rejects it)', (t) => {
  const tmp = mkTmp(t, 'md-hold-bad-');
  const wt = path.join(tmp, 'Repo-x');
  fs.mkdirSync(path.join(wt, 'Game'), { recursive: true });
  const cases = {
    empty: { project: '' },
    blank: { project: '   ' },
    missing: { args: ['-quit'] },
    numeric: { project: 42 },
    nonexistent: { project: path.join(wt, 'NoSuchGame') },
  };
  for (const [name, body] of Object.entries(cases)) {
    const agent = queueWith(path.join(tmp, 'agents', name), [body]);
    assert.equal(unityQueuedRuns(agent, wt), 0, name);
  }
  const unreadable = queueWith(path.join(tmp, 'agents', 'unreadable'), ['{ not json']);
  assert.equal(unityQueuedRuns(unreadable, wt), 1, 'an unreadable request cannot be placed, so it counts');
});

test('the hive wiring: queuedRunsFor(hiveRoot) counts the agent\'s folder under the hive, and defers a clone', async (t) => {
  const tmp = mkTmp(t, 'md-hold-wire-');
  const { repo, scratch } = repoWithSubmodule(tmp);
  const own = path.join(scratch, 'fx-1');
  fs.mkdirSync(own);
  const dir = path.join(own, 'repo-Fx');
  const base = { repo, base: 'lime/local', own, scratchRoots: [scratch], dir, cardId: 'card-b' };
  assert.ok('cwd' in await ensureCardClone({ ...base, cardId: 'card-a', branch: 'fx/card-a' }));
  const hive = path.join(tmp, 'hive');
  queueWith(path.join(hive, 'agents', 'fx-1'), [{ project: dir }]);
  const wired = queuedRunsFor(hive);
  assert.equal(wired('fx-1', dir), 1);
  assert.equal(wired('fx-9', dir), 0, 'another agent\'s queue is not counted');
  const got = await ensureCardClone({ ...base, branch: 'fx/card-b', queuedUnityRuns: wired });
  assert.ok(!('cwd' in got), 'the queued run defers the switch');
  assert.match(got.error, /1 Unity runs/);
});
