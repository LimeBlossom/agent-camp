'use strict';

// Card 2222: a coverage refusal names every numbered step with its title, so the Boss never guesses step N.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { planTaskMessage } = loadTs('src/main/taskPatch.ts');
const { coverageError } = loadTs('src/shared/closeFields.ts');

const NOW = '2026-12-07T13:00:00Z';
const SAME = { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'boss', reason: 'no change' };
const STEPS = [{ title: 'Write the tests', kind: 'code' }, { title: 'Wire the refusal', kind: 'code' }];
const READY = { branch: 'b', worktree: '/w', head: 'a'.repeat(40), then: 'handoff', uncovered: [{ step: 1, why: 'no test' }], declaredAt: NOW };
const card = { id: 'c1', title: 'T', assignee: 'w1', status: 'doing', project: 'PokeCamp', dependsOn: [], createdAt: NOW, steps: STEPS, testsReady: READY };
const close = (body) => planTaskMessage({ act: 'task-patch', sender: 'god', isBoss: true, tasks: [card], now: NOW, body: { id: 'c1', status: 'done', tokens: SAME, ...body } });

test('the first refusal for a 2-step card names both steps with titles', () => {
  const p = close({});
  assert.equal(p.ok, false);
  assert.match(p.reason, /step 1: Write the tests/);
  assert.match(p.reason, /step 2: Wire the refusal/);
});

test('missing step N names its title', () => {
  const p = close({ coverage: [{ step: 1, evidence: 'abc1234 and its test' }] });
  assert.equal(p.ok, false);
  assert.match(p.reason, /step 2: Wire the refusal/);
  assert.match(coverageError([{ step: 1, evidence: 'e' }], 2, ['A', 'B']), /missing step 2 \(B\)/);
  assert.equal(coverageError([{ step: 1, evidence: 'e' }], 2), 'coverage is missing step 2');
});

test('a patch-supplied steps override is what the refusal lists', () => {
  const p = close({ steps: [{ title: 'Only step', kind: 'code' }, { title: 'Second new', kind: 'code' }, { title: 'Third new', kind: 'code' }] });
  assert.equal(p.ok, false);
  assert.match(p.reason, /step 3: Third new/);
  assert.doesNotMatch(p.reason, /Wire the refusal/);
});

test('a steps override with fewer steps plus matching coverage closes ok', () => {
  const p = close({ steps: [{ title: 'Only step', kind: 'code' }], coverage: [{ step: 1, evidence: 'abc1234 and its test' }] });
  assert.equal(p.ok, true, p.reason);
});

// Card lov07v: the titles reach coverageError through the real entry points, not only a direct call.
const { autoCloseVerdict } = loadTs('src/main/taskPatch.ts');
const noReady = { ...card, testsReady: undefined };
const closeNoReady = (body) => planTaskMessage({ act: 'task-patch', sender: 'god', isBoss: true, tasks: [noReady], now: NOW, body: { id: 'c1', status: 'done', tokens: SAME, ...body } });

test('planTaskMessage: a coverage that omits step 2 is refused with the step title (stepsFor wiring)', () => {
  const p = closeNoReady({ coverage: [{ step: 1, evidence: 'abc1234 and its test' }] });
  assert.equal(p.ok, false);
  assert.match(p.reason, /coverage is missing step 2 \(Wire the refusal\)/);
});

test('planTaskMessage: with a patch-supplied steps list, the missing step is named from that list', () => {
  const steps = [{ title: 'New A', kind: 'code' }, { title: 'New B', kind: 'code' }, { title: 'New C', kind: 'code' }];
  const p = closeNoReady({ steps, coverage: [{ step: 1, evidence: 'e1' }, { step: 2, evidence: 'e2' }] });
  assert.equal(p.ok, false);
  assert.match(p.reason, /coverage is missing step 3 \(New C\)/);
  assert.doesNotMatch(p.reason, /Wire the refusal/);
});

test('autoCloseVerdict: stored coverage that omits step 2 holds the card for the worker, naming the step title', () => {
  const c = { ...noReady, status: 'doing', coverage: [{ step: 1, evidence: 'abc1234 and its test' }] };
  const v = autoCloseVerdict(c, [c], { archived: () => false, findingIds: [], exists: () => true, branchFiles: () => [] });
  assert.equal(v.close, false);
  assert.equal(v.who, 'worker');
  assert.match(v.reason, /coverage is missing step 2 \(Wire the refusal\)/);
});
