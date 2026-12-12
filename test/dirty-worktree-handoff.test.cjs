'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');

const git = (cwd, ...a) => execFileSync('git', ['-C', cwd, ...a], { encoding: 'utf8' });

test('dirtyCardFiles lists untracked and modified files, not ignored ones', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-dirty-'));
  t.after(() => rmTree(home));
  const wt = path.join(home, 'wt');
  fs.mkdirSync(wt);
  git(wt, 'init', '-q');
  fs.writeFileSync(path.join(wt, '.gitignore'), 'ignored.txt\n');
  git(wt, 'add', '.gitignore');
  git(wt, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init');
  const hive = new HiveManager(() => home);
  const card = { id: 'c', testsReady: { worktree: wt } };
  assert.deepEqual(hive.dirtyCardFiles('x', card), [], 'clean');
  fs.writeFileSync(path.join(wt, 'ignored.txt'), 'x');
  assert.deepEqual(hive.dirtyCardFiles('x', card), [], 'ignored files do not count');
  fs.writeFileSync(path.join(wt, 'Feat.cs.meta'), 'x');
  assert.deepEqual(hive.dirtyCardFiles('x', card), ['Feat.cs.meta']);
});

test('a repeated refusal to start the same card mails the Boss once', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-dirty-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Michael', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w-1', name: 'Creed', provider: 'claude', cwd: home });
  hive.writeTasks([{ id: 'c', title: 'C', assignee: 'w-1', status: 'todo', dependsOn: [], priority: 'high', createdAt: '2026-10-02T07:00:00.000Z' }]);
  const sent = [];
  hive.send = (m) => { sent.push(m); };
  const meta = { id: 'w-1', name: 'Creed' };
  for (let i = 0; i < 5; i++) await assert.rejects(hive.workerContext(meta, home, false));
  assert.equal(sent.length, 1, 'one notice, not one per attempt');
});
