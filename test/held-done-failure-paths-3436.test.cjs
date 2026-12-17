'use strict';

require('../test-support/fixture-identity.cjs');

/** Card task-20261210032823-3436: the held-done failure paths that card 3424's narrowed design left to test. The base check is a deferred stub, so each test decides when and how it settles. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const redOnBaseModule = loadTs('src/main/redOnBase.ts');

const { spawnSync } = require('node:child_process');

function repo(dir) {
  const g = (...a) => { const r = spawnSync('git', ['-C', dir, ...a], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  g('init', '-q', '-b', 'w');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'a\n');
  g('add', '-A'); g('commit', '-q', '-m', 'tests');
  return g('rev-parse', 'HEAD');
}
const RED = { red: true, testsOnly: false, files: ['test/new.test.cjs'], output: '' };
const GREEN = { red: false, testsOnly: false, files: ['test/new.test.cjs'], output: '' };

async function floor(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-held-fail-'));
  const wt = fs.mkdtempSync(path.join(os.tmpdir(), 'held-fail-wt-'));
  const original = redOnBaseModule.redOnBase;
  const consoleError = console.error;
  console.error = () => {};
  let settle = null;
  redOnBaseModule.redOnBase = () => new Promise((resolve, reject) => { settle = { resolve, reject }; });
  t.after(() => { redOnBaseModule.redOnBase = original; console.error = consoleError; rmTree(home); rmTree(wt); });
  const hive = new HiveManager(() => home);
  // Card task-20261213-done-gate-tests-step: a done at the testsReady head waits for the checkpoint; settle it as the
  // real one does for a head that holds the fix (these commits carry tests and fix).
  hive.setTestsReadyObserver((_s, cardId) => hive.settleTestsCheckpoint(cardId, 'Checkpoint: head already holds the fix.', 'no-restart'));
  await hive.ensureAgent({ id: 'god-1', name: 'Michael', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'worker-1', name: 'Creed', provider: 'claude', cwd: home });
  await hive.ensureAgent({ id: 'worker-2', name: 'Dwight', provider: 'claude', cwd: home });
  const HEAD = repo(wt);
  const ready = { branch: 'w', worktree: wt, head: HEAD, then: 'implement', uncovered: [] };
  const open = (id, assignee) => ({ id, title: 'Fix v ' + id, assignee, status: 'doing', dependsOn: [], createdAt: '2026-12-06T00:00:00Z', ...(id === 'c1' ? {} : { merge: false }) });
  const root = path.join(home, 'hive');
  const send = (agent, msg) => {
    fs.writeFileSync(path.join(root, 'agents', agent, 'outbox', Math.random().toString(36).slice(2) + '.json'), JSON.stringify(msg), 'utf8');
    return hive.routeOnce();
  };
  const f = {
    hive, home, send, ready, open,
    cards: () => hive.tasks().tasks,
    card: (id) => hive.tasks().tasks.find((c) => c.id === id),
    reassign: (id, to) => hive.writeTasks(f.cards().map((c) => (c.id === id ? { ...c, assignee: to } : c))),
    readyFor: (id, sender) => send(sender, { to: 'harness', act: 'task-patch', body: { id, testsReady: ready } }),
    doneFor: (id) => ({ to: 'god-1', act: 'done', subject: id + ' done', cardId: id, body: 'finished' }),
    subjects: (agent) => hive.inbox(agent).map((m) => m.subject),
    drops: (agent, re) => hive.inbox(agent).map((m) => m.subject).filter((s) => /held done dropped on c1/.test(s) && (!re || re.test(s))),
    bossDones: (id) => hive.inbox('god-1').filter((m) => m.act === 'done' && m.subject === id + ' done').length,
    refusals: (agent, id) => hive.inbox(agent).map((m) => m.subject).filter((s) => new RegExp('Done held on ' + id).test(s)).length,
    logKinds: () => hive.logTail(400).map((e) => e.kind),
    verdict: async (v) => { settle.resolve(v); await hive.redOnBaseSettled(); },
    crash: async () => { settle.reject(new Error('check crashed')); await hive.redOnBaseSettled(); },
    allMail: () => ['worker-1', 'worker-2'].flatMap((a) => hive.inbox(a).map((m) => a + ': ' + m.subject)),
  };
  hive.writeTasks([open('c1', 'worker-1'), open('c2', 'worker-1')]);
  return f;
}

/** A done of a sender who is not the pending sender is not held by F1, so a held entry for it is seeded in the hold map the way a restart-free earlier hold would have left it. */
function seedHold(f, from, cardId = 'c1') {
  const dir = path.join(f.home, 'hive', 'agents', from, 'outbox');
  const name = 'seeded-' + from + '.json';
  fs.mkdirSync(path.join(dir, '.sent'), { recursive: true });
  const archived = path.join(dir, '.sent', name);
  fs.writeFileSync(archived, JSON.stringify({ ...f.doneFor(cardId), from }), 'utf8');
  f.hive.heldDones.set(cardId, [...(f.hive.heldDones.get(cardId) ?? []), { from, full: path.join(dir, name), archived }]);
}

/** c1 pending for worker-1 with its done held. */
async function held(t) {
  const f = await floor(t);
  f.readyFor('c1', 'worker-1');
  f.send('worker-1', f.doneFor('c1'));
  assert.equal(f.hive.heldDones.get('c1')?.length, 1, 'the done is held');
  return f;
}

test('T4a: an unstamped done from a sender whose card was reassigned is not held by a pending check on that card', async (t) => {
  const f = await floor(t);
  f.readyFor('c1', 'worker-1');
  f.reassign('c1', 'worker-2');
  f.send('worker-1', { to: 'god-1', act: 'done', subject: 'free done', body: 'finished' });
  assert.equal(f.hive.inbox('god-1').filter((m) => m.act === 'done').length, 1, 'the done reaches the Boss at once');
  assert.equal(f.hive.heldDones.get('c1') ?? undefined, undefined, 'nothing is held under c1');
  assert.equal(f.refusals('worker-1', 'c1'), 0, 'no refusal mail');
  await f.verdict(RED);
});

test('T4b: an unstamped done while two checks are pending for the sender is held under neither', async (t) => {
  const f = await floor(t);
  f.readyFor('c1', 'worker-1');
  f.readyFor('c2', 'worker-1');
  f.hive.writeTasks(f.cards().map((c) => ({ ...c, assignee: 'worker-2' })));
  f.send('worker-1', { to: 'god-1', act: 'done', subject: 'free done', body: 'finished' });
  assert.equal((f.hive.heldDones.get('c1') ?? []).length + (f.hive.heldDones.get('c2') ?? []).length, 0, 'both hold lists are empty');
  assert.equal(f.refusals('worker-1', 'c1') + f.refusals('worker-1', 'c2'), 0, 'no refusal mail');
});

test('T6: an escalate patch between the hold and a red settle leaves the hold intact: the newest done is replayed once', async (t) => {
  const f = await held(t);
  f.send('worker-1', { to: 'harness', act: 'task-patch', body: { id: 'c1', escalate: { reason: 'stuck' } } });
  assert.equal(f.card('c1').assignee, 'worker-1');
  assert.equal(f.card('c1').testsReady.head, f.ready.head);
  await f.verdict(RED);
  assert.equal(f.bossDones('c1'), 1, 'one done reaches the Boss');
  assert.equal(f.drops('worker-1').length, 0, 'no drop mail');
});

test('T5b: a reassigned sender sends a done typed c1: both of its entries drop with ONE mail to it', async (t) => {
  const f = await held(t);
  f.reassign('c1', 'worker-2');
  f.send('worker-1', f.doneFor('c1'));
  await f.verdict(RED);
  assert.equal(f.bossDones('c1'), 0, 'neither done is replayed');
  assert.equal(f.drops('worker-1', /reassigned/).length, 1, 'one reassigned mail to worker-1');
  assert.equal(f.hive.heldDones.has('c1'), false);
});

test('T5c: a done stamped c1 by the new owner while the check is pending for the old sender: the old entry drops once and the new owner entry is replayed once', async (t) => {
  const f = await held(t);
  f.reassign('c1', 'worker-2');
  seedHold(f, 'worker-2');
  await f.verdict(RED);
  assert.equal(f.drops('worker-1', /reassigned/).length, 1, 'one mail to the old owner');
  assert.equal(f.bossDones('c1'), 1, 'the new owner done reaches the Boss once');
});

test('T5c2: the new owner sends its own done stamped c1 while the check is pending for the old sender: F1 holds it and refuses it with mail, no bypass to the Boss', async (t) => {
  const f = await held(t);
  f.reassign('c1', 'worker-2');
  f.send('worker-2', f.doneFor('c1'));
  assert.equal(f.bossDones('c1'), 0, 'the new owner done is not routed to the Boss while c1 is checked');
  assert.equal((f.hive.heldDones.get('c1') ?? []).filter((h) => h.from === 'worker-2').length, 1, 'the new owner done is held under c1');
  assert.equal(f.refusals('worker-2', 'c1'), 1, 'the new owner gets the refusal mail');
  await f.verdict(RED);
  assert.equal(f.drops('worker-1', /reassigned/).length, 1, 'the old sender entry drops once');
  assert.equal(f.bossDones('c1'), 1, 'only the new owner done is replayed');
});

test('T5c3: the new owner done held under c1, green settle with the reopen applied: the new owner hears once that its done was dropped, the Boss gets none', async (t) => {
  const f = await held(t);
  f.reassign('c1', 'worker-2');
  f.send('worker-2', f.doneFor('c1'));
  await f.verdict(GREEN);
  assert.equal(f.bossDones('c1'), 0);
  assert.equal(f.drops('worker-2').length, 1, 'one drop mail to the new owner');
});

test('T5d: reassigned A to B to A mid-check: the assignee at settle is A, nothing drops, one done is replayed', async (t) => {
  const f = await held(t);
  f.reassign('c1', 'worker-2');
  f.reassign('c1', 'worker-1');
  await f.verdict(RED);
  assert.equal(f.drops('worker-1').length, 0);
  assert.equal(f.bossDones('c1'), 1);
});

test('T5d2: A to B to A: the done held under B is dropped with ONE mail to B, A newest is replayed, A gets no drop mail', async (t) => {
  const f = await held(t);
  f.reassign('c1', 'worker-2');
  seedHold(f, 'worker-2');
  f.reassign('c1', 'worker-1');
  await f.verdict(RED);
  assert.equal(f.drops('worker-2', /reassigned/).length, 1, 'one mail to B');
  assert.equal(f.drops('worker-1').length, 0, 'A gets no drop mail');
  assert.equal(f.bossDones('c1'), 1, 'one review-bound done');
});

test('T11: reassigned A to B, green settle, reopen applied: the held done is not replayed, A gets the refused mail and B nothing', async (t) => {
  const f = await held(t);
  f.reassign('c1', 'worker-2');
  await f.verdict(GREEN);
  assert.equal(f.bossDones('c1'), 0);
  assert.equal(f.subjects('worker-1').filter((s) => /testsReady refused on c1/.test(s)).length, 1);
  assert.equal(f.allMail().filter((s) => /^worker-2: .*c1/.test(s)).length, 0, 'B hears nothing');
});

test('T12: reassigned A to B, green settle, reopen patch fails: one drop mail in total and no replay', async (t) => {
  const f = await held(t);
  f.reassign('c1', 'worker-2');
  f.hive.patchTask = () => false;
  await f.verdict(GREEN);
  assert.equal(f.drops('worker-1').length, 1, 'exactly one drop mail in total');
  assert.equal(f.bossDones('c1'), 0);
});

test('T12b: the card returned to the pool, green settle, reopen applied: the held done is not replayed and the sender hears once', async (t) => {
  const f = await held(t);
  f.hive.writeTasks(f.cards().map((c) => (c.id === 'c1' ? { ...c, assignee: '', status: 'todo' } : c)));
  await f.verdict(GREEN);
  assert.equal(f.bossDones('c1'), 0);
  assert.equal(f.allMail().filter((s) => /testsReady refused on c1|held done dropped on c1/.test(s)).length, 1, 'one mail in total');
});

test('T13: reassigned A to B and the card done at settle: one drop mail in total, no replay', async (t) => {
  const f = await held(t);
  f.hive.writeTasks(f.cards().map((c) => (c.id === 'c1' ? { ...c, assignee: 'worker-2', status: 'done', testsReady: f.ready } : c)));
  await f.verdict(RED);
  assert.equal(f.drops('worker-1').length, 1, 'one mail in total');
  assert.equal(f.bossDones('c1'), 0);
});

test('T15: reassigned mid-check and the verdict is null (infra unknown): one mail to A, no replay under B', async (t) => {
  const f = await held(t);
  f.reassign('c1', 'worker-2');
  await f.verdict(null);
  assert.equal(f.drops('worker-1', /reassigned/).length, 1);
  assert.equal(f.bossDones('c1'), 0);
});

test('T14: reassigned mid-check and a red settle: A entry dropped with one mail, no replay, B gets nothing', async (t) => {
  const f = await held(t);
  f.reassign('c1', 'worker-2');
  await f.verdict(RED);
  assert.equal(f.drops('worker-1', /reassigned/).length, 1);
  assert.equal(f.bossDones('c1'), 0);
  assert.equal(f.allMail().filter((s) => /^worker-2: .*(held done|Done refused)/.test(s)).length, 0, 'B is told nothing');
});

test('T16: reassigned mid-check and the check throws with the ledger readable: one mail to A, no replay', async (t) => {
  const f = await held(t);
  f.reassign('c1', 'worker-2');
  await f.crash();
  assert.equal(f.drops('worker-1', /reassigned/).length, 1);
  assert.equal(f.bossDones('c1'), 0);
});

test('T16b: A and B dones held, the check throws, ledger unreadable: one mail each, nothing replayed, the hold and pending are empty', async (t) => {
  const f = await held(t);
  f.reassign('c1', 'worker-2');
  seedHold(f, 'worker-2');
  fs.writeFileSync(path.join(f.home, 'hive', 'tasks.json'), '{ not json');
  await f.crash();
  assert.equal(f.drops('worker-1', /could not be read/).length, 1);
  assert.equal(f.drops('worker-2', /could not be read/).length, 1);
  assert.equal(f.bossDones('c1'), 0);
  assert.equal(f.hive.heldDones.has('c1'), false);
  assert.equal(f.hive.redOnBasePending.has('c1'), false);
});

test('T16c: A and B dones held, the check throws, c1 not on the board: one mail per sender, nothing replayed', async (t) => {
  const f = await held(t);
  f.reassign('c1', 'worker-2');
  seedHold(f, 'worker-2');
  f.hive.writeTasks(f.cards().filter((c) => c.id !== 'c1'));
  await f.crash();
  assert.equal(f.drops('worker-1', /not on the board/).length, 1);
  assert.equal(f.drops('worker-2', /not on the board/).length, 1);
  assert.equal(f.bossDones('c1'), 0);
});

test('T17: reassigned mid-check and the head changed at settle: one mail total to A, no second head-changed mail', async (t) => {
  const f = await held(t);
  f.hive.writeTasks(f.cards().map((c) => (c.id === 'c1' ? { ...c, assignee: 'worker-2', testsReady: { ...f.ready, head: 'f'.repeat(40) } } : c)));
  await f.verdict(RED);
  assert.equal(f.drops('worker-1').length, 1);
});

test('T17b: A and B dones held, head changed at settle: each sender gets one head-changed mail', async (t) => {
  const f = await held(t);
  f.reassign('c1', 'worker-2');
  seedHold(f, 'worker-2');
  f.hive.writeTasks(f.cards().map((c) => (c.id === 'c1' ? { ...c, testsReady: { ...f.ready, head: 'f'.repeat(40) } } : c)));
  await f.verdict(RED);
  assert.equal(f.drops('worker-1', /changed/).length, 1, 'A is mailed once, with the head-changed reason');
  assert.equal(f.drops('worker-2', /changed/).length, 1, 'B is mailed once');
});

test('T8c: routeOnce throws once while replaying the newest done: the file is back in the outbox and the next tick routes it once', async (t) => {
  const f = await held(t);
  const real = f.hive.routeOnce.bind(f.hive);
  let calls = 0;
  f.hive.routeOnce = () => { if (calls++ === 0) throw new Error('route crashed'); return real(); };
  await f.verdict(RED);
  assert.equal(f.hive.heldDones.has('c1'), false, 'no hold entry is left');
  f.hive.routeOnce = real;
  f.hive.routeOnce();
  await f.hive.redOnBaseSettled();
  assert.equal(f.bossDones('c1'), 1, 'the next tick routes it as a fresh done');
  assert.equal(f.drops('worker-1').length, 0, 'no drop mail');
});

test('T10: the card is reclaimed to the pool mid-check through reclaimUnavailablePoolCards: one mail at settle, no replay', async (t) => {
  const f = await held(t);
  f.hive.writeTasks(f.cards().map((c) => (c.id === 'c1' ? { ...c, assignment: 'pool' } : c)));
  f.hive.isAgentUnavailable = (id) => id === 'worker-1';
  assert.deepEqual(f.hive.reclaimUnavailablePoolCards(), ['c1']);
  assert.equal(f.drops('worker-1').length, 0, 'no mail at patch time');
  await f.verdict(RED);
  assert.equal(f.drops('worker-1').length, 1, 'one mail at settle');
  assert.equal(f.bossDones('c1'), 0);
});
