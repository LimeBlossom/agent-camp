'use strict';

// Card task-20261208164242-2417 (restart stage 1a), step 4: an agent with a resume record gets no
// WRAP-UP and owes no ACK turn; closing time stays only for agents that cannot resume.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { ClosingTimeController } = loadTs('src/main/closingTime.ts');

function controller(t, liveIds = ['god', 'grookey', 'bulba']) {
  const sent = [];
  const steered = [];
  const logs = [];
  let concluded = 0;
  const hive = {
    registry: () => ({ godId: 'god', agents: { god: { isGod: true }, grookey: {}, bulba: {} } }),
    send: (message) => sent.push(message),
    appendLog: (e) => logs.push(e),
    tasks: () => ({ tasks: [
      { id: 'c1', assignee: 'grookey', status: 'doing' },
      { id: 'c2', assignee: 'bulba', status: 'doing' }
    ] })
  };
  const control = { steer: (id) => steered.push(id), unhalt: () => {}, clearSteers: () => {} };
  // Both workers are busy on a doing card, so neither is excused as having nothing to save.
  const status = () => ({ canAnswer: true, idle: false });
  const ct = new ClosingTimeController(hive, () => liveIds, () => null, () => { concluded++; }, control, status);
  t.after(() => ct.cancel());
  return { ct, sent, steered, logs, concluded: () => concluded };
}

const wrapUps = (sent) => sent.filter((m) => /WRAP UP/.test(m.subject));
const ack = (from) => ({ from, subject: 'WRAP-UP-ACK' });

test('a restart where every live agent, Boss included, can resume sends no WRAP-UP, steers nobody and concludes at once', async (t) => {
  const h = controller(t);
  assert.deepEqual(h.ct.start('restart', { resumable: ['god', 'grookey', 'bulba'] }), { ok: true });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(wrapUps(h.sent), [], 'no WRAP UP request to the Boss');
  assert.deepEqual(h.steered, [], 'no steer to the Boss or any worker');
  assert.equal(h.concluded(), 1, 'the restart goes straight on to the drain');
  const row = h.logs.find((e) => e.kind === 'closing-time-resumable');
  assert.ok(row, JSON.stringify(h.logs));
  assert.deepEqual([...row.agentIds].sort(), ['bulba', 'god', 'grookey']);
});

test('mixed floor: only the worker that cannot resume is steered and waited on; its ACK ends the wrap-up without a Boss turn', async (t) => {
  const h = controller(t);
  h.ct.start('restart', { resumable: new Set(['god', 'grookey']) });
  assert.deepEqual(h.steered, ['bulba']);
  assert.deepEqual(wrapUps(h.sent), [], 'the Boss resumes, so it is not asked to run the shutdown protocol');
  assert.equal(h.ct.wakeMode('grookey'), 'normal', 'a resumable worker keeps working as usual until the drain');
  assert.equal(h.ct.wakeMode('bulba'), 'closing');
  assert.equal(h.concluded(), 0);
  h.ct.onRouted(ack('bulba'), ['god']);
  await new Promise((r) => setImmediate(r));
  assert.equal(h.concluded(), 1, 'no WRAP-UP-COMPLETE is needed from a Boss that resumes');
});

test('a Boss that cannot resume still runs the wrap-up; resumable workers are left out of it', (t) => {
  const h = controller(t);
  h.ct.start('restart', { resumable: ['grookey', 'bulba'] });
  const [req] = wrapUps(h.sent);
  assert.ok(req, 'the Boss gets the WRAP UP request');
  assert.doesNotMatch(req.body, /grookey|bulba/, 'the request does not list resumable workers to collect ACKs from');
  assert.doesNotMatch(req.body, /"to":"broadcast"/, 'a broadcast would wake the resumable workers for an ACK turn');
  assert.deepEqual(h.steered, ['god']);
  assert.equal(h.concluded(), 0, 'the Boss still concludes with WRAP-UP-COMPLETE');
  h.ct.onRouted({ from: 'god', subject: 'WRAP-UP-COMPLETE' }, ['harness']);
  assert.equal(h.concluded(), 1);
});

test('with no resume list, closing time is unchanged: every live worker is steered and the Boss gets the request', (t) => {
  const h = controller(t);
  h.ct.start('restart');
  assert.equal(wrapUps(h.sent).length, 1);
  assert.deepEqual(h.steered.sort(), ['bulba', 'god', 'grookey']);
  assert.equal(h.logs.some((e) => e.kind === 'closing-time-resumable'), false);
});
