'use strict';

// precheckVerdict and its helpers: the done-time precheck's decision from a rebase result and a test run. No disk, git or processes.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { precheckVerdict, parseTestSummary, tailChars, precheckLane, DONE_PRECHECK_OUTPUT_MAX_CHARS, DONE_PRECHECK_FILES_MAX } = loadTs('src/main/donePrecheckVerdict.ts');
const { DonePrechecks, precheckKey } = loadTs('src/main/donePrecheck.ts');

const base = { lane: 'camp', branch: 'bulbasaur/x', target: 'lime/local', targetHead: 'abcdef0123456789', rebase: { ok: true }, changedTests: [], testRun: null };
const TAP_PASS = '# tests 23\n# suites 0\n# pass 23\n# fail 0\n# cancelled 0\n';

test('lanes: Camp runs tests, GT rebase only, others skip', () => {
  assert.equal(precheckLane('Camp'), 'camp');
  assert.equal(precheckLane('GT'), 'rebase-only');
  assert.equal(precheckLane('HoHo'), null);
  assert.equal(precheckLane(null), null);
});

test('a rebase conflict refuses with the files and the rebase instruction', () => {
  const v = precheckVerdict({ ...base, rebase: { ok: false, files: ['a.ts', 'b.ts'], detail: 'x' } });
  assert.match(v.refusal, /does not rebase cleanly onto lime\/local \(abcdef01\)/);
  assert.match(v.refusal, /- a\.ts\n- b\.ts/);
  assert.match(v.refusal, /Rebase bulbasaur\/x onto lime\/local/);
  assert.equal(v.evidence, null);
});

test('a long conflict list is capped and counted', () => {
  const files = Array.from({ length: DONE_PRECHECK_FILES_MAX + 5 }, (_, n) => 'f' + n + '.ts');
  const v = precheckVerdict({ ...base, rebase: { ok: false, files, detail: '' } });
  assert.match(v.refusal, /- and 5 more/);
  assert.ok(!v.refusal.includes('f' + (DONE_PRECHECK_FILES_MAX + 1) + '.ts'));
});

test('a conflict on the GT lane refuses too', () => {
  const v = precheckVerdict({ ...base, lane: 'rebase-only', rebase: { ok: false, files: ['Assets/a.cs'], detail: '' } });
  assert.match(v.refusal, /Assets\/a\.cs/);
});

test('the GT lane passes a clean rebase without running tests', () => {
  const v = precheckVerdict({ ...base, lane: 'rebase-only', changedTests: ['test/a.test.cjs'], testRun: { state: 'fail', output: 'boom' } });
  assert.equal(v.refusal, null);
  assert.match(v.evidence, /tests not run on this lane/);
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
