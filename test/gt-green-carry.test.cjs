'use strict';

require('../test-support/fixture-identity.cjs');

// Lime 2026-12-22: land a WWR branch on a clean merge without a second gate run when master moved on files the gate
// reads. Seeded from the live rows: suite-requeued "target moved from 4b64f9fb to 1005685e during the suite" (card
// task-20261221221759-656; 18 such rows from 12/20 to 12/22, each a direct commit to master of 0 to 35 read files),
// and suite-green-head-skipped reason target-moved on a review replay (13 of 15 ran the gate again, 380 minutes).

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');
const { TARGET, BRANCH, GREEN, SHARED_LINES, git, commit, camp, runsAfterMove } = require('../test-support/wwr-gate-floor.cjs');

const { GT_GREEN_CARRY_MAX_FILES_DEFAULT, gtGreenCarryMaxFiles } = loadTs('src/main/gtGreenCarry.ts');
const moveRules = (f) => commit(f.repo, 'Core/Rules.cs', 'rules two\n');
const shared = (first, last) => [first, ...SHARED_LINES.slice(1, -1), last].join('\n') + '\n';
const maxFiles = (value) => ({ deps: { gtGreenCarryMaxFiles: () => value } });

test('gt-green-carry: a target move on a file the gate reads lands the tested change on its green, with no second run', async (t) => {
  const { f, first, next, evidence } = await runsAfterMove(t, moveRules);
  assert.equal(next.runs.length, 0, 'the gate did not run again');
  const base = git('-C', f.repo, 'rev-parse', TARGET);
  assert.equal(evidence.base, base, 'the evidence is for the moved target');
  assert.equal(git('-C', f.repo, 'show', `${evidence.candidate}:Core/Rules.cs`), 'rules two', 'the candidate holds the target\'s change');
  assert.equal(git('-C', f.repo, 'show', `${evidence.candidate}:Core/Feature.cs`), 'feature', 'and the tested change');
  assert.deepEqual(evidence.result, { ok: true, line: `${GREEN} (green on ${first.base.slice(0, 8)}, carried over 1 changed file)` });
  const carried = next.rows('gt-green-carried');
  assert.equal(carried.length, 1, JSON.stringify(carried));
  assert.deepEqual({ branch: carried[0].branch, from: carried[0].from, to: carried[0].to, candidate: carried[0].candidate, read: carried[0].read }, { branch: BRANCH, from: first.base, to: base, candidate: evidence.candidate, read: ['Core/Rules.cs'] });
  assert.deepEqual(next.rows('suite-finished').map((e) => e.outcome), ['ran', 'reused-green-evidence']);
  assert.deepEqual(next.coreChecks, [evidence.candidate], 'Core was checked once, on the commit about to land');
  assert.deepEqual([carried[0].coreCheck, typeof carried[0].coreCheckMs], ['passed', 'number']);
  const again = await camp(f);
  await again.suite();
  assert.equal(again.runs.length, 0, 'the same done queued again takes the green saved for the moved target');
  assert.equal(again.rows('gt-green-carried').length, 1, 'with no second carry');
});

test('later moves are judged against the run itself, so they add up against gtGreenCarryMaxFiles', async (t) => {
  const { f, first, next } = await runsAfterMove(t, moveRules, undefined, maxFiles(2));
  commit(f.repo, 'Assets/_Project/Scripts/View.cs', 'view two\n');
  const second = await next.suite();
  assert.equal(next.runs.length, 0, 'two changed files are within the limit');
  assert.equal(second.result.line, `${GREEN} (green on ${first.base.slice(0, 8)}, carried over 2 changed files)`);
  commit(f.repo, 'Core/More.cs', 'more\n');
  await next.suite();
  assert.equal(next.runs.length, 1, 'three changed files run the gate');
  const dropped = next.rows('gt-green-dropped');
  assert.equal(dropped.length, 1, JSON.stringify(dropped));
  assert.deepEqual({ reason: dropped[0].reason, from: dropped[0].from, readCount: dropped[0].readCount, max: dropped[0].max }, { reason: 'too-many-files', from: first.base, readCount: 3, max: 2 });
});

test('a move the gate never reads does not count against the limit', async (t) => {
  const { next } = await runsAfterMove(t, (f) => { moveRules(f); commit(f.repo, 'Tools/VfxBench/a.md', 'a\n'); commit(f.repo, '.claude/rules/b.md', 'b\n'); }, undefined, maxFiles(1));
  assert.equal(next.runs.length, 0);
  assert.deepEqual(next.rows('gt-green-carried').map((e) => e.read), [['Core/Rules.cs']]);
});

test('gt-green-carry: the target changing a file the tested change also changed runs the gate, even when the two merge cleanly', async (t) => {
  const { f, next, evidence } = await runsAfterMove(t, (f) => commit(f.repo, 'Core/Shared.cs', shared(SHARED_LINES[0], 'target')), undefined, { before: (f) => commit(f.wt, 'Core/Shared.cs', shared('branch', SHARED_LINES.at(-1))) });
  assert.equal(git('-C', f.repo, 'show', `${evidence.candidate}:Core/Shared.cs`) + '\n', shared('branch', 'target'), 'the two edits merged cleanly');
  assert.equal(next.runs.length, 1);
  assert.deepEqual(next.rows('gt-green-dropped').map((e) => [e.reason, e.both]), [['same-file', ['Core/Shared.cs']]]);
  assert.equal(next.rows('gt-green-carried').length, 0);
  assert.equal(next.coreChecks.length, 0, 'a green refused already costs no Core run');
});

test('a green whose failures the old target shared is not carried to the moved target', async (t) => {
  const { next } = await runsAfterMove(t, moveRules, undefined, { line: `${GREEN} (also failing on target)` });
  assert.equal(next.runs.length, 1);
  assert.deepEqual(next.rows('gt-green-dropped').map((e) => e.reason), ['red-baseline']);
});

test('new work on the branch is never carried', async (t) => {
  const { next } = await runsAfterMove(t, (f) => { moveRules(f); commit(f.wt, 'Core/Feature.cs', 'feature two\n'); });
  assert.equal(next.runs.length, 1, 'the changed branch is tested');
  assert.deepEqual(next.rows('gt-green-dropped').map((e) => e.reason), ['changed']);
});

test('a tip a batch run declined is judged by its own run, not by the older green', async (t) => {
  const { next } = await runsAfterMove(t, moveRules, undefined, { arm: (c, f) => c.hive.batchDeclinedTips.add(`${f.repo}\0${git('-C', f.repo, 'rev-parse', BRANCH)}`) });
  assert.equal(next.runs.length, 1);
  assert.deepEqual(next.rows('gt-green-dropped').map((e) => e.reason), ['batch-declined']);
});

test('a review replay whose target moved under its green merges on the carried green', async (t) => {
  const { f, next, evidence } = await runsAfterMove(t, moveRules, undefined, { meta: { replay: true } });
  assert.deepEqual(next.rows('suite-green-head-skipped').map((e) => e.reason), ['target-moved'], 'the green was saved for the old target');
  assert.equal(next.runs.length, 0, 'the replay did not run the gate again');
  assert.equal(evidence.result.ok, true);
  assert.equal(evidence.base, git('-C', f.repo, 'rev-parse', TARGET));
  assert.equal(next.rows('gt-green-carried').length, 1);
});

test('gtGreenCarryMaxFiles: unset means the default, and a value that is not a whole number of 1 or more is refused', async (t) => {
  assert.deepEqual(gtGreenCarryMaxFiles(undefined), { max: GT_GREEN_CARRY_MAX_FILES_DEFAULT });
  assert.deepEqual(gtGreenCarryMaxFiles(3), { max: 3 });
  for (const bad of [0, -1, 2.5, '7', NaN, true]) assert.deepEqual(gtGreenCarryMaxFiles(bad), { max: GT_GREEN_CARRY_MAX_FILES_DEFAULT, refused: String(bad) }, String(bad));
  const { f, next } = await runsAfterMove(t, moveRules, undefined, maxFiles(0));
  assert.equal(next.runs.length, 0, 'a refused value is the default, not a switch that turns the carry off');
  commit(f.repo, 'Core/More.cs', 'more\n');
  await next.suite();
  assert.deepEqual(next.rows('gt-green-carry-setting-refused').map((e) => [e.value, e.used]), [['0', GT_GREEN_CARRY_MAX_FILES_DEFAULT]], 'logged once, not at every job');
});
