'use strict';

// Card 2505: a worker jail reaches no host socket or file that runs code or opens network outside it.
// The hardening is card 2449's (hidden /run, read-only git hooks and config, private shell snapshots),
// now the worker default. Plan tests read the bwrap argv; the live test runs a real jail.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { join } = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const { liveJailSkip, jailFixtureRoot } = require('../test-support/jail-test-env.cjs');
const { effective } = require('../test-support/jail-mounts.cjs');

const { jailPlan, jailArgv, JAIL_BWRAP, jailRaceHooks } = loadTs('src/main/agentJail.ts');
const UID = process.getuid();
const haveBwrap = fs.existsSync(JAIL_BWRAP);

function fixture() {
  const base = fs.realpathSync(fs.mkdtempSync(join(jailFixtureRoot(), 'worker-jail-test-')));
  const home = join(base, 'home');
  const hive = join(base, 'hive');
  const agentDir = join(hive, 'agents', 'pika-1');
  const scratchRoot = join(base, 'scratch');
  const repo = join(base, 'projects', 'Game');
  const runtimeDir = join(base, 'run-user');
  const wt = join(scratchRoot, 'pika-1', 'wt');
  for (const d of [join(home, '.ssh'), join(home, '.claude', 'shell-snapshots'), join(agentDir, 'outbox'), join(hive, 'bin'), join(hive, 'research'),
    join(scratchRoot, 'pika-1'), repo, join(repo, '.git', 'hooks'), join(repo, '.git', 'objects'), join(repo, '.git', 'refs', 'heads'),
    join(repo, '.git', 'worktrees'), join(runtimeDir, 'cc-usage'), wt]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(join(repo, '.git', 'config'), '[core]\n');
  fs.writeFileSync(join(repo, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\n');
  fs.writeFileSync(join(wt, '.git'), 'gitdir: ' + join(repo, '.git', 'worktrees', 'wt') + '\n');
  return { base, home, hive, agentDir, scratchRoot, repo, runtimeDir, wt };
}

const cleanup = (t, f) => t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));

function workerPlan(f) {
  return jailPlan({
    provider: 'claude', agentId: 'pika-1', home: f.home, agentDir: f.agentDir, hiveRoot: f.hive, scratchRoot: f.scratchRoot,
    cwd: f.wt, extraWritable: [], runtimeDirs: [], mainTrees: [f.repo], runtimeDir: f.runtimeDir
  });
}

test('a worker jail hides /run (both buses, systemd user manager, resolved), keeping only cc-usage', (t) => {
  const f = fixture();
  cleanup(t, f);
  const r = workerPlan(f);
  assert.equal(r.ok, true, r.error);
  const argv = jailArgv(r.plan, ['true']);
  for (const p of ['/run/user/' + UID + '/bus', '/run/dbus/system_bus_socket', '/run/systemd/resolve/stub-resolv.conf', '/run/systemd/private']) {
    assert.equal(effective(argv, p), 'hidden', p);
  }
  assert.equal(effective(argv, join(f.runtimeDir, 'cc-usage', 'usage.json')), 'write');
});

// The jail mounts no display socket, so a display variable in it names a server nothing can reach.
const DISPLAY_VARS = ['DISPLAY', 'WAYLAND_DISPLAY'];

test('a worker jail mounts no display socket and drops both display variables', (t) => {
  const f = fixture();
  cleanup(t, f);
  const r = workerPlan(f);
  assert.equal(r.ok, true, r.error);
  const argv = jailArgv(r.plan, ['true']);
  for (const p of ['/tmp/.X11-unix/X0', '/run/user/' + UID + '/wayland-0']) assert.equal(effective(argv, p), 'hidden', p);
  const options = argv.slice(0, argv.indexOf('--'));
  for (const name of DISPLAY_VARS) {
    assert.ok(options.some((x, i) => x === '--unsetenv' && options[i + 1] === name), name + ' dropped');
    assert.ok(!options.some((x, i) => x === '--setenv' && options[i + 1] === name), name + ' not set again');
  }
});

test('live worker jail: a display set outside is not in the environment inside', { skip: liveJailSkip(undefined, haveBwrap) }, (t) => {
  const f = fixture();
  cleanup(t, f);
  const r = workerPlan(f);
  assert.equal(r.ok, true, r.error);
  const out = spawnSync(JAIL_BWRAP, jailArgv(r.plan, ['sh', '-c', 'echo "${DISPLAY-unset} ${WAYLAND_DISPLAY-unset}"']),
    { encoding: 'utf8', env: { ...process.env, DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0' } });
  assert.equal(out.status, 0, out.stderr);
  assert.equal(out.stdout.trim(), 'unset unset');
});

test('a worker gets a private shell-snapshots dir, never the host one', (t) => {
  const f = fixture();
  cleanup(t, f);
  const r = workerPlan(f);
  assert.equal(r.ok, true, r.error);
  assert.equal(effective(jailArgv(r.plan, ['true']), join(f.home, '.claude', 'shell-snapshots', 'snapshot-bash.sh')), 'hidden');
});

test('a worker cannot write a main repo git hooks or config, but objects, refs and worktrees stay writable', (t) => {
  const f = fixture();
  cleanup(t, f);
  const r = workerPlan(f);
  assert.equal(r.ok, true, r.error);
  const argv = jailArgv(r.plan, ['true']);
  for (const p of [join(f.repo, '.git', 'hooks', 'pre-commit'), join(f.repo, '.git', 'hooks', 'new-hook'), join(f.repo, '.git', 'config')]) {
    assert.equal(effective(argv, p), 'read', p);
  }
  for (const p of [join(f.repo, '.git', 'objects', 'ab'), join(f.repo, '.git', 'refs', 'heads', 'b'), join(f.repo, '.git', 'worktrees', 'wt', 'HEAD'),
    join(f.wt, 'a.txt'), join(f.hive, 'research', 'n.md')]) {
    assert.equal(effective(argv, p), 'write', p);
  }
});

// Card 3240: a review worktree removed between the jail listing .git/worktrees and binding its config must not refuse the spawn.
function addWorktreeAdmin(f, name, withConfig) {
  const dir = join(f.repo, '.git', 'worktrees', name);
  fs.mkdirSync(dir, { recursive: true });
  if (withConfig) fs.writeFileSync(join(dir, 'config'), '[core]\n');
  return dir;
}

test('a worktree admin dir removed after the listing is skipped; the remaining git meta stays read-only', (t) => {
  const f = fixture();
  cleanup(t, f);
  const gone = addWorktreeAdmin(f, 'rv', true);
  jailRaceHooks.afterWorktreeListing = () => fs.rmSync(gone, { recursive: true, force: true });
  t.after(() => { jailRaceHooks.afterWorktreeListing = undefined; });
  const r = workerPlan(f);
  assert.equal(r.ok, true, r.error);
  const argv = jailArgv(r.plan, ['true']);
  for (const p of [join(f.repo, '.git', 'config'), join(f.repo, '.git', 'hooks', 'pre-commit')]) assert.equal(effective(argv, p), 'read', p);
  assert.equal(fs.existsSync(gone), false, 'the jail must not recreate the removed entry');
});

test('a worktree admin dir that exists but has no config still refuses the spawn', (t) => {
  const f = fixture();
  cleanup(t, f);
  addWorktreeAdmin(f, 'broken', false);
  const r = workerPlan(f);
  assert.equal(r.ok, false);
  assert.match(r.error, /cannot be made read-only/);
});

// Card 2507: a submodule's git dir (<gitdir>/modules/**, nested too) has its own hooks and config, which unjailed git runs.
const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
function git(cwd, ...args) {
  const r = spawnSync('git', ['-c', 'protocol.file.allow=always', '-c', 'init.defaultBranch=main', ...args], { cwd, env: GIT_ENV, encoding: 'utf8' });
  assert.equal(r.status, 0, 'git ' + args.join(' ') + ': ' + r.stderr);
}
function commitedRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init');
  fs.writeFileSync(join(dir, 'f.txt'), 'x');
  git(dir, 'add', '.');
  git(dir, 'commit', '-m', 'init');
  return dir;
}
// Real `git submodule add`: "sub" (holding its own "inner" submodule), and "deep/name" at a nested path.
function addSubmodules(f) {
  const src = join(f.base, 'sources');
  const inner = commitedRepo(join(src, 'inner'));
  const sub = commitedRepo(join(src, 'sub'));
  git(sub, 'submodule', 'add', inner, 'inner');
  git(sub, 'commit', '-m', 'add inner');
  const other = commitedRepo(join(src, 'other'));
  git(f.repo, 'init');
  fs.writeFileSync(join(f.repo, 'f.txt'), 'x');
  git(f.repo, 'add', '.');
  git(f.repo, 'commit', '-m', 'init');
  git(f.repo, 'submodule', 'add', sub, 'sub');
  git(f.repo, 'submodule', 'add', other, join('deep', 'name'));
  git(f.repo, 'submodule', 'update', '--init', '--recursive');
  const mods = join(f.repo, '.git', 'modules');
  const dirs = [join(mods, 'sub'), join(mods, 'deep', 'name'), join(mods, 'sub', 'modules', 'inner')];
  for (const m of dirs) {
    assert.ok(fs.existsSync(join(m, 'HEAD')), 'real submodule git dir ' + m);
    for (const d of ['hooks', 'objects', join('refs', 'heads')]) fs.mkdirSync(join(m, d), { recursive: true });
    fs.writeFileSync(join(m, 'hooks', 'pre-commit'), '#!/bin/sh\n');
  }
  return dirs;
}

test('a worker cannot write any submodule git dir hooks or config, nested ones included; objects and refs stay writable', (t) => {
  const f = fixture();
  cleanup(t, f);
  const mods = addSubmodules(f);
  const r = workerPlan(f);
  assert.equal(r.ok, true, r.error);
  const argv = jailArgv(r.plan, ['true']);
  for (const m of mods) {
    for (const p of [join(m, 'hooks', 'pre-commit'), join(m, 'hooks', 'new-hook'), join(m, 'config')]) assert.equal(effective(argv, p), 'read', p);
    for (const p of [join(m, 'objects', 'ab'), join(m, 'refs', 'heads', 'b')]) assert.equal(effective(argv, p), 'write', p);
  }
});

test('the jail refuses to spawn when a git dir hooks folder cannot be made read-only', (t) => {
  const f = fixture();
  cleanup(t, f);
  const [sub] = addSubmodules(f);
  fs.rmSync(join(sub, 'hooks'), { recursive: true, force: true });
  fs.writeFileSync(join(sub, 'hooks'), 'a file, not a folder');
  const r = workerPlan(f);
  assert.equal(r.ok, false);
  assert.match(r.error, /read-only/);
});

// ---- live: a real worker jail ----

test('live worker jail: no systemd-run, no buses, no resolved, snapshot writes stay private, hooks and config refused', { skip: liveJailSkip(undefined, haveBwrap) }, (t) => {
  const f = fixture();
  cleanup(t, f);
  const r = workerPlan(f);
  assert.equal(r.ok, true, r.error);
  const snap = join(f.home, '.claude', 'shell-snapshots', 'snapshot-bash.sh');
  const script = [
    'fail() { echo "ESCAPE: $1"; exit 3; }',
    'systemd-run --user --pipe --wait true >/dev/null 2>&1 && fail systemd-run',
    'test -S /run/user/' + UID + '/bus && fail session-bus',
    'test -S /run/dbus/system_bus_socket && fail system-bus',
    'test -e /run/systemd/resolve && fail resolved',
    'echo x > ' + snap + ' || fail snapshot-dir-unwritable',
    'echo x >> ' + join(f.repo, '.git', 'hooks', 'pre-commit') + ' 2>/dev/null && fail hooks-write',
    'echo x > ' + join(f.repo, '.git', 'hooks', 'post-merge') + ' 2>/dev/null && fail hooks-new',
    'echo x >> ' + join(f.repo, '.git', 'config') + ' 2>/dev/null && fail config-write',
    'echo x > ' + join(f.repo, '.git', 'refs', 'heads', 'b') + ' || fail refs-unwritable',
    'echo x > ' + join(f.runtimeDir, 'cc-usage', 'u.json') + ' || fail cc-usage-unwritable',
    'echo ok'
  ].join('\n');
  const out = spawnSync(JAIL_BWRAP, jailArgv(r.plan, ['sh', '-c', script]).slice(0), { encoding: 'utf8' });
  assert.equal(out.status, 0, out.stdout + out.stderr);
  assert.match(out.stdout, /ok/);
  assert.ok(!fs.existsSync(snap), 'the snapshot write landed in the host dir');
  assert.equal(fs.readFileSync(join(f.repo, '.git', 'config'), 'utf8'), '[core]\n');
});

test('live worker jail: commit, branch and a new worktree still work through a main repo with read-only hooks and config', { skip: liveJailSkip(undefined, haveBwrap) }, (t) => {
  const f = fixture();
  cleanup(t, f);
  fs.rmSync(join(f.repo, '.git'), { recursive: true, force: true });
  const git = (cwd, ...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd, encoding: 'utf8' });
  assert.equal(git(f.repo, 'init', '-q', '-b', 'main').status, 0);
  fs.writeFileSync(join(f.repo, 'a.txt'), 'a');
  git(f.repo, 'add', 'a.txt');
  assert.equal(git(f.repo, 'commit', '-qm', 'init').status, 0);
  fs.rmSync(f.wt, { recursive: true, force: true });
  const r = workerPlan({ ...f, wt: join(f.scratchRoot, 'pika-1') });
  const wt = join(f.scratchRoot, 'pika-1', 'wt');
  assert.equal(r.ok, true, r.error);
  const script = [
    'set -e',
    'g() { git -c user.name=t -c user.email=t@t "$@"; }',
    'g -C ' + f.repo + ' worktree add -q -b work/x ' + wt,
    'cd ' + wt,
    'echo b > b.txt && g add b.txt && g commit -qm work',
    'g branch other',
    'g tag v1',
    'echo ok'
  ].join('\n');
  const out = spawnSync(JAIL_BWRAP, jailArgv(r.plan, ['sh', '-c', script]), { encoding: 'utf8' });
  assert.equal(out.status, 0, out.stdout + out.stderr);
  assert.match(git(f.repo, 'log', '--oneline', 'work/x').stdout, /work/);
});

test('a worktree admin dir removed while the plan is built stays removed', (t) => {
  const f = fixture();
  cleanup(t, f);
  const gone = join(f.repo, '.git', 'worktrees', 'gone');
  fs.mkdirSync(gone);
  const realExists = fs.existsSync;
  // The removal lands between the listing and the hooks folder being made.
  fs.existsSync = (p) => { if (p === join(gone, 'commondir')) fs.rmSync(gone, { recursive: true, force: true }); return realExists(p); };
  t.after(() => { fs.existsSync = realExists; });
  workerPlan(f);
  fs.existsSync = realExists;
  assert.equal(fs.existsSync(gone), false, 'mkdir recreated the removed worktree admin dir');
});

test('a worktree admin dir removed after the exists check does not refuse the spawn', (t) => {
  const f = fixture();
  cleanup(t, f);
  const gone = join(f.repo, '.git', 'worktrees', 'gone');
  fs.mkdirSync(gone);
  const realMkdir = fs.mkdirSync;
  // The removal lands between the exists check and the hooks folder being bound.
  fs.mkdirSync = (p, ...rest) => { if (p === join(gone, 'hooks')) fs.rmSync(gone, { recursive: true, force: true }); return realMkdir(p, ...rest); };
  t.after(() => { fs.mkdirSync = realMkdir; });
  const plan = workerPlan(f);
  fs.mkdirSync = realMkdir;
  assert.equal(plan.ok, true, plan.error);
  assert.equal(fs.existsSync(gone), false);
});
