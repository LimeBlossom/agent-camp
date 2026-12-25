'use strict';

// Card 2286: the Boss parks a card until a set time with waitUntil (create_card / patch_card). It is stored on the
// card as the date wait, so the card derives blocked; the beat (and the Camp-start pass) lifts it once the time
// passes, the card is todo and open again, and the next wake beat starts its assignee.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { planTaskMessage } = loadTs('src/main/taskPatch.ts');
const { computeWaitingOn, cardColumn } = loadTs('src/shared/waitingOn.ts');
const { openCards } = loadTs('src/shared/openCards.ts');
const { HiveManager } = loadTs('src/main/hive.ts');
const { createCard, patchCard, handleCampMcpCall, CAMP_MCP_TOOLS } = loadTs('src/main/campTools.ts');

const NOW = '2026-12-08T08:00:00.000Z';
const W = 'bulba';
const FUTURE = '2026-12-08T14:25:00.000Z';
// A PokeCamp card is refused without these (the card bar), so every create here carries them.
const HARM = { harm: 'lime-asked', harmEvidence: 'Lime asked for a card parked until a set time' };
const card = (id, extra = {}) => ({
  id, title: 'T ' + id, status: 'todo', assignee: W, project: 'PokeCamp', priority: 'high', kind: 'code',
  dependsOn: [], createdAt: '2026-12-07T00:00:00.000Z', ...extra
});
const asBoss = (tasks, body, act = 'task-patch', now = NOW) => planTaskMessage({ act, body, sender: 'god', isBoss: true, tasks, now, poolWorkers: 3, knownAgentIds: [W] });
const applied = (tasks, plan) => tasks.map((t) => t.id !== plan.id ? t
  : Object.fromEntries(Object.entries({ ...t, ...plan.patch }).filter(([, v]) => v !== undefined)));
const byId = (tasks, id) => tasks.find((t) => t.id === id);
const kinds = (c, tasks) => computeWaitingOn(c, tasks).map((w) => w.kind);
const bossPark = (tasks, id, waitUntil) => {
  const plan = asBoss(tasks, { id, waitUntil });
  assert.equal(plan.ok, true, 'waitUntil refused: ' + plan.reason);
  return applied(tasks, plan);
};

test('the Boss parks a todo card with waitUntil: stored as the date wait, derived blocked, out of the open set', () => {
  const ledger = bossPark([card('adopt'), card('other')], 'adopt', '2026-12-08T08:25:00-06:00');
  const c = byId(ledger, 'adopt');
  assert.equal(c.waitUntil, undefined, 'waitUntil is the input; the card stores the wait once');
  assert.deepEqual(computeWaitingOn(c, ledger).filter((w) => w.kind === 'date').map((w) => w.until), [FUTURE]);
  assert.equal(cardColumn(c, ledger), 'blocked');
  assert.deepEqual(openCards(W, ledger).map((x) => x.id), ['other']);
});

test('a Boss waitUntil on a doing card moves it to todo; one already past or without a zone is refused', () => {
  const doing = bossPark([card('d', { status: 'doing' })], 'd', FUTURE);
  assert.equal(byId(doing, 'd').status, 'todo');
  const past = asBoss([card('p')], { id: 'p', waitUntil: '2026-12-07T00:00:00Z' });
  assert.equal(past.ok, false);
  assert.match(past.reason, /passed/);
  const zoneless = asBoss([card('z')], { id: 'z', waitUntil: '2026-12-08T09:00:00' });
  assert.equal(zoneless.ok, false);
  assert.match(zoneless.reason, /zone/);
});

test('the Boss lifts a waitUntil with null and a note saying what changed', () => {
  const ledger = bossPark([card('a')], 'a', FUTURE);
  const bare = asBoss(ledger, { id: 'a', waitUntil: null });
  assert.equal(bare.ok, false);
  assert.match(bare.reason, /notesAppend/);
  const said = asBoss(ledger, { id: 'a', waitUntil: null, notesAppend: 'nightly ran early' });
  assert.equal(said.ok, true, said.reason);
  const after = applied(ledger, said);
  assert.deepEqual(kinds(byId(after, 'a'), after), []);
});

test('create_card with waitUntil makes a card born waiting on that time', () => {
  const plan = asBoss([], { id: 'born', title: 'Adoption check', project: 'PokeCamp', ...HARM, waitUntil: FUTURE }, 'task-create');
  assert.equal(plan.ok, true, plan.reason);
  assert.equal(plan.card.waitUntil, undefined);
  assert.equal(plan.card.status, 'todo');
  assert.deepEqual(kinds(plan.card, [plan.card]), ['date']);
  const past = asBoss([], { id: 'late', title: 'x', assignee: W, project: 'PokeCamp', ...HARM, waitUntil: '2026-12-01T00:00:00Z' }, 'task-create');
  assert.equal(past.ok, false);
});

test('the create_card and patch_card tools carry waitUntil to the harness', () => {
  const writeFileFn = () => {};
  for (const name of ['create_card', 'patch_card']) {
    const tool = CAMP_MCP_TOOLS.find((t) => t.name === name);
    assert.ok(tool.inputSchema.properties.waitUntil, name + ' has waitUntil');
  }
  const made = createCard({ title: 'T', assignee: W, project: 'PokeCamp', ...HARM, waitUntil: FUTURE, outboxDir: '/o', writeFileFn });
  assert.equal(made.ok, true, made.error);
  assert.equal(made.createPayload.body.waitUntil, FUTURE);
  const patched = patchCard({ id: 'c1', waitUntil: FUTURE, outboxDir: '/o', writeFileFn });
  assert.equal(patched.ok, true, patched.error);
  assert.equal(patched.patchPayload.body.waitUntil, FUTURE);
  const lifted = patchCard({ id: 'c1', waitUntil: null, notesAppend: 'n', outboxDir: '/o', writeFileFn });
  assert.equal(lifted.ok, true, lifted.error);
  assert.equal(lifted.patchPayload.body.waitUntil, null);
});

test('waitUntil sent together with waitingOn is refused on a patch and a create', () => {
  const date = { kind: 'date', until: FUTURE };
  for (const waitingOn of [date, null]) {
    const patch = asBoss([card('both')], { id: 'both', waitUntil: FUTURE, waitingOn, notesAppend: 'n' });
    assert.equal(patch.ok, false, 'patch with waitingOn ' + JSON.stringify(waitingOn));
    assert.match(patch.reason, /not both/);
    const made = asBoss([], { id: 'b2', title: 'x', assignee: W, project: 'PokeCamp', ...HARM, waitUntil: FUTURE, waitingOn }, 'task-create');
    assert.equal(made.ok, false, 'create with waitingOn ' + JSON.stringify(waitingOn));
  }
  const typed = asBoss([card('n')], { id: 'n', waitUntil: 42 });
  assert.equal(typed.ok, false, 'a non-string waitUntil is refused');
  assert.match(typed.reason, /^waitUntil must be/, 'the refusal names waitUntil, not the waitingOn it becomes');
  const typedCreate = asBoss([], { id: 'n2', title: 'x', assignee: W, project: 'PokeCamp', ...HARM, waitUntil: 42 }, 'task-create');
  assert.match(typedCreate.reason, /^waitUntil must be/);
});

test('the create_card and patch_card MCP handlers pass waitUntil (and a null lift) into the outbox body', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'md-wait-until-2286-mcp-'));
  t.after(() => rmTree(root));
  fs.writeFileSync(path.join(root, 'tasks.json'), JSON.stringify({ tasks: [card('c1')] }));
  const call = (name, args) => {
    const outboxDir = fs.mkdtempSync(path.join(root, 'out-'));
    const res = handleCampMcpCall(name, args, { hiveRoot: root, agentId: 'boss', outboxDir });
    const files = fs.readdirSync(outboxDir).filter((f) => f.endsWith('.json'));
    assert.equal(files.length, 1, name + ' wrote one payload: ' + JSON.stringify(res));
    return JSON.parse(fs.readFileSync(path.join(outboxDir, files[0]), 'utf8')).body;
  };
  assert.equal(call('create_card', { title: 'T', project: 'PokeCamp', ...HARM, assignee: W, waitUntil: FUTURE }).waitUntil, FUTURE);
  assert.equal(call('patch_card', { id: 'c1', waitUntil: FUTURE }).waitUntil, FUTURE);
  const lift = call('patch_card', { id: 'c1', waitUntil: null, notesAppend: 'ran early' });
  assert.ok('waitUntil' in lift, 'the null lift reaches the body');
  assert.equal(lift.waitUntil, null);
});

test('a non-string waitUntil through create_card or patch_card reaches taskPatch and is refused, never dropped or turned into a lift', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'md-wait-until-2286-bad-'));
  t.after(() => rmTree(root));
  fs.writeFileSync(path.join(root, 'tasks.json'), JSON.stringify({ tasks: [card('c1')] }));
  const call = (name, args) => {
    const outboxDir = fs.mkdtempSync(path.join(root, 'out-'));
    const res = handleCampMcpCall(name, args, { hiveRoot: root, agentId: 'boss', outboxDir });
    const files = fs.readdirSync(outboxDir).filter((f) => f.endsWith('.json'));
    assert.equal(files.length, 1, name + ' wrote one payload: ' + JSON.stringify(res));
    return JSON.parse(fs.readFileSync(path.join(outboxDir, files[0]), 'utf8'));
  };
  const parked = card('c1', { status: 'blocked', waitingOn: { kind: 'date', until: FUTURE } });
  const patchMsg = call('patch_card', { id: 'c1', waitUntil: 42, notesAppend: 'x' });
  assert.notEqual(patchMsg.body.waitUntil, null, 'a bad waitUntil is not sent as the null lift');
  const plan = asBoss([parked], patchMsg.body);
  assert.equal(plan.ok, false, 'a bad waitUntil on a patch is refused, the park stays');
  assert.match(plan.reason, /^waitUntil must be/);
  const createMsg = call('create_card', { title: 'T', project: 'PokeCamp', ...HARM, assignee: W, waitUntil: 42 });
  assert.ok('waitUntil' in createMsg.body, 'a bad waitUntil on a create is not dropped');
  const createPlan = asBoss([], { id: 'n9', ...createMsg.body }, createMsg.act || 'task-create');
  assert.equal(createPlan.ok, false, 'a bad waitUntil on a create is refused, no unparked card');
  assert.match(createPlan.reason, /^waitUntil must be/);
});

test('a Boss waitUntil on a card that is already parked replaces its date', () => {
  const LATER = '2026-12-09T09:00:00.000Z';
  const parked = bossPark([card('p')], 'p', FUTURE);
  const moved = bossPark(parked, 'p', LATER);
  assert.equal(byId(moved, 'p').workerWait.until, LATER);
  const sooner = bossPark(moved, 'p', FUTURE);
  assert.equal(byId(sooner, 'p').workerWait.until, FUTURE, 'an earlier date replaces a later one too');
});

// Seeded from log.jsonl handed-off-leaves-doing claimReleased:true (12-22 00:15 to 00:18 CST): patch_card with an
// assignee on a parked card answered ok and listed assignee as applied, and the same write released it to the pool.
test('a Boss assignee on a card that stays parked is refused with the wait named, never reported applied and dropped', () => {
  const waits = [
    { kind: 'date', until: FUTURE },
    { kind: 'restart', why: 'Claude in Chrome extension reconnects' }
  ];
  for (const workerWait of waits) {
    const parked = [card('w', { assignee: '', assignment: 'pool', workerWait })];
    for (const body of [{ id: 'w', assignee: W }, { id: 'w', assignee: W, assignment: 'manual' }]) {
      const plan = asBoss(parked, body);
      assert.equal(plan.ok, false, 'assignee on a ' + workerWait.kind + ' wait is refused');
      assert.match(plan.reason, new RegExp('^assignee "' + W + '" would not be kept on w: it is parked \\(waitingOn ' + workerWait.kind));
    }
    const lifted = asBoss(parked, { id: 'w', assignee: W, waitingOn: null, notesAppend: 'starting it now' });
    assert.equal(lifted.ok, true, 'assignee with the lift in the same patch: ' + lifted.reason);
    assert.equal(byId(applied(parked, lifted), 'w').assignee, W);
  }
  assert.match(asBoss([card('d', { assignee: '', assignment: 'pool', workerWait: waits[0] })], { id: 'd', assignee: W }).reason, /until 2026-12-08T14:25:00.000Z/);
  const both = asBoss([card('n', { assignee: '' })], { id: 'n', assignee: W, waitUntil: FUTURE });
  assert.equal(both.ok, false, 'a patch that parks and assigns at once is refused too');
  const open = asBoss([card('o', { assignee: '' })], { id: 'o', assignee: W });
  assert.equal(open.ok, true, 'a card that does not wait takes the assignee: ' + open.reason);
});

// Every test below goes through the real write (HiveManager.applyTaskMessage, then writeTasks' settleHandoffs), so what
// they read is what tasks.json stores, not a local merge of the plan.
const FAR = '2099-01-01T09:00:00.000Z';
const AFTER_FAR = '2099-01-01T09:05:00.000Z';
async function floor(t, tasks) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-wait-until-2286-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: W, name: 'Bulba', provider: 'claude', cwd: home, role: 'Developer' });
  hive.setLiveAgentSource(() => [W]);
  hive.setAgentIdleSource(() => true);
  hive.setFreshStartHook(() => {});
  hive.writeTasks(tasks);
  const read = () => hive.tasks().tasks;
  const boss = (act, body) => hive.applyTaskMessage('god-1', act, body);
  return { hive, read, boss };
}
const refusal = (out) => JSON.stringify(out);

test('a Boss waitUntil through the real write releases the assignee to the pool; the beat makes it a todo pool card once the time passes', async (t) => {
  const f = await floor(t, [card('due'), card('later')]);
  f.boss('task-patch', { id: 'due', waitUntil: FAR });
  f.boss('task-patch', { id: 'later', waitUntil: '2099-06-01T00:00:00.000Z' });
  const parked = byId(f.read(), 'due');
  assert.deepEqual(parked.workerWait && parked.workerWait.until, FAR, 'the park is stored');
  assert.equal(parked.assignee, '', 'a parked card is released in the same write (settleHandoff rule e)');
  assert.equal(parked.assignment, 'pool');
  assert.equal(parked.releasedBy, W);
  assert.deepEqual(f.hive.releaseWorkerWaits({ now: '2099-01-01T08:30:00.000Z' }), []);
  assert.deepEqual(f.hive.releaseWorkerWaits({ now: AFTER_FAR }), ['due']);
  const after = f.read();
  const due = byId(after, 'due');
  assert.equal(due.status, 'todo');
  assert.equal(due.workerWait, undefined);
  assert.deepEqual(kinds(due, after), []);
  assert.match(String(due.notes), /2099-01-01T09:00/);
  assert.equal(cardColumn(byId(after, 'later'), after), 'blocked');
});

test('a waitUntil that passed while Camp was down is lifted by the Camp-start pass', async (t) => {
  const f = await floor(t, [card('overnight')]);
  f.boss('task-patch', { id: 'overnight', waitUntil: FAR });
  assert.deepEqual(kinds(byId(f.read(), 'overnight'), f.read()), ['date']);
  assert.deepEqual(f.hive.releaseWorkerWaits({ now: AFTER_FAR, appStart: true }), ['overnight']);
  assert.deepEqual(kinds(byId(f.read(), 'overnight'), f.read()), []);
});

test('create_card with waitUntil through the real write: a pool card is stored parked; one naming an assignee the write would drop is refused', async (t) => {
  const f = await floor(t, [card('other')]);
  const pool = f.boss('task-create', { id: 'born', title: 'Adoption check', project: 'PokeCamp', kind: 'code', ...HARM, waitUntil: FAR });
  const born = byId(f.read(), 'born');
  assert.ok(born, 'the pool create is stored: ' + refusal(pool));
  assert.equal(born.workerWait.until, FAR);
  assert.deepEqual(kinds(born, f.read()), ['date']);
  const named = f.boss('task-create', { id: 'named', title: 'Adoption check 2', assignee: W, project: 'PokeCamp', kind: 'code', ...HARM, waitUntil: FAR });
  assert.equal(byId(f.read(), 'named'), undefined, 'a create whose assignee the write releases stores no card');
  assert.match(refusal(named), /assignee \\"bulba\\" would not be kept on named: it is parked \(waitingOn date until 2099-01-01T09:00:00.000Z\)/);
  // A card the pool could never claim (no project) keeps its worker through a park, so the create is taken as sent.
  f.boss('task-create', { id: 'kept', title: 'Outside chore', assignee: W, waitUntil: FAR });
  const kept = byId(f.read(), 'kept');
  assert.ok(kept, 'a create whose assignee survives is stored');
  assert.equal(kept.assignee, W);
  assert.equal(kept.workerWait.until, FAR);
});

test('waitUntil never stores a date wait on a done card: a closing patch and a superseded create are refused', async (t) => {
  const f = await floor(t, [card('c', { assignee: '', assignment: 'pool' }), card('new')]);
  for (const body of [{ id: 'c', status: 'done', merge: false, waitUntil: FAR }, { id: 'c', supersededBy: 'new', waitUntil: FAR }]) {
    const out = f.boss('task-patch', body);
    const c = byId(f.read(), 'c');
    assert.equal(c.workerWait, undefined, 'no wait is stored: ' + refusal(out));
    assert.equal(c.status, 'todo', 'the refused patch closes nothing');
    assert.match(refusal(out), /a park cannot be set on c in the patch that closes it/);
  }
  const out = f.boss('task-create', { id: 'dup', title: 'Duplicate', project: 'PokeCamp', kind: 'code', ...HARM, supersededBy: 'new', waitUntil: FAR });
  assert.equal(byId(f.read(), 'dup'), undefined, 'the superseded create is not stored: ' + refusal(out));
  assert.match(refusal(out), /waitUntil cannot park a card that is created done/);
  const planned = asBoss([card('new')], { id: 'dup', title: 'Duplicate', project: 'PokeCamp', ...HARM, supersededBy: 'new', waitUntil: FUTURE }, 'task-create');
  assert.equal(planned.ok, false);
});

// Seeded from log.jsonl 12-24: the Boss sent {assignment: 'manual', assignee} to wwr-text-tables-foundation, parked on a
// Snivy check, got ok twice and the worker never got the card (card camp-assign-on-parked-card-dropped).
const onCheck = (checkStatus, extra = {}) => [
  card('tables', { assignee: '', assignment: 'pool', workerWait: { kind: 'card', id: 'check', at: NOW }, notes: 'parked on the check', ...extra }),
  card('check', { assignee: '', status: checkStatus })
];
const give = { id: 'tables', assignment: 'manual', assignee: W, notesAppend: 'back to you' };

test('a Boss assignee on a card whose wait is already over lifts the park, notes why, and is stored through the real write', async (t) => {
  const over = [
    { kind: 'card', id: 'check', at: NOW },
    { kind: 'date', until: '2000-01-01T00:00:00.000Z', at: NOW }
  ];
  for (const workerWait of over) {
    const f = await floor(t, onCheck('done', { workerWait }));
    const out = f.boss('task-patch', give);
    const stored = byId(f.read(), 'tables');
    assert.equal(stored.assignee, W, workerWait.kind + ': ' + refusal(out));
    assert.equal(stored.workerWait, undefined, workerWait.kind);
    assert.match(stored.notes, /parked on the check[^]*back to you[^]*park released: /);
  }
});

test('a Boss assignee on a card whose named card is still open is refused with the lift to send', () => {
  const plan = asBoss(onCheck('doing'), give);
  assert.equal(plan.ok, false);
  assert.match(plan.reason, /it is parked \(waitingOn card\).*waitingOn null and a notesAppend/);
});

test('a Boss assignee on a card that waits on Lime or on the Boss for its done is refused with the reason', () => {
  // A review stamp is not one of these: a Boss assignment ends the review (card camp-declined-merge-keeps-worker).
  for (const wait of [{ askHold: { at: NOW } }, { approveAction: { kind: 'merge' } }]) {
    const plan = asBoss([card('h', { assignee: '', assignment: 'pool', ...wait })], { id: 'h', assignee: W });
    assert.equal(plan.ok, false, Object.keys(wait)[0] + ' accepted the assignee');
    assert.match(plan.reason, /^assignee "bulba" would not be kept on h: its done waits on the Boss/);
  }
});
