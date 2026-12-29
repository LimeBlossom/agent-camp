'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { planTaskMessage } = loadTs('src/main/taskPatch.ts');
const { runOpsStandup, standupProblems } = loadTs('src/main/standupGate.ts');
const { openCards } = loadTs('src/main/todoNudge.ts');
const { currentStep } = loadTs('src/shared/cardSteps.ts');
const { dormantWakeReason, tasksOf } = loadTs('src/shared/dormantWake.ts');
const { handleCampMcpCall } = loadTs('src/main/campTools.ts');
const { renderTaskView } = loadTs('src/main/taskViews.ts');

const NOW = '2026-12-03T23:00:00Z';
const PROJECT = 'Pilot project';
const STEPS = [{ title: 'tests', kind: 'code' }, { title: 'build', kind: 'code' }];
const pool = (id, extra = {}) => ({
  id, title: id, status: 'todo', dependsOn: [], priority: 'medium',
  createdAt: NOW, project: PROJECT, assignment: 'pool', kind: 'code', ...extra
});
const worker = (id, extra = {}) => ({
  id, dormant: true, restorable: true, role: 'Developer',
  kinds: ['code', 'research'], projects: [PROJECT, 'PokeCamp'], ...extra
});
const pilot = (extra = {}) => ({ workers: [worker('ada'), worker('bea')], ...extra });
const pick = (cards, state = pilot()) => {
  const { planPoolClaim } = loadTs('src/main/poolAssignment.ts');
  const match = planPoolClaim(cards, state);
  return match ? [match.cardId, match.assignee] : null;
};

function edit(act, body, tasks = [], sender = 'god', poolWorkers) {
  return planTaskMessage({
    act, body, tasks, sender, isBoss: sender === 'god', now: NOW, poolWorkers,
    knownAgentIds: new Set(['god', 'ada', 'bea']), bossId: 'god',
    headOnBranch: () => 'a'.repeat(40)
  });
}

test('Boss can create a generic pool card without naming a worker', () => {
  const created = edit('task-create', { title: 'Generic work', assignment: 'pool', kind: 'code', project: PROJECT });
  assert.equal(created.ok, true, created.reason);
  assert.equal(created.card.assignment, 'pool');
  assert.ok(!created.card.assignee);
});

test('pool creation validates combinations and keeps the legacy manual form', () => {
  const generic = { title: 'Generic work', kind: 'code', project: PROJECT };
  assert.equal(edit('task-create', { ...generic, assignee: 'ada' }).card.assignee, 'ada');
  assert.equal(edit('task-create', { ...generic, preferredAssignee: 'ada', assignment: 'pool' }).ok, true);
  for (const fields of [
    { assignee: 'ada' },
    { preferredAssignee: 'unknown' },
    { steps: [STEPS[0], { title: 'design', kind: 'visual-judgment' }] },
    { netAllow: 'example.com' }
  ]) {
    const result = edit('task-create', { ...generic, assignment: 'pool', ...fields });
    assert.equal(result.ok, false, JSON.stringify(fields));
    assert.doesNotMatch(result.reason, /field.*not allowed.*assignment/);
  }
});

test('Boss can pin a pooled card and workers cannot change assignment mode', () => {
  const queued = pool('waiting');
  const pin = edit('task-patch', { id: queued.id, assignment: 'manual', assignee: 'bea' }, [queued]);
  assert.equal(pin.ok, true, pin.reason);
  assert.notEqual({ ...queued, ...pin.patch }.assignment, 'pool');
  assert.equal(pin.patch.assignee, 'bea');
  const claimed = { ...queued, assignee: 'ada' };
  assert.equal(edit('task-patch', { id: queued.id, assignment: 'manual' }, [claimed], 'ada').ok, false);
});

test('create_card queues work by way of the ordinary router and Boss task view', async (t) => {
  const { hive, home, read } = ledger(t, []);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  const root = path.join(home, 'hive');
  const response = handleCampMcpCall('create_card', {
    id: 'canary', title: 'Check queue', assignment: 'pool', kind: 'research', project: 'PokeCamp'
  }, { hiveRoot: root, agentId: 'god', outboxDir: path.join(root, 'agents', 'god', 'outbox') });
  assert.ok(!response.isError, JSON.stringify(response));
  assert.equal(hive.routeOnce(), 1);
  const [queued] = read();
  assert.equal(queued.assignment, 'pool');
  assert.equal(queued.assignee, undefined);
  assert.match(renderTaskView({ tasks: [queued], agentId: 'god', isBoss: true, tasksPath: 'tasks.json' }), /@Pool/);
  assert.doesNotMatch(renderTaskView({ tasks: [queued], agentId: 'ada', isBoss: false, tasksPath: 'tasks.json' }), /Check queue/);
});

test('an explicit release requires a settled owner and no recorded launch', (t) => {
  const { hive, read } = ledger(t, [pool('queued')]);
  assert.equal(hive.claimPoolTask(read()[0], 'ada', pilot()), true);
  assert.equal(hive.patchTask('queued', { assignment: 'pool' }), false);
  hive.setPoolOwnerSettled(() => true);
  assert.equal(hive.patchTask('queued', { assignment: 'pool' }), true);
  const [queued] = read();
  assert.equal(queued.assignee, '');
  assert.equal(queued.claimId, undefined);
  const state = pilot({ workers: [worker('bea')] });
  assert.equal(hive.claimPoolTask(queued, 'bea', state), true);
  assert.equal(hive.patchTask('queued', { claimStartedAt: NOW }), true);
  assert.equal(hive.patchTask('queued', { assignment: 'pool' }), false);
  assert.equal(read()[0].assignee, 'bea');
});

// A snip is filed to the Boss with no assignment field (manual by default) and no pool claim.
const snip = (extra = {}) => ({
  id: 'snip-20261205-040839', title: 'Snip: slow enter play', description: 'note',
  assignee: 'god', project: PROJECT, status: 'todo', dependsOn: [], priority: 'medium',
  createdAt: NOW, attachments: [{ kind: 'snip', path: '/tmp/snip.png' }], ...extra
});

test('the Boss can release an unstarted snip it owns to the pool, keeping its id and attachments', (t) => {
  const card = snip();
  const plan = edit('task-patch', { id: card.id, assignment: 'pool', kind: 'code' }, [card], 'god');
  assert.equal(plan.ok, true, plan.reason);
  assert.equal(plan.patch.assignment, 'pool');
  assert.equal(plan.patch.assignee, '');
  assert.equal(plan.id, card.id);
});

test('a Boss-owned snip releases through the hive with the pool-owner check the app wires', async (t) => {
  const { hive, home, read } = ledger(t, [snip()]);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  hive.setPoolOwnerSettled(() => false);
  assert.equal(hive.patchTask('snip-20261205-040839', { assignment: 'pool', kind: 'code' }), true);
  const [released] = read();
  assert.equal(released.id, 'snip-20261205-040839');
  assert.equal(released.assignment, 'pool');
  assert.equal(released.assignee, '');
  assert.deepEqual(released.attachments, [{ kind: 'snip', path: '/tmp/snip.png' }]);
});

test('with no god registered, a card owned by the default Boss id still releases to the pool', (t) => {
  const { hive, read } = ledger(t, [snip({ assignee: 'god' })]);
  hive.setPoolOwnerSettled(() => false);
  assert.equal(hive.registry().godId ?? null, null);
  assert.equal(hive.patchTask('snip-20261205-040839', { assignment: 'pool', kind: 'code' }), true);
  const [released] = read();
  assert.equal(released.assignment, 'pool');
  assert.equal(released.assignee, '');
});

test('release stays refused for a started Boss-owned card and for worker-owned cards', () => {
  const started = snip({ status: 'doing', startedAt: NOW });
  const boss = edit('task-patch', { id: started.id, assignment: 'pool' }, [started], 'god');
  assert.equal(boss.ok, false);
  assert.match(boss.reason, /Releasing ownership/);
  const workerTodo = snip({ id: 'ada-todo', assignee: 'ada', assignment: 'manual' });
  const todo = edit('task-patch', { id: workerTodo.id, assignment: 'pool' }, [workerTodo], 'god');
  assert.equal(todo.ok, false);
  assert.match(todo.reason, /Releasing ownership/);
  const workerDoing = snip({ id: 'ada-doing', assignee: 'ada', assignment: 'manual', status: 'doing', startedAt: NOW });
  assert.equal(edit('task-patch', { id: workerDoing.id, assignment: 'pool' }, [workerDoing], 'god').ok, false);
});

test('pool selection sorts by priority and age, preserves ledger ties, skips blocked cards and uses ready preference', () => {
  const older = pool('older', { priority: 'high', createdAt: '2026-12-02T23:00:00Z', preferredAssignee: 'bea' });
  const tied = pool('tied', { priority: 'high', createdAt: older.createdAt });
  const missing = pool('missing', { priority: 'high', createdAt: '2026-12-01T23:00:00Z', project: 'Other' });
  const dependency = pool('dependency', { assignment: 'manual', assignee: 'other' });
  const blocked = pool('blocked', { priority: 'high', createdAt: missing.createdAt, dependsOn: [dependency.id] });
  const cards = [pool('normal'), missing, blocked, dependency, older, tied, pool('newer', { priority: 'high' })];
  assert.deepEqual(pick(cards), ['older', 'bea']);
  assert.deepEqual(pick(cards, pilot({ workers: [worker('bea', { onHold: true }), worker('ada')] })), ['older', 'ada']);
});

test('dormant eligibility requires a restorable worker with access and all declared work kinds', () => {
  const queued = pool('mixed', { steps: [STEPS[0], { title: 'read', kind: 'research' }] });
  for (const unavailable of [
    { dormant: false }, { restorable: false }, { live: true }, { startInFlight: true },
    { role: 'Unit Test Engineer' }, { kinds: ['code'] }, { projects: [] },
    { wakingMail: true }, { onHold: true }, { quotaHeld: true }
  ]) {
    assert.equal(pick([queued], pilot({ workers: [worker('ada', unavailable)] })), null, JSON.stringify(unavailable));
  }
  assert.equal(pick([queued, { ...pool('assigned'), assignment: 'manual', assignee: 'ada' }],
    pilot({ workers: [worker('ada')] })), null);
  assert.deepEqual(pick([queued], pilot({ workers: [worker('bea'), worker('ada')] })), [queued.id, 'ada']);
});

test('specialist, shelved, superseded, approval-gated and legacy unassigned cards stay out of the pool', () => {
  const cards = [
    pool('specialist', { steps: [STEPS[0], { title: 'review', kind: 'visual-judgment' }] }),
    pool('approveAction', { approveAction: { type: 'merge' } }),
    pool('reviewed', { reviewPassed: true }),
    pool('ask', { humanQA: [{ q: 'Proceed?', askedAt: NOW }] }),
    pool('shelf', { backloggedAt: NOW }),
    pool('superseded', { supersededBy: 'other' }),
    pool('legacy', { assignment: undefined })
  ];
  assert.equal(pick(cards), null);
  assert.equal(pick([pool('waiting')], pilot({ closingTime: true })), null);
  assert.equal(pick([pool('waiting')], pilot({ restartPending: true })), null);
});

test('a pool card carrying a netAllow list is claimed by an idle fitting worker and keeps its list (card 1170)', () => {
  const card = pool('net', { netAllow: ['example.com'] });
  assert.equal(edit('task-create', { title: 'Net', kind: 'code', project: PROJECT, assignment: 'pool', netAllow: ['example.com'] }).ok, true);
  assert.deepEqual(pick([card], pilot({ workers: [worker('ada')] })), [card.id, 'ada']);
  assert.deepEqual(card.netAllow, ['example.com']);
});

test('closing or superseding a pool card with an approve action or passed review is not refused (card 3064)', () => {
  const replacement = pool('replacement', { status: 'doing', assignment: 'manual', assignee: 'bea' });
  for (const extra of [{ approveAction: { type: 'merge' } }, { reviewPassed: true }, { netAllow: 'example.com' }]) {
    const card = pool('closing', extra);
    const key = Object.keys(extra)[0];
    const superseded = edit('task-patch', { id: card.id, supersededBy: replacement.id }, [card, replacement]);
    assert.equal(superseded.ok, true, `${key}: supersede: ${superseded.reason}`);
    const closed = edit('task-patch', { id: card.id, status: 'done', merge: false }, [card]);
    assert.equal(closed.ok, true, `${key}: status done: ${closed.reason}`);
    const created = edit('task-create', { title: 'Replaces old', assignment: 'pool', kind: 'code', project: PROJECT, supersededBy: replacement.id }, [replacement]);
    assert.equal(created.ok, true, `${key}: create superseded: ${created.reason}`);
  }
  const reviewed = pool('reviewed', { reviewPassed: true });
  const requeued = edit('task-patch', { id: reviewed.id, assignment: 'pool', status: 'todo' }, [{ ...reviewed, assignment: 'manual', assignee: 'ada' }]);
  assert.equal(requeued.ok, false, 'a non-closing pool edit still needs manual assignment');
  assert.match(requeued.reason, /need manual assignment/);
  const stillOpen = edit('task-patch', { id: reviewed.id, assignment: 'pool' }, [{ ...reviewed, assignment: 'manual', assignee: 'ada', status: 'todo' }]);
  assert.equal(stillOpen.ok, false, 'an open card with an approve action or review cannot enter the pool');
  assert.match(stillOpen.reason, /need manual assignment/);
});

test('a notes-only patch on a pool card that already has a passed review applies (card 3990)', () => {
  const stuck = { id: 'task-stuck', title: 'x', project: PROJECT, kind: 'code', assignment: 'pool', assignee: '', status: 'todo', reviewPassed: true };
  const notes = edit('task-patch', { id: stuck.id, notesAppend: 'a note' }, [stuck]);
  assert.equal(notes.ok, true, notes.reason);
  const touched = edit('task-patch', { id: stuck.id, status: 'todo', notesAppend: 'n' }, [stuck]);
  assert.equal(touched.ok, false);
  assert.match(touched.reason, /need manual assignment/);
});

test('a merge-only patch on a pool card with a passed review is accepted; other reviewed edits stay refused (card 3413)', () => {
  const MERGE = { sha: 'abc1234', repo: '/tmp/repo', target: 'main' };
  const card = pool('merged', { reviewPassed: true, assignee: '' });
  const link = edit('task-patch', { id: card.id, mergesAppend: MERGE }, [card]);
  assert.equal(link.ok, true, link.reason);
  const review = { repo: '/tmp/repo', worktree: '/tmp/wt', branch: 'b', target: 'main', head: 'abc1234' };
  const approve = { type: 'merge', repo: '/tmp/repo', worktree: '/tmp/wt', branch: 'b', target: 'main', head: 'abc1234' };
  for (const extra of [{ reviewPassed: review }, { approveAction: approve }]) {
    const plain = pool('plain');
    const bad = edit('task-patch', { id: plain.id, ...extra, mergesAppend: MERGE }, [plain]);
    assert.equal(bad.ok, false, Object.keys(extra)[0]);
    // approveAction alone is refused earlier (it must come with the question it belongs to); the others hit the pool guard.
    if (!('approveAction' in extra)) assert.match(bad.reason, /need manual assignment/, bad.reason);
  }
});

test('a worker holding only blocked cards is dormant-eligible; a todo or doing card makes it busy', () => {
  const queued = pool('queued');
  const held = (status) => ({ ...pool(`held-${status}`), status, assignment: 'manual', assignee: 'ada' });
  assert.deepEqual(pick([queued, held('blocked')], pilot({ workers: [worker('ada')] })), [queued.id, 'ada']);
  assert.equal(pick([queued, held('todo')], pilot({ workers: [worker('ada')] })), null);
  assert.equal(pick([queued, held('doing')], pilot({ workers: [worker('ada')] })), null);
});

test('PokeCamp code cards are claimed without a pinned id, with no parallel cap', () => {
  const first = pool('first', { project: 'PokeCamp', createdAt: '2026-12-01T23:00:00Z' });
  const second = pool('second', { project: 'PokeCamp' });
  assert.deepEqual(pick([second, first]), [first.id, 'ada']);
  const claimed = { ...first, assignee: 'ada' };
  assert.deepEqual(pick([claimed, second]), [second.id, 'bea'], 'a second PokeCamp code card goes to an idle worker');
  for (const status of ['todo', 'doing']) {
    const conflict = pool('grookey-work', { assignment: 'manual', project: 'PokeCamp', assignee: 'grookey', status });
    assert.deepEqual(pick([second, conflict]), [second.id, 'ada'], `${status} elsewhere does not stop the claim`);
  }
});

test('an SDK worker listed in the pool is claimed, and the SDK scheduler wakes it on the claimed card', (t) => {
  const { pickAgentSdkWake } = loadTs('src/main/agentSdkScheduler.ts');
  const queued = pool('sdk-work');
  const { hive, read } = ledger(t, [queued]);
  const state = pilot({ workers: [worker('squirtle', { role: 'Credits engineer' })] });
  assert.deepEqual(pick([queued], state), [queued.id, 'squirtle']);
  assert.equal(pickAgentSdkWake('squirtle', tasksOf(read()), []), null);
  assert.equal(hive.claimPoolTask(read()[0], 'squirtle', state), true);
  const wake = pickAgentSdkWake('squirtle', tasksOf(read()), []);
  assert.equal(wake.kind, 'todo');
  assert.deepEqual(wake.taskIds, [queued.id]);
});

test('with no pool workers configured, the Boss cannot put a card into the pool queue', () => {
  const generic = { title: 'Generic work', kind: 'code', project: PROJECT, assignment: 'pool' };
  const created = edit('task-create', generic, [], 'god', 0);
  assert.equal(created.ok, false);
  assert.match(created.reason, /no pool workers/);
  const manual = pool('manual-card', { assignment: 'manual', assignee: 'ada' });
  const patched = edit('task-patch', { id: manual.id, assignment: 'pool' }, [manual], 'god', 0);
  assert.equal(patched.ok, false);
  assert.match(patched.reason, /no pool workers/);
  const parked = pool('parked-card', { status: 'blocked' });
  const toTodo = edit('task-patch', { id: parked.id, status: 'todo' }, [parked], 'god', 0);
  assert.equal(toTodo.ok, false);
  assert.match(toTodo.reason, /no pool workers/);
  assert.equal(edit('task-create', generic, [], 'god', 2).ok, true);
  assert.equal(edit('task-patch', { id: parked.id, status: 'todo' }, [parked], 'god', 2).ok, true);
});

test('with no pool workers, edits that do not put a card into the pool queue still pass', () => {
  const waiting = pool('waiting-card');
  for (const body of [{ assignee: 'ada' }, { assignment: 'manual', assignee: 'bea' }, { priority: 'high' }, { status: 'todo', priority: 'high' }, { assignment: 'pool' }]) {
    const r = edit('task-patch', { id: waiting.id, ...body }, [waiting], 'god', 0);
    assert.equal(r.ok, true, `${JSON.stringify(body)}: ${r.reason}`);
  }
});

test('edits that leave an existing pool card in todo as pool pass when they do not put it into the pool', () => {
  const waiting = pool('waiting-card');
  const named = edit('task-patch', { id: waiting.id, assignee: 'ada' }, [waiting], 'god');
  assert.equal(named.ok, true, named.reason);
  assert.equal(named.patch.assignment, 'manual');
  const explicit = edit('task-patch', { id: waiting.id, assignment: 'manual', assignee: 'bea' }, [waiting], 'god');
  assert.equal(explicit.ok, true, explicit.reason);
  const metadata = edit('task-patch', { id: waiting.id, priority: 'high' }, [waiting], 'god');
  assert.equal(metadata.ok, true, metadata.reason);
  const restated = edit('task-patch', { id: waiting.id, status: 'todo', priority: 'high' }, [waiting], 'god');
  assert.equal(restated.ok, true, restated.reason);
  const unchangedPool = edit('task-patch', { id: waiting.id, assignment: 'pool' }, [waiting], 'god');
  assert.equal(unchangedPool.ok, true, unchangedPool.reason);
});

function ledger(t, cards) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-pool-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  assert.equal(hive.writeTasks(cards), true);
  const file = path.join(home, 'hive', 'tasks.json');
  return { hive, home, file, read: () => JSON.parse(fs.readFileSync(file, 'utf8')).tasks };
}

test('a valid queue is intentional in standup', (t) => {
  const queued = pool('queued');
  const legacy = pool('legacy', { assignment: undefined });
    assert.deepEqual(standupProblems({ agents: [] }, { tasks: [queued, legacy] }), ['legacy: todo with no assignee']);
});

test('conditional claim survives restart, prevents duplicate assignments, and feeds ordinary fresh start selection', (t) => {
  const queued = pool('queued', { brief: 'Keep this brief', steps: STEPS });
  const second = pool('second');
  const { hive, home, read } = ledger(t, [queued, second]);
  const snapshot = read();
  assert.equal(hive.claimPoolTask(snapshot[0], 'ada', pilot()), true);
  const [owned] = read();
  assert.equal(owned.status, 'todo');
  assert.equal(owned.assignee, 'ada');
  assert.equal(owned.brief, queued.brief);
  assert.ok(Date.parse(owned.claimedAt));
  assert.ok(owned.claimId);
  const rebooted = new HiveManager(() => home);
  assert.equal(rebooted.claimPoolTask(snapshot[0], 'bea', pilot({ workers: [worker('bea')] })), false);
  assert.equal(rebooted.claimPoolTask(snapshot[1], 'ada', pilot({ workers: [worker('ada')] })), false);
  const restored = tasksOf(rebooted.tasks());
  assert.equal(dormantWakeReason('bea', restored, []), null);
  assert.deepEqual(dormantWakeReason('ada', restored, []), { taskIds: ['queued'], messageIds: [] });
  assert.equal(openCards('ada', restored)[0].id, queued.id);
  assert.equal(currentStep(openCards('ada', restored)[0]).tests, true);
});

test('a newer Boss pin or deletion wins over a proposal from the previous ledger', (t) => {
  const { hive, read } = ledger(t, [pool('pinned'), pool('removed')]);
  const [pinned, removed] = read();
  assert.equal(hive.patchTask('pinned', { assignment: 'manual', assignee: 'bea' }), true);
  assert.equal(hive.deleteTask('removed'), true);
  assert.equal(hive.claimPoolTask(pinned, 'ada', pilot()), false);
  assert.equal(hive.claimPoolTask(removed, 'ada', pilot()), false);
  assert.deepEqual(read().map(({ id, assignee }) => [id, assignee]), [['pinned', 'bea']]);
});

test('a claim during an open ledger batch publishes no owner', async (t) => {
  const { hive, home, read } = ledger(t, [pool('queued')]);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  const [proposed] = read();
  const addTask = hive.addTask.bind(hive);
  let attempt;
  let claimError;
  let ownerDuringBatch;
  hive.addTask = (card) => {
    const staged = addTask(card);
    try {
      attempt = hive.claimPoolTask(proposed, 'ada', pilot());
    } catch (error) {
      claimError = error;
    }
    ownerDuringBatch = read()[0].assignee;
    return staged;
  };
  fs.writeFileSync(path.join(home, 'hive', 'agents', 'god', 'outbox', 'new.json'), JSON.stringify({
    to: 'harness', act: 'task-create', body: { id: 'manual', title: 'Manual card' }
  }));
  assert.equal(hive.routeOnce(), 1);
  assert.ifError(claimError);
  assert.equal(attempt, false);
  assert.equal(ownerDuringBatch, undefined);
  assert.deepEqual(read().map(({ id }) => id), ['queued', 'manual']);
  assert.equal(hive.claimPoolTask(proposed, 'ada', pilot()), true);
});

test('a post-publication diagnostic failure preserves exactly one recoverable owner', (t) => {
  const { hive, home, read } = ledger(t, [pool('queued')]);
  const [proposed] = read();
  const write = hive.writeTasks.bind(hive);
  hive.writeTasks = (tasks) => {
    assert.equal(write(tasks), true);
    throw new Error('diagnostic failed after ledger publication');
  };
  assert.equal(hive.claimPoolTask(proposed, 'ada', pilot()), true);
  const restarted = new HiveManager(() => home);
  assert.equal(restarted.claimPoolTask(proposed, 'bea', pilot({ workers: [worker('bea')] })), false);
  assert.deepEqual(dormantWakeReason('ada', tasksOf(restarted.tasks()), []), { taskIds: ['queued'], messageIds: [] });
});

test('an unreadable ledger or failed atomic replacement publishes no claim', (t) => {
  const queued = pool('queued');
  const corrupt = ledger(t, [queued]);
  const [proposal] = corrupt.read();
  fs.writeFileSync(corrupt.file, '{"tasks":');
  assert.equal(corrupt.hive.claimPoolTask(proposal, 'ada', pilot()), false);
  assert.equal(fs.readFileSync(corrupt.file, 'utf8'), '{"tasks":');

  const failed = ledger(t, [queued]);
  const [expected] = failed.read();
  const atomicWrite = failed.hive.atomicWriteLedgerKeep.bind(failed.hive);
  failed.hive.atomicWriteLedgerKeep = (file, data) => {
    if (file === failed.file) throw Object.assign(new Error('atomic replacement failed'), { code: 'EACCES' });
    return atomicWrite(file, data);
  };
  assert.equal(failed.hive.claimPoolTask(expected, 'ada', pilot()), false);
  assert.deepEqual(failed.read(), [expected]);
});

test('standup delivers an overdue dormant claim once across an unrelated edit and saved-mark reload', () => {
  const claimed = pool('claimed', { assignee: 'ada', claimId: 'claim-1', claimedAt: NOW });
  const fleet = { agents: [worker('ada')] };
  const now = Date.parse(NOW) + 3_600_000;
  let tasks = { tasks: [claimed] };
  let persistedMark;
  const sent = [];
  const intervalSeconds = 600;
  function standup() {
    return runOpsStandup({
      mark: () => persistedMark && JSON.parse(persistedMark),
      saveMark: (mark) => { persistedMark = JSON.stringify(mark); },
      tasks: () => tasks,
      logTail: () => [],
      godId: 'god',
      systemSenders: new Set(),
      send: (note) => sent.push(note),
      ack: () => {},
      appendLog: () => {},
      now: () => now,
      problems: () => standupProblems(fleet, tasks, intervalSeconds, now)
    });
  }
  assert.equal(standup(), true);
  assert.match(sent[0], /claimed.*ada/);
  tasks = { tasks: [claimed, pool('unrelated', { assignment: 'manual', status: 'done' })] };
  assert.equal(standup(), false);
  assert.equal(sent.length, 1);
  fleet.agents[0].poolWakeTerminal = true;
  assert.equal(standup(), true);
  assert.match(sent[1], /terminal wake refusal/);
  assert.equal(standup(), false);
});

test('the ordinary testsReady patch advances a claimed card with its owner and claim identity intact', (t) => {
  const { hive, read } = ledger(t, [pool('queued', { steps: STEPS })]);
  assert.equal(hive.claimPoolTask(read()[0], 'ada', pilot()), true);
  assert.equal(hive.patchTask('queued', { status: 'doing' }), true);
  const [doing] = read();
  const testsReady = {
    branch: 'ada/red', worktree: '/tmp/pool-tests', head: 'a'.repeat(40), uncovered: [], then: 'implement'
  };
  const plan = edit('task-patch', { id: doing.id, testsReady }, [doing], 'ada');
  assert.equal(plan.ok, true, plan.reason);
  assert.equal(hive.patchTask(doing.id, plan.patch), true);
  const [advanced] = read();
  assert.equal(advanced.assignee, 'ada');
  assert.equal(advanced.claimId, doing.claimId);
  assert.equal(currentStep(advanced).title, 'build');
});

// ---- card 1838: needs and approvalRequired no longer keep a card out of the pool ------------------

test('a create with needs or approvalRequired and assignment pool is accepted', () => {
  const generic = { title: 'Unity work', kind: 'code', project: PROJECT, assignment: 'pool' };
  for (const fields of [{ needs: ['unity'] }, { needs: ['unity', 'network'] }, { approvalRequired: true }]) {
    const result = edit('task-create', { ...generic, ...fields });
    assert.equal(result.ok, true, `${JSON.stringify(fields)}: ${result.reason}`);
    assert.ok(!result.card.assignee);
  }
});

test('a unity card is claimed only by a worker that lists unity; one without unity is skipped', () => {
  const unity = pool('unity-card', { needs: ['unity'] });
  const withUnity = worker('bea', { needs: ['unity'] });
  assert.equal(pick([unity], pilot({ workers: [worker('ada')] })), null, 'no capability list: skipped');
  assert.equal(pick([unity], pilot({ workers: [worker('ada', { needs: ['network'] })] })), null);
  assert.deepEqual(pick([unity], pilot({ workers: [worker('ada'), withUnity] })), ['unity-card', 'bea']);
  assert.deepEqual(pick([unity, pool('plain')], pilot({ workers: [worker('ada')] })), ['plain', 'ada'],
    'the skipped card does not block the queue');
  const both = pool('both', { needs: ['unity', 'network'] });
  assert.equal(pick([both], pilot({ workers: [withUnity] })), null, 'every need must be listed');
});

test('an approvalRequired card is claimed, and its merge is still held for Lime', () => {
  const { needsLimeApproval } = loadTs('src/main/harnessFfMerge.ts');
  const card = pool('approval', { approvalRequired: true });
  const claim = pick([card]);
  assert.deepEqual(claim, ['approval', 'ada']);
  assert.equal(needsLimeApproval({ ...card, assignee: 'ada', claimId: 'c1' }), true);
});

// ---- 9d0813002#3. A card with an unknown need is refused and logged, never silently unclaimable -------

test('9d0813002#3: a card whose need is not unity or network is not claimed, and the bad need is logged', () => {
  const { planPoolClaim } = loadTs('src/main/poolAssignment.ts');
  const lines = [];
  const state = pilot({ workers: [worker('ada', { needs: ['unity'] })], warn: (l) => lines.push(l) });
  assert.equal(planPoolClaim([pool('task-typo-1', { needs: ['Unity'] })], state), null);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /task-typo-1/);
  assert.match(lines[0], /Unity/);
});

// ---- card 4406: libvirt cards in the pool (design row: released to pool) ----
test('pool-assignment.test.cjs: after reclaim old holder false; pool worker with libvirt in cfg.needs claims it, one without is not eligible', () => {
  const { cardNeedsOf } = loadTs('src/shared/cardNeeds.ts');
  const held = { id: 'v1', status: 'doing', assignee: 'ada', needs: ['libvirt'], project: PROJECT };
  assert.ok(cardNeedsOf([held], 'ada').needs.includes('libvirt'));
  const reclaimed = pool('v1', { needs: ['libvirt'], assignee: undefined });
  assert.equal(cardNeedsOf([reclaimed], 'ada').needs.includes('libvirt'), false);
  const state = { workers: [worker('ada'), worker('bea', { needs: ['libvirt'] })] };
  assert.deepEqual(pick([reclaimed], state), ['v1', 'bea']);
  assert.equal(pick([reclaimed], pilot()), null);
});
