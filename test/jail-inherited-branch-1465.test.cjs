'use strict';
// Card 1465: a card that changes hands keeps its branch (cardBranch), so a worker can hold a card on another
// agent's prefix (Grookey on tepig/task-...). Where the base sits directly in refs/heads, card 3986's pin makes
// refs/heads read-only and grants only the worker's own folder, so every commit on the inherited branch failed with
// "cannot lock ref ... Read-only file system". The jail must grant the ref folder of each branch checked out in the
// agent's own scratch, and a live plan that lacks it must fail jailAllowsWorktreeGit so the session restarts first.
const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync, realpathSync } = require('node:fs');
const { join } = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const { JAILED, liveJailSkip, jailFixtureRoot } = require('../test-support/jail-test-env.cjs');

const { jailPlan, jailArgv, jailAllowsWorktreeGit, JAIL_BWRAP } = loadTs('src/main/agentJail.ts');

const ID = 'grookey-test01';
const git = (cwd, ...args) => spawnSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' });

/** A GT-like repo (base master, directly in refs/heads) with the worker's own-prefix worktree in its scratch. */
function fixture() {
  const root = realpathSync(mkdtempSync(join(jailFixtureRoot(), 'jail-inherited-')));
  const home = join(root, 'home');
  const gameDev = join(root, 'GameDev');
  const main = join(gameDev, 'Game');
  const hive = join(root, 'hive');
  const agentDir = join(hive, 'agents', ID);
  const scratchRoot = join(root, 'scratch');
  const scratch = join(scratchRoot, ID);
  const worktree = join(scratch, 'wt');
  for (const d of [home, main, agentDir, join(hive, 'bin'), scratch]) mkdirSync(d, { recursive: true });
  writeFileSync(join(main, 'a.txt'), 'a\n');
  git(main, 'init', '-q', '-b', 'master');
  git(main, 'add', '.');
  git(main, 'commit', '-q', '-m', 'init');
  git(main, 'checkout', '-q', '-b', 'side');
  git(main, 'worktree', 'add', '-q', '-b', 'grookey/fix', worktree, 'master');
  const add = (dir, branch) => { const r = git(main, 'worktree', 'add', '-q', '-b', branch, dir, 'master'); assert.equal(r.status, 0, r.stderr); return dir; };
  return { root, home, gameDev, main, hive, agentDir, scratchRoot, scratch, worktree, add };
}

function planFor(f, cwd = f.worktree) {
  const r = jailPlan({
    provider: 'claude', agentId: ID, home: f.home, agentDir: f.agentDir, hiveRoot: f.hive,
    scratchRoot: f.scratchRoot, cwd, extraWritable: [f.gameDev], runtimeDirs: [],
    mainTrees: [f.main], baseRefs: [{ repo: f.main, base: 'master' }]
  });
  assert.equal(r.ok, true, r.error);
  return r.plan;
}
const heads = (f, ...p) => join(f.main, '.git', 'refs', 'heads', ...p);

test('the jail grants the ref folder of an inherited branch checked out in the worker scratch, not one outside it', () => {
  const f = fixture();
  try {
    const inherited = f.add(join(f.scratch, 'Game-2149fu'), 'tepig/task-2149fu-tautology');
    f.add(join(f.root, 'elsewhere'), 'pip/task-9');
    const plan = planFor(f, inherited);
    assert.ok(plan.baseRefOwn.includes(heads(f, 'grookey')), 'own prefix still granted');
    assert.ok(plan.baseRefOwn.includes(heads(f, 'tepig')), 'inherited prefix granted');
    assert.ok(!plan.baseRefOwn.includes(heads(f, 'pip')), 'a checkout outside the scratch grants nothing');
    assert.ok(plan.baseRefsReadOnly.includes(heads(f)), 'the base stays pinned');
    assert.equal(jailAllowsWorktreeGit(plan, inherited), true);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test('a live plan built before a card on another prefix arrived does not allow its worktree, so the session restarts first', () => {
  const f = fixture();
  try {
    const plan = planFor(f);
    const mine = f.add(join(f.scratch, 'Game-5'), 'grookey/task-5');
    const inherited = f.add(join(f.scratch, 'Game-2489'), 'tepig/task-2489');
    assert.equal(jailAllowsWorktreeGit(plan, mine), true, 'own prefix needs no restart');
    assert.equal(jailAllowsWorktreeGit(plan, inherited), false, 'inherited prefix is read-only in this plan');
    assert.equal(jailAllowsWorktreeGit(planFor(f, inherited), inherited), true, 'the rebuilt jail allows it');
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

const bwrapWorks = existsSync(JAIL_BWRAP) && spawnSync(JAIL_BWRAP, ['--ro-bind', '/', '/', 'true']).status === 0;

test('live: a jailed worker commits on an inherited branch and still cannot move the base', { skip: liveJailSkip(JAILED, bwrapWorks) }, () => {
  const f = fixture();
  try {
    const inherited = f.add(join(f.scratch, 'Game-2149fu'), 'tepig/task-2149fu-tautology');
    const plan = planFor(f, inherited);
    const run = (script) => spawnSync(JAIL_BWRAP, jailArgv(plan, ['/bin/sh', '-c', script]), { encoding: 'utf8', cwd: inherited });
    const G = 'git -c user.name=t -c user.email=t@t';
    const own = run(`${G} commit -q --allow-empty -m inherited`);
    assert.equal(own.status, 0, own.stderr);
    assert.notEqual(run(`${G} update-ref refs/heads/master HEAD`).status, 0, 'base still pinned');
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test('known limit: an inherited prefix grants the whole folder, never another prefix or the base', () => {
  const f = fixture();
  try {
    const inherited = f.add(join(f.scratch, 'Game-2149fu'), 'tepig/task-2149fu');
    f.add(join(f.root, 'elsewhere'), 'pip/task-9');
    const plan = planFor(f, inherited);
    assert.ok(plan.baseRefOwn.includes(heads(f, 'tepig')), 'folder grant (a per-branch bind cannot work: git renames <branch>.lock in it)');
    assert.ok(!plan.baseRefOwn.includes(heads(f, 'pip')), 'no grant for a prefix checked out outside the scratch');
    assert.ok(!plan.baseRefOwn.includes(heads(f)), 'refs/heads itself is never granted');
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test('live: sibling under the inherited prefix is writable, another prefix and the base are not', { skip: liveJailSkip(JAILED, bwrapWorks) }, () => {
  const f = fixture();
  try {
    const inherited = f.add(join(f.scratch, 'Game-2149fu'), 'tepig/task-2149fu');
    f.add(join(f.root, 'elsewhere'), 'pip/task-9');
    const plan = planFor(f, inherited);
    const run = (script) => spawnSync(JAIL_BWRAP, jailArgv(plan, ['/bin/sh', '-c', script]), { encoding: 'utf8', cwd: inherited });
    assert.equal(run('git update-ref refs/heads/tepig/other-card HEAD').status, 0, 'known limit: sibling writable');
    assert.notEqual(run('git update-ref refs/heads/pip/task-9 HEAD').status, 0, 'another agent prefix read-only');
    assert.notEqual(run('git update-ref refs/heads/master HEAD').status, 0, 'base pinned');
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});
