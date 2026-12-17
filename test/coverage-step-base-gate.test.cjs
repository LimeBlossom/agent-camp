'use strict';

require('../test-support/fixture-identity.cjs');

/** Card camp-coverage-only-tests-gate: a coverage step's tests must pass on the base; a code step keeps the fails-on-base gate. */
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { redOnBaseReopen } = loadTs('src/main/taskPatch.ts');
const { stepsError, isCoverageCard, cardSteps } = loadTs('src/shared/cardSteps.ts');
const { isWorkKind } = loadTs('src/shared/workKind.ts');

const HEAD = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const GREEN = { red: false, files: ['test/a.test.cjs'], output: 'ok 1', testsOnly: true };
const RED = { red: true, files: ['test/a.test.cjs'], output: 'not ok 1', testsOnly: true };
const ready = { branch: 'b', worktree: '/tmp/wt', head: HEAD, then: 'implement', uncovered: [] };
const card = (over) => ({ id: 'c1', status: 'doing', testsReady: ready, ...over });
const COVERAGE_STEPS = [{ title: 'tests', kind: 'coverage' }];

test('coverage is a work kind and a tests step may carry it', () => {
  assert.equal(isWorkKind('coverage'), true);
  assert.equal(stepsError(COVERAGE_STEPS), undefined);
  assert.equal(isCoverageCard(card({ steps: COVERAGE_STEPS })), true);
  assert.deepEqual(cardSteps({ kind: 'coverage' }), COVERAGE_STEPS);
});

test('coverage step: tests passing on base are accepted', () => {
  assert.equal(redOnBaseReopen(card({ steps: COVERAGE_STEPS }), HEAD, GREEN), null);
  assert.equal(redOnBaseReopen(card({ kind: 'coverage' }), HEAD, GREEN), null);
});

test('coverage step: a test failing on base is refused', () => {
  const r = redOnBaseReopen(card({ steps: COVERAGE_STEPS }), HEAD, RED);
  assert.equal(r.body.testsReady, null);
  assert.match(r.reason, /coverage/);
  assert.match(r.reason, /PASS/);
});

test('a head that is no longer the card\'s, a done card and an unrunnable check change nothing', () => {
  assert.equal(redOnBaseReopen(card({ steps: COVERAGE_STEPS }), 'f'.repeat(40), RED), null);
  assert.equal(redOnBaseReopen(card({ steps: COVERAGE_STEPS, status: 'done' }), HEAD, RED), null);
  assert.equal(redOnBaseReopen(card({ steps: COVERAGE_STEPS }), HEAD, null), null);
});

test('a normal code card is unchanged: green refused, red accepted', () => {
  assert.notEqual(redOnBaseReopen(card({ kind: 'code' }), HEAD, { ...GREEN, testsOnly: false }), null);
  assert.equal(redOnBaseReopen(card({ kind: 'code' }), HEAD, RED), null);
});

test('the refusal subject and drop reason say the coverage tests fail on the base', () => {
  const r = redOnBaseReopen(card({ steps: COVERAGE_STEPS }), HEAD, RED);
  assert.match(r.subject, /coverage tests fail on the merge base/);
  assert.match(r.dropReason, /fail on the merge base/);
  const code = redOnBaseReopen(card({ kind: 'code' }), HEAD, { ...GREEN, testsOnly: false });
  assert.match(code.subject, /do not catch the bug/);
  assert.match(code.dropReason, /pass on the merge base/);
});

test('checkpoint: a coverage card gets no restart and no held mail', async () => {
  const { createTestsCheckpoint } = loadTs('src/main/testsCheckpoint.ts');
  const s = { fresh: 0, held: 0, handoffs: 0, told: [], settled: [] };
  const cp = createTestsCheckpoint({
    agent: () => ({ id: 'w', name: 'W', isGod: false, role: 'Senior Software Developer', current: { provider: 'claude', model: 'm' }, walk: [], live: true }),
    card: () => ({ id: 'c1', assignee: 'w', steps: COVERAGE_STEPS }),
    writeHandoff: async () => { s.handoffs++; },
    turnsHeld: () => false,
    settle: (id, note) => { s.settled.push(note); },
    holdMail: () => { s.held++; },
    releaseMail: () => {},
    tell: (id, c, body) => { s.told.push(body); },
    switcher: { freshRestart: async () => { s.fresh++; return { ok: true, state: 'switching' }; } },
    ledger: () => {}
  });
  const r = await cp.onSignal('w', 'c1', { branch: 'b', worktree: '/tmp/wt', head: HEAD, then: 'implement', uncovered: [] });
  assert.equal(r.fired, false);
  assert.deepEqual([s.fresh, s.held, s.handoffs], [0, 0, 0]);
  assert.equal(s.settled.length, 1);
  assert.match(s.told[0], /coverage step/);
});
