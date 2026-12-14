'use strict';

// Card stickyappr: an approvalRequired the harness set for prompt growth (netHigherHeld) is re-derived from the
// current prompt-text delta on each done; a Boss-set approvalRequired keeps holding.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { handleHarnessFfMerge, promptTextDelta, APPROVAL_PENDING } = loadTs('src/main/harnessFfMerge.ts');
const { planTaskMessage } = loadTs('src/main/taskPatch.ts');
const { mergeBranch } = loadTs('src/main/campTools.ts');
const { HiveManager } = loadTs('src/main/hive.ts');

const git = (...args) => {
  const r = spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error('git ' + args.join(' ') + ' failed: ' + (r.stderr || r.stdout));
  return r.stdout.trim();
};

const CARD = 'camp-sticky';
const BRANCH = 'worker/camp-sticky';
const { renderableRepo, deadTemplate, toolDescriptionGrows, toolDescriptionShrinks } = require('../test-support/renderable-repo.cjs');
const T = (net) => ({ net, adds: 'a', removes: 'r', payer: 'worker', reason: 'because' });
const HARNESS_HOLD = { approvalRequired: true, netHigherHeld: true };

/** A repo on lime/local whose worker branch rewrites the prompt-text file from `base` to `worker`. */
/** A renderable Camp repo whose branch shrinks, keeps or grows the rendered prompt text (card 2200 prices by rendering). */
function makeRepo(t, edits) {
  const r = renderableRepo(t, edits, { branch: BRANCH });
  const hiveRoot = path.join(path.dirname(r.repo), 'hive');
  fs.mkdirSync(path.join(hiveRoot, 'agents', 'god', 'outbox'), { recursive: true });
  return { repo: r.repo, wt: r.wt, hiveRoot, outboxDir: path.join(hiveRoot, 'agents', 'god', 'outbox') };
}

const card = (over) => ({ id: CARD, title: 'T', assignee: 'w1', status: 'blocked', project: 'PokeCamp', brief: 'b', branch: BRANCH, tokens: T('lower'), ...over });
const doneMsg = { act: 'done', to: 'boss', subject: CARD + ' done', body: CARD + ' done. Branch ' + BRANCH };

/** Real git, except `merge-base` fails when `failMergeBase` is set (a branch ref git cannot resolve). */
const gitStub = (failMergeBase) => (repo, args) => {
  if (failMergeBase && args[0] === 'merge-base') return { status: 128, stdout: '', stderr: 'fatal: Not a valid object name' };
  const r = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
  return { status: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
};

function done(f, over, { dryRun = false, failMergeBase = false } = {}) {
  const lifted = [];
  const deps = { repos: { GT: f.repo, HoHo: f.repo, Camp: f.repo }, liftNetHold: (id) => lifted.push(id), git: gitStub(failMergeBase) };
  const out = handleHarnessFfMerge('w1', doneMsg, [card(over)], deps, undefined, false, undefined, dryRun);
  return { out, lifted };
}

test('a card held for +N prompt text, then a done whose delta is <= 0, is not held and the harness hold is lifted', (t) => {
  const f = makeRepo(t, toolDescriptionShrinks);
  const { out, lifted } = done(f, HARNESS_HOLD);
  assert.notEqual(out && out.reason, APPROVAL_PENDING);
  assert.deepEqual(lifted, [CARD]);
});

test('a dry run reads a stale harness hold as lifted but leaves the ledger alone', (t) => {
  const f = makeRepo(t, toolDescriptionShrinks);
  const { out, lifted } = done(f, HARNESS_HOLD, { dryRun: true });
  assert.notEqual(out && out.reason, APPROVAL_PENDING);
  assert.deepEqual(lifted, []);
});

test('a failed measurement (no merge base) neither lifts nor persists a lift of the harness hold', (t) => {
  const f = makeRepo(t, toolDescriptionShrinks);
  const { out, lifted } = done(f, HARNESS_HOLD, { failMergeBase: true });
  assert.deepEqual(lifted, []);
  assert.equal(out.reason, APPROVAL_PENDING);
});

test('a branch ref git cannot resolve measures as null, not as a zero delta (the Boss merge tool shares this)', (t) => {
  const f = makeRepo(t, toolDescriptionShrinks);
  assert.equal(promptTextDelta(f.repo, 'lime/local', 'worker/no-such-branch'), undefined);
  assert.ok(promptTextDelta(f.repo, 'lime/local', BRANCH) < 0);
});

test('a zero delta also lifts the harness hold', (t) => {
  const f = makeRepo(t, deadTemplate);
  const { out, lifted } = done(f, HARNESS_HOLD);
  assert.notEqual(out && out.reason, APPROVAL_PENDING);
  assert.deepEqual(lifted, [CARD]);
});

test('a harness hold whose done still grows prompt text keeps holding', (t) => {
  const f = makeRepo(t, toolDescriptionGrows);
  const { out, lifted } = done(f, HARNESS_HOLD);
  assert.equal(out.reason, APPROVAL_PENDING);
  assert.deepEqual(lifted, []);
});

test('a harness hold on a card whose Token cost still says net higher keeps holding', (t) => {
  const f = makeRepo(t, toolDescriptionShrinks);
  const { out, lifted } = done(f, { ...HARNESS_HOLD, tokens: T('higher') });
  assert.equal(out.reason, APPROVAL_PENDING);
  assert.deepEqual(lifted, []);
});

test('a Boss-set approvalRequired (no harness marker) still holds a shrinking done', (t) => {
  const f = makeRepo(t, toolDescriptionShrinks);
  const { out, lifted } = done(f, { approvalRequired: true });
  assert.equal(out.reason, APPROVAL_PENDING);
  assert.deepEqual(lifted, []);
});

test('a Boss patch that sets approvalRequired takes the hold over: the harness marker goes', () => {
  const held = card(HARNESS_HOLD);
  const plan = planTaskMessage({ act: 'task-patch', body: { id: CARD, approvalRequired: true }, sender: 'god', isBoss: true, tasks: [held], now: 'n' });
  assert.equal(plan.ok, true, plan.reason);
  assert.equal(plan.patch.approvalRequired, true);
  assert.ok('netHigherHeld' in plan.patch && plan.patch.netHigherHeld !== true, 'the hold is the Boss\'s now, so a shrinking done does not lift it');
});

test('the Boss merge tool re-derives a stale harness hold and merges a shrinking branch', (t) => {
  const f = makeRepo(t, toolDescriptionShrinks);
  fs.writeFileSync(path.join(f.hiveRoot, 'tasks.json'), JSON.stringify({ tasks: [card(HARNESS_HOLD)] }));
  const r = mergeBranch({ repo: f.repo, worktree: f.wt, branch: BRANCH, target: 'lime/local', cardId: CARD, hiveRoot: f.hiveRoot, outboxDir: f.outboxDir });
  assert.equal(r.ok, true, r.error);
});

test('the Boss merge tool still refuses a Boss-set approvalRequired on a shrinking branch', (t) => {
  const f = makeRepo(t, toolDescriptionShrinks);
  fs.writeFileSync(path.join(f.hiveRoot, 'tasks.json'), JSON.stringify({ tasks: [card({ approvalRequired: true })] }));
  const r = mergeBranch({ repo: f.repo, worktree: f.wt, branch: BRANCH, target: 'lime/local', cardId: CARD, hiveRoot: f.hiveRoot, outboxDir: f.outboxDir });
  assert.equal(r.ok, false);
  assert.match(r.error, /approval pending/);
});

test('the hive lifts a harness hold through its merge deps: approvalRequired and the marker leave the card', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-sticky-hive-'));
  t.after(() => rmTree(tmp));
  const hive = new HiveManager(() => tmp);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: tmp, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: tmp });
  hive.writeTasks([card(HARNESS_HOLD), card({ id: 'boss-held', approvalRequired: true })]);
  const deps = hive['ffDeps']();
  deps.liftNetHold(CARD);
  deps.liftNetHold('boss-held');
  const [lifted, bossHeld] = hive.tasks().tasks;
  assert.notEqual(lifted.approvalRequired, true);
  assert.notEqual(lifted.netHigherHeld, true);
  assert.equal(bossHeld.approvalRequired, true, 'a hold without the harness marker is never lifted');
});

test('end to end: a Boss patch on a harness-held card keeps holding through a later shrinking done', async (t) => {
  const f = makeRepo(t, toolDescriptionShrinks);
  const hive = new HiveManager(() => f.hiveRoot);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: f.hiveRoot, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: f.hiveRoot });
  hive.writeTasks([card(HARNESS_HOLD)]);
  const patched = hive['applyTaskMessage']('god', 'task-patch', { id: CARD, approvalRequired: true });
  assert.equal(patched.ok, true, patched.reason);
  const deps = { ...hive['ffDeps'](), repos: { GT: f.repo, HoHo: f.repo, Camp: f.repo } };
  const out = handleHarnessFfMerge('w1', doneMsg, hive.tasks().tasks, deps, undefined, false, undefined, false);
  assert.equal(out.reason, APPROVAL_PENDING);
  const after = hive.tasks().tasks.find((c) => c.id === CARD);
  assert.equal(after.approvalRequired, true, 'the Boss-set hold survives the shrinking done');
});
