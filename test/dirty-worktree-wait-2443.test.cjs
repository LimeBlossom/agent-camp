'use strict';

/**
 * Card 2443: a dirty prior-holder worktree is one typed wait, the Boss resolves it in one call, and the pool does not
 * re-claim until something changed.
 *
 * Contract:
 *   - dirtyWorktreeResolution ('keep' | 'discard', null clears) is in the task-patch Boss allowlist and the patch_card
 *     schema; a non-Boss sender is refused; the notice names "patch_card" and that exact field.
 *   - A start refused for a dirty prior-holder worktree stores card.dirtyWorktreeWait {holder, path, branch, head,
 *     count, deadHolder, since}; computeWaitingOn derives { kind: 'dirty-worktree', mustAct: 'holder' | 'boss', holder,
 *     path } from it (mustAct boss for a dead holder), so isCardBlocked is true and the pool skips the card.
 *   - A recorded resolution ends the wait; hive.liftDirtyWaits() (called by runPoolPass) clears a wait whose worktree
 *     is clean or whose branch head moved, and leaves a still-dirty one. A refusal repeated for the same worktree
 *     mails once.
 *   - A start that succeeds clears dirtyWorktreeResolution and dirtyWorktreeWait. keep/discard behave as before.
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
const { indexSource } = require('../test-support/main-source.cjs');

const scratchRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'md-dirty-wait-scratch-'));
process.env.MD_HIVE_SCRATCH_ROOT = scratchRoot;
const { HiveManager } = loadTs('src/main/hive.ts');
const { planTaskMessage, BOSS_PATCH_FIELDS } = loadTs('src/main/taskPatch.ts');
const { computeWaitingOn, isCardBlocked, waitLabel } = loadTs('src/shared/waitingOn.ts');
const { ownedStartCards } = loadTs('src/shared/dormantWake.ts');
const { CAMP_MCP_TOOLS } = loadTs('src/main/campTools.ts');

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const plan = (body, o = {}) => planTaskMessage({ act: 'task-patch', body, sender: 'god', isBoss: true, tasks: [{ id: 'c', title: 'C', status: 'doing', assignee: 'w', dependsOn: [] }], now: '2026-12-08T21:00:00Z', ...o });
const waitOf = (card) => computeWaitingOn(card, [card]).find((w) => w.kind === 'dirty-worktree');

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-dirty-wait-'));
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
  return { home, hiveRoot, repo };
}
const inbox = (hiveRoot, id) => {
  const dir = path.join(hiveRoot, 'agents', id, 'inbox');
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'))) : [];
};
const cardOf = (hive, id) => hive.tasks().tasks.find((c) => c.id === id);

// A dead holder (not in the registry) with one uncommitted file on dead-N/card-N.
async function deadHolderFixture(t, n) {
  const fx = fixture(t);
  const hive = new HiveManager(() => fx.home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: fx.home });
  await hive.ensureAgent({ id: 'w' + n, name: 'Worker' + n, provider: 'claude', cwd: path.join(fx.home, 'w') });
  const wt = path.join(scratchRoot, 'dead-' + n, 'repo');
  git(fx.repo, 'worktree', 'add', '-b', 'dead-' + n + '/card-' + n, wt, 'main');
  fs.writeFileSync(path.join(wt, 'junk.txt'), 'leftover\n');
  fs.writeFileSync(path.join(fx.hiveRoot, 'tasks.json'), JSON.stringify({ tasks: [{ id: 'card-' + n, title: 'T', status: 'doing', project: 'TestProj', assignee: 'w' + n }] }));
  return { ...fx, hive, wt, id: 'card-' + n, meta: () => hive.registry().agents['w' + n] };
}

test('the Boss records keep, discard or null; anything else and any non-Boss sender are refused', () => {
  for (const v of ['keep', 'discard', null]) {
    const p = plan({ id: 'c', dirtyWorktreeResolution: v });
    assert.equal(p.ok, true, String(v));
    assert.equal(p.patch.dirtyWorktreeResolution, v);
  }
  assert.equal(plan({ id: 'c', dirtyWorktreeResolution: 'maybe' }).ok, false);
  const worker = plan({ id: 'c', dirtyWorktreeResolution: 'keep' }, { sender: 'w', isBoss: false });
  assert.equal(worker.ok, false);
  assert.match(worker.reason, /not allowed/);
});

test('the patch_card tool schema carries the field as keep | discard | null', () => {
  assert.ok(BOSS_PATCH_FIELDS.includes('dirtyWorktreeResolution'));
  const tool = CAMP_MCP_TOOLS.find((x) => x.name === 'patch_card');
  const prop = tool.inputSchema.properties.dirtyWorktreeResolution;
  assert.ok(prop, 'patch_card schema has dirtyWorktreeResolution');
  assert.match(JSON.stringify(prop), /keep/);
  assert.match(JSON.stringify(prop), /discard/);
});

test('a dead holder refusal records a Boss-typed wait, mails the Boss once with the exact patch_card call, and blocks the card', async (t) => {
  const f = await deadHolderFixture(t, 'a1');
  await assert.rejects(() => f.hive.workerContext(f.meta(), f.hiveRoot, false), /uncommitted files/);
  // The blocked card is no longer a start target, so a retry neither refuses again nor mails again.
  for (let i = 0; i < 2; i++) await f.hive.workerContext(f.meta(), f.hiveRoot, false).catch(() => {});
  const card = cardOf(f.hive, f.id);
  const wait = waitOf(card);
  assert.ok(wait, 'typed dirty-worktree wait on the card');
  assert.equal(wait.mustAct, 'boss');
  assert.equal(wait.path, f.wt);
  assert.equal(isCardBlocked(card, [card]), true, 'blocked, so the pool skips it');
  assert.equal(waitLabel(wait), 'dirty-worktree (Boss must record keep or discard)');
  const mails = inbox(f.hiveRoot, 'god');
  assert.equal(mails.length, 1, 'one mail, not one per retry');
  assert.match(mails[0].body, /patch_card/);
  assert.match(mails[0].body, /dirtyWorktreeResolution/);
  assert.ok(BOSS_PATCH_FIELDS.includes('dirtyWorktreeResolution'), 'the field the notice names is a real one');
});

test('a holder refusal names the holder as the one who must act', async (t) => {
  const fx = fixture(t);
  const hive = new HiveManager(() => fx.home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: fx.home });
  await hive.ensureAgent({ id: 'a1', name: 'Alpha', provider: 'claude', cwd: path.join(fx.home, 'a1') });
  await hive.ensureAgent({ id: 'a2', name: 'Beta', provider: 'claude', cwd: path.join(fx.home, 'a2') });
  const wt = path.join(scratchRoot, 'a1', 'repo-w');
  git(fx.repo, 'worktree', 'add', '-b', 'a1/card-h', wt, 'main');
  fs.writeFileSync(path.join(wt, 'r.txt'), 'x\n');
  git(wt, 'add', 'r.txt');
  git(wt, 'commit', '-m', 'red');
  const head = git(wt, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(wt, 'wip.txt'), 'uncommitted\n');
  fs.writeFileSync(path.join(fx.hiveRoot, 'tasks.json'), JSON.stringify({ tasks: [{ id: 'card-h', title: 'T', status: 'doing', project: 'TestProj', assignee: 'a2', testsReady: { branch: 'a1/card-h', worktree: wt, head, then: 'implement', declaredAt: new Date().toISOString() } }] }));
  hive.isLive = (id) => id === 'a1';
  hive.agentAtRestSource = () => true;
  await assert.rejects(() => hive.workerContext(hive.registry().agents.a2, fx.hiveRoot, false), /uncommitted files/);
  const wait = waitOf(cardOf(hive, 'card-h'));
  assert.ok(wait);
  assert.equal(wait.mustAct, 'holder');
  assert.match(wait.holder, /a1/);
  assert.deepEqual(ownedStartCards('a2', [cardOf(hive, 'card-h')])[0].waitingOn, [`dirty-worktree (${wait.holder} must commit)`], 'the start prompt names who must act');
});

test('a clean worktree with an unchanged head lifts the wait, so the pool can claim the card again', async (t) => {
  const f = await deadHolderFixture(t, 'e1');
  await assert.rejects(() => f.hive.workerContext(f.meta(), f.hiveRoot, false), /uncommitted files/);
  const head = git(f.wt, 'rev-parse', 'HEAD');
  await f.hive.liftDirtyWaits();
  let card = cardOf(f.hive, f.id);
  assert.ok(waitOf(card), 'still dirty: the wait stands');
  assert.equal(isCardBlocked(card, [card]), true, 'the next pool tick skips it');
  fs.unlinkSync(path.join(f.wt, 'junk.txt'));
  await f.hive.liftDirtyWaits();
  assert.equal(git(f.wt, 'rev-parse', 'HEAD'), head, 'head unchanged: the lift is from the clean tree alone');
  card = cardOf(f.hive, f.id);
  assert.equal(waitOf(card), undefined, 'clean worktree lifts the wait');
  assert.equal(card.dirtyWorktreeWait, undefined);
  assert.equal(isCardBlocked(card, [card]), false, 'unblocked, so the pool claims it again');
});

test('a moved branch head lifts the wait', async (t) => {
  const f = await deadHolderFixture(t, 'b1');
  await assert.rejects(() => f.hive.workerContext(f.meta(), f.hiveRoot, false), /uncommitted files/);
  await f.hive.liftDirtyWaits();
  assert.ok(waitOf(cardOf(f.hive, f.id)), 'nothing changed: the wait stands');
  git(f.wt, 'add', 'junk.txt');
  git(f.wt, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', 'move head');
  fs.writeFileSync(path.join(f.wt, 'more.txt'), 'still dirty\n');
  await f.hive.liftDirtyWaits();
  assert.equal(waitOf(cardOf(f.hive, f.id)), undefined, 'head moved');
});

test('a recorded resolution ends the wait; keep keeps the files, then the start clears the field and the wait', async (t) => {
  const f = await deadHolderFixture(t, 'c1');
  await assert.rejects(() => f.hive.workerContext(f.meta(), f.hiveRoot, false), /uncommitted files/);
  f.hive.patchTask(f.id, { dirtyWorktreeResolution: 'keep' });
  assert.equal(waitOf(cardOf(f.hive, f.id)), undefined, 'a resolution ends the wait');
  const ctx = await f.hive.workerContext(f.meta(), f.hiveRoot, false);
  assert.ok(ctx.cwd);
  assert.equal(fs.existsSync(path.join(f.wt, 'junk.txt')), true, 'keep keeps the files');
  const after = cardOf(f.hive, f.id);
  assert.equal(after.dirtyWorktreeResolution, undefined, 'the resolution clears once the start succeeded');
  assert.equal(after.dirtyWorktreeWait, undefined);
});

test('discard removes the worktree, then the start clears the field', async (t) => {
  const f = await deadHolderFixture(t, 'd1');
  await assert.rejects(() => f.hive.workerContext(f.meta(), f.hiveRoot, false), /uncommitted files/);
  f.hive.patchTask(f.id, { dirtyWorktreeResolution: 'discard' });
  const ctx = await f.hive.workerContext(f.meta(), f.hiveRoot, false);
  assert.ok(ctx.cwd);
  assert.equal(fs.existsSync(f.wt), false, 'discard removes the worktree');
  assert.equal(cardOf(f.hive, f.id).dirtyWorktreeResolution, undefined);
});

test('runPoolPass lifts dirty-worktree waits before it plans a claim', () => {
  const src = indexSource();
  const pass = src.slice(src.indexOf('function runPoolPass()'));
  assert.match(pass.slice(0, pass.indexOf('\n}\n')), /liftDirtyWaits\(/);
});
