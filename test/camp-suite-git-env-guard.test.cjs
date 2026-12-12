'use strict';

/**
 * Guard tests for card task-20261206024049-2022:
 * 1. Running culprit git-using tests (boss-push-guard.test.cjs) with GIT_DIR set to a
 *    throwaway repo must not flip core.bare=true or alter that repo's .git/config.
 * 2. Auto-merge (runCampMergeSuite) and preflight (mergePreflight nodeSuite & testCommand)
 *    suite runs must strip GIT_DIR, GIT_WORK_TREE, GIT_INDEX_FILE, and GIT_COMMON_DIR.
 * 3. runCampMergeSuite must check core.bare on the target repo after the suite and before
 *    the merge, restore core.bare=false if it flipped, and log a loud error naming the suite run.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { runCampMergeSuite } = loadTs('src/main/campMergeSuite.ts');
const { mergePreflight } = loadTs('src/main/mergePreflight.ts');

const STRIPPED_GIT_VARS = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR'];

// The child test file takes ~2 s on an idle machine and 17-30 s with eight copies of it on a loaded one (measured, load ~50),
// so a 60 s kill made the parent fail on a slow host. This ceiling only catches a hung child.
const CHILD_TEST_FILE_CEILING_MS = 600_000;

function cleanGitEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  for (const k of STRIPPED_GIT_VARS) delete env[k];
  return env;
}

function git(cwd, ...args) {
  const r = spawnSync('git', ['-C', cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], {
    encoding: 'utf8',
    env: cleanGitEnv()
  });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr || r.stdout}`);
  return r.stdout.trim();
}

function put(dir, rel, text) {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
}

function withPoisonedGitEnv(t, targetRepo) {
  const saved = {};
  for (const k of STRIPPED_GIT_VARS) saved[k] = process.env[k];
  t.after(() => {
    for (const k of STRIPPED_GIT_VARS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });
  process.env.GIT_DIR = path.join(targetRepo, '.git');
  process.env.GIT_WORK_TREE = targetRepo;
  process.env.GIT_INDEX_FILE = path.join(targetRepo, '.git', 'index');
  process.env.GIT_COMMON_DIR = path.join(targetRepo, '.git');
}

test('boss-push-guard.test.cjs with GIT_DIR set does not flip core.bare on an external repo', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-git-env-guard-'));
  t.after(() => rmTree(tmp));
  const externalRepo = path.join(tmp, 'external-repo');
  fs.mkdirSync(externalRepo, { recursive: true });
  git(externalRepo, 'init', '-q', '-b', 'main');
  put(externalRepo, 'README.md', 'hello\n');
  git(externalRepo, 'add', 'README.md');
  git(externalRepo, 'commit', '-qm', 'init');

  const configPath = path.join(externalRepo, '.git', 'config');
  const configBefore = fs.readFileSync(configPath, 'utf8');
  assert.equal(git(externalRepo, 'config', '--bool', 'core.bare'), 'false');

  const childEnv = {
    ...process.env,
    GIT_DIR: path.join(externalRepo, '.git'),
    GIT_WORK_TREE: externalRepo
  };
  delete childEnv.NODE_TEST_CONTEXT;
  delete childEnv.NODE_OPTIONS;

  const repoRoot = path.resolve(__dirname, '..');
  const res = spawnSync(process.execPath, ['--test', 'test/boss-push-guard.test.cjs'], {
    cwd: repoRoot,
    env: childEnv,
    encoding: 'utf8',
    timeout: CHILD_TEST_FILE_CEILING_MS
  });

  const bareAfter = git(externalRepo, 'config', '--bool', 'core.bare');
  const configAfter = fs.readFileSync(configPath, 'utf8');
  assert.equal(bareAfter, 'false', `external repo core.bare flipped to ${bareAfter}`);
  assert.equal(configAfter, configBefore, 'external repo .git/config was modified');
  assert.equal(res.status, 0, `boss-push-guard.test.cjs failed:\n${res.stdout}\n${res.stderr}`);
});

test('runCampMergeSuite strips GIT_DIR, GIT_WORK_TREE, GIT_INDEX_FILE and GIT_COMMON_DIR from child env', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-suite-env-'));
  t.after(() => rmTree(tmp));
  const externalRepo = path.join(tmp, 'external');
  fs.mkdirSync(externalRepo, { recursive: true });
  git(externalRepo, 'init', '-q', '-b', 'main');

  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  put(repo, '.gitignore', 'node_modules\n');
  put(repo, 'base.txt', 'base\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'base');
  const base = git(repo, 'rev-parse', 'HEAD');
  put(repo, 'node_modules/stub/index.js', 'module.exports = {};');

  put(repo, 'test/env.test.cjs', [
    "const test = require('node:test');",
    "const assert = require('node:assert/strict');",
    "test('no inherited GIT_* env vars', () => {",
    "  for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR']) {",
    "    assert.equal(process.env[k], undefined, `${k} leaked into suite child env`);",
    '  }',
    '});',
    ''
  ].join('\n'));
  git(repo, 'add', 'test/env.test.cjs');
  git(repo, 'commit', '-qm', 'add env test');
  const candidate = git(repo, 'rev-parse', 'HEAD');

  withPoisonedGitEnv(t, externalRepo);

  const result = await runCampMergeSuite({ repo, candidate, base });
  assert.equal(result.ok, true, result.ok ? '' : result.reason);
});

test('mergePreflight strips GIT_DIR, GIT_WORK_TREE, GIT_INDEX_FILE and GIT_COMMON_DIR in nodeSuite and testCommand', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-pf-git-env-'));
  t.after(() => rmTree(tmp));
  const externalRepo = path.join(tmp, 'external');
  fs.mkdirSync(externalRepo, { recursive: true });
  git(externalRepo, 'init', '-q', '-b', 'main');

  const repo = path.join(tmp, 'repo');
  const wt = path.join(tmp, 'wt');
  fs.mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  put(repo, '.gitignore', 'node_modules\n');
  put(repo, 'a.txt', 'a\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'base');
  put(repo, 'node_modules/typescript/index.js', 'module.exports = {};');
  git(repo, 'worktree', 'add', '-q', '-b', 'feat', wt, 'main');
  put(wt, 'test/env.test.cjs', [
    "const test = require('node:test');",
    "const assert = require('node:assert/strict');",
    "test('no inherited GIT_* env vars', () => {",
    "  for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR']) {",
    "    assert.equal(process.env[k], undefined, `${k} leaked into preflight child env`);",
    '  }',
    '});',
    ''
  ].join('\n'));
  git(wt, 'add', '.');
  git(wt, 'commit', '-qm', 'feat');

  withPoisonedGitEnv(t, externalRepo);

  const nodeRes = mergePreflight({ repo, worktree: wt, branch: 'feat', target: 'main', nodeSuite: true });
  const nodeTests = nodeRes.checks.find((c) => c.name === 'tests');
  assert.equal(nodeTests?.status, 'pass', nodeTests?.detail);

  const cmdRes = mergePreflight({
    repo,
    worktree: wt,
    branch: 'feat',
    target: 'main',
    testCommand: `${JSON.stringify(process.execPath)} -e "for (const k of ['GIT_DIR','GIT_WORK_TREE','GIT_INDEX_FILE','GIT_COMMON_DIR']) if (process.env[k] !== undefined) process.exit(1)"`
  });
  const cmdTests = cmdRes.checks.find((c) => c.name === 'tests');
  assert.equal(cmdTests?.status, 'pass', cmdTests?.detail);
});

test('runCampMergeSuite restores core.bare=false and logs a loud error if the suite flips core.bare=true', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-suite-bare-restore-'));
  t.after(() => rmTree(tmp));
  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  put(repo, '.gitignore', 'node_modules\n');
  put(repo, 'base.txt', 'base\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'base');
  const base = git(repo, 'rev-parse', 'HEAD');
  put(repo, 'node_modules/stub/index.js', 'module.exports = {};');

  put(repo, 'test/flip-bare.test.cjs', [
    "const test = require('node:test');",
    "const { execFileSync } = require('node:child_process');",
    "test('simulates rogue test flipping core.bare on target repo', () => {",
    `  execFileSync('git', ['-C', ${JSON.stringify(repo)}, 'config', 'core.bare', 'true']);`,
    '});',
    ''
  ].join('\n'));
  git(repo, 'add', 'test/flip-bare.test.cjs');
  git(repo, 'commit', '-qm', 'add flip test');
  const candidate = git(repo, 'rev-parse', 'HEAD');

  const errors = [];
  const origError = console.error;
  console.error = (...args) => errors.push(args.map(String).join(' '));
  t.after(() => { console.error = origError; });

  const callbacks = [];
  const result = await runCampMergeSuite({ repo, candidate, base }, {
    onCoreBareRestored: (info) => callbacks.push(info)
  });

  assert.equal(result.ok, true, result.ok ? '' : result.reason);
  assert.equal(git(repo, 'config', '--bool', 'core.bare'), 'false', 'core.bare must be restored to false');
  assert.equal(callbacks.length, 1, 'onCoreBareRestored callback must fire');
  assert.equal(callbacks[0].restored, true);
  assert.ok(errors.some((e) => /core\.bare/.test(e) && e.includes(repo) && e.includes(candidate.slice(0, 8))), `expected loud console.error naming suite run, got: ${JSON.stringify(errors)}`);
});
