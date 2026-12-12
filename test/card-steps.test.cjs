'use strict';

// A card carries ordered steps, each with its own kind, and the current step is derived
// from the card, never hand-set. Live 2026-11-27 17:31-17:45Z: the wwr-px-* cards were
// kind splat, so their tests-first step (code) went to codex/gpt-6.2-astra and the 5h
// window went from 48% to 100% in 14 minutes on test code.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');

const steps = () => loadTs('src/shared/cardSteps.ts');
const { planTaskMessage, taskPatchHowTo } = loadTs('src/main/taskPatch.ts');

const NOW = '2026-11-28T04:00:00Z';
const HEAD = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const READY = { branch: 'charmander/red', worktree: '/tmp/wt', head: HEAD, then: 'implement', uncovered: [], declaredAt: NOW };
const THREE = [{ title: 'tests', kind: 'code' }, { title: 'art', kind: 'splat' }, { title: 'wire', kind: 'code' }];
const MIXED = [{ title: 'measure and capture', kind: 'visual-judgment' }, { title: 'implement', kind: 'code' }];
const card = (extra = {}) => ({ id: 'c1', title: 'T', status: 'doing', assignee: 'charmander', dependsOn: [], ...extra });
const worker = (body, tasks = [card()]) => planTaskMessage({ act: 'task-patch', sender: 'charmander', isBoss: false, tasks, now: NOW, body, headOnBranch: () => HEAD });
const boss = (act, body, tasks = [card()]) => planTaskMessage({ act, sender: 'god', isBoss: true, tasks, now: NOW, body, headOnBranch: () => HEAD });

test('a card with tests: true gets tests (code) first, then its own kind', () => {
  const { cardSteps } = steps();
  const art = cardSteps({ id: 'px', kind: 'splat', tests: true });
  assert.equal(art.length, 2);
  assert.deepEqual(art[0], { title: 'tests', kind: 'code' });
  assert.equal(art[1].kind, 'splat');
  assert.ok(art[1].title.trim(), 'the second step has a title');
  assert.deepEqual(cardSteps({ kind: 'code' }).map((s) => s.kind), ['code', 'code']);
  assert.deepEqual(cardSteps({ kind: 'code', tests: false }).map((s) => s.kind), ['code']);
  assert.deepEqual(cardSteps({ kind: 'visual-judgment', tests: true }).map((s) => s.kind), ['code', 'visual-judgment']);
  const none = cardSteps({});
  assert.equal(none.length, 2);
  assert.equal(none[0].kind, 'code');
  assert.equal(none[1].kind, undefined);
});

test('every non-code kind has no default tests step unless tests: true', () => {
  // Concept-art cards go to Codex-engine assignees (campTools refuses image-making on a
  // Claude one), so a default code step would walk them off Codex for the whole card.
  const { cardSteps } = steps();
  assert.deepEqual(cardSteps({ kind: 'image-making' }).map((s) => s.kind), ['image-making']);
  assert.deepEqual(cardSteps({ kind: 'research' }).map((s) => s.kind), ['research']);
  for (const kind of ['splat', 'image-making', 'research', 'visual-judgment', 'video', 'writing']) {
    assert.deepEqual(cardSteps({ kind }).map((s) => s.kind), [kind], kind);
    assert.deepEqual(cardSteps({ kind, tests: true }).map((s) => s.kind), ['code', kind], kind + ' with tests: true');
  }
});

test('explicit steps replace the default, in order', () => {
  const { cardSteps } = steps();
  assert.deepEqual(cardSteps({ kind: 'visual-judgment', steps: MIXED }), MIXED);
  assert.deepEqual(cardSteps({ kind: 'splat', steps: THREE }), THREE);
});

test('the current step is the tests step until testsReady, then the next one', () => {
  const { currentStep } = steps();
  const art = { id: 'px', kind: 'splat', tests: true };
  const before = currentStep(art);
  assert.equal(before.number, 1);
  assert.equal(before.total, 2);
  assert.equal(before.title, 'tests');
  assert.equal(before.kind, 'code');
  assert.equal(before.tests, true);
  const after = currentStep({ ...art, testsReady: READY });
  assert.equal(after.number, 2);
  assert.equal(after.kind, 'splat');
  assert.equal(after.tests, false);
});

test('later steps advance only through stepsDone; the last one stays current once reached', () => {
  const { currentStep } = steps();
  const three = { kind: 'splat', steps: THREE, testsReady: READY };
  assert.equal(currentStep(three).number, 2);
  assert.equal(currentStep(three).kind, 'splat');
  const wired = currentStep({ ...three, stepsDone: [{ step: 2 }] });
  assert.equal(wired.number, 3);
  assert.equal(wired.kind, 'code');
  assert.equal(currentStep({ ...three, testsReady: undefined, stepsDone: [{ step: 2 }] }).number, 1, 'the tests step waits for testsReady');
});

test('a tests step anywhere in the list is the one testsReady finishes', () => {
  const { currentStep } = steps();
  const later = { steps: [{ title: 'measure', kind: 'visual-judgment' }, { title: 'Tests', kind: 'code' }, { title: 'implement', kind: 'code' }] };
  assert.equal(currentStep(later).number, 1);
  assert.equal(currentStep({ ...later, stepsDone: [{ step: 1 }] }).number, 2);
  assert.equal(currentStep({ ...later, stepsDone: [{ step: 1 }] }).tests, true);
  assert.equal(currentStep({ ...later, stepsDone: [{ step: 1 }], testsReady: READY }).number, 3);
  const mixed = { steps: MIXED };
  assert.equal(currentStep(mixed).kind, 'visual-judgment');
  assert.equal(currentStep({ ...mixed, stepsDone: [{ step: 1 }] }).kind, 'code');
});

test('the step view marks done, current and later steps', () => {
  const { stepsView } = steps();
  const v = stepsView({ kind: 'splat', steps: THREE, testsReady: READY });
  assert.deepEqual(v.map((s) => s.state), ['done', 'current', 'todo']);
  assert.deepEqual(v.map((s) => s.number), [1, 2, 3]);
  assert.deepEqual(v.map((s) => s.kind), ['code', 'splat', 'code']);
});

test('a step label names its place, title and kind', () => {
  const { currentStep, stepLabel } = steps();
  assert.equal(stepLabel(currentStep({ kind: 'splat', tests: true })), 'step 1/2 tests (code)');
  assert.equal(stepLabel(currentStep({ kind: 'splat' })), 'step 1/1 splat (splat)');
  assert.equal(stepLabel(currentStep({ steps: MIXED })), 'step 1/2 measure and capture (visual-judgment)');
});

test('the Boss sets steps on create and patch, and null clears them', () => {
  const made = boss('task-create', { id: 'n', title: 'N', kind: 'splat', steps: THREE }, []);
  assert.equal(made.ok, true, made.reason);
  assert.deepEqual(made.card.steps, THREE);
  const patched = boss('task-patch', { id: 'c1', steps: MIXED });
  assert.equal(patched.ok, true, patched.reason);
  assert.deepEqual(patched.patch.steps, MIXED);
  const cleared = boss('task-patch', { id: 'c1', steps: null });
  assert.equal(cleared.ok, true, cleared.reason);
  assert.ok('steps' in cleared.patch);
  assert.equal(cleared.patch.steps, undefined);
});

test('a malformed step list is refused with the shape spelled out', () => {
  const bad = [
    [],
    'tests then art',
    [{ title: '', kind: 'code' }],
    [{ title: 'art' }],
    [{ title: 'art', kind: 'visual' }],
    [{ title: 'art', kind: 'splat', extra: 1 }],
    [{ title: 'tests', kind: 'code' }, { title: 'tests', kind: 'code' }],
    [{ title: 'tests', kind: 'splat' }]
  ];
  for (const steps of bad) {
    const r = boss('task-patch', { id: 'c1', steps });
    assert.equal(r.ok, false, `accepted ${JSON.stringify(steps)}`);
    assert.match(r.reason, /^steps\b/, `the validator, not the field list, refuses ${JSON.stringify(steps)}: ${r.reason}`);
  }
});

test('a worker cannot set steps', () => {
  const r = worker({ id: 'c1', steps: MIXED });
  assert.equal(r.ok, false);
  assert.match(r.reason, /not allowed: steps/);
});

test('a worker finishes the current later step with stepDone, and the card records it', () => {
  const r = worker({ id: 'c1', stepDone: { step: 2, summary: 'felt strips exported' } }, [card({ kind: 'splat', steps: THREE, testsReady: READY })]);
  assert.equal(r.ok, true, r.reason);
  assert.deepEqual(r.patch.stepsDone, [{ step: 2, title: 'art', kind: 'splat', summary: 'felt strips exported', by: 'charmander', at: NOW }]);
  const mixed = worker({ id: 'c1', stepDone: { step: 1, summary: 'measured; Lime ruled B' } }, [card({ steps: MIXED })]);
  assert.equal(mixed.ok, true, mixed.reason);
  assert.equal(mixed.patch.stepsDone[0].kind, 'visual-judgment');
});

test('stepDone is refused off the current step, on a tests step, on the last step, or malformed', () => {
  const three = card({ kind: 'splat', steps: THREE, testsReady: READY });
  const skip = worker({ id: 'c1', stepDone: { step: 3, summary: 'x' } }, [three]);
  assert.equal(skip.ok, false);
  assert.match(skip.reason, /step 2/);
  const tests = worker({ id: 'c1', stepDone: { step: 1, summary: 'x' } }, [card({ kind: 'splat', tests: true })]);
  assert.equal(tests.ok, false);
  assert.match(tests.reason, /testsReady/);
  const last = worker({ id: 'c1', stepDone: { step: 2, summary: 'x' } }, [card({ kind: 'splat', tests: true, testsReady: READY })]);
  assert.equal(last.ok, false);
  assert.match(last.reason, /last step/);
  assert.match(last.reason, /done message/);
  for (const stepDone of [2, { step: 2 }, { step: 'two', summary: 'x' }, { step: 2, summary: 'x', extra: 1 }]) {
    const r = worker({ id: 'c1', stepDone }, [three]);
    assert.equal(r.ok, false, `accepted ${JSON.stringify(stepDone)}`);
    assert.match(r.reason, /stepDone/);
  }
});

test('the worker how-to teaches stepDone', () => {
  assert.match(taskPatchHowTo(), /stepDone \{step, summary\}/);
});

test('create_card and patch_card carry steps, and refuse a malformed list', () => {
  const { createCard, patchCard, CAMP_MCP_TOOLS } = loadTs('src/main/campTools.ts');
  const writeFileFn = () => {};
  const made = createCard({ title: 'T', assignee: 'charmander-mv1d931e', project: 'PokeCamp', kind: 'splat', steps: THREE, outboxDir: '/o', writeFileFn });
  assert.equal(made.ok, true, made.error);
  assert.deepEqual(made.createPayload.body.steps, THREE);
  const patched = patchCard({ id: 'c1', steps: MIXED, outboxDir: '/o', writeFileFn });
  assert.equal(patched.ok, true, patched.error);
  assert.deepEqual(patched.patchPayload.body.steps, MIXED);
  const cleared = patchCard({ id: 'c1', steps: null, outboxDir: '/o', writeFileFn });
  assert.equal(cleared.ok, true, cleared.error);
  assert.equal(cleared.patchPayload.body.steps, null);
  const bad = patchCard({ id: 'c1', steps: [{ title: 'x', kind: 'visual' }], outboxDir: '/o', writeFileFn });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /steps/);
  for (const name of ['create_card', 'patch_card']) {
    const tool = CAMP_MCP_TOOLS.find((t) => t.name === name);
    assert.ok(tool.inputSchema.properties.steps, `${name} lists steps`);
  }
});

test("an agent's my-tasks.md shows each open card's current step", () => {
  const { renderTaskView } = loadTs('src/main/taskViews.ts');
  const out = renderTaskView({
    tasks: [
      { id: 'px', title: 'P', status: 'doing', assignee: 'a', kind: 'splat', tests: true, priority: 'high' },
      { id: 'qx', title: 'Q', status: 'todo', assignee: 'a', kind: 'splat', tests: true, priority: 'high', testsReady: READY }
    ],
    agentId: 'a', isBoss: false, tasksPath: '/t'
  });
  assert.match(out, /`px`[^\n]*step 1\/2 tests \(code\)/);
  assert.match(out, /`qx`[^\n]*step 2\/2 [^\n]*\(splat\)/);
});

test('the card detail lists the steps and marks the current one', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src/renderer/src/components/TasksKanban.tsx'), 'utf8');
  assert.match(src, /stepsView\(/, 'TaskDetail renders through stepsView');
  for (const field of ['steps', 'stepsDone', 'testsReady']) {
    assert.match(src, new RegExp(`\\b${field}\\??:`), `parseTasks keeps ${field}`);
  }
});

test("the Boss's kind guide gives a mixed card steps instead of splitting it", () => {
  const { WORK_KIND_GUIDE } = loadTs('src/shared/workKind.ts');
  assert.ok(!/split mixed cards/.test(WORK_KIND_GUIDE), 'the guide no longer says to split mixed cards');
  assert.match(WORK_KIND_GUIDE, /steps/);
});
