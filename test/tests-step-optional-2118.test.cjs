'use strict';
// Card task-20261206192322-2118: the tests step is an optional part of every card (default on for code only).
const HARM = require('../test-support/camp-harm.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { planTaskMessage, taskPatchHowTo, taskCardHowToBoss } = loadTs('src/main/taskPatch.ts');
const { cardSteps, currentStep, isTestsStep } = loadTs('src/shared/cardSteps.ts');
const { doneTestsReadyRefusal } = loadTs('src/main/doneTestsReady.ts');
const { artDifficultyError } = loadTs('src/shared/workKind.ts');

const NOW = '2026-12-06T20:00:00Z';
const hasTests = (c) => cardSteps(c).some(isTestsStep);
const create = (body) => planTaskMessage({ act: 'task-create', body: { title: 'T', project: 'PokeCamp', ...HARM, ...body }, sender: 'god', isBoss: true, tasks: [], now: NOW });
const patch = (card, body) => planTaskMessage({ act: 'task-patch', body: { id: 'a', ...body }, sender: 'god', isBoss: true, tasks: [{ id: 'a', title: 'T', status: 'todo', dependsOn: [], ...card }], now: NOW });

test('tests defaults by kind: on for code, off for every other kind', () => {
  assert.equal(hasTests({ kind: 'code' }), true);
  for (const kind of ['splat', 'visual-judgment', 'image-making', 'video', 'research', 'writing']) assert.equal(hasTests({ kind }), false, kind);
});

test('tests:true / tests:false flip the default either way; explicit steps with a tests step mean on', () => {
  assert.equal(hasTests({ kind: 'code', tests: false }), false);
  assert.deepEqual(cardSteps({ kind: 'code', tests: false }).map((s) => s.kind), ['code']);
  assert.equal(hasTests({ kind: 'research', tests: true }), true);
  assert.equal(hasTests({ kind: 'splat', steps: [{ title: 'tests', kind: 'code' }, { title: 'art', kind: 'splat' }] }), true);
  assert.equal(hasTests({ kind: 'code', tests: false, steps: [{ title: 'tests', kind: 'code' }, { title: 'x', kind: 'code' }] }), true);
});

test('create and patch carry tests; a non-boolean is refused', () => {
  assert.equal(create({ kind: 'code', tests: false }).card.tests, false);
  assert.equal(patch({ kind: 'splat', difficulty: 'hard' }, { tests: true }).patch.tests, true);
  assert.equal(create({ kind: 'code', tests: 'yes' }).ok, false);
});

test('a non-code card done with no testsReady parks for the Boss (no refusal)', () => {
  const tasks = [{ id: 'c1', title: 'T', status: 'doing', assignee: 'w', dependsOn: [], kind: 'research' }];
  const msg = { act: 'done', to: 'boss', subject: 'c1 done', body: 'task-id c1' };
  assert.equal(doneTestsReadyRefusal('w', msg, tasks, () => true, ['c1']), undefined);
  const code = [{ ...tasks[0], kind: 'code' }];
  assert.ok(doneTestsReadyRefusal('w', msg, code, () => true, ['c1']), 'code card still refused');
  const off = [{ ...tasks[0], kind: 'code', tests: false }];
  assert.equal(doneTestsReadyRefusal('w', msg, off, () => true, ['c1']), undefined);
});

test('tests:true on a splat card: step 1 is the tests step at the normal tier; the art step stays hard', () => {
  const c = { kind: 'splat', difficulty: 'hard', tests: true };
  const cur = currentStep(c);
  assert.equal(cur.tests, true);
  assert.equal(cur.difficulty, 'normal');
  const own = currentStep({ kind: 'splat', difficulty: 'hard', steps: [{ title: 'tests', kind: 'code', difficulty: 'easy' }, { title: 'x', kind: 'splat' }] });
  assert.equal(own.difficulty, 'easy', 'its own difficulty wins');
  const art = currentStep({ ...c, testsReady: { head: 'x' } });
  assert.equal(art.tests, false);
  assert.equal(art.difficulty, 'hard');
});

test('the art card refusal no longer names the tests step; a tests step may be below hard', () => {
  assert.equal(artDifficultyError({ kind: 'splat', steps: [{ title: 'tests', kind: 'code', difficulty: 'easy' }, { title: 'x', kind: 'splat' }] }), undefined);
  const lowArt = artDifficultyError({ kind: 'splat', steps: [{ title: 'tests', kind: 'code' }, { title: 'x', kind: 'splat', difficulty: 'easy' }] });
  assert.match(lowArt, /felt requires hard/);
  assert.doesNotMatch(lowArt, /tests step included/);
  assert.match(artDifficultyError({ kind: 'splat', difficulty: 'normal' }), /felt requires hard/);
});

test('a testsReady touching art files on an art card is refused naming the files', () => {
  const r = planTaskMessage({
    act: 'task-patch', body: { id: 'a', testsReady: { branch: 'w/a', worktree: '/wt', head: 'abc1234', uncovered: [] } },
    sender: 'g', isBoss: false, now: NOW, headOnBranch: () => 'abc1234abc1234abc1234abc1234abc1234abc12', branchFiles: () => ['test/x.test.cjs', 'Assets/Art/Icons/bag.png'],
    tasks: [{ id: 'a', title: 'T', status: 'doing', assignee: 'g', dependsOn: [], kind: 'splat', difficulty: 'hard', tests: true }]
  });
  assert.equal(r.ok, false);
  assert.match(r.reason, /bag\.png/);
});

test('the shared task instruction text does not mention the tests switch (Boss-only)', () => {
  for (const text of [taskPatchHowTo('/o'), taskCardHowToBoss('/o')]) assert.doesNotMatch(text, /tests \(true|tests \(|a tests step|without it a card runs tests/);
});
