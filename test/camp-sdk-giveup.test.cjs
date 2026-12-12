'use strict';

const rmTree = require('../test-support/rm-tree.cjs');

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');
const { AgentSdkScheduler, AGENT_SDK_INCOMPLETE_MAX_RETRIES } = loadTs('src/main/agentSdkScheduler.ts');
const { noProgressMail, noProgressReasonFor, noProgressQuotaBlocked } = loadTs('src/main/quotaWatch.ts');

const AGENT = 'squirtle';
const CARD = 'task-giveup-card';
const BUDGET_ERROR = 'Claude Code returned an error result: Reached maximum budget ($1)';
const BEAT_MS = 15_000;
const MAX_BEATS = 400;
const OK = { ok: true, exit: 'done', text: '', turns: 3, costUsd: 0.4, resumed: true, dormant: false };

function fixture(run, onGiveUp) {
  let now = 1_000_000;
  const task = { id: CARD, assignee: AGENT, status: 'todo', kind: 'code' };
  const gaveUp = [];
  const store = new Map();
  const scheduler = new AgentSdkScheduler({
    enrolled: () => [AGENT], cwdOf: () => '/fake', tasks: () => [task], inbox: () => [],
    prompt: () => 'p', wake: async (req) => run(req), pane: () => {}, log: () => {}, now: () => now,
    loadCompletedWork: (id, scope) => store.get(JSON.stringify([scope, id])),
    saveCompletedWork: (id, value, scope) => store.set(JSON.stringify([scope, id]), JSON.parse(JSON.stringify(value))),
    giveUp: (info) => { gaveUp.push(info); onGiveUp?.(info); }
  });
  const beat = () => { now += BEAT_MS; return scheduler.tick(); };
  const runUntilWake = async () => {
    for (let i = 0; i < MAX_BEATS; i++) if ((await beat()).length) return;
    throw new Error('no wake');
  };
  return { task, gaveUp, scheduler, beat, runUntilWake };
}

test('giving a card up calls giveUp once with the card, the wake count and the last wake error', async () => {
  let n = 0;
  const r = fixture(async () => (n++ === 0 ? { ok: false, exit: 'error', text: '', turns: 1, error: BUDGET_ERROR } : OK));
  for (let i = 0; i < AGENT_SDK_INCOMPLETE_MAX_RETRIES + 2; i++) await r.runUntilWake();
  assert.equal(r.gaveUp.length, 1);
  assert.equal(r.gaveUp[0].agentId, AGENT);
  assert.equal(r.gaveUp[0].cardId, CARD);
  assert.equal(r.gaveUp[0].attempts, AGENT_SDK_INCOMPLETE_MAX_RETRIES + 1);
  assert.match(r.gaveUp[0].lastError, /Reached maximum budget/);
  assert.deepEqual(r.scheduler.givenUp(AGENT), { cardId: CARD, attempts: AGENT_SDK_INCOMPLETE_MAX_RETRIES + 1, lastError: BUDGET_ERROR });
});

test('a given-up card the host blocked is woken again when reopened from blocked to todo or doing', async () => {
  for (const reopenStatus of ['todo', 'doing']) {
    let n = 0;
    const r = fixture(async () => (n++ === 0 ? { ok: false, exit: 'error', text: '', turns: 1, error: BUDGET_ERROR } : OK),
      () => { r.task.status = 'blocked'; });
    for (let i = 0; i < AGENT_SDK_INCOMPLETE_MAX_RETRIES + 2; i++) await r.runUntilWake();
    assert.equal(r.gaveUp.length, 1);

    // Blocked: the card is not pending work, so nothing is named.
    assert.deepEqual(await r.beat(), []);
    assert.equal(r.scheduler.givenUp(AGENT), undefined);

    // Reopened with nothing else changed: status move from blocked to todo/doing clears receipt & give-up, allowing a fresh wake.
    r.task.status = reopenStatus;
    await r.runUntilWake();
    assert.equal(r.scheduler.givenUp(AGENT), undefined);
  }
});

test('a given-up card that is closed or reassigned is forgotten', async () => {
  for (const change of [(t) => { t.status = 'done'; }, (t) => { t.assignee = 'someone-else'; }]) {
    const r = fixture(async () => OK);
    for (let i = 0; i < AGENT_SDK_INCOMPLETE_MAX_RETRIES + 1; i++) await r.runUntilWake();
    assert.equal(r.gaveUp.length, 1);
    change(r.task);
    assert.equal(r.scheduler.givenUp(AGENT), undefined);
    r.task.status = 'todo';
    r.task.assignee = AGENT;
    await r.beat();
    assert.equal(r.scheduler.givenUp(AGENT), undefined);
  }
});

test('a card that finishes before the cap never calls giveUp', async () => {
  const r = fixture(async () => { r.task.status = 'blocked'; return OK; });
  await r.runUntilWake();
  assert.equal(r.gaveUp.length, 0);
});

test('the no-progress reason names the given-up card, not quota', () => {
  const reason = noProgressReasonFor({
    enrolled: true, provider: 'claude', hasUsage: true, last: undefined, activityAt: 0,
    wake: { running: false, lastStreamAt: null }, now: 1, stallMs: 600_000,
    givenUp: { cardId: CARD, attempts: 4, lastError: BUDGET_ERROR }
  });
  assert.match(reason, /given up/);
  assert.match(reason, new RegExp(CARD));
  assert.match(reason, /Reached maximum budget/);
  assert.doesNotMatch(reason, /quota/i);
});

test('the no-progress mail reports quota only while a quota hold is in effect', () => {
  const base = { id: AGENT, name: 'Squirtle' };
  const clear = noProgressMail(base, { reason: 'x', quotaBlocked: false, switchPending: false });
  assert.doesNotMatch(clear.body, /Quota blocked/);
  const held = noProgressMail(base, { reason: 'x', quotaBlocked: true, switchPending: false });
  assert.match(held.body, /Quota blocked: true/);
});

test('a headless SDK worker is never quota blocked: its wake path ignores quota, a budget stop is not a hold', () => {
  assert.equal(noProgressQuotaBlocked(true, true), false);
  assert.equal(noProgressQuotaBlocked(false, true), true);
  assert.equal(noProgressQuotaBlocked(false, false), false);
});

test('a thrown wake error updates lastError on giveUp', async () => {
  let n = 0;
  const r = fixture(async () => {
    if (n++ === 0) throw new Error('boom-thrown');
    return OK;
  });
  for (let i = 0; i < AGENT_SDK_INCOMPLETE_MAX_RETRIES + 2; i++) await r.runUntilWake();
  assert.equal(r.gaveUp.length, 1);
  assert.equal(r.gaveUp[0].lastError, 'boom-thrown');
});

test('lastError is per-card so an error on one card does not bleed into another card giveUp', async () => {
  let now = 1_000_000;
  const cardA = { id: 'card-a', assignee: AGENT, status: 'todo', kind: 'code' };
  const cardB = { id: 'card-b', assignee: AGENT, status: 'todo', kind: 'code' };
  let tasks = [cardA];
  const gaveUp = [];
  const store = new Map();
  let n = 0;
  const scheduler = new AgentSdkScheduler({
    enrolled: () => [AGENT], cwdOf: () => '/fake', tasks: () => tasks, inbox: () => [],
    prompt: () => 'p',
    wake: async () => (n++ === 0 ? { ok: false, exit: 'error', text: '', turns: 1, error: 'card-a-error' } : OK),
    pane: () => {}, log: () => {}, now: () => now,
    loadCompletedWork: (id, scope) => store.get(JSON.stringify([scope, id])),
    saveCompletedWork: (id, value, scope) => store.set(JSON.stringify([scope, id]), JSON.parse(JSON.stringify(value))),
    giveUp: (info) => gaveUp.push(info)
  });
  const beat = () => { now += BEAT_MS; return scheduler.tick(); };
  const runUntilWake = async () => {
    for (let i = 0; i < MAX_BEATS; i++) if ((await beat()).length) return;
    throw new Error('no wake');
  };
  await runUntilWake(); // card-a fails
  cardA.status = 'done';
  tasks = [cardB];
  for (let i = 0; i < AGENT_SDK_INCOMPLETE_MAX_RETRIES + 1; i++) await runUntilWake();
  assert.equal(gaveUp.length, 1);
  assert.equal(gaveUp[0].cardId, 'card-b');
  assert.equal(gaveUp[0].lastError, '');
});

test('blockCardWithNote respects expected assignee and statuses guard', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { HiveManager } = loadTs('src/main/hive.ts');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-block-'));
  try {
    fs.mkdirSync(path.join(dir, 'hive'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'hive', 'tasks.json'), JSON.stringify({
      tasks: [
        { id: 'c1', status: 'todo', assignee: 'squirtle', notes: 'initial' },
        { id: 'c2', status: 'done', assignee: 'squirtle', notes: 'initial' },
        { id: 'c3', status: 'todo', assignee: 'charmander', notes: 'initial' }
      ]
    }));
    const hive = new HiveManager(() => dir);
    assert.equal(hive.blockCardWithNote('c1', 'given up', { assignee: 'squirtle', statuses: ['todo', 'doing'] }), true);
    assert.ok(hive.cardRecord('c1').unityBroker);
    assert.match(hive.cardRecord('c1').notes, /given up/);

    assert.equal(hive.blockCardWithNote('c2', 'given up', { assignee: 'squirtle', statuses: ['todo', 'doing'] }), false);
    assert.equal(hive.cardRecord('c2').status, 'done');

    assert.equal(hive.blockCardWithNote('c3', 'given up', { assignee: 'squirtle', statuses: ['todo', 'doing'] }), false);
    assert.equal(hive.cardRecord('c3').status, 'todo');
  } finally {
    rmTree(dir);
  }
});
