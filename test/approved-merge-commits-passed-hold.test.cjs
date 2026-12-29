'use strict';

// Card 537: a passed review merges on its worker's done, with no approval from Lime on the card. A Boss hold, set before
// the done or while the gate runs, keeps that merge off the target too.

const assert = require('node:assert/strict');
const { test, BRANCH, TARGET, floor, makeRepos } = require('../test-support/approved-merge-fixture.cjs');
const { passedAt } = require('../test-support/approved-merge-resume-fixture.cjs');
const { GREEN, branchWithMerge, moveTarget, gateOn, assertLanded, rows, tipOf, describe } = require('../test-support/approved-merge-commits-fixture.cjs');

/** A card whose review passed, waiting on its worker's rebased done. */
const passed = (t, repos, card = {}) => floor(t, repos, { action: null, card: { reviewPassed: passedAt(repos, tipOf(repos)), ...card } });
const sendDone = async (f) => { await f.workerDone(`c done: branch ${BRANCH}.\n# tests 1\n# pass 1\n# fail 0`); await f.idle(); };
const holdNow = () => ({ bossTriage: { at: new Date().toISOString(), reason: 'the Boss rules on the scope' } });
const heldRows = (f) => rows(f, 'review-passed-fallback').filter((r) => /the Boss held the card/.test(r.reason));

test('a Boss hold during the gate of a passed review keeps the merge off the target; a done after it is lifted lands', async (t) => {
  const repos = branchWithMerge(t);
  const f = await passed(t, repos);
  const gate = gateOn(f, repos, { verdict: (_plan, n) => { if (n === 1) f.hive.patchTask('c', holdNow()); return GREEN; } });
  const start = moveTarget(repos);
  await sendDone(f);
  assert.equal(gate.runs.length, 1);
  assert.equal(f.head(), start);
  assert.equal(f.get().status, 'blocked');
  assert.ok(f.get().bossTriage && f.get().reviewPassed, 'the hold and the passed review stay');
  assert.equal(heldRows(f).length, 1);
  f.hive.patchTask('c', { bossTriage: undefined });
  await sendDone(f);
  assert.equal(gate.runs.length, 2);
  assertLanded(f, repos, start);
});

test('a passed review that lands by merge says so on the card', async (t) => {
  const repos = branchWithMerge(t);
  const f = await passed(t, repos);
  gateOn(f, repos);
  const start = moveTarget(repos);
  await sendDone(f);
  assertLanded(f, repos, start);
  const { result, notes } = f.get();
  for (const text of [result, JSON.stringify(notes)]) {
    assert.ok(text.includes(`the harness merged ${BRANCH} into ${TARGET} (now ${f.head().slice(0, 8)}), checks green`), text);
    assert.doesNotMatch(text, /fast-forward|cherry-pick/i);
  }
});

describe('a passed review the Boss already holds lands on no path', () => {
  for (const [name, reposOf, moved] of [['merge', branchWithMerge, true], ['cherry-pick', makeRepos, true], ['fast-forward', makeRepos, false]]) {
    test(name, async (t) => {
      const repos = reposOf(t);
      const f = await passed(t, repos, holdNow());
      const gate = gateOn(f, repos);
      if (moved) moveTarget(repos);
      const start = f.head();
      await sendDone(f);
      assert.equal(gate.runs.length, 0);
      assert.equal(f.head(), start);
      assert.equal(f.get().status, 'blocked');
      assert.equal(heldRows(f).length, 1);
    });
  }
});
