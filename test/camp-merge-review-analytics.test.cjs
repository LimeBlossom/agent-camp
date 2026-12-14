'use strict';

// Merge review report: every finding lands in exactly one bucket, so the buckets sum to the total
// (Lime 12-09: 1469 findings, 200 bucketed). Analytics per week and project, missed vs caught.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');
const { analyzeMergeReviews, bucketSum, formatAnalytics } = loadTs('src/main/mergeReviewAnalytics.ts');
const { MergeReviewer } = loadTs('src/main/mergeReview.ts');

const DAY = 86_400_000;
const T0 = Date.parse('2026-12-02T00:00:00Z'); // a Wednesday
const row = (head, over = {}) => ({ repo: '/r/camp', head: head.padEnd(40, '0'), at: T0, ok: true, findings: 2, costUsd: 0.1, ...over });
const id = (head, n) => `${head.slice(0, 9)}#${n}`;
const info = { open: { status: 'doing', project: 'PokeCamp' }, shut: { status: 'done', project: 'PokeCamp' }, gt: { status: 'done', project: 'GravityTactics' } };

test('buckets sum to the findings total for any mix, including rows no finding list still holds', () => {
  const rows = [];
  const verdicts = {};
  for (let i = 0; i < 300; i++) {
    const head = `h${String(i).padStart(8, '0')}`;
    rows.push(row(head, { at: T0 + (i % 20) * DAY, findings: i % 5, ok: i % 11 !== 0, cardId: i % 7 === 0 ? undefined : `c${i % 9}`, repo: i % 2 ? '/r/camp' : '/r/gt' }));
    if (i % 3 === 0) verdicts[id(head.padEnd(40, '0'), 1)] = { verdict: ['real', 'fixed', 'false', 'bogus'][i % 4], missed: i % 2 === 0 };
  }
  const a = analyzeMergeReviews(rows, verdicts, (c) => (c === 'c1' ? info.shut : info.open));
  const expected = rows.reduce((n, r) => n + r.findings, 0);
  assert.equal(a.total.findings, expected);
  assert.equal(bucketSum(a.total.buckets), expected);
  assert.equal(a.byWeek.reduce((n, w) => n + bucketSum(w.buckets), 0), expected);
  assert.equal(a.byProject.reduce((n, p) => n + bucketSum(p.buckets), 0), expected);
});

test('each unjudged gap has its own bucket: open card, closed without verdict, superseded, no card, failed review', () => {
  const rows = [
    row('aaaaaaaaa', { cardId: 'open', findings: 1 }),
    row('bbbbbbbbb', { cardId: 'shut', findings: 2 }),
    row('ccccccccc', { cardId: 'rev', findings: 3, at: T0 }),
    row('ddddddddd', { cardId: 'rev', findings: 1, at: T0 + DAY }),
    row('eeeeeeeee', { findings: 4 }),
    row('fffffffff', { cardId: 'open', findings: 5, ok: false })
  ];
  const b = analyzeMergeReviews(rows, {}, (c) => ({ open: info.open, shut: info.shut, rev: info.open })[c]).total.buckets;
  assert.deepEqual({ ...b }, { real: 0, fixed: 0, false: 0, cardOpen: 2, closedNoVerdict: 2, superseded: 3, noCard: 4, reviewFailed: 5 });
});

test('real, fixed and false verdicts win over the card state; missed vs caught counts real and fixed only', () => {
  const r = row('ggggggggg', { cardId: 'shut', findings: 4, costUsd: 0.6 });
  const v = { [id(r.head, 1)]: { verdict: 'real', missed: true }, [id(r.head, 2)]: { verdict: 'fixed' }, [id(r.head, 3)]: { verdict: 'false', missed: true } };
  const a = analyzeMergeReviews([r], v, () => info.shut);
  assert.deepEqual({ ...a.total.buckets }, { real: 1, fixed: 1, false: 1, cardOpen: 0, closedNoVerdict: 1, superseded: 0, noCard: 0, reviewFailed: 0 });
  assert.equal(a.total.missed, 1);
  assert.equal(a.total.caught, 1);
});

test('per week (Monday start) and per project slices carry cost per real finding and the rates', () => {
  const rows = [
    row('hhhhhhhhh', { cardId: 'open', at: Date.parse('2026-12-02T10:00:00Z'), costUsd: 1 }),
    row('iiiiiiiii', { cardId: 'gt', at: Date.parse('2026-12-08T10:00:00Z'), costUsd: 3 })
  ];
  const v = { [id(rows[0].head, 1)]: { verdict: 'real' }, [id(rows[0].head, 2)]: { verdict: 'false' }, [id(rows[1].head, 1)]: { verdict: 'real' }, [id(rows[1].head, 2)]: { verdict: 'real' } };
  const a = analyzeMergeReviews(rows, v, (c) => (c === 'gt' ? info.gt : info.open));
  assert.deepEqual(a.byWeek.map((w) => w.key), ['2026-11-30', '2026-12-07']);
  assert.deepEqual(a.byProject.map((p) => p.key), ['GravityTactics', 'PokeCamp']);
  const text = formatAnalytics(a).join('\n');
  assert.match(text, /2026-11-30: 1 reviews, \$1\.00, 2 findings, 2 judged \(real 50%, false 50%\), \$1\.00\/real/);
  assert.match(text, /GravityTactics: 1 reviews, \$3\.00, 2 findings, 2 judged \(real 100%, false 0%\), \$1\.50\/real/);
  assert.match(text, /Findings 4: real 3, fixed 0, false 1, unjudged 0/);
});

test('the posted report sums to the lifetime total even when the finding list has rolled over', async () => {
  const history = [row('jjjjjjjjj', { findings: 6, cardId: 'open' }), row('kkkkkkkkk', { findings: 3, ok: false })];
  const posted = [];
  const r = new MergeReviewer({
    repos: () => [], enabled: () => true, now: () => Date.parse('2026-12-09T07:00:00Z'), git: () => '', runReview: async () => ({ ok: false, stdout: '' }),
    notifyBoss: () => {}, postResult: (t) => posted.push(t), verdicts: () => ({ [id(history[0].head, 1)]: { verdict: 'real', missed: true } }),
    publishFindings: () => {}, log: () => {}, reviewHistory: () => history, cardInfo: () => info.open,
    loadState: () => ({ totals: { reviews: 2, failed: 1, findings: 9, costUsd: 0.2 }, findingList: [] }), saveState: () => {}
  });
  await r.tickReport();
  assert.match(posted[0], /Findings 9: real 1, fixed 0, false 0, unjudged 8 \(card still open 5, closed without verdict 0, superseded by a later review of the card 0, no card attributed 0, review failed 3\)/);
  assert.match(posted[0], /Missed by the reviewer of record: 1 of 1 real findings/);
});

test('a text-rule finding counts in the ledger row, totals and finding list alike, also when the model review failed', async () => {
  const MR = require('../test-support/load-ts.cjs')('src/main/mergeReview.ts');
  const diff = 'diff --git a/Assets/Scripts/Core/AbilityRegistry.cs b/Assets/Scripts/Core/AbilityRegistry.cs\n+++ b/Assets/Scripts/Core/AbilityRegistry.cs\n@@ -1 +1 @@\n+Description = "Throws a molten spear that lingers";\n';
  for (const modelOk of [true, false]) {
    let stored = {};
    const r = new MR.MergeReviewer({
      repos: () => ['/repos/GravityTactics'], enabled: () => true, now: () => 0,
      git: (cwd, args) => (args[0] === 'diff' && args.includes('--name-only') ? 'Assets/Scripts/Core/AbilityRegistry.cs\0' : args[0] === 'rev-parse' ? 'aaa111' : diff),
      runReview: async () => (modelOk ? { ok: true, stdout: 'REVIEW_BEGIN\n1. a.cs:1 breaks\nREVIEW_END\nCREDITS_USAGE {"route":"agent-sdk-review","cost_usd":0.07,"num_turns":4}\n' } : { ok: false, stdout: 'crashed' }),
      notifyBoss: () => {}, postResult: () => {}, verdicts: () => ({}), publishFindings: () => {}, creditLeft: () => undefined, log: () => {},
      loadState: () => stored, saveState: (s) => { stored = JSON.parse(JSON.stringify(s)); },
    });
    await r.reviewBranch({ repo: '/repos/GravityTactics', branch: 'b', head: 'h1', base: 'base' });
    const ledger = stored.ledger.reduce((n, l) => n + l.findings, 0);
    assert.ok(stored.findingList.length >= 1, 'text finding present');
    assert.equal(ledger, stored.totals.findings);
    assert.equal(ledger, stored.findingList.length);
  }
});
