'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { AgentSdkScheduler, AGENT_SDK_INCOMPLETE_RETRY_MS } = loadTs('src/main/agentSdkScheduler.ts');
const { agentSdkReceiptStore } = loadTs('src/main/agentSdkReceiptStore.ts');
const { START_WORK_LIST_LIMIT } = loadTs('src/shared/dormantWake.ts');

const AGENT = 'squirtle';
const CARD = 'camp-preflight-owned-process-cleanup';
const BEAT_MS = 15_000;
const RETRY_BEATS = Math.ceil(AGENT_SDK_INCOMPLETE_RETRY_MS / BEAT_MS);
const SUCCESS = { ok: true, exit: 'done', text: '', turns: 1, costUsd: 0.02, resumed: true, dormant: false };
const mail = (id, extra = {}) => ({ id, to: AGENT, from: 'boss', act: 'request', ...extra });

function fixture({ state = new Map(), run = async () => SUCCESS, card = {}, storage = {} } = {}) {
  let now = 1_000_000;
  const task = { id: CARD, assignee: AGENT, status: 'todo', ...card };
  const tasks = [task];
  const inbox = [];
  const picks = [];
  const wakes = [];
  const deps = {
    enrolled: () => [AGENT],
    cwdOf: () => '/fake-worktree',
    tasks: () => tasks,
    inbox: () => inbox.slice(),
    prompt: (_id, pick) => { picks.push(pick); return 'fake prompt'; },
    wake: async (req) => { wakes.push(req); return run(req); },
    pane: () => {},
    log: () => {},
    now: () => now,
    loadCompletedWork: (id) => structuredClone(state.get(id)),
    saveCompletedWork: (id, value) => state.set(id, structuredClone(value)),
    ...storage
  };
  const restart = () => new AgentSdkScheduler(deps);
  const scheduler = restart();
  const beat = (s = scheduler) => { now += BEAT_MS; return s.tick(); };
  // Set the clock without a beat, so a test can stop exactly on a retry deadline.
  const advanceTo = (t) => { now = t; };
  const tick = () => scheduler.tick();
  return { task, tasks, inbox, picks, wakes, scheduler, beat, restart, advanceTo, tick, now: () => now };
}

test('a successful rework followed by unchanged runnable work costs one wake across eight beats', async () => {
  const r = fixture({ card: { kind: 'code', sendBacks: 1 } });
  r.inbox.push(mail('refresh', { rework: CARD }));
  await r.beat();
  assert.equal(r.wakes[0].fresh, true);
  r.inbox.shift(); // the refresh mail was acked, but the card remains todo in tests
  for (let i = 0; i < 7; i++) await r.beat();
  assert.deepEqual(r.wakes.map((wake) => wake.wake), ['rework']);
});

test('an empty task read does not forget a successful wake for an unchanged card', async () => {
  const r = fixture();
  assert.deepEqual(await r.beat(), [AGENT]);
  r.tasks.pop();
  assert.deepEqual(await r.beat(), []);
  r.tasks.push(r.task);
  assert.deepEqual(await r.beat(), []);
});

test('an inbox read missing delivered rework still dispatches new mail without replaying that rework', async () => {
  const r = fixture();
  const review = mail('delivered-review', { rework: CARD });
  r.inbox.push(review);
  assert.deepEqual(await r.beat(), [AGENT]);
  r.inbox.splice(0, 1, mail('new-request'));
  assert.deepEqual(await r.beat(), [AGENT]);
  r.inbox.unshift(review);
  assert.deepEqual(await r.beat(), []);
  r.inbox.push(mail('new-review', { rework: CARD }));
  assert.deepEqual(await r.beat(), [AGENT]);
  assert.deepEqual(await r.beat(), []);
  assert.deepEqual(r.picks, [
    { kind: 'rework', taskIds: [CARD], messageIds: ['delivered-review'] },
    { kind: 'inbox', taskIds: [], messageIds: ['new-request'] },
    { kind: 'rework', taskIds: [CARD], messageIds: ['new-review'] }
  ]);
});

test('disk receipts survive a restart while both reads omit dispatched work', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'camp-sdk-receipts-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const r = fixture({ storage: agentSdkReceiptStore(dir) });
  const request = mail('delivered-request');
  r.inbox.push(request);
  assert.deepEqual(await r.beat(), [AGENT]);
  r.tasks.pop();
  r.inbox.pop();
  assert.deepEqual(await r.beat(), []);
  const restarted = r.restart();
  assert.deepEqual(await r.beat(restarted), []);
  r.tasks.push(r.task);
  r.inbox.push(request);
  assert.deepEqual(await r.beat(restarted), []);
});

test('a missing dependency row leaves the lead receipt intact, and the next card waits its retry interval', async () => {
  const dependency = { id: 'dependency', status: 'done' };
  const next = { id: 'next-card', assignee: AGENT, status: 'todo' };
  const r = fixture({ card: { dependsOn: [dependency.id] } });
  r.tasks.push(next, dependency);
  assert.deepEqual(await r.beat(), [AGENT]);
  // The wake ended at this instant, so both listed cards are due exactly one retry interval later.
  const due = r.now() + AGENT_SDK_INCOMPLETE_RETRY_MS;
  r.tasks.pop();
  // next-card was listed and left open by that wake, so it is held like any unfinished card, not re-dispatched.
  assert.deepEqual(await r.beat(), [], 'next-card waits its retry interval');
  r.tasks.push(dependency);
  assert.deepEqual(await r.beat(), [], 'the lead receipt is intact');
  r.advanceTo(due - 1);
  assert.deepEqual(await r.tick(), [], 'one millisecond before the deadline nothing is due');
  r.advanceTo(due);
  assert.deepEqual(await r.tick(), [AGENT], 'both cards are due at the deadline');
  assert.deepEqual(r.picks.map((pick) => pick.taskIds), [[CARD, next.id], [CARD, next.id]]);
});

test('an implementation checkpoint after a partial read wakes once for the new step', async () => {
  const r = fixture({ card: { kind: 'code' } });
  const review = mail('tests-review', { rework: CARD });
  r.inbox.push(review);
  assert.deepEqual(await r.beat(), [AGENT]);
  r.tasks.pop();
  r.inbox.pop();
  assert.deepEqual(await r.beat(), []);
  r.task.testsReady = { branch: 'test-branch', worktree: '/fake-worktree', then: 'implement', head: 'red' };
  r.tasks.push(r.task);
  r.inbox.push(review, mail('checkpoint', { from: 'harness', act: 'inform' }));
  const restarted = r.restart();
  assert.deepEqual(await r.beat(restarted), [AGENT]);
  assert.deepEqual(await r.beat(restarted), []);
  assert.deepEqual(r.picks, [
    { kind: 'rework', taskIds: [CARD], messageIds: ['tests-review'] },
    { kind: 'todo', taskIds: [CARD], messageIds: [] }
  ]);
});

test('a successful dispatch bounds receipt history and keeps the newest task and mail', async () => {
  const historySize = 4096;
  const history = {
    version: 1,
    tasks: Array.from({ length: historySize }, (_, i) => [`old-card-${i}`, 'old-fingerprint']),
    messages: Array.from({ length: historySize }, (_, i) => `old-mail-${i}`)
  };
  const state = new Map([[AGENT, history]]);
  const r = fixture({ state });
  r.inbox.push(mail('latest'));
  assert.deepEqual(await r.beat(), [AGENT]);
  const stored = state.get(AGENT);
  assert.equal(stored.tasks.length, historySize);
  assert.equal(stored.messages.length, historySize);
  assert.equal(stored.tasks[0][0], history.tasks[1][0]);
  assert.equal(stored.messages[0], history.messages[1]);
  assert.equal(stored.tasks.at(-1)[0], CARD);
  assert.equal(stored.messages.at(-1), 'latest');
  assert.deepEqual(await r.beat(r.restart()), []);
});

test('mail arriving mid-wake gets a serial wake even while an unchanged card and delivered mail remain', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const r = fixture({ run: async () => { await gate; return SUCCESS; } });
  r.inbox.push(mail('first'));
  const first = r.beat();
  r.inbox.push(mail('queued'));
  assert.deepEqual(r.scheduler.queuedMessageIds(AGENT), ['queued']);
  assert.deepEqual(await r.beat(), []);
  release();
  await first;
  await r.beat();
  await r.beat();
  assert.deepEqual(r.picks, [
    { kind: 'todo', taskIds: [CARD], messageIds: ['first'] },
    { kind: 'inbox', taskIds: [], messageIds: ['queued'] }
  ]);
});

test('phase changes during a wake, later steps, and new claim IDs each add a wake', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const r = fixture({
    run: async () => { await gate; return SUCCESS; },
    card: { kind: 'code', claimId: 'first-claim', steps: [
      { title: 'tests', kind: 'code' },
      { title: 'implement', kind: 'code' },
      { title: 'verify', kind: 'code' }
    ] }
  });
  const first = r.beat();
  r.task.testsReady = { then: 'implement', head: 'red' };
  release();
  await first;
  assert.deepEqual(await r.beat(), [AGENT], 'testsReady advanced the step during the run');
  r.task.stepsDone = [{ step: 2 }];
  assert.deepEqual(await r.beat(), [AGENT], 'stepDone advanced the step');
  r.task.status = 'doing';
  assert.deepEqual(await r.beat(), [AGENT], 'status advanced');
  r.task.claimId = 'new-claim';
  assert.deepEqual(await r.beat(), [AGENT], 'another pool claim');
  assert.deepEqual(await r.beat(), []);
  assert.equal(r.wakes.length, 5);
});

test('a new explicit rework wakes fresh with its card, and an unread rework receipt does not loop', async () => {
  const r = fixture();
  await r.beat();
  r.inbox.push(mail('review-1', { rework: CARD }));
  await r.beat();
  await r.beat();
  r.inbox.push(mail('review-2', { rework: CARD }));
  await r.beat();
  await r.beat();
  assert.deepEqual(r.wakes.map((wake) => [wake.wake, wake.fresh]), [
    ['todo', false], ['rework', true], ['rework', true]
  ]);
  assert.deepEqual(r.picks.slice(1), [
    { kind: 'rework', taskIds: [CARD], messageIds: ['review-1'] },
    { kind: 'rework', taskIds: [CARD], messageIds: ['review-2'] }
  ]);
});

test('unrelated ledger edits and removal of completed work do not replay an unchanged card', async () => {
  const r = fixture();
  const other = { id: 'another-card', assignee: AGENT, status: 'todo' };
  r.tasks.push(other);
  await r.beat();
  other.status = 'done';
  r.task.updatedAt = 'later';
  r.task.notes = 'bookkeeping';
  assert.deepEqual(await r.beat(), []);
  other.status = 'todo';
  other.sendBacks = 1;
  assert.deepEqual(await r.beat(), [AGENT]);
  assert.deepEqual(r.picks.map((pick) => pick.taskIds), [[CARD, 'another-card'], ['another-card']]);
});

test('absent or legacy receipt data admits one old card wake and the receipt survives scheduler restart', async () => {
  for (const previous of [undefined, { version: 0, taskIds: [CARD] }]) {
    const r = fixture({ state: new Map([[AGENT, previous]]) });
    r.inbox.push(mail('prior-rework', { rework: CARD }));
    assert.deepEqual(await r.beat(), [AGENT]);
    const restarted = r.restart();
    assert.deepEqual(await r.beat(restarted), []);
    r.inbox.push(mail('new-request'));
    assert.deepEqual(await r.beat(restarted), [AGENT]);
    assert.deepEqual(r.picks.at(-1).messageIds, ['new-request']);
  }
});

test('a wake receipts the lead card and gives each queued rework its own fresh wake', async () => {
  const r = fixture();
  r.tasks.push({ id: 'another-card', assignee: AGENT, status: 'todo' });
  r.inbox.push(mail('other-review', { rework: 'another-card' }), mail('first-review', { rework: CARD }));
  await r.beat();
  await r.beat();
  assert.deepEqual(await r.beat(), []);
  assert.deepEqual(r.picks.map((pick) => [pick.kind, pick.taskIds[0], pick.messageIds]), [
    ['rework', 'another-card', ['other-review']],
    ['rework', CARD, ['first-review']]
  ]);
});

test('disk receipts survive restart and stay scoped to the hive that dispatched the wake', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'camp-sdk-receipts-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let scope = '/first-hive';
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const r = fixture({
    run: async () => { await gate; return SUCCESS; },
    storage: { ...agentSdkReceiptStore(dir), workScope: () => scope }
  });
  const first = r.beat();
  scope = '/second-hive';
  release();
  await first;
  const restarted = r.restart();
  assert.deepEqual(await r.beat(restarted), [AGENT]);
  scope = '/first-hive';
  assert.deepEqual(await r.beat(restarted), []);
});

test('mail beyond the prompt list stays eligible and rework appears within the list', async () => {
  const r = fixture();
  r.inbox.push(...Array.from({ length: START_WORK_LIST_LIMIT }, (_, i) => mail(`request-${i}`)));
  r.inbox.push(mail('review', { rework: CARD }));
  await r.beat();
  await r.beat();
  assert.deepEqual(await r.beat(), []);
  assert.equal(r.picks[0].messageIds[0], 'review');
  assert.deepEqual(r.picks[1], {
    kind: 'inbox', taskIds: [], messageIds: [`request-${START_WORK_LIST_LIMIT - 1}`]
  });
});
