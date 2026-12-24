'use strict';
/**
 * Card 631: a stuck escalation parks the worker's doing cards (bossTriage, waitingOn boss) with the same park
 * the card 655 quiet-hold path writes, so the worker counts as idle; a Boss action that lifts the hold clears
 * only the park Camp wrote.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const electron = require.resolve('electron');
require.cache[electron] = { id: electron, filename: electron, loaded: true, exports: { Notification: class { show() {} static isSupported() { return false; } } } };

const { StuckEscalator, STUCK_NUDGE_LIMIT, ledgerParkDeps } = loadTs('src/main/stuckEscalation.ts');
const { openCards } = loadTs('src/shared/openCards.ts');
const { workerHasBusyCards } = loadTs('src/main/poolAssignment.ts');
const WORKER = 'bulbasaur-1';
const GOD = 'god-1';
const T0 = Date.parse('2026-12-21T19:33:00.000Z');
const TEN_MIN = 10 * 60_000;
const card = (id, status) => ({ id, title: id, status, assignee: WORKER });

function rig() {
  const patches = [];
  const cards = new Map();
  let now = T0;
  const esc = new StuckEscalator({
    send: () => ({ id: 'm' }),
    log: () => {},
    name: () => 'Bulbasaur',
    now: () => now,
    patchTask: (id, p) => { patches.push([id, p]); cards.set(id, { ...(cards.get(id) ?? {}), ...p }); },
    cardTriageAt: (id) => cards.get(id)?.bossTriage?.at
  });
  const open = [card('d1', 'doing'), card('t1', 'todo')];
  const nudge = (n) => { for (let i = 0; i < n; i++) { now = T0 + i * TEN_MIN; esc.nudged(WORKER, open); } };
  return { esc, patches, cards, nudge };
}

test('third nudge parks the doing card only', () => {
  const r = rig();
  r.nudge(STUCK_NUDGE_LIMIT - 1);
  assert.equal(r.patches.length, 0);
  r.nudge(STUCK_NUDGE_LIMIT);
  assert.deepEqual(r.patches.map((p) => p[0]), ['d1']);
  assert.equal(r.patches[0][1].bossTriage.waitingOn, 'boss');
});

test('boss mail / boss patch clears: mail to the worker clears the park Camp wrote', () => {
  const r = rig();
  r.nudge(STUCK_NUDGE_LIMIT);
  r.esc.routed({ from: GOD, to: WORKER }, [WORKER], GOD);
  assert.equal(r.cards.get('d1').bossTriage, undefined);
  assert.equal(r.patches.length, 2);
});

test('boss mail / boss patch clears: a Boss patch on the card clears the park', () => {
  const r = rig();
  r.nudge(STUCK_NUDGE_LIMIT);
  r.esc.cardPatched(GOD, 'd1');
  assert.equal(r.cards.get('d1').bossTriage, undefined);
});

test('a park someone else wrote since is left alone', () => {
  const r = rig();
  r.nudge(STUCK_NUDGE_LIMIT);
  r.cards.set('d1', { bossTriage: { at: 'other', reason: 'review hold', waitingOn: 'boss' } });
  r.esc.routed({ from: GOD, to: WORKER }, [WORKER], GOD);
  assert.equal(r.cards.get('d1').bossTriage.at, 'other');
});

test('survives restart: the parked record is persisted so the lift still clears it', () => {
  let saved;
  const cards = new Map();
  const mk = () => new StuckEscalator({
    send: () => ({}), log: () => {}, name: () => 'B', now: () => T0,
    store: { read: () => saved, write: (s) => { saved = JSON.parse(JSON.stringify(s)); } },
    patchTask: (id, p) => cards.set(id, { ...(cards.get(id) ?? {}), ...p }),
    cardTriageAt: (id) => cards.get(id)?.bossTriage?.at
  });
  const a = mk();
  for (let i = 0; i < STUCK_NUDGE_LIMIT; i++) a.nudged(WORKER, [card('d1', 'doing')]);
  const b = mk();
  b.bossActed(WORKER);
  assert.equal(cards.get('d1').bossTriage, undefined);
});

function rig2(extra = {}) {
  const cards = new Map();
  let now = T0;
  const esc = new StuckEscalator({
    send: () => ({}), log: () => {}, name: () => 'B', now: () => now,
    patchTask: (id, p) => cards.set(id, { ...(cards.get(id) ?? {}), ...p }),
    cardTriageAt: (id) => cards.get(id)?.bossTriage?.at,
    cardState: (id) => cards.get(id),
    ...extra
  });
  const run = (open) => { for (let i = 0; i < STUCK_NUDGE_LIMIT; i++) { now += TEN_MIN; esc.nudged(WORKER, open); } };
  return { esc, cards, run };
}

test('changed card set unparks old record before it is replaced', () => {
  const r = rig2();
  r.cards.set('d1', { status: 'doing' });
  r.run([card('d1', 'doing')]);
  assert.ok(r.cards.get('d1').bossTriage);
  r.cards.set('d1', { ...r.cards.get('d1'), status: 'review' });
  r.esc.nudged(WORKER, [card('d1', 'review')]);
  assert.equal(r.cards.get('d1').bossTriage, undefined);
});

test('worker finishing clears park of a parked card', () => {
  const r = rig2();
  r.cards.set('d1', { status: 'doing' });
  r.run([card('d1', 'doing')]);
  r.cards.set('d1', { ...r.cards.get('d1'), status: 'review' });
  r.esc.cardPatched(WORKER, 'd1');
  assert.equal(r.cards.get('d1').bossTriage, undefined);
});

test('reassigned card loses park', () => {
  const r = rig2();
  r.cards.set('d1', { status: 'doing', assignee: WORKER });
  r.run([card('d1', 'doing')]);
  r.cards.set('d1', { ...r.cards.get('d1'), assignee: 'other-1' });
  r.esc.cardPatched(WORKER, 'd1');
  assert.equal(r.cards.get('d1').bossTriage, undefined);
});

test('merge hold neither overwritten nor cleared by boss mail', () => {
  const r = rig2();
  r.cards.set('d1', { status: 'doing', bossTriage: { at: 'merge-hold' } });
  r.run([card('d1', 'doing')]);
  assert.equal(r.cards.get('d1').bossTriage.at, 'merge-hold');
  r.esc.routed({ from: GOD, to: WORKER }, [WORKER], GOD);
  assert.equal(r.cards.get('d1').bossTriage.at, 'merge-hold');
});

test('repeated escalation keeps first stamp so a lift still clears it', () => {
  const r = rig2();
  r.cards.set('d1', { status: 'doing' });
  r.run([card('d1', 'doing')]);
  const first = r.cards.get('d1').bossTriage.at;
  r.esc.escalate(WORKER, [card('d1', 'doing')], r.esc.records.get(WORKER));
  r.esc.routed({ from: GOD, to: WORKER }, [WORKER], GOD);
  assert.ok(first);
  assert.equal(r.cards.get('d1').bossTriage, undefined);
});

test('camp or user release drops the park at the next hold check with no patch message', () => {
  const r = rig2();
  r.cards.set('d1', { status: 'doing', assignee: WORKER });
  r.run([card('d1', 'doing')]);
  r.cards.set('d1', { ...r.cards.get('d1'), status: 'todo', assignee: undefined });
  assert.equal(r.esc.holds(WORKER, [card('d1', 'doing')]), true);
  assert.equal(r.cards.get('d1').bossTriage, undefined);
});

test('merge hold after park survives moved-card check and boss mail', () => {
  const r = rig2();
  r.cards.set('d1', { status: 'doing', assignee: WORKER });
  r.run([card('d1', 'doing')]);
  r.cards.set('d1', { status: 'review', assignee: 'other-1', bossTriage: { at: 'merge-hold' } });
  r.esc.holds(WORKER, [card('d1', 'doing')]);
  r.esc.routed({ from: GOD, to: WORKER }, [WORKER], GOD);
  assert.equal(r.cards.get('d1').bossTriage.at, 'merge-hold');
});

test('the beat sweep frees a released card though the worker has no work or is gone', () => {
  const r = rig2();
  r.cards.set('d1', { status: 'doing', assignee: WORKER });
  r.run([card('d1', 'doing')]);
  r.cards.set('d1', { ...r.cards.get('d1'), status: 'todo', assignee: undefined });
  r.esc.sweepMoved();
  assert.equal(r.cards.get('d1').bossTriage, undefined);
});

test('the ladder beat calls the sweep before its per-worker loop, not behind a work check', () => {
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'src', 'main', 'mainLimits.ts'), 'utf8');
  const gen = src.indexOf('function* stallRows()');
  assert.ok(gen > 0);
  const sweep = src.indexOf('stuckEscalator.sweepMoved()', gen);
  const loop = src.indexOf('for (const a of [...live, ...dormant])', gen);
  assert.ok(sweep > gen && sweep < loop);
});

/** A ledger worked the way Camp works it: the nudged set is openCards of what is on disk, wired by the boot deps. */
function ledgerRig() {
  let ledger = [{ ...card('d1', 'doing'), assignment: 'pool' }];
  let now = T0;
  const esc = new StuckEscalator({
    send: () => ({}), log: () => {}, name: () => 'B', now: () => now,
    ...ledgerParkDeps({
      tasks: () => ({ tasks: ledger }),
      patchTask: (id, p) => { ledger = ledger.map((c) => (c.id === id ? { ...c, ...p } : c)); }
    })
  });
  const beat = () => { now += TEN_MIN; const open = openCards(WORKER, ledger); if (open.length && !esc.holds(WORKER, open)) esc.nudged(WORKER, open); };
  const stick = () => { for (let i = 0; i < STUCK_NUDGE_LIMIT; i++) beat(); };
  return { esc, beat, stick, get: (id) => ledger.find((c) => c.id === id), add: (c) => ledger.push(c), busy: () => workerHasBusyCards(WORKER, ledger) };
}

test('a parked worker with one doing card is idle for the pool', () => {
  const r = ledgerRig();
  assert.equal(r.busy(), true);
  r.stick();
  assert.equal(r.get('d1').bossTriage.waitingOn, 'boss');
  assert.equal(r.busy(), false);
});

for (const [how, lift] of [
  ['boss mail', (esc) => esc.routed({ from: GOD, to: WORKER }, [WORKER], GOD)],
  ['a boss patch on the parked card', (esc) => esc.cardPatched(GOD, 'd1')]
]) {
  test(`a nudge for a newly assigned card keeps the old park, and ${how} still lifts it`, () => {
    const r = ledgerRig();
    r.stick();
    const stamp = r.get('d1').bossTriage.at;
    r.add(card('t2', 'todo'));
    r.beat();
    assert.equal(r.get('d1').bossTriage?.at, stamp);
    lift(r.esc);
    assert.equal(r.get('d1').bossTriage, undefined);
  });
}

test('the remaining todo being nudged after the park does not unpark the doing card', () => {
  const r = ledgerRig();
  r.add(card('t1', 'todo'));
  r.stick();
  r.beat();
  assert.equal(r.get('d1').bossTriage.waitingOn, 'boss');
});

test('boot wires the escalator with the ledger park deps', () => {
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'src', 'main', 'mainBoot.ts'), 'utf8');
  assert.match(src, /new StuckEscalator\(\{[^]*?\.\.\.ledgerParkDeps\(hive\)/);
});
