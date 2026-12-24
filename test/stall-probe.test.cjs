'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { StallProbe, STALL_REPORT_MS } = loadTs('src/main/stallProbe.ts');
const { inputLagReport } = loadTs('src/renderer/src/perf/inputLagProbe.ts');

function clockProbe() {
  let now = 0;
  const reports = [];
  const probe = new StallProbe((r) => reports.push(r), () => now);
  return { probe, reports, advance: (ms) => { now += ms; } };
}

test('a slow wrapped run is reported with its label; a fast one is not', () => {
  const { probe, reports, advance } = clockProbe();
  probe.timed('ipc:hive:tasks', () => advance(5));
  probe.timed('timer:writeFleetSnapshot', () => advance(STALL_REPORT_MS + 20));
  assert.deepEqual(reports, [{ kind: 'main-stall', what: 'timer:writeFleetSnapshot', ms: STALL_REPORT_MS + 20, proc: 'main' }]);
});

test('a heartbeat gap nobody wrapped is reported; one a wrapped run explains is not', () => {
  const { probe, reports, advance } = clockProbe();
  probe.heartbeatGap(0, 400);
  assert.equal(reports.length, 1);
  assert.equal(reports[0].what, 'heartbeat');

  reports.length = 0;
  advance(1000);
  probe.timed('timer:limitBeat', () => advance(300));
  reports.length = 0;
  probe.heartbeatGap(1000, 320);
  assert.deepEqual(reports, []);
});

test('card 2040: a gap inside many short wrapped runs names the timer that ran', () => {
  const { probe, reports, advance } = clockProbe();
  advance(1000);
  for (let i = 0; i < 10; i++) { probe.timed('timer:pollTick', () => advance(30)); probe.timed('ipc:fleet:x', () => advance(5)); }
  probe.heartbeatGap(1000, 350);
  assert.equal(reports.length, 1);
  assert.equal(reports[0].what, 'heartbeat');
  assert.ok(reports[0].during.some((d) => /^timer:pollTick 10 runs 300ms$/.test(d)), JSON.stringify(reports[0]));
  assert.equal(reports[0].why, undefined);
});

test('input lag: a key that waited is reported, a prompt one is not', () => {
  assert.equal(inputLagReport({ name: 'keydown', startTime: 0, processingStart: 8, processingEnd: 9, duration: 16 }), null);
  assert.deepEqual(
    inputLagReport({ name: 'keydown', startTime: 0, processingStart: 640, processingEnd: 642, duration: 656 }),
    { what: 'keydown', waitMs: 640, handleMs: 2 }
  );
});

test('card 1917: an unexplained heartbeat row says why no cause is named, and repeats inside 10s are folded into one row', () => {
  const { probe, reports, advance } = clockProbe();
  probe.heartbeatGap(0, 400);
  assert.match(reports[0].why, /no timed run/);
  advance(1000);
  probe.heartbeatGap(1000, 300);
  probe.heartbeatGap(1400, 300);
  probe.heartbeatGap(1800, 300);
  assert.equal(reports.length, 1, 'rate-limited: one row per 10s for the same what');
  advance(11000);
  probe.heartbeatGap(12000, 350);
  assert.equal(reports.length, 2);
  assert.equal(reports[1].repeats, 3, 'the suppressed count rides on the next row');
});

// Seen at boot: a 145 ms host stall, then a 6 s freeze 2 s later. The freeze had no row in log.jsonl.
test('a much longer stall is not folded into a short one logged seconds before it', () => {
  const { probe, reports, advance } = clockProbe();
  probe.heartbeatGap(0, 145);
  advance(2000);
  probe.heartbeatGap(2000, 6000);
  assert.deepEqual(reports.map((r) => r.ms), [145, 6000]);
  probe.heartbeatGap(8000, 7000);
  assert.equal(reports.length, 2, 'a stall of much the same size is still folded');
});

test('a short anonymous timer is named by its call site, not a bare "timeout"', () => {
  const { probe, reports, advance } = clockProbe();
  const realTimeout = globalThis.setTimeout;
  const fired = [];
  globalThis.setTimeout = (fn) => { fired.push(fn); return 0; };
  try {
    probe.install({ handle() {}, on() {} });
    globalThis.setTimeout(() => advance(STALL_REPORT_MS + 5), 10);
  } finally {
    const wrappedTimeout = globalThis.setTimeout;
    globalThis.setTimeout = realTimeout;
    void wrappedTimeout;
  }
  fired.at(-1)();
  const timer = reports.find((r) => r.what.startsWith('timer:'));
  assert.ok(timer, 'the stall is reported');
  assert.notEqual(timer.what, 'timer:timeout');
  assert.match(timer.what, /stall-probe\.test\.cjs/);
});
