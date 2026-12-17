'use strict';

require('../test-support/fixture-identity.cjs');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { prepareQueuedCampSuite } = loadTs('src/main/harnessFfMerge.ts');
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

const head = (dir) => git('-C', dir, 'rev-parse', 'HEAD');

function makeStaleRepo(t, { advanceTarget = true } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-ff-rebase-q-'));
  t.after(() => rmTree(tmp));
  const repo = path.join(tmp, 'camp');
  const wt = path.join(tmp, 'wt');
  git('init', '-q', '-b', 'lime/local', repo);
  commit(repo, 'base.txt', 'base');
  const initialBase = head(repo);
  git('-C', repo, 'worktree', 'add', '-q', '-b', 'w1/fix', wt, 'lime/local');
  commit(wt, 'worker.txt', 'worker change');
  const candidate = head(wt);
  let targetHead = initialBase;
  if (advanceTarget) {
    commit(repo, 'main-advance.txt', 'target moved');
    targetHead = head(repo);
  }
  return { tmp, repo, wt, initialBase, targetHead, candidate };
}

test('prepareQueuedCampSuite: symlinked and trailing-slash worktree path matches and rebases', (t) => {
  const { tmp, repo, wt, targetHead, candidate } = makeStaleRepo(t);
  const symWt = path.join(tmp, 'wt-symlink');
  fs.symlinkSync(wt, symWt);

  const out = prepareQueuedCampSuite({
    repo,
    target: 'lime/local',
    branch: 'w1/fix',
    worktree: `${symWt}/`,
    base: targetHead,
    candidate
  });

  assert.ok(!('rebaseFailure' in out), `unexpected rebaseFailure: ${JSON.stringify(out)}`);
  assert.ok(!('result' in out), `unexpected result: ${JSON.stringify(out)}`);
  assert.equal(out.base, targetHead);
  assert.notEqual(out.candidate, candidate);
  assert.equal(git('-C', wt, 'rev-parse', 'HEAD'), out.candidate);
  const isAncestor = spawnSync('git', ['-C', repo, 'merge-base', '--is-ancestor', targetHead, out.candidate]);
  assert.equal(isAncestor.status, 0);
});

test('prepareQueuedCampSuite: dirty worker worktree declines rebase without moving HEAD', (t) => {
  const { repo, wt, targetHead, candidate } = makeStaleRepo(t);
  fs.writeFileSync(path.join(wt, 'untracked.txt'), 'dirty');

  const out = prepareQueuedCampSuite({
    repo,
    target: 'lime/local',
    branch: 'w1/fix',
    worktree: wt,
    base: targetHead,
    candidate
  });

  assert.ok('rebaseFailure' in out, JSON.stringify(out));
  assert.match(out.rebaseFailure, /could not be verified clean/);
  assert.equal(head(wt), candidate);
});

test('prepareQueuedCampSuite: in-progress git operation in worktree declines rebase', (t) => {
  const { repo, wt, targetHead, candidate } = makeStaleRepo(t);
  const mergeHead = git('-C', wt, 'rev-parse', '--path-format=absolute', '--git-path', 'MERGE_HEAD');
  fs.writeFileSync(mergeHead, `${targetHead}\n`);

  const out = prepareQueuedCampSuite({
    repo,
    target: 'lime/local',
    branch: 'w1/fix',
    worktree: wt,
    base: targetHead,
    candidate
  });

  assert.ok('rebaseFailure' in out, JSON.stringify(out));
  assert.match(out.rebaseFailure, /Git operation in progress/);
  assert.equal(head(wt), candidate);
});

test('prepareQueuedCampSuite: branch checked out in main tree declines automatic rebase', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-ff-main-co-'));
  t.after(() => rmTree(tmp));
  const repo = path.join(tmp, 'camp');
  git('init', '-q', '-b', 'lime/local', repo);
  commit(repo, 'base.txt', 'base');
  const otherWt = path.join(tmp, 'other');
  git('-C', repo, 'worktree', 'add', '-q', '-b', 'temp-advance', otherWt, 'lime/local');
  commit(otherWt, 'advance.txt', 'advance');
  const advanced = head(otherWt);
  git('-C', repo, 'switch', '-q', '-c', 'w1/main-checked-out');
  commit(repo, 'worker.txt', 'worker');
  const candidate = head(repo);
  git('-C', repo, 'branch', '-f', 'lime/local', advanced);

  const out = prepareQueuedCampSuite({
    repo,
    target: 'lime/local',
    branch: 'w1/main-checked-out',
    worktree: repo,
    base: advanced,
    candidate
  });

  assert.ok('rebaseFailure' in out, JSON.stringify(out));
  assert.match(out.rebaseFailure, /checked out in its linked worker worktree/);
  assert.equal(head(repo), candidate);
});

test('prepareQueuedCampSuite: candidate moving during queue wait uses the new branch tip', (t) => {
  const { repo, wt, targetHead, candidate } = makeStaleRepo(t);
  commit(wt, 'second-worker.txt', 'moved while queued');
  const movedTip = head(wt);

  const out = prepareQueuedCampSuite({
    repo,
    target: 'lime/local',
    branch: 'w1/fix',
    worktree: wt,
    base: targetHead,
    candidate
  });

  assert.ok(!('rebaseFailure' in out), `unexpected rebaseFailure: ${JSON.stringify(out)}`);
  assert.ok(!('result' in out), `unexpected result: ${JSON.stringify(out)}`);
  assert.equal(out.base, targetHead);
  assert.notEqual(out.candidate, candidate);
  assert.notEqual(out.candidate, movedTip);
  assert.equal(head(wt), out.candidate);
  assert.equal(git('-C', wt, 'show', 'HEAD:second-worker.txt'), 'moved while queued');
  const isAncestor = spawnSync('git', ['-C', repo, 'merge-base', '--is-ancestor', targetHead, out.candidate]);
  assert.equal(isAncestor.status, 0);
});

test('prepareQueuedCampSuite: failed rebase --abort warns to check the worker worktree', () => {
  const repo = '/fake/repo';
  const wt = '/fake/wt';
  const base = '1111111111111111111111111111111111111111';
  const candidate = '2222222222222222222222222222222222222222';
  let statusCalls = 0;

  const mockGit = (_cwd, args) => {
    const cmd = args.join(' ');
    if (cmd === 'rev-parse --verify --quiet refs/heads/lime/local^{commit}') return { status: 0, stdout: `${base}\n`, stderr: '' };
    if (cmd === 'rev-parse --verify --quiet refs/heads/w1/fix^{commit}') return { status: 0, stdout: `${candidate}\n`, stderr: '' };
    if (cmd === `merge-base --is-ancestor ${base} ${candidate}`) return { status: 1, stdout: '', stderr: '' };
    if (cmd === `merge-base ${base} ${candidate}`) return { status: 0, stdout: '0000000000000000000000000000000000000000\n', stderr: '' };
    if (cmd === 'worktree list --porcelain') {
      return {
        status: 0,
        stdout: `worktree ${repo}\nHEAD ${base}\nbranch refs/heads/lime/local\n\nworktree ${wt}\nHEAD ${candidate}\nbranch refs/heads/w1/fix\n`,
        stderr: ''
      };
    }
    if (cmd === 'symbolic-ref -q HEAD') return { status: 0, stdout: 'refs/heads/w1/fix\n', stderr: '' };
    if (cmd === 'status --porcelain') {
      statusCalls += 1;
      return statusCalls === 1
        ? { status: 0, stdout: '', stderr: '' }
        : { status: 0, stdout: 'UU conflict.txt\n', stderr: '' };
    }
    if (args[0] === 'rev-parse' && args[1] === '--path-format=absolute' && args[2] === '--git-path') {
      return { status: 0, stdout: '/nonexistent-git-path-for-test\n', stderr: '' };
    }
    const sub = args[0] === '-c' ? args.slice(2) : args;
    if (sub[0] === 'rebase' && sub[1] === '--abort') {
      return { status: 1, stdout: '', stderr: 'abort failed: lock held' };
    }
    if (sub[0] === 'rebase') {
      return { status: 1, stdout: '', stderr: 'CONFLICT (content): Merge conflict in file.txt' };
    }
    if (cmd === 'rev-parse --verify --quiet HEAD^{commit}') return { status: 0, stdout: `${candidate}\n`, stderr: '' };
    throw new Error(`Unexpected git call: ${cmd}`);
  };

  const out = prepareQueuedCampSuite({
    repo,
    target: 'lime/local',
    branch: 'w1/fix',
    worktree: wt,
    base,
    candidate
  }, mockGit);

  assert.ok('rebaseFailure' in out, JSON.stringify(out));
  assert.match(out.rebaseFailure, /Could not rebase w1\/fix onto lime\/local/);
  assert.match(out.rebaseFailure, /Check the worker worktree before retrying: abort failed: lock held/);
});

test('queueCampSuite: catch fallback records rebaseFailure when preparation throws', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-ff-queue-catch-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  hive.setFfMergeDeps({
    repos: { Camp: home },
    git: () => { throw new Error('git binary exploded'); }
  });

  let captured;
  hive.queueCampSuite(
    {
      repo: home,
      target: 'lime/local',
      branch: 'w1/fix',
      worktree: home,
      base: '11111111',
      candidate: '22222222'
    },
    () => true,
    (evidence) => { captured = evidence; }
  );
  await hive.campSuiteQueue;

  assert.ok(captured && 'rebaseFailure' in captured, JSON.stringify(captured));
  assert.equal(captured.rebaseFailure, 'Camp suite preparation failed: git binary exploded');
});
