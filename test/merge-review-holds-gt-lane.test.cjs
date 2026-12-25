'use strict';

// A WWR merge review must hold the WWR suite lane until it lands. The gate's green evidence carries no `kind`
// (prepareQueuedCampSuite returns { repo, base, candidate }), so the lane is chosen from the repo map.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const autoMerge = loadTs('src/main/hiveAutoMerge.ts');
const CAND = 'a'.repeat(40);
const doneMsg = { to: 'god', act: 'done', from: 'w' };

function hiveFor(repo) {
  const holds = [];
  const hive = {
    lastMergeFlowStarted: false,
    presetFfResult: { result: { kind: 'passed', ok: true, repo, branch: 'b1', head: CAND, target: 'master', cardId: 'c1' } },
    mergeReviewer: {}, preMergeInFlight: new Set(), preMergeCloseRequested: new Set(),
    campSuiteJobBoundMs: 60000, gateHeldMs: () => 0, ledgerBatch: null,
    registry: () => ({ godId: 'god', agents: { w: { name: 'w' } } }),
    openLedgerBatch() {}, ffDeps: () => ({ repos: { GT: '/gt', Camp: '/camp' } }), wakeCardsForDone: () => [], writtenAtOf: () => 0,
    recordResolvedCampBranch() {}, appendLog() {}, patchTask() {}, recordAutoMergeSuccess() {}, settleReviewedLanding() {},
    holdSuiteLaneFor(gtLane) { holds.push(gtLane); },
    runPreMergeReviewAndFinish: () => Promise.resolve(),
  };
  return { hive, holds };
}

test('a WWR merge review holds the WWR lane even when its evidence has no kind', () => {
  const { hive, holds } = hiveFor('/gt');
  autoMerge.autoFfMergeOnDone.call(hive, 'w', doneMsg, undefined, false, { repo: '/gt', base: 'b'.repeat(40), candidate: CAND, result: { ok: true, line: 'green' } });
  assert.deepEqual(holds, [true]);
});

test('a Camp merge review holds the Camp lane', () => {
  const { hive, holds } = hiveFor('/camp');
  autoMerge.autoFfMergeOnDone.call(hive, 'w', doneMsg, undefined, false, { repo: '/camp', base: 'b'.repeat(40), candidate: CAND, result: { ok: true, line: 'green' } });
  assert.deepEqual(holds, [false]);
});
