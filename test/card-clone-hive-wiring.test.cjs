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

const scratchRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'md-hive-wiring-scratch-'));
process.env.MD_HIVE_SCRATCH_ROOT = scratchRoot;
const { HiveManager } = loadTs('src/main/hive.ts');
const { priorAssigneeLine } = loadTs('src/main/cardClone.ts');

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function makeFixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-hive-wiring-'));
  t.after(() => rmTree(home));
  const hiveRoot = path.join(home, 'hive');
  const repo = path.join(home, 'repo');
  fs.mkdirSync(hiveRoot, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'README.md'), 'init\n');
  git(repo, 'add', 'README.md');
  git(repo, 'commit', '-m', 'init');
  fs.writeFileSync(path.join(hiveRoot, 'projects.json'), JSON.stringify([
    { name: 'TestProj', repo, base: 'main' }
  ]));
  return { home, hiveRoot, repo };
}

function readOutboxMessages(hiveRoot, agentId) {
  const dir = path.join(hiveRoot, 'agents', agentId, 'inbox');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')));
}

test('hive.ts wiring: moves testsReady.worktree, returns prior-assignee pack line, and mails Boss once on dirty-holder refusal', async (t) => {
  const { home, hiveRoot, repo } = makeFixture(t);
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home });
  await hive.ensureAgent({ id: 'a1', name: 'Alpha', provider: 'claude', cwd: path.join(home, 'a1') });
  await hive.ensureAgent({ id: 'a2', name: 'Beta', provider: 'claude', cwd: path.join(home, 'a2') });

  // Alpha creates a worktree on a1/card-1 with one commit and an untracked file.
  const a1Wt = path.join(scratchRoot, 'a1', 'repo');
  git(repo, 'worktree', 'add', '-b', 'a1/card-1', a1Wt, 'main');
  fs.writeFileSync(path.join(a1Wt, 'test.txt'), 'failing test\n');
  git(a1Wt, 'add', 'test.txt');
  const head = (git(a1Wt, 'commit', '-m', 'red test'), git(a1Wt, 'rev-parse', 'HEAD'));
  fs.writeFileSync(path.join(a1Wt, 'wip.txt'), 'uncommitted\n');

  fs.writeFileSync(path.join(hiveRoot, 'tasks.json'), JSON.stringify({
    tasks: [{
      id: 'card-1',
      title: 'Test card',
      status: 'doing',
      project: 'TestProj',
      assignee: 'a2',
      testsReady: { branch: 'a1/card-1', worktree: a1Wt, head, then: 'implement', declaredAt: new Date().toISOString() }
    }]
  }));

  // 1) Dirty holder refuses Beta and mails Boss exactly once even on a second attempt.
  await assert.rejects(() => hive.workerContext(hive.registry().agents.a2, hiveRoot, false), /uncommitted files/);
  // The refusal is now a typed wait (card 2443): the blocked card is not retried, so the Boss is not mailed again.
  await hive.workerContext(hive.registry().agents.a2, hiveRoot, false).catch(() => {});
  const bossMsgs = readOutboxMessages(hiveRoot, 'god');
  assert.equal(bossMsgs.length, 1, 'Boss should receive exactly one refusal mail');
  assert.match(bossMsgs[0].subject, /uncommitted work/);

  // Clean up Alpha's uncommitted file so Beta can take the card.
  fs.unlinkSync(path.join(a1Wt, 'wip.txt'));
  await hive.liftDirtyWaits();

  // 2) Beta's prepareStartContext succeeds, moves testsReady.worktree, and returns prior.
  const ctx = await hive.workerContext(hive.registry().agents.a2, hiveRoot, false);
  assert.ok(ctx.prior, 'prior assignee should be returned');
  assert.match(priorAssigneeLine(ctx.prior), /PRIOR ASSIGNEE: a1 worked this card on branch a1\/card-1/);
  const tasks = JSON.parse(fs.readFileSync(path.join(hiveRoot, 'tasks.json'), 'utf8')).tasks;
  assert.equal(tasks[0].testsReady.worktree, ctx.cwd);
});

test('dead holder dirty worktree: mails Boss once with card link and dirty files, then unblocks on keep or discard', async (t) => {
  const { home, hiveRoot, repo } = makeFixture(t);
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home });
  await hive.ensureAgent({ id: 'a2', name: 'Beta', provider: 'claude', cwd: path.join(home, 'a2') });

  // Dead/archived agent 'dead-1' is not in registry, but left a dirty worktree on dead-1/card-2.
  await hive.ensureAgent({ id: 'b2', name: 'Gamma', provider: 'claude', cwd: path.join(home, 'b2') });
  const deadWt = path.join(scratchRoot, 'dead-1', 'repo');
  git(repo, 'worktree', 'add', '-b', 'dead-1/card-2', deadWt, 'main');
  fs.writeFileSync(path.join(deadWt, 'junk.txt'), 'leftover\n');

  fs.writeFileSync(path.join(hiveRoot, 'tasks.json'), JSON.stringify({
    tasks: [{
      id: 'card-2',
      title: 'Dead dirty card',
      status: 'doing',
      project: 'TestProj',
      assignee: 'b2'
    }]
  }));

  await assert.rejects(() => hive.workerContext(hive.registry().agents.b2, hiveRoot, false), new RegExp(deadWt.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  const bossMsgs = readOutboxMessages(hiveRoot, 'god');
  assert.equal(bossMsgs.length, 1);
  assert.match(bossMsgs[0].subject, /card-2/);
  assert.match(bossMsgs[0].body, /junk\.txt/);

  // Boss records 'keep': Beta can start and junk.txt is preserved.
  hive.patchTask('card-2', { dirtyWorktreeResolution: 'keep' });
  const ctxKeep = await hive.workerContext(hive.registry().agents.b2, hiveRoot, false);
  assert.ok(ctxKeep.cwd);
  assert.equal(fs.existsSync(path.join(deadWt, 'junk.txt')), true, 'keep must not delete uncommitted work');

  // Now test 'discard' on card-3 with another dead holder.
  const deadWt2 = path.join(scratchRoot, 'dead-2', 'repo');
  git(repo, 'worktree', 'add', '-b', 'dead-2/card-3', deadWt2, 'main');
  fs.writeFileSync(path.join(deadWt2, 'junk2.txt'), 'leftover2\n');
  const tasks = JSON.parse(fs.readFileSync(path.join(hiveRoot, 'tasks.json'), 'utf8')).tasks;
  tasks.push({ id: 'card-3', title: 'Dead dirty card 2', status: 'doing', project: 'TestProj', assignee: 'b2' });
  fs.writeFileSync(path.join(hiveRoot, 'tasks.json'), JSON.stringify({ tasks }));
  // Reassign card-2 away so card-3 is Beta's open card.
  hive.patchTask('card-2', { status: 'done' });

  await assert.rejects(() => hive.workerContext(hive.registry().agents.b2, hiveRoot, false), /uncommitted files/);
  hive.patchTask('card-3', { dirtyWorktreeResolution: 'discard' });
  const ctxDiscard = await hive.workerContext(hive.registry().agents.b2, hiveRoot, false);
  assert.ok(ctxDiscard.cwd);
  // The dead holder's folder then moves to the claimant, clean.
  assert.equal(fs.existsSync(path.join(deadWt2, 'junk.txt')), false, 'discard clears the dead holder files');
  assert.equal(fs.existsSync(path.join(ctxDiscard.cwd, 'junk.txt')), false);
});
