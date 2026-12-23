'use strict';

require('../test-support/fixture-identity.cjs');

// Card task-20261222040542-574: a master move during a WWR gate run threw the finished green away (17 re-queues from
// 12/20 to 12/22). A move that changes only paths the gate never reads keeps the green as the same run; a move on any
// other path is not that (test/gt-green-carry.test.cjs covers what happens to it).

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');
const { TARGET, GREEN, git, plainGit, commit, floor, camp, runsAfterMove } = require('../test-support/wwr-gate-floor.cjs');

const { GT_SUITE_INERT_PATHS_DEFAULT, gtSuiteInertPaths, gtSuitePairKey } = loadTs('src/main/gtSuiteKey.ts');

test('a target move under a folder the gate never reads keeps the green and names the rule', async (t) => {
  const { f, next, evidence } = await runsAfterMove(t, (f) => commit(f.repo, 'Tools/VfxBench/report.md', 'new report\n'));
  assert.equal(next.runs.length, 0, 'the gate did not run again');
  assert.deepEqual(evidence.result, { ok: true, line: GREEN });
  assert.equal(evidence.base, git('-C', f.repo, 'rev-parse', TARGET), 'the evidence is for the moved target');
  const kept = next.rows('gt-green-kept');
  assert.equal(kept.length, 1, JSON.stringify(kept));
  assert.deepEqual(kept[0].paths, ['Tools/VfxBench/report.md']);
  assert.deepEqual(kept[0].rules, ['Tools/VfxBench/']);
  assert.deepEqual(next.rows('suite-finished').map((e) => e.outcome), ['ran', 'reused-green-evidence']);
});

test('the kept green holds across a second unread move', async (t) => {
  const { f, next } = await runsAfterMove(t, (f) => commit(f.repo, '.claude/rules/notes.md', 'notes two\n'));
  assert.equal(next.runs.length, 0);
  commit(f.repo, 'CLAUDE.md', 'guide\n');
  const third = await camp(f);
  await third.suite();
  assert.equal(third.runs.length, 0, 'a green kept once is kept again');
});

for (const [label, rel] of [
  ['Core', 'Core/Rules.cs'],
  ['Assets', 'Assets/_Project/Scripts/View.cs'],
  ['ProjectSettings', 'ProjectSettings/ProjectSettings.asset'],
  ['Packages', 'Packages/manifest.json'],
  ['a path no rule names', 'research/notes.md'],
  ['a shell script in an unread folder', '.claude/hooks/new-guard.sh'],
]) {
  test(`a target move under ${label} is not kept as unread, and the path is named as read`, async (t) => {
    const { next } = await runsAfterMove(t, (f) => commit(f.repo, rel, 'moved\n'));
    assert.equal(next.rows('gt-green-kept').length, 0);
    const carried = next.rows('gt-green-carried');
    assert.equal(carried.length, 1, JSON.stringify(carried));
    assert.deepEqual(carried[0].read, [rel]);
  });
}

test('a mode change on a shell script in an unread folder is not kept as unread', async (t) => {
  const { next } = await runsAfterMove(t, (f) => {
    git('-C', f.repo, 'update-index', '--chmod=-x', '.claude/hooks/guard.sh');
    git('-C', f.repo, 'commit', '-qm', 'drop the exec bit');
  });
  assert.equal(next.rows('gt-green-kept').length, 0);
  assert.deepEqual(next.rows('gt-green-carried').map((e) => e.read), [['.claude/hooks/guard.sh']]);
});

test('new code on the branch runs the gate again even when the target moved only under an unread folder', async (t) => {
  const { next } = await runsAfterMove(t, (f) => {
    commit(f.repo, 'Tools/VfxBench/report.md', 'new report\n');
    commit(f.wt, 'Core/Feature.cs', 'feature two\n');
  });
  assert.equal(next.runs.length, 1, 'a changed branch diff is tested');
});

test('an empty gtSuiteInertPaths list keeps nothing', async (t) => {
  const { next } = await runsAfterMove(t, (f) => commit(f.repo, 'Tools/VfxBench/report.md', 'new report\n'), { value: [] });
  assert.equal(next.rows('gt-green-kept').length, 0);
  assert.deepEqual(next.rows('gt-green-carried').map((e) => e.read), [['Tools/VfxBench/report.md']]);
});

test('a gtSuiteInertPaths entry takes effect without a restart, and a green saved under another list is not reused', async (t) => {
  const inert = { value: ['research/'] };
  const { f, next } = await runsAfterMove(t, (f) => commit(f.repo, 'research/notes.md', 'notes\n'), inert);
  assert.equal(next.runs.length, 0, 'the listed folder is unread');
  inert.value = ['research/', 'Tools/VfxBench/'];
  commit(f.repo, 'research/more.md', 'more\n');
  await next.suite();
  assert.equal(next.rows('gt-green-kept').length, 1, 'a green keyed under the old list is not kept under the new one');
  assert.equal(next.rows('gt-green-carried').length, 1);
});

test('gtSuiteInertPaths: unset means the default, and an entry the gate reads is refused', () => {
  assert.deepEqual(gtSuiteInertPaths(undefined), { paths: [...GT_SUITE_INERT_PATHS_DEFAULT], refused: [] });
  assert.deepEqual(gtSuiteInertPaths('Tools/'), { paths: [...GT_SUITE_INERT_PATHS_DEFAULT], refused: ['(not a list)'] });
  const mixed = gtSuiteInertPaths(['research/', 'Core/', 'Core.Tests/Fixtures/', 'Assets/_Project/Art/', 'Tools/', 'Tools/SplatSprites/out/', 'docs/', '/abs/', '../up/', 'a/*.md', '', 7, 'notes.sh', 'README.md']);
  assert.deepEqual(mixed.paths, ['research/', 'README.md']);
  assert.deepEqual(mixed.refused, ['Core/', 'Core.Tests/Fixtures/', 'Assets/_Project/Art/', 'Tools/', 'Tools/SplatSprites/out/', 'docs/', '/abs/', '../up/', 'a/*.md', '', '7', 'notes.sh']);
  for (const entry of GT_SUITE_INERT_PATHS_DEFAULT) assert.deepEqual(gtSuiteInertPaths([entry]), { paths: [entry], refused: [] }, entry);
});

test('gtSuitePairKey is undefined when git cannot list a tree, so nothing is kept', (t) => {
  const f = floor(t);
  const base = git('-C', f.repo, 'rev-parse', TARGET);
  assert.match(gtSuitePairKey(f.repo, base, base, GT_SUITE_INERT_PATHS_DEFAULT, plainGit) ?? '', /suite-read:/);
  assert.equal(gtSuitePairKey(f.repo, base, 'f'.repeat(40), GT_SUITE_INERT_PATHS_DEFAULT, plainGit), undefined);
  const failing = (cwd, args) => (args.includes('-r') ? { status: 1, stdout: '', stderr: 'maxBuffer' } : plainGit(cwd, args));
  assert.equal(gtSuitePairKey(f.repo, base, base, GT_SUITE_INERT_PATHS_DEFAULT, failing), undefined);
});
