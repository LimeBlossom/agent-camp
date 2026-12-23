'use strict';
// Card 862: leftovers of the 1240 merge review (own-property targetBranch, pinned looseEnds bases, legacy exit-128, scoped heldUnmerged).
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { targetBranch } = loadTs('src/main/harnessFfMerge.ts');
const { looseEnds } = loadTs('src/main/dismissAsk.ts');
const review = loadTs('src/main/hiveReview.ts');

test('targetBranch: a project named like an Object.prototype member gets no function', () => {
  for (const k of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
    assert.equal(targetBranch(k, {}), '', k);
    assert.equal(targetBranch(k, null), '', k);
  }
  assert.equal(targetBranch('Camp', {}), 'lime/local');
  assert.equal(targetBranch('Camp', { Camp: 'dev' }), 'dev');
});

test('looseEnds: pinned repos use the pinned bases, not live projects.json', () => {
  const calls = [];
  const git = (repo, args) => { calls.push(args.join(' ')); return { status: 0, stdout: '', stderr: '' }; };
    // Pinned kind with no pinned base and no legacy branch: skipped (no live fallback), so no git call.
  const out = looseEnds({ id: 'x' }, { repos: { Zed: __dirname }, bases: {}, git, hiveRoot: '/nonexistent-hive-root' });
  assert.deepEqual(out.branches, []);
  assert.equal(calls.length, 0);
  looseEnds({ id: 'x' }, { repos: { Zed: __dirname }, bases: { Zed: 'pinned' }, git, hiveRoot: '/nonexistent-hive-root' });
  assert.ok(calls.length > 0, 'a pinned base lets the repo be scanned');
});

function fakeHive(git, extra = {}) {
  const card = { id: 'c1', kind: 'code', project: 'PokeCamp', status: 'doing', review: { done: { subject: 'done', body: 'branch w1/x' } }, ...extra };
  return {
    reviewLedger: () => [card],
    ffRepoDeps: () => ({ repos: { Camp: process.cwd() }, bases: {}, git }),
    ffMergeDeps: { git },
    resolveBranchHead: () => 'abc123'
  };
}

test('doneNamesUnmergedBranch: legacy Camp kind, git exit 128 on the ancestor check, is not reported unmerged', () => {
  const git = (_repo, args) => {
    if (args[0] === 'merge-base') return { status: 128, stdout: '', stderr: 'fatal: Not a valid object name' };
    return { status: 0, stdout: 'abc123\n', stderr: '' };
  };
  const hive = fakeHive(git);
  const r = review.doneNamesUnmergedBranch.call(hive, hive.reviewLedger()[0], { id: 'rc', review: {} });
  assert.equal(r, undefined);
  // control: exit 1 is the one status that means unmerged
  const hive1 = fakeHive((_repo, args) => (args[0] === 'merge-base' ? { status: 1, stdout: '', stderr: '' } : { status: 0, stdout: 'abc123\n', stderr: '' }));
  assert.equal(review.doneNamesUnmergedBranch.call(hive1, hive1.reviewLedger()[0], { id: 'rc', review: {} })?.target, 'lime/local');
});

test('openReviewCard: an unmerged hold older than the last accepted round no longer disables the no-code dedupe', () => {
  const done = { subject: 'all done', body: 'nothing to merge' };
  const { noCodeDoneKey } = loadTs('src/main/hiveTypes.ts');
  const mk = (exAt) => {
    const log = [];
    const card = { id: 'c1', kind: 'code', status: 'doing',
      bossExceptions: [{ kind: 'unmerged', key: 'unmerged:rc:b@h', at: exAt }],
      reviewHistory: [{ round: 1, verdict: 'accept', by: 'r', at: '2026-12-01T10:00:00.000Z', doneKey: noCodeDoneKey(done) }] };
    const hive = { reviewLedger: () => [card], cardRecord: () => card, openReviewCardsOf: () => [], appendLog: (e) => log.push(e) };
    return { hive, log };
  };
  const old = mk('2026-11-30T10:00:00.000Z');
  assert.equal(review.openReviewCard.call(old.hive, 'c1', { done }), undefined);
  assert.equal(old.log[0]?.kind, 'review-skipped', 'stale hold: deduped');
  const fresh = mk('2026-12-02T10:00:00.000Z');
  fresh.hive.reviewLedger()[0].status = 'doing';
  try { review.openReviewCard.call(fresh.hive, 'c1', { done }); } catch { /* the review card opens on a fake hive: only the dedupe matters */ }
  assert.ok(!fresh.log.some((e) => e.kind === 'review-skipped'), 'a hold after the accepted round keeps the dedupe off');
});
