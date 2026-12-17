'use strict';

/**
 * Tests-to-implementation checkpoint: a senior that wrote failing tests and will
 * implement the same card sends testsReady with then: 'implement'.
 * The checkpoint writes the handoff and restarts the senior fresh on the card,
 * on its current engine/model, without asking Lime on the phone or waiting for a timeout.
 * An engine switch occurs only if the current model is quota-refused (existing ladder behavior).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { createTestsCheckpoint } = loadTs('src/main/testsCheckpoint.ts');
const { createModelSwitcher } = loadTs('src/main/modelSwitch.ts');
const { HiveManager } = loadTs('src/main/hive.ts');

const SONNET = { provider: 'claude', model: 'claude-sonnet-4-6' };
const OPUS = { provider: 'claude', model: 'claude-opus-4-8' };
const CODEX = { provider: 'codex', model: 'gpt-5.4' };
const READY = { branch: 'charmander/red', worktree: '/tmp/wt', head: 'a1b2c3d4e5f6', then: 'implement' };

function rig(over = {}) {
  const s = {
    t: 5_000_000, timeout: 600_000, asks: [], settled: [], handoffs: [], switches: [], fresh: [], ledger: [],
    askOk: true, order: [],
    agents: {
      charmander: {
        id: 'charmander',
        name: 'Charmander',
        isGod: false,
        role: 'Senior Software Developer',
        current: SONNET,
        walk: [SONNET, OPUS, CODEX],
        live: true
      }
    },
    cards: { c1: { id: 'c1', assignee: 'charmander' } },
    ...over
  };
  const cp = createTestsCheckpoint({
    turnsHeld: () => false,
    now: () => s.t,
    timeoutMs: () => s.timeout,
    agent: (id) => s.agents[id] ?? null,
    card: (id) => s.cards[id] ?? null,
    tell: () => {},
    writeHandoff: async (id) => { s.order.push('handoff'); s.handoffs.push(id); if (s.handoffImpl) await s.handoffImpl(id); },
    postAsk: (cardId, q) => { s.order.push('ask'); s.asks.push({ cardId, q }); return s.askOk; },
    settle: (cardId, q, note) => { s.settled.push({ cardId, q, note }); },
    holdMail: (id, cardId) => { s.order.push('hold'); s.held = { id, cardId }; if (s.holdImpl) s.holdImpl(); },
    releaseMail: (id) => { s.order.push('release'); s.released = id; },
    switcher: {
      switchAgentModel: async (id, entry, reason) => { s.order.push('switch'); s.switches.push({ id, entry, reason }); return { ok: true, state: 'switching' }; },
      freshRestart: async (id, reason) => { s.order.push('fresh'); s.fresh.push({ id, reason }); if (s.freshImpl) return s.freshImpl(id); return s.freshResult ?? { ok: true, state: 'switching' }; }
    },
    ledger: (ev) => s.ledger.push(ev)
  });
  return { s, cp };
}

test('red tests on a senior implement card: handoff written and senior restarted fresh on current model without asking Lime', async () => {
  const { s, cp } = rig();
  const r = await cp.onSignal('charmander', 'c1', READY);
  assert.equal(r.fired, true, 'checkpoint fired for eligible senior implement card');
  assert.equal(s.asks.length, 0, 'sends NO phone/human question to Lime');
  assert.equal(s.handoffs.length, 1, 'writes the handoff');
  assert.deepEqual(s.fresh, [{ id: 'charmander', reason: 'checkpoint' }], 'restarts the senior fresh immediately on current model');
  assert.deepEqual(s.order, ['handoff', 'hold', 'fresh'], 'handoff written, mail held, then the fresh restart is proposed; the mail is not released');
  assert.equal(s.switches.length, 0, 'does not switch models directly');
  assert.equal(cp.pending?.('c1') ?? null, null, 'does not leave a pending checkpoint waiting for an answer');
});

test('checkpoint does not wait testsCheckpointTimeoutMs before restarting', async () => {
  const { s, cp } = rig();
  await cp.onSignal('charmander', 'c1', READY);
  // Fresh restart must have already happened immediately upon signal without waiting for tick or timeout
  assert.equal(s.fresh.length, 1, 'restarts immediately upon signal');
  assert.equal(s.asks.length, 0, 'no ask was sent');
  s.t += 600_000;
  if (typeof cp.tick === 'function') await cp.tick();
  assert.equal(s.fresh.length, 1, 'timeout tick does not trigger redundant restart');
});

test('the tests-first handoff shape (then: handoff) is not a checkpoint: Fuecoco cards are unaffected', async () => {
  const { s, cp } = rig();
  const r = await cp.onSignal('charmander', 'c1', { ...READY, then: 'handoff' });
  assert.equal(r.fired, false);
  assert.equal(s.asks.length + s.handoffs.length + s.fresh.length, 0);
  assert.equal(cp.pending?.('c1') ?? null, null);
});

test('a Unit Test Developer never gets the checkpoint, whatever it declares', async () => {
  const { s, cp } = rig();
  s.agents.fuecoco = { id: 'fuecoco', name: 'Fuecoco', isGod: false, role: 'Unit Test Developer', current: SONNET, walk: [SONNET, OPUS], live: true };
  s.cards.c2 = { id: 'c2', assignee: 'fuecoco' };
  const r = await cp.onSignal('fuecoco', 'c2', READY);
  assert.equal(r.fired, false);
  assert.equal(s.asks.length, 0);
  assert.equal(s.fresh.length, 0);
});

test('only the card assignee, once per card, and never the Boss', async () => {
  const { s, cp } = rig();
  s.agents.god = { id: 'god', name: 'Boss', isGod: true, current: OPUS, walk: [], live: true };
  assert.equal((await cp.onSignal('god', 'c1', READY)).fired, false);
  s.agents.other = { id: 'other', name: 'O', isGod: false, role: 'Senior', current: OPUS, walk: [], live: true };
  assert.equal((await cp.onSignal('other', 'c1', READY)).fired, false, 'not its card');
  assert.equal((await cp.onSignal('charmander', 'c1', READY)).fired, true);
  s.cards.c1.testsReady = { head: READY.head }; s.cards.c1.testsCheckpoint = { state: 'done', assignee: 'charmander', head: READY.head };
  assert.equal((await cp.onSignal('charmander', 'c1', READY)).fired, false, 'a card that already went through it does not repeat');
});

test('ladder quota-refusal behaviour: checkpoint fresh restart stays on current engine unless quota-refused', async () => {
  const s = {
    t: 5_000_000,
    quiet: true,
    closing: false,
    persisted: [],
    ledger: [],
    restarts: [],
    agents: {
      charmander: {
        id: 'charmander',
        name: 'Charmander',
        isGod: false,
        role: 'Senior Software Developer',
        current: SONNET,
        walk: [SONNET, OPUS, CODEX],
        live: true
      }
    },
    cards: { c1: { id: 'c1', assignee: 'charmander' } },
    handoffs: [],
    asks: []
  };

  const sw = createModelSwitcher({
    now: () => s.t,
    agent: (id) => s.agents[id] ?? null,
    quiet: () => s.quiet,
    closing: () => s.closing,
    choices: (id) => s.agents[id]?.walk ?? [],
    persistPin: (id, entry) => s.persisted.push({ id, entry }),
    persistEngine: () => {},
    restart: async (id, from, to) => { s.restarts.push({ id, from, to }); return true; },
    ledger: (ev) => s.ledger.push(ev)
  });

  const cp = createTestsCheckpoint({
    turnsHeld: () => false,
    now: () => s.t,
    timeoutMs: () => 600_000,
    agent: (id) => s.agents[id] ?? null,
    card: (id) => s.cards[id] ?? null,
    writeHandoff: async (id) => { s.handoffs.push(id); },
    postAsk: (cardId, q) => { s.asks.push({ cardId, q }); return true; },
    settle: () => {},
    holdMail: () => {},
    releaseMail: () => {},
    switcher: sw,
    ledger: (ev) => s.ledger.push(ev)
  });

  const r = await cp.onSignal('charmander', 'c1', READY);
  assert.equal(r.fired, true);
  assert.equal(s.asks.length, 0, 'no question asked to Lime');
  assert.equal(s.restarts.length, 1, 'fresh restart invoked');
  assert.equal(s.persisted.length, 0, 'does not persist a model switch');

  // When current engine (SONNET) is usable (has quota):
  // The pin holds and the agent stays on SONNET
  const usableWhenHealthy = (e) => e.provider === SONNET.provider && e.model === SONNET.model;
  assert.deepEqual(sw.pinnedEntry('charmander', usableWhenHealthy), SONNET, 'keeps current model when usable');

  // When current engine is quota-refused:
  // The pin lapses so the ladder can switch to fallback (OPUS)
  const usableWhenQuotaRefused = (e) => !(e.provider === SONNET.provider && e.model === SONNET.model);
  assert.equal(sw.pinnedEntry('charmander', usableWhenQuotaRefused), null, 'pin lapses when current model is quota-refused');
});

function bossPrompt(t, agents) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-checkpoint-'));
  t.after(() => rmTree(dir));
  const hive = new HiveManager(() => dir);
  hive.ensureHive();
  const root = hive.root();
  for (const a of agents) {
    hive.ensureAgent({ id: a.id, name: a.name, role: a.role, provider: 'claude', cwd: root });
    if (a.archived) hive.setArchived(a.id, true, { caller: 'card-close', reason: 'test fixture' });
  }
  return hive.injectedPrompt({ id: 'god', name: 'Boss', provider: 'claude', cwd: root, isGod: true }, path.join(root, 'agents', 'god'), root, false, false, undefined, '');
}

const SENIORS = [
  { id: 'charmander', name: 'Charmander', role: 'Senior Software Developer' },
  { id: 'bulbasaur', name: 'Bulbasaur', role: 'Senior Software Engineer' }
];

test('the Boss tests-first prompt is the same regardless of agent roles', async (t) => {
  const first = bossPrompt(t, SENIORS);
  const second = bossPrompt(t, [
    { id: 'charmander', name: 'Charmander', role: 'Unit Test Developer' },
    { id: 'bulbasaur', name: 'Bulbasaur', role: 'Junior Software Engineer' },
    { id: 'grookey', name: 'Grookey', role: 'Senior Software Developer' }
  ]);
  const testsFirst = (prompt) => prompt.match(/TESTS FIRST:[^.]+\./)?.[0];
  assert.equal(testsFirst(first), testsFirst(second));
  assert.match(testsFirst(first), /every code card starts with failing tests written by its assignee/);
  assert.match(testsFirst(first), /implements the same card after declaring `testsReady`/);
  assert.match(testsFirst(first), /the harness sets then "implement"/);
  assert.doesNotMatch(testsFirst(first), /Bulbasaur|Charmander|Grookey|Fuecoco|specialist|senior/i);
});

test('the Boss checkpoint text says a fresh session on the current model, with no question to Lime (card 2172)', (t) => {
  const prompt = bossPrompt(t, SENIORS);
  const checkpoint = prompt.match(/The harness runs the checkpoint[^]*?yourself\./)?.[0];
  assert.ok(checkpoint, 'the checkpoint sentence is in the Boss prompt');
  assert.match(checkpoint, /fresh session on the implementer's current model; nothing asks Lime/);
  assert.doesNotMatch(checkpoint, /phone|keep the model|switch/i);
});

test('the bundled PROTOCOL-BOSS.md names no individual tests writer', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-checkpoint-'));
  t.after(() => rmTree(dir));
  const hive = new HiveManager(() => dir);
  hive.ensureHive();
  const text = fs.readFileSync(path.join(hive.root(), 'PROTOCOL-BOSS.md'), 'utf8');
  assert.doesNotMatch(text, /Fuecoco/);
});

test('the implement mail is held for a restart that is still pending, and released at once when none is coming', async () => {
  for (const [res, releases] of [[{ ok: true, state: 'pending' }, false], [{ ok: true, state: 'switching' }, false], [{ ok: true, state: 'applied' }, true], [{ ok: false }, true]]) {
    const { s, cp } = rig({ freshResult: res });
    await cp.onSignal('charmander', 'c1', READY);
    assert.deepEqual(s.held, { id: 'charmander', cardId: 'c1' });
    assert.equal(s.released === 'charmander', releases, JSON.stringify(res));
  }
});


test('card 1183: repeat re-armed signals restart once and a later signal re-arms again', async () => {
  const { s, cp } = rig();
  const first = cp.onSignal('charmander', 'c1', READY);
  const dup = await cp.onSignal('charmander', 'c1', READY);
  assert.equal(dup.fired, false, 'repeat while in flight is dropped');
  await first;
  assert.equal(s.fresh.length, 1, 'restarted once');
  const again = await cp.onSignal('charmander', 'c1', READY);
  assert.equal(again.fired, true, 'key removed after the signal ended');
});

test('card 1183: a new head signal fires after the old one ends', async () => {
  const { s, cp } = rig();
  await cp.onSignal('charmander', 'c1', READY);
  const r = await cp.onSignal('charmander', 'c1', { ...READY, head: 'ffffffffffff' });
  assert.equal(r.fired, true);
  assert.equal(s.fresh.length, 2);
});

test('card 1183: a restart that throws leaves no stale key so the next signal runs', async () => {
  const { s, cp } = rig();
  let boom = true;
  const orig = s.freshResult;
  Object.defineProperty(s, 'freshResult', { get() { if (boom) { boom = false; throw new Error('restart failed'); } return orig; } });
  await assert.rejects(cp.onSignal('charmander', 'c1', READY), /restart failed/);
  assert.equal(s.cards.c1.testsCheckpoint, undefined, 'settle stub leaves the card open');
  const r = await cp.onSignal('charmander', 'c1', READY);
  assert.equal(r.fired, true, 'key was removed in finally');
  assert.equal(s.handoffs.length, 2, 'second signal ran writeHandoff again');
});

test('card 1183: a restart that throws releases the held mail', async () => {
  const { s, cp } = rig();
  s.freshResult = undefined;
  Object.defineProperty(s, 'freshResult', { get() { throw new Error('restart failed'); } });
  await assert.rejects(cp.onSignal('charmander', 'c1', READY), /restart failed/);
  assert.equal(s.released, 'charmander');
});

test('card 1183: a restart that is not ok releases the mail and leaves no stale key', async () => {
  const { s, cp } = rig({ freshResult: { ok: false } });
  assert.equal((await cp.onSignal('charmander', 'c1', READY)).fired, false, 'card 2476: a restart that did not happen is not fired');
  assert.equal(s.released, 'charmander');
  s.freshResult = { ok: true, state: 'switching' };
  s.released = undefined;
  assert.equal((await cp.onSignal('charmander', 'c1', READY)).fired, true, 'key removed');
  assert.equal(s.handoffs.length, 2, 'second signal ran writeHandoff again (settle stub leaves the card open)');
  assert.equal(s.cards.c1.testsCheckpoint, undefined);
});

test('card 1183: an old-head signal ending late does not lift the hold the new head needs', async () => {
  const { s, cp } = rig();
  let finishOld;
  s.freshImpl = (id) => (s.fresh.length === 1
    ? new Promise((r) => { finishOld = () => r({ ok: true, state: 'applied' }); })
    : Promise.resolve({ ok: true, state: 'switching' }));
  const old = cp.onSignal('charmander', 'c1', READY);
  await new Promise((r) => setImmediate(r));
  await cp.onSignal('charmander', 'c1', { ...READY, head: 'ffffffffffff' });
  s.released = undefined;
  finishOld();
  await old;
  assert.equal(s.released, undefined, 'the new head hold survives the old release');
});

test('card 1183 (card 863): non-live assignee gets no restart, settles, and leaves no key', async () => {
  const { s, cp } = rig();
  s.cards.c2 = { id: 'c2', assignee: 'charmander' };
  s.agents.charmander.live = false;
  assert.equal((await cp.onSignal('charmander', 'c1', READY)).fired, false);
  assert.equal(s.fresh.length, 0);
  s.agents.charmander.live = true;
  assert.equal((await cp.onSignal('charmander', 'c2', READY)).fired, true, 'no stale key from the not-live signal');
});

test('card 1183: a hold that throws partway releases the mail and leaves no stale key', async () => {
  const { s, cp } = rig();
  s.holdImpl = () => { throw new Error('hold half applied'); };
  await assert.rejects(cp.onSignal('charmander', 'c1', READY), /hold half applied/);
  assert.deepEqual(s.order.slice(-2), ['hold', 'release'], 'partial hold is released');
  assert.equal(s.fresh.length, 0, 'no restart after a failed hold');
  s.holdImpl = null;
  assert.equal((await cp.onSignal('charmander', 'c1', READY)).fired, true, 'no stale key blocks the next signal');
});

test('card 1183: a hold that throws while another signal holds does not lift that hold', async () => {
  const { s, cp } = rig();
  s.cards.c2 = { id: 'c2', assignee: 'charmander' };
  let finishB;
  s.freshImpl = () => new Promise((r) => { finishB = () => r({ ok: true, state: 'switching' }); });
  const b = cp.onSignal('charmander', 'c1', READY);
  await new Promise((r) => setImmediate(r));
  s.released = undefined;
  s.holdImpl = () => { throw new Error('hold half applied'); };
  await assert.rejects(cp.onSignal('charmander', 'c2', READY), /hold half applied/);
  assert.equal(s.released, undefined, 'the live hold of the other signal survives');
  s.holdImpl = null;
  finishB();
  await b;
});

for (const status of ['done', 'unknown']) {
  test(`card 1183: a card made ${status} during the signal gets no hold and no restart`, async () => {
    const { s, cp } = rig();
    s.handoffImpl = () => { s.cards.c1.status = status; };
    const r = await cp.onSignal('charmander', 'c1', READY);
    assert.equal(r.fired, false);
    assert.ok(!s.order.includes('hold') && !s.order.includes('release'), 'no hold or release');
    assert.equal(s.fresh.length, 0, 'no restart');
    assert.equal(s.settled.length, 0, 'not settled');
  });
}

test('card 1183: a card made done during freshRestart is already restarted and its mail is released once the restart applies', async () => {
  const { s, cp } = rig({ freshResult: { ok: true, state: 'applied' } });
  s.freshImpl = () => { s.cards.c1.status = 'done'; return Promise.resolve({ ok: true, state: 'applied' }); };
  const r = await cp.onSignal('charmander', 'c1', READY);
  assert.equal(r.fired, true);
  assert.equal(s.released, 'charmander');
});

test('card 1183: a restart that throws deletes the holder entry so a later partial hold failure releases its mail', async () => {
  const { s, cp } = rig();
  let boom = true;
  const orig = s.freshResult;
  Object.defineProperty(s, 'freshResult', { get() { if (boom) { boom = false; throw new Error('restart failed'); } return orig; } });
  await assert.rejects(cp.onSignal('charmander', 'c1', READY), /restart failed/);
  s.released = undefined;
  s.holdImpl = () => { throw new Error('hold half applied'); };
  await assert.rejects(cp.onSignal('charmander', 'c1', { ...READY, head: 'ffffffffffff' }), /hold half applied/);
  assert.equal(s.released, 'charmander', 'no stale holder entry: the partial hold is released');
});

test('card 1183: a restart that is not ok deletes the holder entry so a later partial hold failure releases its mail', async () => {
  const { s, cp } = rig({ freshResult: { ok: false } });
  await cp.onSignal('charmander', 'c1', READY);
  s.released = undefined;
  s.holdImpl = () => { throw new Error('hold half applied'); };
  await assert.rejects(cp.onSignal('charmander', 'c1', { ...READY, head: 'ffffffffffff' }), /hold half applied/);
  assert.equal(s.released, 'charmander', 'no stale holder entry: the partial hold is released');
});

test('card 1183: observe swallows a throwing restart, logs it, and leaves no stale key', async () => {
  const { s, cp } = rig();
  let boom = true;
  const orig = s.freshResult;
  Object.defineProperty(s, 'freshResult', { get() { if (boom) { boom = false; throw new Error('restart failed'); } return orig; } });
  const unhandled = [];
  const h = (e) => unhandled.push(e);
  process.on('unhandledRejection', h);
  await cp.observe('charmander', 'c1', READY);
  await new Promise((r) => setImmediate(r));
  process.off('unhandledRejection', h);
  assert.deepEqual(unhandled, []);
  const ev = s.ledger.find((e) => e.phase === 'signal-failed');
  assert.ok(ev && /restart failed/.test(ev.error), JSON.stringify(s.ledger));
  assert.equal((await cp.onSignal('charmander', 'c1', READY)).fired, true);
});

test('card 1183: the testsReady observer is wired through testsCheckpoint.observe, never a bare onSignal', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src/main/mainEngine.ts'), 'utf8');
  assert.match(src, /setTestsReadyObserver\([^\n]*testsCheckpoint\.observe\(/);
  assert.doesNotMatch(src, /setTestsReadyObserver\([^\n]*onSignal/);
});

test('card 1183: a signal made stale before the hold takes no hold and calls neither holdMail nor releaseMail', async () => {
  const { s, cp } = rig();
  s.handoffImpl = () => { s.cards.c1.status = 'done'; };
  const r = await cp.onSignal('charmander', 'c1', READY);
  assert.equal(r.fired, false);
  assert.ok(!s.order.includes('hold'), 'holdMail not called');
  assert.ok(!s.order.includes('release'), 'releaseMail not called');
  assert.equal(s.fresh.length, 0, 'no restart');
});

test('card 1183: the new head release lifts its own hold and leaves no stale holder entry', async () => {
  const { s, cp } = rig();
  s.freshResult = { ok: true, state: 'applied' };
  await cp.onSignal('charmander', 'c1', READY);
  assert.equal(s.released, 'charmander', 'normal path lifts its own hold');
  s.released = undefined;
  s.freshResult = { ok: false };
  await cp.onSignal('charmander', 'c1', READY);
  assert.equal(s.released, 'charmander', 'a second signal holds and lifts again: the first left no stale entry');
});

test('card 1183: a checkpoint instance created after a Camp restart starts with no holder and holds and lifts normally', async () => {
  const first = rig();
  first.s.freshImpl = () => new Promise(() => {});
  void first.cp.onSignal('charmander', 'c1', READY);
  await new Promise((r) => setImmediate(r));
  const { s, cp } = rig();
  s.freshResult = { ok: true, state: 'applied' };
  assert.equal((await cp.onSignal('charmander', 'c1', READY)).fired, true, 'the new instance is not blocked by the old in-memory state');
  assert.equal(s.released, 'charmander', 'the new instance lifts its own hold');
});

test('card 1183: a card reassigned during the signal gets no hold and no restart for the old assignee', async () => {
  const { s, cp } = rig();
  s.agents.bulbasaur = { ...s.agents.charmander, id: 'bulbasaur', name: 'Bulbasaur' };
  s.handoffImpl = () => { s.cards.c1.assignee = 'bulbasaur'; };
  const r = await cp.onSignal('charmander', 'c1', READY);
  assert.equal(r.fired, false);
  assert.ok(!s.order.includes('hold') && !s.order.includes('release'), 'no hold or release');
  assert.equal(s.fresh.length, 0, 'no restart');
  assert.equal(s.settled.length, 0, 'not settled');
});

for (const status of ['declined', 'failed', 'escalated', 'closed']) {
  test(`card 1183: a card made ${status} during the signal gets no hold and no restart`, async () => {
    const { s, cp } = rig();
    s.handoffImpl = () => { s.cards.c1.status = status; };
    const r = await cp.onSignal('charmander', 'c1', READY);
    assert.equal(r.fired, false);
    assert.ok(!s.order.includes('hold') && !s.order.includes('release'), 'no hold or release');
    assert.equal(s.fresh.length, 0, 'no restart');
  });
}

test('card 1183: a head change during writeHandoff gets no settle, no hold and no restart', async () => {
  const { s, cp } = rig();
  s.cards.c1.testsReady = { head: READY.head };
  s.handoffImpl = () => { s.cards.c1.testsReady = { head: 'ffffffffffff' }; };
  const r = await cp.onSignal('charmander', 'c1', READY);
  assert.equal(r.fired, false);
  assert.equal(s.settled.length, 0, 'not settled');
  assert.ok(!s.order.includes('hold') && !s.order.includes('release'), 'no hold or release');
  assert.equal(s.fresh.length, 0, 'no restart');
});

test('card 1183: a checkpoint settled for the old assignee does not settle the reassigned card: the new assignee is restarted', async () => {
  const { s, cp } = rig();
  s.agents.bulbasaur = { ...s.agents.charmander, id: 'bulbasaur', name: 'Bulbasaur' };
  s.cards.c1.assignee = 'bulbasaur';
  s.cards.c1.testsCheckpoint = { state: 'done', assignee: 'charmander' };
  const r = await cp.onSignal('bulbasaur', 'c1', READY);
  assert.equal(r.fired, true);
  assert.deepEqual(s.fresh.map((f) => f.id), ['bulbasaur']);
});

test('card 1183: a checkpoint settled for the current assignee still settles the card', async () => {
  const { s, cp } = rig();
  s.cards.c1.testsReady = { head: READY.head }; s.cards.c1.testsCheckpoint = { state: 'done', assignee: 'charmander', head: READY.head };
  const r = await cp.onSignal('charmander', 'c1', READY);
  assert.equal(r.fired, false);
  assert.equal(s.fresh.length, 0);
});

test('card 1183: settleTestsCheckpoint records the assignee it settled for', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'hive.ts'), 'utf8');
  assert.match(src, /testsCheckpoint: \{ state: 'done', askedAt: now, resolvedAt: now, (?:outcome: [^\n]*?, )?head, \.\.\.\(card\.assignee \? \{ assignee: card\.assignee \} : \{\}\) \}/);
});

test('card 1183: a card reassigned during freshRestart is already settled and restarted for the old assignee, and its mail is released', async () => {
  const { s, cp } = rig();
  s.freshImpl = async () => { s.cards.c1.assignee = 'bulbasaur'; return { ok: false, state: 'failed' }; };
  const r = await cp.onSignal('charmander', 'c1', READY);
  assert.equal(r.fired, false, 'card 2476: the restart failed, so it is not fired');
  assert.equal(s.settled.length, 1, 'settled once, before the restart');
  assert.deepEqual(s.fresh.map((f) => f.id), ['charmander'], 'restart ran once, for the old assignee');
  assert.equal(s.released, 'charmander', 'the old assignee mail is released, not held forever');
});

test('card 1183: a checkpoint instance created after a Camp restart between settle and restart does not restart a settled card', async () => {
  const { s, cp } = rig();
  s.cards.c1.testsReady = { head: READY.head }; s.cards.c1.testsCheckpoint = { state: 'done', assignee: 'charmander', head: READY.head };
  const r = await cp.onSignal('charmander', 'c1', READY);
  assert.equal(r.fired, false);
  assert.equal(s.fresh.length, 0, 'a settled card is never restarted again');
  assert.ok(!s.order.includes('hold'), 'no hold');
});

test('card 1183: an old-head signal whose handoff ends after the new head holds neither overwrites the holder nor lifts the mail', async () => {
  const { s, cp } = rig();
  const OLD = { ...READY, head: 'oldoldoldold' };
  s.cards.c1.testsReady = { head: OLD.head };
  let openOld;
  s.handoffImpl = (id) => { if (s.handoffs.length === 1) return new Promise((r) => { openOld = r; }); };
  const a = cp.onSignal('charmander', 'c1', OLD);
  await new Promise((r) => setImmediate(r));
  s.cards.c1.testsReady = { head: READY.head };
  let finishB;
  s.freshImpl = () => new Promise((r) => { finishB = () => r({ ok: true, state: 'applied' }); });
  const b = cp.onSignal('charmander', 'c1', READY);
  await new Promise((r) => setImmediate(r));
  assert.equal(s.held.id, 'charmander', 'B holds');
  openOld();
  assert.equal((await a).fired, false, 'A is stale');
  assert.equal(s.released, undefined, 'A did not lift B hold');
  finishB();
  await b;
  assert.equal(s.released, 'charmander', 'B release still lifts the mail (A never overwrote the holder key)');
});

for (const status of ['declined', 'failed', 'escalated', 'closed', 'unknown-status']) {
  test('card 1183: a card made ' + status + ' during freshRestart already restarted, is not retried, and its mail is released', async () => {
    const { s, cp } = rig();
    s.freshImpl = async () => { s.cards.c1.status = status; return { ok: true, state: 'applied' }; };
    const r = await cp.onSignal('charmander', 'c1', READY);
    assert.equal(r.fired, true);
    assert.equal(s.fresh.length, 1, 'restart ran once');
    assert.equal(s.released, 'charmander', 'mail released');
    s.released = undefined; s.cards.c1.status = 'doing';
    const again = await cp.onSignal('charmander', 'c1', { ...READY, head: 'ffff00001111' });
    assert.equal(again.fired, true, 'no stale holder or key blocks the next signal');
    assert.equal(s.released, 'charmander', 'next signal holds and releases normally');
  });
}

test('card 1183: an async holdMail cannot let an old-head signal overwrite the new head holder (holder is set right after the synchronous hold)', async () => {
  const OLD = { ...READY, head: '0ld0ld0ld0ld' };
  const { s, cp } = rig();
  s.holdImpl = () => new Promise((r) => setTimeout(r, 5));
  let openOld;
  s.handoffImpl = () => { if (s.handoffs.length === 1) return new Promise((r) => { openOld = r; }); };
  const a = cp.onSignal('charmander', 'c1', OLD);
  await new Promise((r) => setImmediate(r));
  s.cards.c1.testsReady = { head: READY.head };
  let finishB;
  s.freshImpl = () => new Promise((r) => { finishB = () => r({ ok: true, state: 'applied' }); });
  const b = cp.onSignal('charmander', 'c1', READY);
  await new Promise((r) => setImmediate(r));
  openOld();
  await a;
  assert.equal(s.released, undefined, 'A did not lift B hold');
  finishB();
  await b;
  assert.equal(s.released, 'charmander', 'B release lifts the mail; no hold is left behind');
});

test('card 1183: a Camp restart between settle and restart loses nothing: the handoff was written before settle, so the fresh start reads it', async () => {
  const { s, cp } = rig();
  s.holdImpl = () => { s.atHold = { handoffs: s.handoffs.length, settled: s.settled.length, fresh: s.fresh.length }; };
  await cp.onSignal('charmander', 'c1', READY);
  assert.deepEqual(s.atHold, { handoffs: 1, settled: 1, fresh: 0 }, 'handoff and settle precede the restart');
});
