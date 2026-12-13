const test = require('node:test');
const assert = require('node:assert/strict');
require('../test-support/fixture-identity.cjs');
const loadTs = require('../test-support/load-ts.cjs');
const { redOnBaseReopen, passedTests } = loadTs('src/main/taskPatch.ts');
const { isPinTitle, isPinLeftover, laneError, PIN_LANE } = loadTs('src/shared/smallLane.ts');
const { wantsTests } = loadTs('src/shared/cardSteps.ts');

const ready = { head: 'h1' };
const run = (o) => ({ red: false, testsOnly: true, files: ['test/a.test.cjs'], output: '# tests 2\n# pass 2\n# fail 0\n', ...o });
const pin = { id: 'lo-1', lane: PIN_LANE, testsReady: ready };
const code = { id: 'c-1', testsReady: ready };

test('a pin card accepts tests green on base', () => assert.equal(redOnBaseReopen(pin, 'h1', run()), null));
test('a normal code card still refuses green on base', () => assert.ok(redOnBaseReopen(code, 'h1', run())));
test('a normal code card accepts red on base', () => assert.equal(redOnBaseReopen(code, 'h1', run({ red: true })), null));
test('a pin card refuses tests red on base', () => assert.ok(redOnBaseReopen(pin, 'h1', run({ red: true }))));
test('a pin card refuses a green run that executed no test', () => {
  assert.ok(redOnBaseReopen(pin, 'h1', run({ output: '# tests 0\n# pass 0\n' })));
  assert.equal(passedTests('ℹ pass 3\n'), 3);
});
test('pin titles and lane value', () => {
  assert.ok(isPinTitle('Test: cover X'));
  assert.ok(!isPinTitle('Fix the bug'));
  assert.equal(laneError('pin'), undefined);
  assert.ok(laneError('x'));
  assert.equal(wantsTests(pin), true);
});

test('a leftover that asks for coverage of shipped behaviour files in the pin lane', () => {
  assert.ok(isPinLeftover('Add a pin test for the retry path', 'x'));
  assert.ok(isPinLeftover('Extract the helper with no behaviour change', 'x'));
  assert.ok(isPinLeftover('Rename loadTs (no behaviour change)', 'x'));
  assert.ok(isPinLeftover('Write tests for the existing reopen wording', 'x'));
  assert.ok(isPinLeftover('Cover the reopen wording with tests', 'x'));
  assert.ok(isPinLeftover('Add test-only coverage of the retry path', 'x'));
  assert.ok(isPinLeftover('Test: cover X', ''));
});
test('a leftover reporting a defect stays a code card', () => {
  assert.ok(!isPinLeftover('Reopen drops notes', 'Input: a card with notes. Result: the notes are lost today.'));
  assert.ok(!isPinLeftover('Gate refuses test-only diff', 'Input: test-only diff touching src. Result: gate refuses wrongly.'));
  assert.ok(!isPinLeftover('Gate rejects pin', 'Input: a pin the card. Result: lane is lost.'));
  assert.ok(!isPinLeftover('Diff refused', 'A test-only diff touching src is refused. Result: the gate refuses it wrongly.'));
  assert.ok(!isPinLeftover('Wrong tests shown', 'Input: open card. Result: current behaviour shows wrong tests.'));
  assert.ok(!isPinLeftover('Refactor flips output', 'Input: rename. Result: does not keep the behaviour unchanged.'));
  assert.ok(!isPinLeftover('Refactor flips output', 'Input: a refactor with no behaviour change. Result: output flips.'));
  assert.ok(!isPinLeftover('Pin tests pass on a red base', 'Input: a pin card. Result: gate accepts it.'));
  assert.ok(!isPinLeftover('Refactor with no behaviour change flips output', 'Input: a card. Result: output flips.'));
});
test('a repro scenario that opens with an imperative verb does not pick the lane', () => {
  assert.ok(!isPinLeftover('Gate accepts bad diff', 'Write a test-only diff touching src and run the gate. Result: accepted.'));
  assert.ok(!isPinLeftover('x', 'Rename a file with no behaviour change; the gate rejects it. Result: refused.'));
  assert.ok(!isPinLeftover('Retry path', 'Pin down the existing behaviour of retry with tests'));
});
test('pin words outside the request object do not pick the lane', () => {
  assert.ok(!isPinLeftover('Add src check: test-only diffs touching src pass the gate', 'x'));
  assert.ok(!isPinLeftover('Add button pins the wrong card', 'x'));
  assert.ok(!isPinLeftover('Add tests', 'x'));
  assert.ok(!isPinLeftover('Rename a file with no behaviour change; the gate rejects it', 'x'));
});
test('a pin verb before an object still asks for a pin test', () => {
  assert.ok(isPinLeftover('Pin the retry path', 'Pin the current retry behaviour'));
  assert.ok(isPinLeftover('Pin down the existing behaviour of retry with tests', 'x'));
});

test('a defect leftover whose title starts Fix/Make stays code, even with pin words', () => {
  for (const t of ['Fix the pin test that passes on a red base', 'Make coverage-only cards merge', 'Make the gate refuse missing tests', 'Fix: add test coverage reporting crashes']) {
    assert.equal(isPinLeftover(t, 'Fix the gate. Result: refused.'), false, t);
  }
  assert.equal(isPinLeftover('Add a pin test for the shipped resume path', 'Fix nothing. Result: green.'), true);
});
