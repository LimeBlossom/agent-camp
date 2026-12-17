'use strict';

// precheckVerdict and its helpers: the done-time precheck's decision from a rebase result and a test run. No disk, git or processes.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { precheckVerdict, parseTestSummary, tailChars, precheckLane, DONE_PRECHECK_OUTPUT_MAX_CHARS } = loadTs('src/main/donePrecheckVerdict.ts');
const { DonePrechecks, precheckKey } = loadTs('src/main/donePrecheck.ts');

const base = { lane: 'camp', branch: 'bulbasaur/x', target: 'lime/local', targetHead: 'abcdef0123456789', rebase: { ok: true }, changedTests: [], testRun: null };
const TAP_PASS = '# tests 23\n# suites 0\n# pass 23\n# fail 0\n# cancelled 0\n';

test('lanes: Camp runs tests; GT and others skip (the rebase-only lane only ever refused conflicts, which the gate owns)', () => {
  assert.equal(precheckLane('Camp'), 'camp');
  assert.equal(precheckLane('GT'), null);
  assert.equal(precheckLane('HoHo'), null);
  assert.equal(precheckLane(null), null);
});

test('a rebase conflict lets the done through: the merge gate resolves or declines conflicts', () => {
  const v = precheckVerdict({ ...base, rebase: { ok: false, files: ['a.ts', 'b.ts'], detail: 'x' } });
  assert.equal(v.refusal, null);
  assert.match(v.evidence, /precheck skipped: conflicts with lime\/local \(abcdef01\)/);
  assert.match(v.evidence, /merge gate resolves or declines/);
});

test('no changed test files skips the run', () => {
  const v = precheckVerdict(base);
  assert.equal(v.refusal, null);
  assert.match(v.evidence, /no changed test files/);
});

test('a red run refuses with the verbatim output, bounded to the cap', () => {
  const out = 'HEAD-' + 'x'.repeat(DONE_PRECHECK_OUTPUT_MAX_CHARS * 2) + '-not ok 1 - the failing test';
  const v = precheckVerdict({ ...base, changedTests: ['test/stall-ladder.test.cjs'], testRun: { state: 'fail', output: out } });
  assert.match(v.refusal, /fails its own changed tests \(test\/stall-ladder\.test\.cjs\)/);
  assert.match(v.refusal, /not ok 1 - the failing test/);
  assert.ok(!v.refusal.includes('HEAD-'));
  assert.ok(v.refusal.length < DONE_PRECHECK_OUTPUT_MAX_CHARS + 600);
});

test('a green run is evidence with the pass line and the target head', () => {
  const v = precheckVerdict({ ...base, changedTests: ['test/a.test.cjs'], testRun: { state: 'pass', output: TAP_PASS } });
  assert.equal(v.refusal, null);
  assert.match(v.evidence, /# tests 23 # pass 23 # fail 0/);
  assert.match(v.evidence, /abcdef01/);
});

test('a run that timed out or could not start does not refuse', () => {
  const v = precheckVerdict({ ...base, changedTests: ['test/a.test.cjs'], testRun: { state: 'unrunnable', why: 'timed out after 240s' } });
  assert.equal(v.refusal, null);
  assert.match(v.evidence, /not run: timed out/);
});

test('a rebase that could not be tried lets the done through', () => {
  const v = precheckVerdict({ ...base, rebase: null });
  assert.equal(v.refusal, null);
  assert.match(v.evidence, /skipped/);
});

test('parseTestSummary reads TAP and spec output, last occurrence wins, and is null without a summary', () => {
  assert.equal(parseTestSummary(TAP_PASS), '# tests 23 # pass 23 # fail 0');
  assert.equal(parseTestSummary('ℹ tests 4\nℹ pass 3\nℹ fail 1\n'), '# tests 4 # pass 3 # fail 1');
  assert.equal(parseTestSummary('# tests 1\n# pass 1\n# fail 0\n# tests 5\n# pass 5\n# fail 0\n'), '# tests 5 # pass 5 # fail 0');
  assert.equal(parseTestSummary('no summary here'), null);
});

test('tailChars keeps the end', () => {
  assert.equal(tailChars('abcdef', 3), '...def');
  assert.equal(tailChars('  abc  ', 10), 'abc');
});

test('DonePrechecks runs once per (branch head, target head) and answers pending until it settles', async () => {
  let runs = 0;
  let release;
  const gate = new Promise((r) => { release = r; });
  const checks = new DonePrechecks(async () => { runs++; await gate; return { refusal: 'no', evidence: null }; }, 1);
  const job = { repo: '/r', branch: 'b', head: 'h1', target: 't', targetHead: 't1', lane: 'camp' };
  assert.deepEqual(checks.take(job), { pending: true });
  assert.deepEqual(checks.take(job), { pending: true });
  assert.ok(checks.isPending(precheckKey(job)));
  release();
  await Promise.all(checks.inFlight());
  assert.deepEqual(checks.take(job), { pending: false, verdict: { refusal: 'no', evidence: null } });
  assert.equal(runs, 1);
  assert.equal(checks.firstReport(precheckKey(job)), true);
  assert.equal(checks.firstReport(precheckKey(job)), false);
  assert.deepEqual(checks.take({ ...job, targetHead: 't2' }), { pending: true });
  await Promise.all(checks.inFlight());
  assert.equal(runs, 2);
});

test('a runner that throws lets the done through', async () => {
  const checks = new DonePrechecks(async () => { throw new Error('disk gone'); }, 1);
  const job = { repo: '/r', branch: 'b', head: 'h', target: 't', targetHead: 't1', lane: 'camp' };
  checks.take(job);
  await Promise.all(checks.inFlight());
  const t = checks.take(job);
  assert.equal(t.verdict.refusal, null);
  assert.match(t.verdict.evidence, /disk gone/);
});
test('target moves T1 -> T2, same for a t1 refusal: a cached refusal at T1 is not reused, T2 runs fresh and its pass applies', async () => {
  const verdicts = { t1: { refusal: 'red at t1', evidence: null }, t2: { refusal: null, evidence: 'green at t2' } };
  const ran = [];
  const checks = new DonePrechecks(async (job) => { ran.push(job.targetHead); return verdicts[job.targetHead]; }, 1);
  const job = { repo: '/r', branch: 'b', head: 'h', target: 't', targetHead: 't1', lane: 'camp' };
  checks.take(job);
  await Promise.all(checks.inFlight());
  assert.equal(checks.take(job).verdict.refusal, 'red at t1');
  const moved = { ...job, targetHead: 't2' };
  assert.deepEqual(checks.take(moved), { pending: true }, 'T2 is a cache miss, never the T1 verdict');
  await Promise.all(checks.inFlight());
  assert.deepEqual(checks.take(moved), { pending: false, verdict: verdicts.t2 });
  assert.deepEqual(ran, ['t1', 't2']);
});

test('done-precheck-verdict unit: take(h,t1) settled pass, then take(h,t2) -> pending + new run (a cached T1 pass never lets a T2 done through)', async () => {
  const checks = new DonePrechecks(async (job) => (job.targetHead === 't1' ? { refusal: null, evidence: 'ok' } : { refusal: 'red at t2', evidence: null }), 1);
  const job = { repo: '/r', branch: 'b', head: 'h', target: 't', targetHead: 't1', lane: 'camp' };
  checks.take(job);
  await Promise.all(checks.inFlight());
  assert.equal(checks.take(job).verdict.refusal, null);
  assert.deepEqual(checks.take({ ...job, targetHead: 't2' }), { pending: true });
  await Promise.all(checks.inFlight());
  assert.equal(checks.take({ ...job, targetHead: 't2' }).verdict.refusal, 'red at t2');
});
