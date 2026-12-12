'use strict';

// Card task-20261206005949-2007: a merge with no cardId still records its merge on the card that owns the branch.
// The card is the one whose branch, resolvedBranch or testsReady branch names it, else the one whose id ends the
// branch name (<worker>/<cardId>). No match, or two matches, records nothing and says why in the result.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { mergeBranch, resolveMergeCard } = loadTs('src/main/campTools.ts');

const git = (repo, ...args) => {
  const r = spawnSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', '-C', repo, ...args], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
};
const commit = (dir, file) => {
  fs.writeFileSync(path.join(dir, file), file);
  git(dir, 'add', file);
  git(dir, 'commit', '-qm', file);
};

test('resolveMergeCard finds the card whose branch field names the branch', () => {
  const tasks = [
    { id: 'card-a', branch: 'other/x' },
    { id: 'card-b', branch: 'grookey/task-1' },
  ];
  const r = resolveMergeCard(tasks, 'grookey/task-1');
  assert.equal(r.cardId, 'card-b');
  assert.match(r.note, /card-b/);
});

test('resolveMergeCard matches a testsReady branch and a worker branch named for the card id', () => {
  assert.equal(resolveMergeCard([{ id: 'card-c', testsReady: { branch: 'tests/c', head: 'abc' } }], 'tests/c').cardId, 'card-c');
  assert.equal(resolveMergeCard([{ id: 'task-20261205191650-1968' }], 'grookey/task-20261205191650-1968').cardId, 'task-20261205191650-1968');
});

test('resolveMergeCard matches a card whose brief names the branch as a whole word', () => {
  const tasks = [
    { id: 'card-d', brief: 'Work on grookey/task-1 in the worktree.' },
    { id: 'card-e', brief: 'Work on grookey/task-10 instead.' },
  ];
  assert.equal(resolveMergeCard(tasks, 'grookey/task-1').cardId, 'card-d');
  assert.equal(resolveMergeCard(tasks, 'grookey/task-10').cardId, 'card-e');
});

test('resolveMergeCard says so when no card names the branch', () => {
  const r = resolveMergeCard([{ id: 'card-a', branch: 'other/x' }], 'grookey/task-9');
  assert.equal(r.cardId, undefined);
  assert.match(r.note, /no card/);
});

test('resolveMergeCard records nothing when two cards name the same branch', () => {
  const tasks = [{ id: 'card-a', branch: 'shared/x' }, { id: 'card-b', branch: 'shared/x' }];
  const r = resolveMergeCard(tasks, 'shared/x');
  assert.equal(r.cardId, undefined);
  assert.match(r.note, /2 cards/);
});

test('a merge with no cardId links the merge to the card that owns the branch', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'merge-card-match-'));
  t.after(() => rmTree(root));
  const repo = path.join(root, 'main');
  const wt = path.join(root, 'wt');
  const hive = path.join(root, 'hive');
  const outboxDir = path.join(root, 'outbox');
  fs.mkdirSync(repo);
  fs.mkdirSync(hive);
  fs.mkdirSync(outboxDir);
  git(repo, 'init', '-q', '-b', 'main');
  commit(repo, 'a.txt');
  spawnSync('git', ['clone', '-q', repo, wt]);
  git(wt, 'checkout', '-q', '-b', 'worker/task-7');
  commit(wt, 'b.txt');
  const source = git(wt, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(hive, 'tasks.json'), JSON.stringify({ tasks: [{ id: 'task-7', branch: 'worker/task-7', status: 'blocked' }] }));

  const res = mergeBranch({ repo, worktree: wt, branch: 'worker/task-7', target: 'main', hiveRoot: hive, outboxDir });
  assert.equal(res.ok, true, res.error);
  assert.equal(res.card, 'task-7');
  const shas = fs.readdirSync(outboxDir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => JSON.parse(fs.readFileSync(path.join(outboxDir, f), 'utf8')))
    .filter((m) => m.body && m.body.id === 'task-7' && m.body.mergesAppend)
    .map((m) => m.body.mergesAppend.sha);
  assert.ok(shas.includes(source) || shas.includes(res.newHead), `merge sha recorded on task-7: ${JSON.stringify(shas)}`);
});

test('a merge no card names says so in its result and writes no merge link', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'merge-card-none-'));
  t.after(() => rmTree(root));
  const repo = path.join(root, 'main');
  const wt = path.join(root, 'wt');
  const hive = path.join(root, 'hive');
  const outboxDir = path.join(root, 'outbox');
  fs.mkdirSync(repo);
  fs.mkdirSync(hive);
  fs.mkdirSync(outboxDir);
  git(repo, 'init', '-q', '-b', 'main');
  commit(repo, 'a.txt');
  spawnSync('git', ['clone', '-q', repo, wt]);
  git(wt, 'checkout', '-q', '-b', 'worker/task-8');
  commit(wt, 'b.txt');
  fs.writeFileSync(path.join(hive, 'tasks.json'), JSON.stringify({ tasks: [{ id: 'task-other', branch: 'worker/other' }] }));

  const res = mergeBranch({ repo, worktree: wt, branch: 'worker/task-8', target: 'main', hiveRoot: hive, outboxDir });
  assert.equal(res.ok, true, res.error);
  assert.equal(res.card, undefined);
  assert.match(res.cardNote || '', /no card/);
  const links = fs.readdirSync(outboxDir).filter((f) => f.endsWith('.json'));
  assert.equal(links.length, 0, 'no task-patch written for an unmatched merge');
});
