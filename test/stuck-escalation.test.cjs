'use strict';
/**
 * Card 2401: Camp escalates a stuck worker to the Boss after repeated todo nudges change nothing.
 *
 * StuckEscalator (src/main/stuckEscalation.ts) counts the todo nudges each worker gets for an unchanged card set
 * (stuckSetKey: ids, statuses and humanQA count; notes and updatedAt are not progress). At STUCK_NUDGE_LIMIT it sends
 * the Boss ONE request (worker, cards, nudge count and times, the worker's last reply, clipped), logs a
 * stuck-escalation row, and holds further nudges for that set until the set changes or the Boss acts.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const filedDigest = require('../test-support/boss-digest.cjs');

const electron = require.resolve('electron');
require.cache[electron] = {
  id: electron,
  filename: electron,
  loaded: true,
  exports: { Notification: class { show() {} static isSupported() { return false; } } }
};

// Loaded inside each test so a missing export fails only the tests that need it.
const mod = () => loadTs('src/main/stuckEscalation.ts');
const { agentStamp } = loadTs('src/main/agentTime.ts');

const WORKER = 'bulbasaur-1';
const OTHER = 'charmander-1';
const GOD = 'god-1';
/** 02:00 CST on 12-08, when the evidence run of nudges began. */
const T0 = Date.parse('2026-12-08T08:00:00.000Z');
const TEN_MIN = 10 * 60_000;
const card = (id, status = 'todo', extra = {}) => ({ id, title: 'Title of ' + id, status, assignee: WORKER, ...extra });
const STUCK_IDS = ['camp-codex-boss-context-pressure', 'camp-pool-sessionstart-delayed-after-respawn', 'camp-pool-startup-fixture-cleanup', 'camp-test-scope-live-check'];
const stuckCards = (patch = {}) => STUCK_IDS.map((id) => card(id, 'todo', patch[id] ?? {}));
const REPLY = 'Nothing has changed: all four cards still wait on a Camp restart, and the harness refused status "blocked".';

function memStore(initial) {
  let value = initial;
  return {
    read: () => value,
    // A JSON round trip: what is stored must survive being written to disk.
    write: (state) => { value = JSON.parse(JSON.stringify(state)); }
  };
}

function rig(opts = {}) {
  const { StuckEscalator } = mod();
  const sent = [];
  const rows = [];
  let now = T0;
  const esc = new StuckEscalator({
    send: (m) => { sent.push(m); return { id: 'msg-' + sent.length }; },
    log: (row) => rows.push(row),
    name: (id) => (id === WORKER ? 'Bulbasaur' : id === OTHER ? 'Charmander' : id),
    now: () => now,
    ...(opts.store ? { store: opts.store } : {})
  });
  return {
    esc, sent, rows,
    nudge(agentId, cards, at) { if (at !== undefined) now = at; esc.nudged(agentId, cards); },
    escalations: () => rows.filter((r) => r && r.kind === 'stuck-escalation')
  };
}

test('the limit starts at 3 nudges', () => {
  assert.equal(mod().STUCK_NUDGE_LIMIT, 3);
});

test('three nudges for an unchanged set send the Boss one request with what it needs to act', () => {
  const r = rig();
  r.nudge(WORKER, stuckCards(), T0);
  r.esc.replied(WORKER, REPLY);
  r.nudge(WORKER, stuckCards(), T0 + TEN_MIN);
  r.esc.replied(WORKER, REPLY);
  assert.equal(r.sent.length, 0, 'two nudges are not yet stuck');
  r.nudge(WORKER, stuckCards(), T0 + 2 * TEN_MIN);

  assert.equal(r.sent.length, 1);
  const m = r.sent[0];
  assert.equal(m.to, 'boss');
  assert.equal(m.act, 'request', 'a request, so the Boss wakes for it');
  assert.notEqual(m.digest, true, 'never filed as a digest line');
  assert.match(m.subject, /Bulbasaur/);
  assert.ok(m.body.includes(WORKER), 'names the worker id');
  for (const id of STUCK_IDS) assert.ok(m.body.includes(id), 'names card ' + id);
  assert.match(m.body, /\b3\b/, 'gives the nudge count');
  for (const at of [T0, T0 + TEN_MIN, T0 + 2 * TEN_MIN]) {
    assert.ok(m.body.includes(agentStamp(at)), 'gives nudge time ' + agentStamp(at));
  }
  assert.ok(m.body.includes(REPLY), 'quotes the worker\'s last reply');
});

test('the escalation is logged as one stuck-escalation row a re-measure can count', () => {
  const r = rig();
  for (let i = 0; i < 3; i++) r.nudge(WORKER, stuckCards(), T0 + i * TEN_MIN);
  const rows = r.escalations();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].agentId, WORKER);
  assert.deepEqual([...rows[0].cards].sort(), [...STUCK_IDS].sort());
  assert.equal(rows[0].nudges, 3);
});

test('the escalated set is held: no more nudges for it and never a second request', () => {
  const r = rig();
  assert.equal(r.esc.holds(WORKER, stuckCards()), false, 'nothing held before any nudge');
  for (let i = 0; i < 3; i++) r.nudge(WORKER, stuckCards(), T0 + i * TEN_MIN);
  assert.equal(r.esc.holds(WORKER, stuckCards()), true);
  for (let i = 3; i < 8; i++) r.nudge(WORKER, stuckCards(), T0 + i * TEN_MIN);
  assert.equal(r.sent.length, 1);
  assert.equal(r.escalations().length, 1);
  assert.equal(r.esc.holds(WORKER, stuckCards()), true, 'still held');
});

test('nudges count only in a row: a different set in between restarts the count', () => {
  const r = rig();
  const other = [...stuckCards(), card('camp-new-card')];
  r.nudge(WORKER, stuckCards(), T0);
  r.nudge(WORKER, other, T0 + TEN_MIN);
  r.nudge(WORKER, stuckCards(), T0 + 2 * TEN_MIN);
  r.nudge(WORKER, stuckCards(), T0 + 3 * TEN_MIN);
  assert.equal(r.sent.length, 0, 'A, B, A, A is only two in a row');
  r.nudge(WORKER, stuckCards(), T0 + 4 * TEN_MIN);
  assert.equal(r.sent.length, 1);
});

test('a changed set lifts the hold and needs three fresh nudges to escalate again', () => {
  const r = rig();
  for (let i = 0; i < 3; i++) r.nudge(WORKER, stuckCards(), T0 + i * TEN_MIN);
  const moved = stuckCards({ 'camp-test-scope-live-check': { status: 'doing' } });
  assert.equal(r.esc.holds(WORKER, moved), false, 'a status change is a different set');
  r.nudge(WORKER, moved, T0 + 3 * TEN_MIN);
  r.nudge(WORKER, moved, T0 + 4 * TEN_MIN);
  assert.equal(r.sent.length, 1, 'the new set has only two nudges');
  r.nudge(WORKER, moved, T0 + 5 * TEN_MIN);
  assert.equal(r.sent.length, 2, 'the new set is stuck too');
  assert.equal(r.esc.holds(WORKER, moved), true);
});

test('notes, updatedAt and harness relation notes are not progress; a new humanQA entry is', () => {
  const { stuckSetKey } = mod();
  const base = stuckCards();
  const noted = stuckCards({
    'camp-codex-boss-context-pressure': { notes: 'related task-1 -> doing\nrelated task-1 -> todo', updatedAt: '2026-12-08T09:00:00.000Z' },
    'camp-test-scope-live-check': { notes: 'still waiting on the restart' }
  });
  assert.equal(stuckSetKey(noted), stuckSetKey(base));
  assert.equal(stuckSetKey([...base].reverse()), stuckSetKey(base), 'order does not matter');
  const asked = stuckCards({ 'camp-test-scope-live-check': { humanQA: [{ q: 'Restart now?', askedAt: '2026-12-08T09:00:00.000Z' }] } });
  assert.notEqual(stuckSetKey(asked), stuckSetKey(base), 'Lime answering or asking is a change');
  assert.notEqual(stuckSetKey(stuckCards({ 'camp-test-scope-live-check': { status: 'doing' } })), stuckSetKey(base));
  assert.notEqual(stuckSetKey(base.slice(1)), stuckSetKey(base), 'a card leaving the set is a change');

  const r = rig();
  r.nudge(WORKER, base, T0);
  r.nudge(WORKER, noted, T0 + TEN_MIN);
  r.nudge(WORKER, base, T0 + 2 * TEN_MIN);
  assert.equal(r.sent.length, 1, 'a worker appending notes is still stuck');
});

test('the Boss acting lifts the hold and restarts the count', () => {
  const r = rig();
  for (let i = 0; i < 3; i++) r.nudge(WORKER, stuckCards(), T0 + i * TEN_MIN);
  r.esc.bossActed(WORKER);
  assert.equal(r.esc.holds(WORKER, stuckCards()), false);
  r.nudge(WORKER, stuckCards(), T0 + 3 * TEN_MIN);
  r.nudge(WORKER, stuckCards(), T0 + 4 * TEN_MIN);
  assert.equal(r.sent.length, 1, 'two nudges after the Boss acted');
  r.nudge(WORKER, stuckCards(), T0 + 5 * TEN_MIN);
  assert.equal(r.sent.length, 2, 'still stuck after the Boss acted: tell it again');
});

test('Boss mail addressed to the held worker is the Boss acting; other mail is not', () => {
  const r = rig();
  for (let i = 0; i < 3; i++) r.nudge(WORKER, stuckCards(), T0 + i * TEN_MIN);
  r.esc.routed({ from: 'harness', to: WORKER, act: 'inform' }, [WORKER], GOD);
  r.esc.routed({ from: OTHER, to: WORKER, act: 'inform' }, [WORKER], GOD);
  r.esc.routed({ from: GOD, to: OTHER, act: 'request' }, [OTHER], GOD);
  r.esc.routed({ from: GOD, to: 'broadcast', act: 'inform' }, [WORKER, OTHER], GOD);
  assert.equal(r.esc.holds(WORKER, stuckCards()), true, 'harness, peer, other-agent and broadcast mail leave it held');
  r.esc.routed({ from: GOD, to: WORKER, act: 'inform' }, [WORKER], GOD);
  assert.equal(r.esc.holds(WORKER, stuckCards()), false);
});

test('a patch on a held card by anyone but its worker is the Boss acting', () => {
  const r = rig();
  for (let i = 0; i < 3; i++) r.nudge(WORKER, stuckCards(), T0 + i * TEN_MIN);
  r.esc.cardPatched(WORKER, STUCK_IDS[0]);
  r.esc.cardPatched(GOD, 'some-unrelated-card');
  assert.equal(r.esc.holds(WORKER, stuckCards()), true, 'the worker\'s own patch and an unrelated card leave it held');
  r.esc.cardPatched(GOD, STUCK_IDS[2]);
  assert.equal(r.esc.holds(WORKER, stuckCards()), false);
});

test('the last reply is clipped, and a worker that never replied reads as such', () => {
  const long = 'I checked every card again. '.repeat(200) + 'TAIL-MARKER-NOT-SHOWN';
  const r = rig();
  r.esc.replied(WORKER, long);
  for (let i = 0; i < 3; i++) r.nudge(WORKER, stuckCards(), T0 + i * TEN_MIN);
  const body = r.sent[0].body;
  assert.ok(body.includes('I checked every card again.'), 'the start of the reply is quoted');
  assert.ok(!body.includes('TAIL-MARKER-NOT-SHOWN'), 'the end of a long reply is clipped');
  assert.ok(body.length < long.length, 'the body is shorter than the reply alone');
  assert.equal(typeof mod().STUCK_REPLY_CHARS, 'number');

  const quiet = rig();
  for (let i = 0; i < 3; i++) quiet.nudge(WORKER, stuckCards(), T0 + i * TEN_MIN);
  assert.equal(quiet.sent.length, 1);
  assert.doesNotMatch(quiet.sent[0].body, /undefined|null|\[object/);
});

test('workers are counted separately', () => {
  const r = rig();
  const theirs = [card('cs-other-card', 'todo', { assignee: OTHER })];
  r.nudge(WORKER, stuckCards(), T0);
  r.nudge(OTHER, theirs, T0 + 1);
  r.nudge(WORKER, stuckCards(), T0 + TEN_MIN);
  r.nudge(OTHER, theirs, T0 + TEN_MIN + 1);
  assert.equal(r.sent.length, 0);
  r.nudge(WORKER, stuckCards(), T0 + 2 * TEN_MIN);
  assert.equal(r.sent.length, 1);
  assert.match(r.sent[0].subject, /Bulbasaur/);
  assert.equal(r.esc.holds(OTHER, theirs), false);
});

test('the count and the hold survive a Camp restart, and a bad stored value starts clean', () => {
  const store = memStore();
  const first = rig({ store });
  first.nudge(WORKER, stuckCards(), T0);
  first.nudge(WORKER, stuckCards(), T0 + TEN_MIN);
  const second = rig({ store });
  second.nudge(WORKER, stuckCards(), T0 + 2 * TEN_MIN);
  assert.equal(second.sent.length, 1, 'the third nudge across a restart escalates');
  const third = rig({ store });
  assert.equal(third.esc.holds(WORKER, stuckCards()), true, 'still held after another restart');
  third.nudge(WORKER, stuckCards(), T0 + 3 * TEN_MIN);
  assert.equal(third.sent.length, 0, 'no second request after a restart');

  for (const bad of ['not state', 42, null, { [WORKER]: 'garbage' }, [1, 2]]) {
    const r = rig({ store: memStore(bad) });
    assert.equal(r.esc.holds(WORKER, stuckCards()), false);
    for (let i = 0; i < 3; i++) r.nudge(WORKER, stuckCards(), T0 + i * TEN_MIN);
    assert.equal(r.sent.length, 1, 'counts from zero over ' + JSON.stringify(bad));
  }
});

test('the stall ladder drops held cards from its pending work but still nudges for mail', () => {
  const { ladderPendingAfterHold } = mod();
  const pending = { taskIds: [...STUCK_IDS], messageIds: [] };
  assert.equal(ladderPendingAfterHold(null, true), null);
  assert.equal(ladderPendingAfterHold(pending, false), pending);
  assert.equal(ladderPendingAfterHold(pending, true), null, 'only held cards: nothing for the ladder to watch');
  assert.deepEqual(ladderPendingAfterHold({ taskIds: [...STUCK_IDS], messageIds: ['m-1'] }, true), { taskIds: [], messageIds: ['m-1'] });
});

test('the stuck request wakes the Boss: it lands in its inbox as a request, not as a digest line', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-stuck-escalation-'));
  t.after(() => rmTree(home));
  const { HiveManager } = loadTs('src/main/hive.ts');
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: GOD, name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: WORKER, name: 'Bulbasaur', provider: 'claude', cwd: home });
  const { StuckEscalator } = mod();
  const esc = new StuckEscalator({
    send: (m) => hive.send(m, 'harness'),
    log: (row) => hive.appendLog(row),
    name: () => 'Bulbasaur',
    now: () => T0
  });
  for (let i = 0; i < 3; i++) esc.nudged(WORKER, stuckCards());
  const mail = hive.inbox(GOD).filter((m) => m.from === 'harness');
  assert.equal(mail.length, 1, 'one wake mail in the Boss inbox');
  assert.equal(mail[0].act, 'request');
  assert.notEqual(mail[0].digest, true);
  assert.deepEqual(filedDigest(hive, GOD), [], 'nothing filed as digest');
  assert.deepEqual(hive.bossDigest(), [], 'no digest line');
});

test('a worker Stop hands Camp its last reply as the hook message', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-stuck-escalation-hook-'));
  t.after(() => rmTree(home));
  const { HiveManager } = loadTs('src/main/hive.ts');
  const { HookServer } = loadTs('src/main/hooks.ts');
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: GOD, name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: WORKER, name: 'Bulbasaur', provider: 'claude', cwd: home });
  const seen = [];
  const server = new HookServer(hive, () => null, () => ({ notifications: false }), undefined, undefined,
    (agentId, event, message) => seen.push({ agentId, event, message }));
  await server.handle({ hook_event_name: 'Stop', agent_id: WORKER, session_id: 's-1', last_assistant_message: REPLY });
  await server.handle({ hook_event_name: 'Notification', agent_id: WORKER, session_id: 's-1', message: 'Claude is waiting for your input' });
  assert.equal(seen.find((e) => e.event === 'Stop')?.message, REPLY);
  assert.equal(seen.find((e) => e.event === 'Notification')?.message, 'Claude is waiting for your input', 'a Notification keeps its own message');
});

test('the nudge text tells a worker to message the Boss when the harness refuses an instruction', () => {
  const { todoNudgeText, HARNESS_REFUSED_LINE } = loadTs('src/main/todoNudge.ts');
  assert.equal(typeof HARNESS_REFUSED_LINE, 'string');
  assert.match(HARNESS_REFUSED_LINE, /refuse/i);
  assert.match(HARNESS_REFUSED_LINE, /\bboss\b/i);
  assert.match(HARNESS_REFUSED_LINE, /what you tried/i);
  for (const resident of [false, true]) {
    const text = todoNudgeText(stuckCards(), '/hive/agents/' + WORKER + '/outbox', { resident });
    assert.ok(text.includes(HARNESS_REFUSED_LINE), 'in the ' + (resident ? 'resident' : 'fresh-session') + ' nudge');
  }
});

test('a card patch from any sender, the Boss included, reaches the patched-card observer', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-stuck-escalation-patched-'));
  t.after(() => rmTree(home));
  const { HiveManager } = loadTs('src/main/hive.ts');
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: GOD, name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: WORKER, name: 'Bulbasaur', provider: 'claude', cwd: home });
  hive.setLiveAgentSource(() => [WORKER]);
  hive.writeTasks([{ ...card(STUCK_IDS[0]), dependsOn: [], createdAt: '2026-12-08T00:00:00Z' }]);
  const patched = [];
  hive.setCardPatchedObserver((sender, cardId) => patched.push([sender, cardId]));
  const send = (agent, msg) => {
    fs.writeFileSync(path.join(home, 'hive', 'agents', agent, 'outbox', Math.random().toString(36).slice(2) + '.json'), JSON.stringify(msg), 'utf8');
    return hive.routeOnce();
  };
  await send(GOD, { to: 'harness', act: 'task-patch', body: { id: STUCK_IDS[0], notesAppend: 'Boss: waits on the restart; leave it parked' } });
  assert.deepEqual(patched, [[GOD, STUCK_IDS[0]]], 'a Boss notes-only patch, which skips the worker patch gate');
  await send(WORKER, { to: 'harness', act: 'task-patch', body: { id: STUCK_IDS[0], notesAppend: 'still waiting' } });
  assert.deepEqual(patched.at(-1), [WORKER, STUCK_IDS[0]]);
});
