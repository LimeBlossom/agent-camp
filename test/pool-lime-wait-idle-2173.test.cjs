'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { planPoolClaim, workerOnlyWaitsOnLime, StartInFlightWatch, POOL_START_DEADLINE_MS } = loadTs('src/main/poolAssignment.ts');
const { TodoNudger, LIME_WAIT_IDLE_MS } = loadTs('src/main/todoNudge.ts');

const NOW = '2026-12-07T01:00:00Z';
const waiting = { id: 'w1', title: 'w1', status: 'doing', assignee: 'bulba', dependsOn: [], priority: 'high', createdAt: NOW, project: 'PokeCamp', kind: 'code', humanQA: [{ q: 'Pick A or B?', askedAt: NOW }] };
const queued = { id: 'q2', title: 'q2', status: 'todo', dependsOn: [], priority: 'high', createdAt: NOW, project: 'PokeCamp', assignment: 'pool', kind: 'code' };
const worker = (extra = {}) => ({ id: 'bulba', dormant: false, restorable: true, live: true, idle: true, startInFlight: false, onHold: false, quotaHeld: false, wakingMail: false, role: 'Developer', kinds: ['code'], projects: ['PokeCamp'], needs: [], ...extra });

function nudger() {
  return new TodoNudger({ facts: () => ({ eligible: true, hasMail: false, cards: [], finishedCards: [], memoryUpdated: false, canClose: true }), nudge: () => {}, close: () => {}, delayMs: 1e9 });
}

test('1. a worker whose only doing card waits on an open ask is eligible for the next pool card', () => {
  assert.equal(workerOnlyWaitsOnLime('bulba', [waiting, queued]), true);
  const plan = planPoolClaim([waiting, queued], { workers: [worker()] });
  assert.equal(plan && plan.assignee, 'bulba');
});

test('2. a needs-human Notification with no Stop after it leaves the session idle for the pool once it waits on Lime and is quiet', () => {
  const n = nudger();
  const t0 = 1_000_000;
  n.begin('bulba', ['w1'], ['w1'], t0);
  n.noteHook('bulba', 'Stop');
  n.noteHook('bulba', 'Notification', 'Claude needs your approval to continue');
  assert.equal(n.isIdleForPool('bulba', t0 + 1_000, true), false, 'just went quiet');
  assert.equal(n.isIdleForPool('bulba', Date.now() + LIME_WAIT_IDLE_MS + 1, false), false, 'without the Lime wait it stays busy');
  assert.equal(n.isIdleForPool('bulba', Date.now() + LIME_WAIT_IDLE_MS + 1, true), true, 'quiet and waiting on Lime: idle');
});

test('3. a start in flight past its deadline is cleared and logged once', () => {
  const lines = [];
  const watch = new StartInFlightWatch((l) => lines.push(l));
  assert.equal(watch.observe('bulba', true, 0), true);
  assert.equal(watch.observe('bulba', true, POOL_START_DEADLINE_MS - 1), true);
  assert.equal(watch.observe('bulba', true, POOL_START_DEADLINE_MS), false);
  assert.equal(watch.observe('bulba', true, POOL_START_DEADLINE_MS + 5), false);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /bulba/);
  assert.equal(watch.observe('bulba', false, POOL_START_DEADLINE_MS + 6), false);
  assert.equal(watch.observe('bulba', true, POOL_START_DEADLINE_MS + 7), true, 'a fresh start gets a fresh deadline');
});
