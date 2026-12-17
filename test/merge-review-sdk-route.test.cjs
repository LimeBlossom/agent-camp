'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');
const { SdkRoute, SDK_ROUTE_REPROBE_MS } = loadTs('src/main/mergeReviewRoute.ts');
const { MergeReviewer } = loadTs('src/main/mergeReview.ts');

function mk() {
  let st = {}, t = Date.parse('2026-12-15T10:00:00Z'); const logs = [];
  const route = new SdkRoute({ load: () => st, save: (s) => { st = s; }, now: () => t, log: (e) => logs.push(e) });
  return { route, logs, tick: (ms) => { t += ms; }, st: () => st };
}
const LOW = { ok: false, stdout: 'Claude Code returned an error result: Credit balance is too low' };

test('a credit-low failure flips the route off, with one log row', () => {
  const { route, logs, st } = mk();
  assert.equal(route.refusal(), null);
  route.record(LOW); route.record(LOW);
  assert.ok(route.refusal());
  assert.ok(st().unavailableSince);
  assert.equal(logs.length, 1);
  assert.equal(logs[0].state, 'unavailable');
});

test('a refused-credit reply also flips it; an ordinary failure does not', () => {
  const a = mk(); a.route.record({ ok: true, stdout: '', creditRefused: true }); assert.ok(a.route.refusal());
  const b = mk(); b.route.record({ ok: false, stdout: 'timeout' }); assert.equal(b.route.refusal(), null);
});

test('later reviews skip agent-sdk: the reviewer goes straight to the engine', async () => {
  const { route } = mk(); route.record(LOW);
  let sdk = 0, eng = 0;
  const OUT = 'REVIEW_BEGIN\nNo defects.\n```json\n{"findings":[]}\n```\nREVIEW_END';
  let stored = {};
  const r = new MergeReviewer({
    repos: () => ['/repo/camp'], enabled: () => true, now: () => 1,
    git: (cwd, args) => { if (args[0] === 'merge-base') throw Object.assign(new Error('x'), { status: 1 }); return args[0] === 'diff' ? 'diff' : ''; },
    runReview: async () => { sdk++; return { ok: false, stdout: 'Credit balance is too low' }; },
    creditRefusal: () => route.refusal(),
    fallback: { engine: () => 'claude-cli', run: async () => { eng++; return { ok: true, stdout: OUT }; } },
    notifyBoss: () => {}, postResult: () => {}, verdicts: () => ({}), publishFindings: () => {}, log: () => {},
    loadState: () => stored, saveState: (s) => { stored = s; },
  });
  await r.reviewBranch({ repo: '/repo/camp', branch: 'w/b', head: 'aaa111', base: 'lime/local' });
  assert.equal(sdk, 0);
  assert.equal(eng, 1);
});

test('after the re-probe interval agent-sdk is tried again; a success restores it', () => {
  const { route, logs, tick, st } = mk(); route.record(LOW);
  tick(SDK_ROUTE_REPROBE_MS - 1000); assert.ok(route.refusal());
  tick(2000); assert.equal(route.refusal(), null);
  route.record({ ok: true, stdout: 'REVIEW' });
  assert.equal(route.refusal(), null);
  assert.deepEqual(st(), {});
  assert.deepEqual(logs.map((l) => l.state), ['unavailable', 'available']);
});

test('a failed re-probe keeps it off and restarts the interval without a log row', () => {
  const { route, logs, tick } = mk(); route.record(LOW);
  tick(SDK_ROUTE_REPROBE_MS + 1); route.record(LOW);
  assert.ok(route.refusal());
  assert.equal(logs.length, 1);
});
