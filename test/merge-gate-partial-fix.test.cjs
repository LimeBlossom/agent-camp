'use strict';

// A branch that fixes some of the files a red test names, and adds none, is not a regression. On 2026-12-22 the WWR
// gate twice declined one: the base failed ScriptExecBitTests on two scripts, the branch on one of them.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { suiteRegressions, offendingItems, SUITE_RED_MESSAGE_MAX, SUITE_RED_COMPARE_MAX } = loadTs('src/main/campMergeSuite.ts');
const { runGtMergeSuite, clearGtBaselineRuns, parseTrxResults } = loadTs('src/main/gtMergeSuite.ts');

const CORE_REF = 'scripts/core-reference.sh';
const LEARN = 'scripts/test-learn-run.sh';
const OTHER = 'scripts/other.sh';

const fail = (message, extra = {}) => ({ key: 'k', label: 'Core: k', comparable: true, mustPass: false, message, ...extra });
const isRegression = (candidate, base) => suiteRegressions([fail(candidate)], [fail(base)]).length === 1;

// The WWR gate's own wording. log.jsonl holds the branch's message (suite-finished, 2026-12-22 07:27Z); the base's is
// the same wording with both files. The other layouts are made up.
const execBit = (files) => `Expected bad to be empty because fix with: git update-index --chmod=+x <file>, but found {${files.map((f) => `"${f}"`).join(', ')}}.`;

const LAYOUTS = {
  'the exec bit test': execBit,
  'comma list': (files) => `Scripts without the exec bit: ${files.join(', ')}`,
  'space list': (files) => `Not executable: ${files.join(' ')}.`,
  'one per line': (files) => `Scripts without the exec bit:\n  - ${files.join('\n  - ')}`,
  'xunit collection': (files) => `Assert.Empty() Failure: Collection was not empty\nCollection: [${files.map((f) => `"${f}"`).join(', ')}]`,
  'node deepEqual diff': (files) => `Expected values to be strictly deep-equal:\n+ actual - expected\n\n+ [\n${files.map((f) => `+   '${f}'`).join(',\n')}\n+ ]\n- []\n`
};

for (const [name, say] of Object.entries(LAYOUTS)) {
  test(`${name}: some of the base's files is excused, any new file is a regression`, () => {
    const base = say([CORE_REF, LEARN]);
    assert.deepEqual(offendingItems(base)?.items, [CORE_REF, LEARN]);
    assert.equal(isRegression(say([LEARN]), base), false, 'subset');
    assert.equal(isRegression(say([CORE_REF, LEARN]), say([CORE_REF, OTHER, LEARN])), false, 'subset of two');
    assert.equal(isRegression(base, base), false, 'same list');
    assert.equal(isRegression(say([CORE_REF, LEARN, OTHER]), base), true, 'superset');
    assert.equal(isRegression(say([OTHER]), base), true, 'disjoint');
    assert.equal(isRegression(say([LEARN, OTHER]), base), true, 'same size, one new');
  });
}

test('a subset with other wording around it is a regression', () => {
  assert.equal(isRegression(`Scripts with a syntax error: ${LEARN}`, `Scripts without the exec bit: ${CORE_REF}, ${LEARN}`), true);
});

test('a subset is a regression when anything outside the list changed', () => {
  const cases = {
    'an extensionless offender replaced': (n) => `; also scripts/hooks/${['pre-commit', 'pre-push'][n]}`,
    'an absolute offender replaced': (n) => `; also /repo/tree/hooks/${['pre-commit', 'pre-push'][n]}.sh`,
    'a count that fell': (n) => `; expected 3 item(s), but found ${2 - n}`
  };
  for (const [name, tail] of Object.entries(cases)) {
    const head = 'Not executable:';
    assert.equal(isRegression(`${head} ${LEARN}${tail(1)}`, `${head} ${CORE_REF}, ${LEARN}${tail(0)}`), true, name);
    // The list below the first line, where the signature rule alone would not see the change.
    assert.equal(isRegression(`${head}\n${LEARN}${tail(1)}`, `${head}\n${CORE_REF}, ${LEARN}${tail(0)}`), true, `${name}, second line`);
  }
});

test('a message whose list cannot be read with certainty is not read', () => {
  assert.equal(offendingItems('Expected values to be strictly equal: 3 !== 4'), null, 'no list');
  assert.equal(offendingItems('ENOENT /tmp/camp-a1/tree/x.json and ../../tmp/camp-a1/y.json'), null, 'run-specific paths');
  assert.equal(offendingItems(`${CORE_REF} must import ${LEARN}`), null, 'words between the paths');
  assert.equal(offendingItems(`not executable: ${CORE_REF}, ${LEARN}; run chmod +x ${CORE_REF}`), null, 'two lists');
  assert.equal(offendingItems(`not executable: ${CORE_REF}, ${CORE_REF}`), null, 'repeated item');
  assert.equal(offendingItems(`bad: src/a.ts:12, src/b.ts:40`), null, 'line numbers');
  assert.equal(offendingItems(`not executable: ${CORE_REF}, ${LEARN}, ...`), null, 'shortened');
  assert.equal(offendingItems(`not executable: ${CORE_REF}, ${LEARN} and 3 more`), null, 'shortened with a count');
  assert.equal(offendingItems(`not executable: ${LEARN} `.padEnd(SUITE_RED_COMPARE_MAX, 'x')), null, 'cut at the cap');
});

test('an unreadable side keeps the signature rule', () => {
  const cut = `not executable: ${CORE_REF}, ${LEARN}, ...`;
  assert.equal(isRegression(cut, cut), false, 'same first line');
  assert.equal(isRegression(`not executable: ${LEARN}`, cut), true, 'another first line');
  assert.equal(isRegression(`not executable: ${LEARN}, ...`, `not executable: ${CORE_REF}, ${LEARN}`), true, 'the candidate list is cut');
});

test('a must-pass failure and a test green on the base are regressions, subset or not', () => {
  const say = LAYOUTS['comma list'];
  const base = say([CORE_REF, LEARN]);
  assert.equal(suiteRegressions([fail(say([LEARN]), { mustPass: true })], [fail(base, { mustPass: true })]).length, 1);
  assert.equal(suiteRegressions([fail(say([LEARN]))], []).length, 1);
  assert.equal(suiteRegressions([fail(say([LEARN]))], [fail(base, { key: 'another test' })]).length, 1);
});

const xml = (text) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const trx = (files) => parseTrxResults(`<TestRun><Results><UnitTestResult testName="Core.Tests.ScriptExecBitTests.Scripts" outcome="Failed"><Output><ErrorInfo><Message>${xml(execBit(files))}</Message></ErrorInfo></Output></UnitTestResult></Results><ResultSummary><Counters total="2" failed="1" /></ResultSummary></TestRun>`);
const wwrGate = (lists, candidate) => {
  clearGtBaselineRuns();
  const runSnapshot = async (repo, head) => ({ compileErrors: [], core: trx(lists[head]), editMode: null });
  return runGtMergeSuite({ repo: '/wwr', base: 'base', candidate }, { runSnapshot, treeOf: (repo, commit) => commit, changedPaths: () => ['scripts/x.sh'] });
};

test('the WWR gate accepts a branch that fixes one of two scripts and declines one that adds a script', async () => {
  const lists = { base: [CORE_REF, LEARN], fixesOne: [LEARN], addsOne: [CORE_REF, LEARN, OTHER] };
  const accepted = await wwrGate(lists, 'fixesOne');
  assert.equal(accepted.ok, true, JSON.stringify(accepted));
  const declined = await wwrGate(lists, 'addsOne');
  assert.deepEqual(declined.failing, ['Core: Core.Tests.ScriptExecBitTests.Scripts']);
});

test('the WWR gate reads a list longer than the logged cap whole, and still logs it cut', async () => {
  const many = Array.from({ length: 30 }, (_, i) => `Tools/SplatSprites/tools/test_frames_${i}.sh`);
  const lists = { base: many, fixesOne: many.slice(1), addsOne: [...many.slice(1), OTHER] };
  assert.ok(execBit(lists.fixesOne).length > SUITE_RED_MESSAGE_MAX);
  const accepted = await wwrGate(lists, 'fixesOne');
  assert.equal(accepted.ok, true, JSON.stringify(accepted));
  const declined = await wwrGate(lists, 'addsOne');
  assert.equal(declined.ok, false);
  assert.equal(declined.messages[0].message, execBit(lists.addsOne).slice(0, SUITE_RED_MESSAGE_MAX));
});
