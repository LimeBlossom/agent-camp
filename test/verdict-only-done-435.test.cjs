'use strict';

// Card 435: a visual-judgment gate's done with no merge-worthy diff is never given to a reviewer.

const test = require('node:test');
const { assert, fs, path, git, floor } = require('../test-support/size-skip-routing-1485-fixture.cjs');

// The checker's own recorded PASS (visual_verdict): without one a check goes to review.
const PASS = { verdict: 'PASS', by: 'w1', head: 'a'.repeat(40), imagePath: 'still.png', imageSha256: 'b'.repeat(64), at: '2026-12-12T10:00:00Z', question: 'ok?' };
const VJ = { kind: 'visual-judgment', steps: [{ title: 'judge', kind: 'visual-judgment' }], visualVerdict: PASS };


async function closedWithoutMerge(f, tipBefore) {
  // The done reaches the Boss (the harness's auto-block row and its skipped merge); no review card opens and nothing merges.
  await f.waitFor(() => f.logRows().some((r) => r.kind === 'auto-merge-skip' && /merge: false/.test(String(r.reason))));
  assert.equal(f.card().merge, false);
  assert.equal(f.reviewCards().length, 0);
  assert.equal(f.tip(), tipBefore, 'nothing landed on the target');
  assert.equal(f.hive.reviewHeldDones && f.hive.reviewHeldDones.size, f.hive.reviewHeldDones ? 0 : undefined, 'the done is not held');
}

test('a visual-judgment done with an empty branch diff opens no review card and logs the skip', async (t) => {
  const f = await floor(t, { card: VJ });
  f.done();
  await f.waitFor(() => f.logRows().some((r) => r.kind === 'review-skipped-verdict-only' && r.id === f.card().id));
  await closedWithoutMerge(f, f.tip());
});

test('a visual-judgment done whose only diff is a docs/measurements file opens no review card', async (t) => {
  const f = await floor(t, { card: VJ });
  const rel = 'docs/measurements/piece-text.json';
  fs.mkdirSync(path.dirname(path.join(f.wt, rel)), { recursive: true });
  fs.writeFileSync(path.join(f.wt, rel), '{}\n');
  git('-C', f.wt, 'add', rel);
  git('-C', f.wt, 'commit', '-qm', 'measure');
  f.done();
  await closedWithoutMerge(f, f.tip());
  assert.ok(f.logRows().some((r) => r.kind === 'review-skipped-verdict-only'));
  assert.equal(git('-C', f.repo, 'ls-tree', '-r', '--name-only', f.tip()).includes('docs/measurements/piece-text.json'), false);
});

test('a visual-judgment done on a branch behind the target closes with nothing merged', async (t) => {
  const f = await floor(t, { card: VJ });
  git('-C', f.repo, 'commit', '-q', '--allow-empty', '-m', 'target moved on');
  const tip = f.tip();
  f.done();
  await closedWithoutMerge(f, tip);
  assert.ok(f.logRows().some((r) => r.kind === 'review-skipped-verdict-only'));
});

test('a visual-judgment done that changes source still opens a review card', async (t) => {
  const f = await floor(t, { card: VJ });
  f.work(5);
  f.done();
  await f.waitFor(() => !!f.openReview());
  assert.equal(f.logRows().filter((r) => r.kind === 'review-skipped-verdict-only').length, 0);
  assert.notEqual(f.card().merge, false);
});

test('a visual-judgment done with no resolvable branch opens a review card', async (t) => {
  const f = await floor(t, { card: VJ, noBranch: true });
  f.done();
  await f.waitFor(() => !!f.openReview());
  assert.equal(f.logRows().filter((r) => r.kind === 'review-skipped-verdict-only').length, 0);
});

test('a code card with an empty diff is not treated as verdict-only', async (t) => {
  const f = await floor(t);
  f.done();
  await f.waitFor(() => !!f.openReview() || f.card().status === 'done');
  assert.equal(f.logRows().filter((r) => r.kind === 'review-skipped-verdict-only').length, 0);
  assert.notEqual(f.card().merge, false);
});
