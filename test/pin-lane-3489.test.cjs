const test = require('node:test');
const assert = require('node:assert/strict');
require('../test-support/fixture-identity.cjs');
const loadTs = require('../test-support/load-ts.cjs');
const { redOnBaseReopen, passedTests } = loadTs('src/main/taskPatch.ts');
const { isPinTitle, laneError, PIN_LANE } = loadTs('src/shared/smallLane.ts');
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
