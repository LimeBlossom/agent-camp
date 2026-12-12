'use strict';

require('../test-support/fixture-identity.cjs');

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const electron = require.resolve('electron');
require.cache[electron] = {
  id: electron, filename: electron, loaded: true,
  exports: { Notification: class { show() {} static isSupported() { return false; } } }
};

const local = loadTs('src/main/localEngine.ts');
const { HiveManager } = loadTs('src/main/hive.ts');
const { gitDirsOf } = loadTs('src/main/gitDirs.ts');
const { jailLoopbackPorts, jailPlan } = loadTs('src/main/agentJail.ts');
const { buildPtyEnv } = loadTs('src/main/ptyEnv.ts');

const TURTWIG = 'turtwig-mx4umf3e';

function initGitRepo(dir, branch = 'lime/local') {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-b', branch], { cwd: dir, stdio: 'ignore' });
  fs.writeFileSync(path.join(dir, 'README.md'), 'init\n');
  execFileSync('git', ['add', 'README.md'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
}

test('step 1: localProfileForAgent keeps Boss on triage and puts jailed local-only workers on worker', () => {
  assert.equal(typeof local.localProfileForAgent, 'function', 'localProfileForAgent must be exported');
  assert.equal(local.localProfileForAgent({ isGod: true, localOnly: false }), 'triage');
  assert.equal(local.localProfileForAgent({ isGod: true, localOnly: true }), 'triage', 'Boss never gets bare Bash even if localOnly');
  assert.equal(local.localProfileForAgent({ isGod: false, localOnly: false }), 'triage');
  assert.equal(local.localProfileForAgent({ isGod: false, localOnly: true }), 'worker');
  assert.equal(local.localProfileForAgent({ localOnly: true }), 'worker');
});

test('step 1: Boss local triage keeps restricted LOCAL_ALLOWED_TOOLS with no bare Bash', () => {
  const mcpPath = '/tmp/boss-mcp.local.json';
  for (const args of [
    local.localSpawnArgs(['--model', 'triage-local', '--permission-mode', 'bypassPermissions', '--dangerously-skip-permissions'], mcpPath),
    local.localSpawnArgs(['--model', 'triage-local', '--permission-mode=auto', '--allowedTools=Bash'], mcpPath, 'triage')
  ]) {
    assert.equal(args[args.indexOf('--permission-mode') + 1], 'dontAsk');
    assert.ok(!args.some((a) => a === 'auto' || a === '--permission-mode=auto' || a === 'bypassPermissions' || a === '--dangerously-skip-permissions'));
    const allowed = args[args.indexOf('--allowedTools') + 1].split(',');
    assert.deepEqual(allowed, local.LOCAL_ALLOWED_TOOLS);
    assert.ok(!allowed.includes('Bash'), 'Boss triage must not allow bare Bash');
    assert.ok(allowed.includes('Bash(hive-ack:*)'));
    assert.ok(allowed.includes('mcp__camp__*'));
    assert.equal(args[args.indexOf('--tools') + 1], local.LOCAL_TOOLS);
    assert.ok(args.includes('--strict-mcp-config'));
    assert.ok(args.includes(`--mcp-config=${mcpPath}`));
  }
});

test('step 1: jailed local developer worker gets bare Bash coding allowlist without cloud Auto mode or bypass', () => {
  assert.ok(Array.isArray(local.LOCAL_WORKER_ALLOWED_TOOLS), 'LOCAL_WORKER_ALLOWED_TOOLS must be exported');
  for (const tool of ['Read', 'Grep', 'Glob', 'Write', 'Edit', 'Bash']) {
    assert.ok(local.LOCAL_WORKER_ALLOWED_TOOLS.includes(tool), `worker allowlist includes ${tool}`);
  }
  assert.ok(!local.LOCAL_WORKER_ALLOWED_TOOLS.includes('mcp__camp__*'), 'workers do not get Boss camp MCP tools');

  const args = local.localSpawnArgs([
    '--model', 'triage-local',
    '--permission-mode', 'auto',
    '--permission-mode=bypassPermissions',
    '--dangerously-skip-permissions',
    '--allow-dangerously-skip-permissions',
    '--allowedTools=Read',
    '--tools=Read',
    '--effort', 'high'
  ], undefined, 'worker');

  assert.equal(args.filter((a) => a === '--permission-mode').length, 1);
  assert.equal(args[args.indexOf('--permission-mode') + 1], 'dontAsk');
  assert.ok(!args.some((a) => a === 'auto' || a === 'bypassPermissions' || a.startsWith('--permission-mode=') || a.includes('dangerously')));
  assert.equal(args.filter((a) => a === '--allowedTools').length, 1);
  assert.deepEqual(args[args.indexOf('--allowedTools') + 1].split(','), local.LOCAL_WORKER_ALLOWED_TOOLS);
  assert.equal(args.filter((a) => a === '--tools').length, 1);
  assert.equal(args[args.indexOf('--tools') + 1], local.LOCAL_TOOLS);
  assert.ok(args.includes('--strict-mcp-config'));
  assert.ok(!args.some((a) => a.startsWith('--mcp-config')));
  assert.ok(args.includes('--effort') && args.includes('high'));
});

test('step 2: local worker settings.json additionalDirectories includes active worktree, symlink realpath, and worktree git dirs (not main tree)', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'md-local-worker-dirs-'));
  const prevScratch = process.env.MD_HIVE_SCRATCH_ROOT;
  t.after(() => {
    if (prevScratch === undefined) delete process.env.MD_HIVE_SCRATCH_ROOT;
    else process.env.MD_HIVE_SCRATCH_ROOT = prevScratch;
    rmTree(base);
  });

  const home = path.join(base, 'harness-home');
  const realScratch = path.join(base, 'real-scratch');
  const linkScratch = path.join(base, 'link-scratch');
  const repo = path.join(base, 'repos', 'munder-difflin');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(realScratch, { recursive: true });
  fs.symlinkSync(realScratch, linkScratch);
  initGitRepo(repo, 'lime/local');

  process.env.MD_HIVE_SCRATCH_ROOT = linkScratch;
  const hive = new HiveManager(() => home);
  fs.mkdirSync(hive.root(), { recursive: true });
  fs.writeFileSync(path.join(hive.root(), 'projects.json'), JSON.stringify([
    { name: 'PokeCamp', repo, base: 'lime/local' }
  ]));
  hive.writeTasks([{
    id: 'local-coding-card',
    title: 'Fix local worker tests',
    status: 'todo',
    assignee: TURTWIG,
    project: 'PokeCamp',
    dependsOn: []
  }]);

  const ownLink = path.join(linkScratch, TURTWIG);
  fs.mkdirSync(ownLink, { recursive: true });

  const inj = await hive.ensureAgent(
    { id: TURTWIG, name: 'Turtwig', provider: 'claude', cwd: ownLink },
    { sandbox: true }
  );
  const settings = JSON.parse(fs.readFileSync(inj.args[inj.args.indexOf('--settings') + 1], 'utf8'));
  const dirs = settings.permissions.additionalDirectories;
  const realCwd = fs.realpathSync(inj.cwd);
  const realOwn = fs.realpathSync(ownLink);
  const gitDirs = gitDirsOf(inj.cwd);

  assert.ok(dirs.includes(inj.cwd), `additionalDirectories includes worktree cwd ${inj.cwd}`);
  assert.ok(dirs.includes(realCwd), `additionalDirectories includes realpath of worktree ${realCwd}`);
  assert.ok(dirs.includes(realOwn), `additionalDirectories includes realpath of agent scratch ${realOwn}`);
  assert.ok(gitDirs.length > 0, 'worktree has git dirs');
  for (const g of gitDirs) {
    assert.ok(dirs.includes(g), `additionalDirectories includes worktree git dir ${g}`);
  }
  assert.ok(!dirs.includes(repo), 'main repo working tree must not be added to writable additionalDirectories');
  assert.deepEqual(settings.sandbox.filesystem.allowWrite, dirs);
});

test('step 2: idle local worker under symlinked scratch root gets both symlink and realpath in additionalDirectories', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'md-local-worker-idle-'));
  const prevScratch = process.env.MD_HIVE_SCRATCH_ROOT;
  t.after(() => {
    if (prevScratch === undefined) delete process.env.MD_HIVE_SCRATCH_ROOT;
    else process.env.MD_HIVE_SCRATCH_ROOT = prevScratch;
    rmTree(base);
  });

  const home = path.join(base, 'harness-home');
  const realScratch = path.join(base, 'real-scratch');
  const linkScratch = path.join(base, 'link-scratch');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(realScratch, { recursive: true });
  fs.symlinkSync(realScratch, linkScratch);

  process.env.MD_HIVE_SCRATCH_ROOT = linkScratch;
  const hive = new HiveManager(() => home);
  const ownLink = path.join(linkScratch, TURTWIG);
  fs.mkdirSync(ownLink, { recursive: true });

  const inj = await hive.ensureAgent(
    { id: TURTWIG, name: 'Turtwig', provider: 'claude', cwd: ownLink },
    { sandbox: false }
  );
  const settings = JSON.parse(fs.readFileSync(inj.args[inj.args.indexOf('--settings') + 1], 'utf8'));
  const dirs = settings.permissions.additionalDirectories;
  assert.ok(dirs.includes(ownLink), 'includes logical scratch path');
  assert.ok(dirs.includes(fs.realpathSync(ownLink)), 'includes realpath of scratch folder');
});

test('step 3: localOnly env and jail isolation remain intact for jailed local workers', (t) => {
  const env = buildPtyEnv(
    { ANTHROPIC_API_KEY: 'sk-ant-real', CLAUDE_CODE_USE_BEDROCK: '1', CLAUDE_CODE_OAUTH_TOKEN: 'oauth' },
    '/bin',
    { ...local.localSpawnEnv(true) },
    'linux',
    { localOnly: true }
  );
  assert.equal(env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:11434');
  assert.equal(env.ANTHROPIC_AUTH_TOKEN, 'ollama');
  assert.equal(env.ANTHROPIC_API_KEY, '');
  assert.equal(env.CLAUDE_LOCAL, '1');
  assert.ok(!Object.keys(env).some((k) => k.startsWith('CLAUDE_CODE_USE_') || k === 'CLAUDE_CODE_OAUTH_TOKEN'));
  assert.deepEqual(jailLoopbackPorts([9876], 'claude', 'http://127.0.0.1:4318', true), []);

  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'md-local-worker-jail-'));
  t.after(() => rmTree(base));
  const home = path.join(base, 'home');
  const hiveRoot = path.join(base, 'hive');
  const agentDir = path.join(hiveRoot, 'agents', TURTWIG);
  const scratchRoot = path.join(base, 'scratch');
  const scratch = path.join(scratchRoot, TURTWIG);
  const runtimeDir = path.join(base, 'runtime');
  const netDir = path.join(base, 'net');
  const repo = path.join(base, 'repo');
  for (const d of [home, agentDir, scratch, runtimeDir, netDir]) fs.mkdirSync(d, { recursive: true });
  initGitRepo(repo, 'lime/local');
  const wt = path.join(scratch, 'munder-difflin-Turtwig');
  execFileSync('git', ['worktree', 'add', '-b', 'turtwig/test', wt], { cwd: repo, stdio: 'ignore' });

  const planned = jailPlan({
    provider: 'claude',
    agentId: TURTWIG,
    home,
    agentDir,
    hiveRoot,
    scratchRoot,
    cwd: wt,
    extraWritable: [],
    runtimeDirs: [runtimeDir],
    mainTrees: [repo],
    net: { dir: netDir, node: '/node', proxyPort: 18080, loopbackPorts: [], localInference: true, privateRelay: true }
  });
  assert.equal(planned.ok, true);
  assert.equal(planned.plan.net.localInference, true);
  assert.deepEqual(planned.plan.net.loopbackPorts, []);
  assert.ok(planned.plan.readOnly.includes(fs.realpathSync(repo)), 'main repo working tree stays read-only in jail');
  for (const g of gitDirsOf(wt)) {
    assert.ok(planned.plan.writable.includes(fs.realpathSync(g)), `worktree git dir ${g} is writable in jail`);
  }
});
