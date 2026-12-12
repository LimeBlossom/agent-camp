'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');

const {
  planPoolClaim,
  diagnosePoolNoProposal,
  PoolStallWatch,
  settlePoolPass,
  POOL_STALLED_MS
} = loadTs('src/main/poolAssignment.ts');
const { TodoNudger } = loadTs('src/main/todoNudge.ts');
const { noProgressPendingWork } = loadTs('src/main/quotaWatch.ts');

const NOW = '2026-12-06T21:00:00Z';

function poolCard(id, extra = {}) {
  return {
    id,
    title: id,
    status: 'todo',
    dependsOn: [],
    priority: 'high',
    createdAt: NOW,
    project: 'PokeCamp',
    assignment: 'pool',
    kind: 'code',
    ...extra
  };
}

function worker(id, extra = {}) {
  return {
    id,
    dormant: false,
    restorable: true,
    live: true,
    idle: true,
    startInFlight: false,
    onHold: false,
    quotaHeld: false,
    wakingMail: false,
    role: 'Developer',
    kinds: ['code', 'research'],
    projects: ['PokeCamp', 'WWR'],
    needs: ['unity', 'network'],
    ...extra
  };
}

test('1. diagnosePoolNoProposal reports per-worker blockers (idle, startInFlight, canLaunch, onHold, kinds/projects/needs)', () => {
  const cards = [poolCard('2108', { project: 'PokeCamp', kind: 'code', needs: ['unity'] })];
  const workers = [
    worker('bulbasaur', { live: true, idle: false, startInFlight: true }),
    worker('squirtle', { dormant: true, live: false, onHold: true, needs: ['network'] }),
    worker('quaxly', { dormant: true, live: false, kinds: ['research'], needs: ['network'] }),
    worker('charmander', { dormant: true, live: false })
  ];
  const diag = diagnosePoolNoProposal(cards, {
    workers,
    canLaunch: (w) => w.id !== 'charmander'
  });

  assert.equal(diag.todoCount, 1);
  assert.equal(diag.workers.length, 4);

  const byId = Object.fromEntries(diag.workers.map((w) => [w.id, w]));
  assert.equal(byId.bulbasaur.idle, false);
  assert.equal(byId.bulbasaur.startInFlight, true);
  assert.equal(byId.squirtle.onHold, true);
  assert.equal(byId.quaxly.kindsMatch, false);
  assert.equal(byId.quaxly.needsMatch, false);
  assert.equal(byId.quaxly.projectsMatch, true);
  assert.equal(byId.charmander.canLaunch, false);
  assert.deepEqual(byId.bulbasaur.blockers, ['notIdle', 'startInFlight']);
  assert.deepEqual(byId.squirtle.blockers, ['onHold', 'needsMismatch']);
  assert.deepEqual(byId.quaxly.blockers, ['kindsMismatch', 'needsMismatch']);
  assert.deepEqual(byId.charmander.blockers, ['canLaunchFalse']);
  assert.equal(
    diag.reason,
    'bulbasaur:notIdle+startInFlight, squirtle:onHold+needsMismatch, quaxly:kindsMismatch+needsMismatch, charmander:canLaunchFalse'
  );
});

test('2. live worker with no Stop hook (quiet startup or idle Notification) becomes idle for pool and closes on claim', () => {
  const closes = [];
  let ledger = [];
  const nudger = new TodoNudger({
    delayMs: 0,
    facts: () => ({
      eligible: true,
      hasMail: false,
      canClose: true,
      cards: ledger.filter((c) => c.assignee === 'bulba'),
      finishedCards: [],
      memoryUpdated: false
    }),
    nudge: () => true,
    ignored: () => {},
    close: (id, cards) => { closes.push({ id, cards: cards.map((c) => c.id) }); return true; }
  });

  const t0 = Date.parse(NOW);
  nudger.begin('bulba', [], [], t0);
  assert.equal(nudger.isIdleForPool('bulba', t0), false, 'not idle immediately at SessionStart');
  assert.equal(nudger.isIdleForPool('bulba', t0 + 35_000), true, 'idle after quiet startup with no turn');

  // Also test Notification idle_prompt before 35s
  nudger.begin('bulba2', [], [], t0);
  nudger.noteHook('bulba2', 'Notification', 'Claude is waiting for your input');
  assert.equal(nudger.isIdleForPool('bulba2', t0 + 1_000), true, 'idle on promptWaiting Notification');

  // Promoting idle-for-pool lets cardsChanged() close the session in one tick after a pool claim
  const claimed = poolCard('2108', { assignee: 'bulba', claimId: 'c1' });
  ledger = [claimed];
  nudger.promoteIdleForPool('bulba', t0 + 35_000);
  nudger.cardsChanged();
  assert.deepEqual(closes, [{ id: 'bulba', cards: ['2108'] }]);

  // Active turn resets quiet-start idleness
  nudger.begin('bulba3', [], [], t0);
  nudger.noteHook('bulba3', 'UserPromptSubmit');
  assert.equal(nudger.isIdleForPool('bulba3', t0 + 60_000), false, 'mid-turn worker is not idle for pool');

  // A session handed cards is on its first turn, however long it stays quiet
  nudger.begin('bulba4', ['2200'], [], t0);
  assert.equal(nudger.isIdleForPool('bulba4', t0 + 31_000), false, 'handed cards: first turn is not idle');

  nudger.cancelAll();
});

test('3a. worker whose doing cards all wait on Lime (open humanQA) counts as idle for pool', () => {
  const grookeyWaiting = poolCard('2118', {
    status: 'doing',
    assignee: 'grookey',
    assignment: 'pool',
    humanQA: [{ q: 'Pick A or B?', askedAt: NOW }]
  });
  const topTodo = poolCard('2108');
  const grookey = worker('grookey', { live: true, idle: true });

  const match = planPoolClaim([grookeyWaiting, topTodo], { workers: [grookey] });
  assert.deepEqual(
    match ? { cardId: match.cardId, assignee: match.assignee } : null,
    { cardId: '2108', assignee: 'grookey' }
  );

  // If humanQA is answered, the doing card is active work again -> worker is busy
  const grookeyAnswered = poolCard('2118-ans', {
    status: 'doing',
    assignee: 'grookey',
    assignment: 'pool',
    humanQA: [{ q: 'Pick A or B?', askedAt: NOW, a: 'A', answeredAt: NOW }]
  });
  assert.equal(planPoolClaim([grookeyAnswered, topTodo], { workers: [grookey] }), null);

  // If worker has one waiting-on-Lime doing card AND one active doing card -> busy
  const activeDoing = poolCard('2140', { status: 'doing', assignee: 'grookey', assignment: 'manual' });
  assert.equal(planPoolClaim([grookeyWaiting, activeDoing, topTodo], { workers: [grookey] }), null);
});

test('3b. worker whose doing cards all wait on Lime gets no no-progress nudge', () => {
  const waitingCard = {
    id: '2118',
    assignee: 'grookey',
    status: 'doing',
    humanQA: [{ q: 'Pick A or B?', askedAt: NOW }]
  };
  assert.equal(noProgressPendingWork('grookey', [waitingCard], []), null);

  const activeCard = { id: '2140', assignee: 'grookey', status: 'doing' };
  const pending = noProgressPendingWork('grookey', [waitingCard, activeCard], []);
  assert.deepEqual(pending?.taskIds, ['2140']);

  const answeredCard = {
    id: '2118-ans',
    assignee: 'grookey',
    status: 'doing',
    humanQA: [{ q: 'Pick A or B?', askedAt: NOW, a: 'A', answeredAt: NOW }]
  };
  const pendingAnswered = noProgressPendingWork('grookey', [answeredCard], []);
  assert.deepEqual(pendingAnswered?.taskIds, ['2118-ans']);
});

test('4. PoolStallWatch emits "pool stalled: N todo, M idle workers, reason" after 15 min with idle workers', () => {
  assert.equal(POOL_STALLED_MS, 15 * 60_000);
  const watch = new PoolStallWatch();
  const t0 = Date.parse(NOW);

  // Not stalled before 15 min
  assert.equal(watch.check({ todoCount: 5, idleWorkers: 2, reason: 'startInFlight', claimed: false, now: t0 }), null);
  assert.equal(watch.check({ todoCount: 5, idleWorkers: 2, reason: 'startInFlight', claimed: false, now: t0 + 14 * 60_000 }), null);

  // Emits once at 15 min
  const msg = watch.check({ todoCount: 5, idleWorkers: 2, reason: 'startInFlight', claimed: false, now: t0 + 15 * 60_000 });
  assert.equal(msg, 'pool stalled: 5 todo, 2 idle workers, startInFlight');

  // Does not spam on subsequent ticks
  assert.equal(watch.check({ todoCount: 5, idleWorkers: 2, reason: 'startInFlight', claimed: false, now: t0 + 16 * 60_000 }), null);

  // Resets on claim
  assert.equal(watch.check({ todoCount: 4, idleWorkers: 1, reason: '', claimed: true, now: t0 + 17 * 60_000 }), null);
  assert.equal(watch.check({ todoCount: 4, idleWorkers: 1, reason: 'onHold', claimed: false, now: t0 + 18 * 60_000 }), null);
  assert.equal(
    watch.check({ todoCount: 4, idleWorkers: 1, reason: 'onHold', claimed: false, now: t0 + 33 * 60_000 }),
    'pool stalled: 4 todo, 1 idle workers, onHold'
  );
});

function passHarness(over = {}) {
  const calls = { claim: [], promote: [], log: [], warn: [], changed: 0 };
  const cards = over.cards ?? [poolCard('2108')];
  const state = over.state ?? { workers: [worker('bulba', { live: true, idle: false })] };
  const watch = over.watch ?? new PoolStallWatch();
  const proposal = over.proposal === undefined ? null : over.proposal;
  const run = (now) => settlePoolPass({
    cards, state, proposal, queuedCount: 1, now, watch,
    claim: (card, assignee) => { calls.claim.push([card.id, assignee]); return over.claimOk ?? true; },
    promoteIdle: (assignee, only) => calls.promote.push([assignee, only]),
    log: (e) => calls.log.push(e),
    warn: (m) => calls.warn.push(m),
    noteTasksChanged: () => { calls.changed++; }
  });
  return { calls, run, watch, cards, state };
}

test('5. settlePoolPass: a claim promotes the worker, logs pool-claimed, resets the stall watch', () => {
  const t0 = Date.parse(NOW);
  const card = poolCard('2108');
  const watch = new PoolStallWatch();
  // Arm the watch: idle worker, no claim, 14 min in
  const idleState = { workers: [worker('bulba', { live: true, idle: true, onHold: false, kinds: ['research'] })] };
  const stalled = passHarness({ cards: [card], state: idleState, watch });
  stalled.run(t0);
  const proposal = { card, cardId: '2108', assignee: 'bulba' };
  const ok = passHarness({ cards: [card], state: idleState, watch, proposal });
  assert.equal(ok.run(t0 + 14 * 60_000), true);
  assert.deepEqual(ok.calls.claim, [['2108', 'bulba']]);
  assert.deepEqual(ok.calls.promote, [['bulba', false]]);
  assert.deepEqual(ok.calls.log, [{ kind: 'pool-claimed', card: '2108', agentId: 'bulba' }]);
  assert.equal(ok.calls.changed, 1);
  // The claim reset the clock: 15 min after t0 is not a stall
  assert.equal(passHarness({ cards: [card], state: idleState, watch }).run(t0 + 15 * 60_000), false);
  const late = passHarness({ cards: [card], state: idleState, watch });
  late.run(t0 + 15 * 60_000);
  assert.deepEqual(late.calls.warn, []);
});

test('6. settlePoolPass: a refused claim does not promote or log claimed', () => {
  const card = poolCard('2108');
  const h = passHarness({ cards: [card], proposal: { card, cardId: '2108', assignee: 'bulba' }, claimOk: false });
  assert.equal(h.run(Date.parse(NOW)), false);
  assert.deepEqual(h.calls.promote, []);
  assert.deepEqual(h.calls.log, []);
  assert.equal(h.calls.changed, 0);
});

test('7. settlePoolPass: an idle worker with no claim for 15 min logs pool-stalled once, with the diagnosed reason', () => {
  const t0 = Date.parse(NOW);
  const card = poolCard('2108', { needs: ['unity'] });
  const state = { workers: [
    worker('idleNoUnity', { needs: ['network'] }),
    worker('held', { onHold: true })
  ] };
  const h = passHarness({ cards: [card], state });
  assert.equal(h.run(t0), false);
  assert.deepEqual(h.calls.log, []);
  h.run(t0 + 15 * 60_000);
  const reason = 'idleNoUnity:needsMismatch, held:onHold';
  assert.deepEqual(h.calls.warn, [`[pool] pool stalled: 1 todo, 1 idle workers, ${reason}`]);
  assert.deepEqual(h.calls.log, [{
    kind: 'pool-stalled',
    message: `pool stalled: 1 todo, 1 idle workers, ${reason}`,
    todoCount: 1,
    idleWorkers: 1,
    reason
  }]);
  h.run(t0 + 16 * 60_000);
  assert.equal(h.calls.log.length, 1, 'does not repeat');
});

test('8. settlePoolPass: no idle workers means no stall report', () => {
  const t0 = Date.parse(NOW);
  const h = passHarness({ state: { workers: [worker('busy', { idle: false })] } });
  h.run(t0);
  h.run(t0 + 20 * 60_000);
  assert.deepEqual(h.calls.log, []);
});
