'use strict';

// With the promo credit refused, a merge review is skipped, never recorded as a failed review.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { MergeReviewer } = loadTs('src/main/mergeReview.ts');

function setup(refusal) {
  const logs = [], jobs = [];
  let stored = {};
  const r = new MergeReviewer({
    repos: () => ['/repo/camp'],
    enabled: () => true,
    now: () => Date.parse('2026-12-11T12:00:00Z'),
    git: (cwd, args) => {
      if (args[0] === 'merge-base') throw Object.assign(new Error('not an ancestor'), { status: 1 });
      if (args[0] === 'diff' && args.includes('--name-only')) return 'src/a.ts\0';
      return args[0] === 'rev-parse' ? 'aaa111' : 'diff of ' + args.join(' ');
    },
    runReview: async (job) => { jobs.push(job); return { ok: false, stdout: 'review crashed' }; },
    creditRefusal: () => refusal,
    notifyBoss: () => {},
    postResult: () => {},
    verdicts: () => ({}),
    publishFindings: () => {},
    log: (e) => logs.push(e),
    loadState: () => stored,
    saveState: (s) => { stored = JSON.parse(JSON.stringify(s)); },
  });
  return { r, logs, jobs, state: () => stored };
}

test('pre-merge review with no credit is a skip: no run, no failed review, the card can merge', async () => {
  const { r, logs, jobs, state } = setup('the credit is marked exhausted');
  const rev = await r.reviewBranch({ repo: '/repo/camp', branch: 'w/b', head: 'bbb222', base: 'lime/local' });
  assert.equal(rev.ok, true);
  assert.equal(rev.skipped, true);
  assert.equal(rev.skipReason, 'no-credit-no-engine');
  assert.equal(rev.infra, undefined);
  assert.equal(jobs.length, 0);
  assert.equal(state().totals, undefined, 'no review recorded');
  assert.ok(logs.some((e) => e.kind === 'merge-review-skipped' && e.reason === 'no-credit-no-engine'));
});

test('pre-merge review with credit still runs and a failed run is still a failure', async () => {
  const { r, jobs } = setup(null);
  const rev = await r.reviewBranch({ repo: '/repo/camp', branch: 'w/b', head: 'bbb222', base: 'lime/local' });
  assert.equal(jobs.length, 1);
  assert.equal(rev.ok, false);
  assert.equal(rev.infra, true);
});

test('post-merge review with no credit runs nothing and records nothing', async () => {
  const { r, logs, jobs, state } = setup('reserved');
  await r.onMerged({ repo: '/repo/camp', branch: 'b', target: 'lime/local', head: 'ccc333' });
  assert.equal(jobs.length, 0);
  assert.equal(state().totals, undefined);
  assert.ok(logs.some((e) => e.kind === 'merge-review-skipped' && e.reason === 'no-credit-no-engine'));
});
