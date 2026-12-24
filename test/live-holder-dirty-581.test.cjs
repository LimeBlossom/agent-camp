'use strict';

/**
 * Card 581: a dirty prior-holder worktree whose holder is LIVE.
 *   1. keep is honoured for a live holder: the start proceeds, prior is recorded, and nothing in the holder's worktree changes.
 *   2. discard never touches a live holder's worktree (whole folder or single files): the start is refused and the
 *      refusal says the discard was not applied and names keep.
 *   3. patch_card refuses discard while the card's dirty holder is live and says to record keep.
 *   4. the live-holder refusal mail offers keep to the Boss as well as "commit or clear them".
 */

require('../test-support/fixture-identity.cjs');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const scratchRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'md-live-dirty-scratch-'));
process.env.MD_HIVE_SCRATCH_ROOT = scratchRoot;
const { HiveManager } = loadTs('src/main/hive.ts');
const { planTaskMessage } = loadTs('src/main/taskPatch.ts');

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const cardOf = (hive, id) => hive.tasks().tasks.find((c) => c.id === id);
const mailTo = (hiveRoot, id) => {
  const dir = path.join(hiveRoot, 'agents', id, 'inbox');
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'))) : [];
};

// A LIVE holder l1 (registered, isLive true) with one uncommitted file on its worktree, on a branch of card-h, which w2 now wants.
async function liveHolderFixture(t, sameBranch = false) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-live-dirty-'));
  t.after(() => rmTree(home));
  const hiveRoot = path.join(home, 'hive');
  const repo = path.join(home, 'repo');
  fs.mkdirSync(hiveRoot, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'README.md'), 'init\n');
  git(repo, 'add', 'README.md');
  git(repo, 'commit', '-m', 'init');
  fs.writeFileSync(path.join(hiveRoot, 'projects.json'), JSON.stringify([{ name: 'TestProj', repo, base: 'main' }]));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  
  await hive.ensureAgent({ id: 'w2', name: 'Next', provider: 'claude', cwd: path.join(home, 'w2') });
  await hive.ensureAgent({ id: 'live-' + path.basename(home).replace(/[^a-z0-9]/gi, '').slice(-8), name: 'Live', provider: 'claude', cwd: path.join(home, 'l1') });
  const holder = 'live-' + path.basename(home).replace(/[^a-z0-9]/gi, '').slice(-8);
  hive.isLive = (id) => id === holder;
  const wt = path.join(scratchRoot, holder, 'repo-live');
  const branch = holder + '/card-h';
  git(repo, 'worktree', 'add', '-b', branch, wt, 'main');
  const card = { id: 'card-h', title: 'T', status: 'doing', project: 'TestProj', assignee: 'w2' };
  if (sameBranch) {
    // A handoff names the holder's branch as the card's own, so the new start wants that very branch.
    fs.writeFileSync(path.join(wt, 'red.txt'), 'red\n');
    git(wt, 'add', 'red.txt');
    git(wt, 'commit', '-m', 'red');
    card.testsReady = { branch, worktree: wt, head: git(wt, 'rev-parse', 'HEAD'), then: 'implement', declaredAt: '2026-12-08T21:00:00Z' };
    hive.agentAtRestSource = () => true;
  }
  fs.writeFileSync(path.join(wt, 'wip.txt'), 'uncommitted\n');
  fs.writeFileSync(path.join(hiveRoot, 'tasks.json'), JSON.stringify({ tasks: [card] }));
  // The new start's folder is under the shared scratch root, keyed by agent and card: clear it for the next fixture.
  t.after(() => rmTree(path.join(scratchRoot, 'w2')));
  return { hive, hiveRoot, wt, branch, id: 'card-h', meta: () => hive.registry().agents.w2 };
}

test('keep is honoured for a live holder: the start proceeds and the holder worktree is untouched', async (t) => {
  const f = await liveHolderFixture(t);
  await assert.rejects(() => f.hive.workerContext(f.meta(), f.hiveRoot, false), /uncommitted files/);
  f.hive.patchTask(f.id, { dirtyWorktreeResolution: 'keep' });
  const ctx = await f.hive.workerContext(f.meta(), f.hiveRoot, false);
  assert.ok(ctx.cwd, 'the start proceeds');
  assert.equal(fs.readFileSync(path.join(f.wt, 'wip.txt'), 'utf8'), 'uncommitted\n', 'the holder file is left in place');
  assert.ok(fs.existsSync(f.wt), 'the holder worktree is not removed');
  assert.equal(cardOf(f.hive, f.id).dirtyWorktreeResolution, undefined, 'a successful start clears the resolution');
});

test('discard never touches a live holder: the start is refused, the files stay, and the reason names keep', async (t) => {
  const f = await liveHolderFixture(t);
  await assert.rejects(() => f.hive.workerContext(f.meta(), f.hiveRoot, false), /uncommitted files/);
  assert.match(mailTo(f.hiveRoot, 'god').map((m) => m.body ?? '').join('\n'), /dirtyWorktreeResolution="keep"/, 'the live-holder refusal mail offers keep');
  f.hive.patchTask(f.id, { dirtyWorktreeResolution: 'discard' });
  await assert.rejects(() => f.hive.workerContext(f.meta(), f.hiveRoot, false), /discard was not applied/);
  assert.equal(fs.readFileSync(path.join(f.wt, 'wip.txt'), 'utf8'), 'uncommitted\n', 'the holder file is not deleted');
  assert.ok(fs.existsSync(f.wt), 'the holder worktree is not removed');
  const mail = mailTo(f.hiveRoot, 'god').map((m) => m.body ?? '').join('\n');
  assert.match(mail, /discard was not applied/);
  assert.match(mail, /keep/);
});

test('patch_card refuses discard while the card dirty holder is live, and accepts keep', () => {
  const tasks = [{ id: 'c', title: 'C', status: 'doing', assignee: 'w', dependsOn: [], dirtyWorktreeWait: { holder: 'l1', path: '/p', branch: 'l1/c', count: 1, deadHolder: false, since: '2026-12-08T21:00:00Z' } }];
  const base = { act: 'task-patch', sender: 'god', isBoss: true, tasks, now: '2026-12-08T21:00:00Z' };
  const discard = planTaskMessage({ ...base, body: { id: 'c', dirtyWorktreeResolution: 'discard' }, dirtyHolderLive: () => 'l1' });
  assert.equal(discard.ok, false);
  assert.match(discard.reason, /keep/);
  const keep = planTaskMessage({ ...base, body: { id: 'c', dirtyWorktreeResolution: 'keep' }, dirtyHolderLive: () => 'l1' });
  assert.equal(keep.ok, true);
  const deadOk = planTaskMessage({ ...base, body: { id: 'c', dirtyWorktreeResolution: 'discard' }, dirtyHolderLive: () => null });
  assert.equal(deadOk.ok, true, 'a discard for a holder that is not live is allowed');
});

test('patch_card through the hive refuses discard for the ledger holder that is live, and allows it once it is not', async (t) => {
  const f = await liveHolderFixture(t);
  await assert.rejects(() => f.hive.workerContext(f.meta(), f.hiveRoot, false), /uncommitted files/);
  const patch = (v) => f.hive.applyTaskMessage('god', 'task-patch', { id: f.id, dirtyWorktreeResolution: v });
  patch('discard');
  assert.equal(cardOf(f.hive, f.id).dirtyWorktreeResolution, undefined, 'discard is not recorded while the holder is live');
  f.hive.isLive = () => false;
  patch('discard');
  assert.equal(cardOf(f.hive, f.id).dirtyWorktreeResolution, 'discard');
});

test('keep is honoured when the live holder has the card branch itself checked out: files, index and head commit stay', async (t) => {
  const f = await liveHolderFixture(t, true);
  const head = git(f.wt, 'rev-parse', 'HEAD');
  const status = git(f.wt, 'status', '--porcelain');
  await assert.rejects(() => f.hive.workerContext(f.meta(), f.hiveRoot, false), /uncommitted files/);
  assert.match(mailTo(f.hiveRoot, 'god').map((m) => m.body ?? '').join('\n'), /dirtyWorktreeResolution="keep"/, 'the refusal mail offers keep');
  f.hive.patchTask(f.id, { dirtyWorktreeResolution: 'keep' });
  const ctx = await f.hive.workerContext(f.meta(), f.hiveRoot, false);
  assert.equal(git(ctx.cwd, 'symbolic-ref', '--short', 'HEAD'), f.branch, 'the new start is on the card branch');
  assert.equal(git(ctx.cwd, 'rev-parse', 'HEAD'), head, 'from the holder committed head');
  assert.equal(git(f.wt, 'rev-parse', 'HEAD'), head);
  assert.equal(git(f.wt, 'status', '--porcelain'), status);
  assert.equal(fs.readFileSync(path.join(f.wt, 'wip.txt'), 'utf8'), 'uncommitted\n');
});

test('discard on a live holder of the card branch is refused out loud and names keep', async (t) => {
  const f = await liveHolderFixture(t, true);
  await assert.rejects(() => f.hive.workerContext(f.meta(), f.hiveRoot, false), /uncommitted files/);
  f.hive.patchTask(f.id, { dirtyWorktreeResolution: 'discard' });
  await assert.rejects(() => f.hive.workerContext(f.meta(), f.hiveRoot, false), /discard was not applied.*keep/);
  assert.equal(git(f.wt, 'symbolic-ref', '--short', 'HEAD'), f.branch, 'the holder keeps its branch');
  assert.equal(fs.readFileSync(path.join(f.wt, 'wip.txt'), 'utf8'), 'uncommitted\n');
});
