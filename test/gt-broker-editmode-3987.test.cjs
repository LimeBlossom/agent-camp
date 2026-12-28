'use strict';

// Card 3987: the WWR gate's EditMode lane goes through the Unity broker's system queue (unity-preflight), so it holds
// the broker's run cap and project lock. A red run still hands back its results; a cancelled gate withdraws its request.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { brokerEditModeRunner, fileBrokerQueue } = loadTs('src/main/gtMergeSuite.ts');

const POLL_MS = 5;

/** An in-memory broker queue on a fake clock: each sleep advances time by its own length and then calls onTick, where
 *  a test plays the broker (claim, report) or the caller (abort). Nothing touches the disk or waits on real time. */
function floor(options = {}, onTick = () => {}) {
  const requests = new Map();
  const results = new Map();
  let now = 0;
  const broker = {
    requests,
    claim: () => { const [id, body] = [...requests][0]; requests.delete(id); return { id, body }; },
    report: (id, result) => results.set(id, result)
  };
  const queue = {
    submit: async (id, body) => { requests.set(id, body); },
    waiting: (id) => requests.has(id),
    withdraw: async (id) => requests.delete(id),
    reported: (id) => results.has(id),
    collect: async (id) => results.get(id)
  };
  const clock = { now: () => now, sleep: async (ms) => { now += ms; onTick(now, broker); } };
  const run = brokerEditModeRunner(() => queue, { pollMs: POLL_MS, clock, ...options });
  return { broker, run: (signal, onPhase) => run('/wwr/tree', '/out.xml', signal, onPhase) };
}

const outcome = (promise) => promise.then(() => 'resolved', (e) => e.message);

test('a red EditMode run hands back its log, and never asks for -nographics', async () => {
  let request = null;
  const f = floor({}, (now, broker) => {
    if (broker.requests.size) {
      const { id, body } = broker.claim();
      request = body;
      broker.report(id, { reason: 'exit 2', log: 'Test run failed', xml: true });
    }
  });
  const result = await f.run();
  assert.equal(result.log, 'Test run failed');
  assert.equal(request.project, '/wwr/tree');
  assert.deepEqual(request.args.slice(0, 3), ['-runTests', '-testPlatform', 'EditMode']);
  assert.ok(!request.args.includes('-nographics'));
});

test('a broker refusal with no log and no results rejects with its reason', async () => {
  const f = floor({}, (now, broker) => {
    if (broker.requests.size) broker.report(broker.claim().id, { reason: 'unity-hold: gaming', log: '', xml: false });
  });
  assert.match(await outcome(f.run()), /unity-hold: gaming/);
});

test('a killed run with a partial log and no results rejects with the broker cause', async () => {
  for (const reason of ['stalled (no log output for 10 min while loading the project)', 'timed out after 600s', 'hung on a repeated log line: unity.log repeated "x" and nothing new for 10 minutes', 'cancelled by its requester']) {
    const f = floor({}, (now, broker) => {
      if (broker.requests.size) broker.report(broker.claim().id, { reason, log: 'Unloading 22 Unused Serialized files', xml: false });
    });
    assert.match(await outcome(f.run()), new RegExp('failed: ' + reason.slice(0, 7)));
  }
});

test('a partial log with no results and an ordinary exit reason still resolves with the log', async () => {
  const f = floor({}, (now, broker) => {
    if (broker.requests.size) broker.report(broker.claim().id, { reason: 'exit 2', log: 'partial', xml: false });
  });
  assert.equal((await f.run()).log, 'partial');
});

test('a cancelled gate withdraws its unclaimed request', async () => {
  const abort = new AbortController();
  const f = floor({}, (now) => { if (now >= POLL_MS * 4) abort.abort(); });
  assert.match(await outcome(f.run(abort.signal)), /cancelled/);
  assert.equal(f.broker.requests.size, 0, 'the broker never sees it');
});

test('a request the broker never claims is withdrawn after the claim wait', async () => {
  const f = floor({ claimWaitMs: POLL_MS * 4 });
  assert.match(await outcome(f.run()), /did not start it within/);
  assert.equal(f.broker.requests.size, 0, 'the request is withdrawn');
});

test('a claimed run that never reports ends after the result wait and is cancelled in the broker', async () => {
  const cancelled = [];
  const f = floor({ resultWaitMs: POLL_MS * 4, cancelSettleMs: POLL_MS * 4, cancel: (id) => { cancelled.push(id); return true; } },
    (now, broker) => { if (broker.requests.size) broker.claim(); });
  assert.match(await outcome(f.run()), /reported no result within/);
  assert.ok(cancelled.length > 0);
});

test('a gate cancelled after the claim stops the run and settles only once the broker reports', async () => {
  const abort = new AbortController();
  const cancelled = [];
  let claimed = null;
  let reportedAt = null;
  const f = floor({ cancel: (id) => {
    cancelled.push(id);
    if (cancelled.length === 3) { f.broker.report(id, { reason: 'cancelled by its requester', log: '', xml: false }); reportedAt = cancelled.length; }
    return true;
  } }, (now, broker) => {
    if (broker.requests.size) claimed = broker.claim().id;
    if (now >= POLL_MS * 8) abort.abort();
  });
  assert.match(await outcome(f.run(abort.signal)), /cancelled/);
  assert.equal(reportedAt, 3, 'the lane kept waiting through two cancels until Unity was gone');
  assert.ok(cancelled.every((id) => id === claimed), JSON.stringify(cancelled));
});

test('the file queue renames a whole request into place and reads the run back', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'md-gt-broker-'));
  t.after(() => rmTree(root));
  const q = fileBrokerQueue(root);
  await q.submit('r1', { project: '/p' });
  assert.deepEqual(fs.readdirSync(path.join(root, 'unity-preflight', 'requests')), ['r1.json']);
  assert.equal(q.waiting('r1'), true);
  assert.equal(await q.withdraw('r1'), true);
  assert.equal(await q.withdraw('r1'), false, 'a claimed (gone) request cannot be withdrawn');
  const dir = path.join(root, 'unity-preflight', 'results', 'r1');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'unity.log'), 'log text');
  fs.writeFileSync(path.join(dir, 'editmode-results.xml'), '<test-run/>');
  assert.equal(q.reported('r1'), false);
  fs.writeFileSync(path.join(dir, 'result.json'), JSON.stringify({ ok: false, reason: 'exit 2' }));
  assert.equal(q.reported('r1'), true);
  const out = path.join(root, 'out.xml');
  assert.deepEqual(await q.collect('r1', out), { reason: 'exit 2', log: 'log text', xml: true });
  assert.equal(fs.readFileSync(out, 'utf8'), '<test-run/>');
});

// Card 575: the wait for a Unity slot and the run itself are timed apart.
const phaseLog = () => { const events = []; return { events, onPhase: ({ phase, state }) => events.push(phase + ' ' + state) }; };

test('the lane reports its slot wait and its run as separate phases', async () => {
  const seen = phaseLog();
  let id = null;
  const f = floor({}, (now, broker) => {
    if (now === 3 * POLL_MS) id = broker.claim().id;
    if (now === 5 * POLL_MS) broker.report(id, { reason: 'exit 0', log: 'ok', xml: true });
  });
  await f.run(undefined, seen.onPhase);
  assert.deepEqual(seen.events, ['unity-wait start', 'unity-wait end', 'unity-run start', 'unity-run end']);
});

test('a run the broker never starts closes its wait phase', async () => {
  const seen = phaseLog();
  const f = floor({ claimWaitMs: 2 * POLL_MS });
  await outcome(f.run(undefined, seen.onPhase));
  assert.deepEqual(seen.events, ['unity-wait start', 'unity-wait end']);
});
