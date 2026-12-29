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

test('claude-config merge: no branch merge reaches main', async (t) => {
  const { home, hiveRoot, claudeConfig } = makeFixture(t);
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home });
  const wt = path.join(scratchRoot, 'a1', 'by-hand');
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  git(claudeConfig, 'worktree', 'add', '-q', '-b', 'alpha/card', wt);
  fs.writeFileSync(path.join(wt, 'hooks/boss-askme-guard.py'), '# guard v2\n');
  git(wt, 'commit', '-qam', 'fix guard');
  const head = git(claudeConfig, 'rev-parse', 'main');

  const cards = { 'in-the-fence': ['~/.claude/hooks/boss-askme-guard.py'], 'no-fence': undefined };
  fs.writeFileSync(path.join(hiveRoot, 'tasks.json'), JSON.stringify({
    tasks: Object.entries(cards).map(([id, fence]) => ({ id, title: id, status: 'doing', project: 'PokeCamp', assignee: 'a1', ...(fence ? { fence } : {}) }))
  }));
  for (const cardId of Object.keys(cards)) {
    const res = mergeBranch({ repo: claudeConfig, worktree: wt, branch: 'alpha/card', target: 'main', cardId, hiveRoot });
    assert.equal(res.ok, false, cardId);
    assert.match(String(res.error), /~\/\.claude|claude-config/, cardId);
    assert.equal(git(claudeConfig, 'rev-parse', 'main'), head, cardId);
  }
  assert.equal(fs.readFileSync(path.join(claudeConfig, 'hooks/boss-askme-guard.py'), 'utf8'), '# guard v1\n');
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
