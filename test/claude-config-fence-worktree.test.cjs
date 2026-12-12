'use strict';

require('../test-support/fixture-identity.cjs');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const scratchRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'md-claude-fence-scratch-'));
process.env.MD_HIVE_SCRATCH_ROOT = scratchRoot;
const { HiveManager } = loadTs('src/main/hive.ts');
const { jailPlan } = loadTs('src/main/agentJail.ts');
const { mergeBranch } = loadTs('src/main/campTools.ts');
const { resolveRepoKind } = loadTs('src/main/harnessFfMerge.ts');

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function initRepo(dir, files) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-b', 'main');
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
    git(dir, 'add', rel);
  }
  git(dir, 'commit', '-m', 'init');
}

function makeFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'md-claude-fence-'));
  t.after(() => rmTree(root));
  t.after(() => rmTree(path.join(scratchRoot, 'a1')));

  const home = path.join(root, 'home');
  const hiveRoot = path.join(home, 'hive');
  const claudeConfig = path.join(home, '.claude');
  const projRepo = path.join(root, 'munder-difflin');
  const runtimeDir = path.join(root, 'runtime');
  fs.mkdirSync(hiveRoot, { recursive: true });
  fs.mkdirSync(runtimeDir, { recursive: true });

  initRepo(claudeConfig, {
    'hooks/boss-askme-guard.py': '# guard v1\n',
    'skills/other.md': '# other\n'
  });
  initRepo(projRepo, { 'README.md': 'camp\n' });

  fs.writeFileSync(path.join(hiveRoot, 'projects.json'), JSON.stringify([
    { name: 'PokeCamp', repo: projRepo, base: 'main' }
  ]));

  const prevClaudeConfig = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = claudeConfig;
  t.after(() => {
    if (prevClaudeConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = prevClaudeConfig;
  });

  return { root, home, hiveRoot, claudeConfig, projRepo, runtimeDir };
}

test('card fenced to ~/.claude paths gets a writable claude-config worktree while /home stays read-only', async (t) => {
  const { home, hiveRoot, claudeConfig, runtimeDir } = makeFixture(t);
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home });
  await hive.ensureAgent({ id: 'a1', name: 'Alpha', provider: 'claude', cwd: path.join(home, 'a1') });

  fs.writeFileSync(path.join(hiveRoot, 'tasks.json'), JSON.stringify({
    tasks: [{
      id: 'card-claude-1',
      title: 'Fix boss-askme-guard',
      status: 'doing',
      project: 'PokeCamp',
      assignee: 'a1',
      fence: ['~/.claude/hooks/boss-askme-guard.py']
    }]
  }));

  const ctx = await hive.workerContext(hive.registry().agents.a1, hiveRoot, false);
  const commonDir = fs.realpathSync(git(ctx.cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir'));
  assert.equal(commonDir, fs.realpathSync(path.join(claudeConfig, '.git')),
    'worker worktree should belong to the claude-config repo, not PokeCamp');
  assert.equal(ctx.branch, 'alpha/card-claude-1');

  const agentDir = path.join(hiveRoot, 'agents', 'a1');
  fs.mkdirSync(agentDir, { recursive: true });
  fs.mkdirSync(path.join(scratchRoot, 'a1'), { recursive: true });
  const jp = jailPlan({
    provider: 'claude',
    agentId: 'a1',
    home,
    agentDir,
    hiveRoot,
    scratchRoot,
    cwd: ctx.cwd,
    extraWritable: [],
    runtimeDirs: [runtimeDir],
    mainTrees: []
  });
  assert.equal(jp.ok, true);
  assert.ok(jp.plan.writable.some((w) => fs.realpathSync(ctx.cwd).startsWith(w)), 'worktree is writable');
  assert.ok(jp.plan.writable.includes(fs.realpathSync(path.join(claudeConfig, '.git'))), 'claude-config .git is writable');
  assert.ok(!jp.plan.writable.includes(fs.realpathSync(home)), '/home must stay read-only');
  assert.ok(!jp.plan.writable.includes(fs.realpathSync(claudeConfig)), '~/.claude root must stay read-only');
});

test('mergeBranch merges a ~/.claude-fenced branch onto claude-config main and enforces normalized fence', async (t) => {
  const { home, hiveRoot, claudeConfig } = makeFixture(t);
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home });
  await hive.ensureAgent({ id: 'a1', name: 'Alpha', provider: 'claude', cwd: path.join(home, 'a1') });

  fs.writeFileSync(path.join(hiveRoot, 'tasks.json'), JSON.stringify({
    tasks: [{
      id: 'card-claude-merge',
      title: 'Fix boss-askme-guard',
      status: 'doing',
      project: 'PokeCamp',
      assignee: 'a1',
      fence: ['~/.claude/hooks/boss-askme-guard.py']
    }]
  }));

  const ctx = await hive.workerContext(hive.registry().agents.a1, hiveRoot, false);
  fs.writeFileSync(path.join(ctx.cwd, 'hooks/boss-askme-guard.py'), '# guard v2\n');
  git(ctx.cwd, 'add', 'hooks/boss-askme-guard.py');
  git(ctx.cwd, 'commit', '-m', 'fix guard');

  const okRes = mergeBranch({
    repo: claudeConfig,
    worktree: ctx.cwd,
    branch: ctx.branch,
    target: 'main',
    cardId: 'card-claude-merge',
    hiveRoot
  });
  assert.equal(okRes.ok, true, `expected merge to succeed, got: ${okRes.error}`);
  assert.equal(fs.readFileSync(path.join(claudeConfig, 'hooks/boss-askme-guard.py'), 'utf8'), '# guard v2\n');

  // Out-of-fence edit must still be refused.
  fs.writeFileSync(path.join(ctx.cwd, 'skills/other.md'), '# outside\n');
  git(ctx.cwd, 'add', 'skills/other.md');
  git(ctx.cwd, 'commit', '-m', 'outside fence');

  const badRes = mergeBranch({
    repo: claudeConfig,
    worktree: ctx.cwd,
    branch: ctx.branch,
    target: 'main',
    cardId: 'card-claude-merge',
    hiveRoot
  });
  assert.equal(badRes.ok, false);
  assert.deepEqual(badRes.offendingPaths, ['skills/other.md']);
});

test('mixed fence or non-claude fence stays on the project repo and resolveRepoKind skips claude-config cards', async (t) => {
  const { home, hiveRoot, projRepo } = makeFixture(t);
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home });
  await hive.ensureAgent({ id: 'a1', name: 'Alpha', provider: 'claude', cwd: path.join(home, 'a1') });

  fs.writeFileSync(path.join(hiveRoot, 'tasks.json'), JSON.stringify({
    tasks: [{
      id: 'card-mixed',
      title: 'Mixed fence',
      status: 'doing',
      project: 'PokeCamp',
      assignee: 'a1',
      fence: ['~/.claude/hooks/boss-askme-guard.py', 'src/main/hive.ts']
    }]
  }));

  const ctx = await hive.workerContext(hive.registry().agents.a1, hiveRoot, false);
  const commonDir = fs.realpathSync(git(ctx.cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir'));
  assert.equal(commonDir, fs.realpathSync(path.join(projRepo, '.git')));

  assert.equal(resolveRepoKind({ project: 'PokeCamp', fence: ['~/.claude/hooks/boss-askme-guard.py'] }, ''), null);
  assert.equal(resolveRepoKind({ project: 'PokeCamp', fence: ['src/main/hive.ts'] }, ''), 'Camp');
});
