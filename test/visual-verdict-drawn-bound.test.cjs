'use strict';

// Card camp-verdict-still-older-than-test-commit: the capture bound is the last commit on the branch
// that changed a drawn file (the carry rule's list), not the head commit.
require('../test-support/fixture-identity.cjs');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');

const BRANCH = 'wally/bound';
const DRAWN = 'Assets/Prefabs/Torch.prefab';
const at = (hour) => `2026-12-20T${hour}:00:00Z`;

function git(cwd, args, hour) {
  const env = hour ? { ...process.env, GIT_AUTHOR_DATE: at(hour), GIT_COMMITTER_DATE: at(hour) } : process.env;
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env }).trim();
}

function commit(repo, hour, files, text = hour) {
  for (const file of files) {
    fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    fs.writeFileSync(path.join(repo, file), `${text}\n`);
    git(repo, ['add', file]);
  }
  git(repo, ['commit', '-m', `at ${hour}`], hour);
  return git(repo, ['rev-parse', 'HEAD']);
}

/** master holds README (10:00); the branch draws a prefab at 12:00. */
function floor(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-bound-'));
  t.after(() => rmTree(home));
  const repo = path.join(home, 'repo');
  fs.mkdirSync(repo);
  git(repo, ['init', '-b', 'master']);
  commit(repo, '10', ['README.md']);
  git(repo, ['checkout', '-b', BRANCH]);
  const drawn = commit(repo, '12', [DRAWN]);

  const hiveDir = path.join(home, 'hive');
  const agents = {
    boss: { id: 'boss', name: 'Boss', role: 'orchestrator (boss)', isGod: true },
    snivy: { id: 'snivy', name: 'Snivy', role: 'Visual Taste Expert, Image Verification' },
    wally: { id: 'wally', name: 'Wally', role: 'Software Developer' }
  };
  for (const id of Object.keys(agents)) {
    for (const dir of ['inbox', 'outbox/.sent', 'outbox/.receipts']) fs.mkdirSync(path.join(hiveDir, 'agents', id, dir), { recursive: true });
  }
  fs.writeFileSync(path.join(hiveDir, 'registry.json'), JSON.stringify({ godId: 'boss', agents }));
  fs.writeFileSync(path.join(hiveDir, 'projects.json'), JSON.stringify({ projects: { Game: { repo, base: 'master' } } }));
  const ledger = path.join(hiveDir, 'tasks.json');
  fs.writeFileSync(ledger, JSON.stringify({ tasks: [{ id: 'c1', title: 'Torch look', status: 'doing', kind: 'splat', assignee: 'wally', project: 'Game', branch: BRANCH, reviewPassed: { repo, worktree: repo, branch: BRANCH, target: 'master', head: drawn } }] }));
  const hive = new HiveManager(() => home);

  const image = (name, hour) => {
    const file = path.join(home, name);
    fs.writeFileSync(file, name);
    fs.utimesSync(file, new Date(at(hour)), new Date(at(hour)));
    return file;
  };
  let sent = 0;
  const send = (imagePath, extra = {}) => {
    const receiptId = `rcpt-${++sent}`;
    const body = { id: 'c1', verdict: 'PASS', head: git(repo, ['rev-parse', BRANCH]), imagePath, question: 'Torch?', depicts: 'none: flame effect', ...extra };
    fs.writeFileSync(path.join(hiveDir, 'agents', 'snivy', 'outbox', `vv-${sent}.json`), JSON.stringify({ to: 'harness', act: 'visual-verdict', receiptId, body }));
    hive.routeOnce();
    return JSON.parse(fs.readFileSync(path.join(hiveDir, 'agents', 'snivy', 'outbox', '.receipts', `${receiptId}.json`), 'utf8'));
  };
  return { repo, drawn, image, send };
}

const applied = (r) => assert.equal(r.outcome, 'applied', JSON.stringify(r));
function refusedFor(r, sha, file) {
  assert.equal(r.outcome, 'refused', JSON.stringify(r));
  assert.match(r.reason, /predates/);
  assert.ok(r.reason.includes(sha.slice(0, 8)), r.reason);
  assert.ok(r.reason.includes(file), r.reason);
}

for (const [name, files] of [
  ['a test-only commit', ['test/torch.test.cjs']],
  ['the .meta of a test file', ['Assets/Tests/Editor/TorchTests.cs.meta']],
  ['a docs and agent rules commit', ['README.md', 'docs/torch.md', '.claude/rules/torch.md']]
]) {
  test(`a still taken before ${name} is accepted`, (t) => {
    const f = floor(t);
    commit(f.repo, '14', files);
    applied(f.send(f.image('still.png', '13')));
  });
}

test('a still older than a drawn change is refused, naming the commit and the file', (t) => {
  const f = floor(t);
  const late = commit(f.repo, '14', [DRAWN]);
  refusedFor(f.send(f.image('still.png', '13')), late, DRAWN);
});

test('past a test commit, the drawn change under it still bounds the still', (t) => {
  const f = floor(t);
  const late = commit(f.repo, '14', [DRAWN]);
  commit(f.repo, '16', ['test/torch.test.cjs']);
  refusedFor(f.send(f.image('old.png', '13')), late, DRAWN);
  applied(f.send(f.image('between.png', '15')));
});

test('a drawn commit remade with the same files keeps its first time under a later test commit', (t) => {
  const f = floor(t);
  git(f.repo, ['commit', '--amend', '--no-edit'], '14');
  commit(f.repo, '15', ['test/torch.test.cjs']);
  applied(f.send(f.image('still.png', '13')));
});

function mergeTarget(f, files) {
  git(f.repo, ['checkout', 'master']);
  commit(f.repo, '11', files);
  git(f.repo, ['checkout', BRANCH]);
  git(f.repo, ['merge', '--no-ff', '--no-edit', 'master'], '14');
  return git(f.repo, ['rev-parse', 'HEAD']);
}

test('a merge of the target that brings in a drawn file bounds the still at the merge', (t) => {
  const f = floor(t);
  const merge = mergeTarget(f, ['Assets/Art/Wall.png']);
  commit(f.repo, '16', ['test/torch.test.cjs']);
  refusedFor(f.send(f.image('old.png', '13')), merge, 'Assets/Art/Wall.png');
  applied(f.send(f.image('after.png', '15')));
});

test('a merge of the target that brings in only tests does not move the bound', (t) => {
  const f = floor(t);
  mergeTarget(f, ['test/other.test.cjs']);
  applied(f.send(f.image('still.png', '13')));
});

test('history git cannot read refuses the verdict', (t) => {
  const f = floor(t);
  commit(f.repo, '14', ['test/torch.test.cjs']);
  const tree = git(f.repo, ['rev-parse', 'master^{tree}']);
  fs.rmSync(path.join(f.repo, '.git', 'objects', tree.slice(0, 2), tree.slice(2)), { force: true });
  const r = f.send(f.image('still.png', '15'));
  assert.equal(r.outcome, 'refused', JSON.stringify(r));
  assert.match(r.reason, /could not read/);
});

test('the blind image follows the same bound as the judged still', (t) => {
  const f = floor(t);
  commit(f.repo, '14', ['test/torch.test.cjs']);
  const object = (blindImagePath) => ({ depicts: 'torch', blindImagePath, referenceImagePath: f.image('photo.png', '09'), comparison: 'Same shape.' });
  refusedFor(f.send(f.image('still.png', '13'), object(f.image('early.png', '11'))), f.drawn, DRAWN);
  // Taken between the drawn and the test commit, it gets past the age check to the image check.
  const r = f.send(f.image('still2.png', '13'), object(f.image('between.png', '13')));
  assert.equal(r.outcome, 'refused', JSON.stringify(r));
  assert.match(r.reason, /8-bit PNG/);
});
