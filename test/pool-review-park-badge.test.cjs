'use strict';

// Card snip-20261209-145142: each developer's agent-bar badge read 28-31 because it counted every card in
// status 'doing', including the dones parked for review or for the Camp merge suite. A parked card is in the
// blocked column, the pool already lets the worker claim past it, and the badge must count only held work.
// The same cards each had ~10 queued replay files (review-accepted-<card>-<ts>.json from before 69553452f),
// so every Camp start queued ten Camp suites per accepted card.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { cardTagsFor } = loadTs('src/shared/agentCurrentCard.ts');
const { cardColumn } = loadTs('src/shared/waitingOn.ts');
const { planPoolClaim } = loadTs('src/main/poolAssignment.ts');
const { HiveManager } = loadTs('src/main/hive.ts');

const W = 'tepig';
const AT = '2026-12-09T14:00:00.000Z';
const pooled = (id, extra = {}) => ({ id, title: id, status: 'doing', assignee: W, assignment: 'pool', project: 'PokeCamp', kind: 'code', createdAt: AT, updatedAt: AT, ...extra });
// The two parks a worker's done leaves: queued behind the Camp suite for merge review, and with the reviewer agent.
const atSuite = (id) => pooled(id, { review: { by: 'sprig', requestedAt: AT, stage: 'merge-review' }, verifying: { branch: `${W}/${id}`, since: AT } });
const atReviewer = (id) => pooled(id, { review: { by: 'sprig', requestedAt: AT, stage: 'reviewer', reviewCard: `rv-${id}` } });
const NEXT = { id: 'next', title: 'Next', status: 'todo', assignment: 'pool', project: 'PokeCamp', kind: 'code', priority: 'normal', createdAt: AT };
const worker = { id: W, dormant: true, restorable: true, kinds: ['code'], projects: ['PokeCamp'] };

test('a done parked for review or the merge suite is in the review or merge queue column, not doing', () => {
  const cards = [atSuite('a'), atReviewer('b')];
  assert.equal(cardColumn(cards[0], cards), 'merging');
  assert.equal(cardColumn(cards[1], cards), 'review');
});

test('the badge counts only the card the worker holds, not its parked dones', () => {
  const cards = [atSuite('a'), atReviewer('b'), atSuite('c'), pooled('held')];
  const tags = cardTagsFor(cards, [{ id: W, status: 'working' }]);
  assert.deepEqual(tags[W].ids, ['held']);
});

test('worker sends done, review not yet run: badge drops and the worker can claim the next card', () => {
  const before = [pooled('a'), NEXT];
  assert.equal(cardTagsFor(before, [{ id: W, status: 'working' }])[W].ids.length, 1);
  assert.equal(planPoolClaim(before, { workers: [worker] }), null, 'a held doing card keeps the worker busy');
  for (const [parked, column] of [[atSuite('a'), 'merging'], [atReviewer('a'), 'review']]) {
    const after = [parked, NEXT];
    assert.equal(cardColumn(parked, after), column);
    assert.equal(cardTagsFor(after, [{ id: W, status: 'idle' }])[W], undefined, 'an idle worker with only parked dones shows no card');
    assert.deepEqual(cardTagsFor(after, [{ id: W, status: 'working' }])[W]?.ids ?? [], ['a'], 'a working agent still shows its latest card, with no count');
    assert.equal(planPoolClaim(after, { workers: [worker] })?.cardId, 'next');
  }
});

test('replaying an accepted done archives the timestamped copies older builds left beside it', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-replay-leftovers-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  hive.stopRouter?.();
  hive.writeTasks([{ id: 'card-1', title: 'Accepted', assignee: 'w1', status: 'doing', project: 'WWR', dependsOn: [], createdAt: AT }]);
  const outbox = path.join(home, 'hive', 'agents', 'w1', 'outbox');
  fs.mkdirSync(outbox, { recursive: true });
  const old = ['review-accepted-card-1-1796825409769.json', 'review-accepted-card-1-1796828560525.json'];
  const unrelated = ['review-accepted-card-10.json', 'review-accepted-card-10-1796825409769.json', 'done-card-1.json'];
  for (const f of [...old, ...unrelated]) fs.writeFileSync(path.join(outbox, f), JSON.stringify({ to: 'boss', act: 'done', cardId: 'x' }));
  hive.replayReviewedDone('card-1');
  const left = fs.readdirSync(outbox).filter((f) => f.endsWith('.json')).sort();
  assert.deepEqual(left, ['done-card-1.json', 'review-accepted-card-1.json', 'review-accepted-card-10-1796825409769.json', 'review-accepted-card-10.json']);
  const sent = fs.readdirSync(path.join(outbox, '.sent')).sort();
  assert.deepEqual(sent, old.map((f) => `superseded-${f}`).sort());
});
