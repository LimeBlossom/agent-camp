'use strict';

// replayReviewedDone runs at every Camp start for each accepted card still waiting to merge: the replayed done must
// replace the one already queued, not pile up beside it (2026-12-09: 667 queued dones across three worker outboxes).

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { memoryHive } = require('../test-support/memory-hive.cjs');


test('replaying an accepted done twice leaves one queued done for the card', async (t) => {
  const mh = memoryHive();
  const { hive, home } = mh;
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  hive.stopRouter?.();
  hive.writeTasks([{ id: 'card-1', title: 'Accepted', assignee: 'w1', status: 'blocked', project: 'WWR', dependsOn: [], createdAt: '2026-12-09T00:00:00.000Z' }]);
  const outbox = path.join(home, 'hive', 'agents', 'w1', 'outbox');
  const queued = () => (mh.store.exists(outbox) ? mh.store.readdir(outbox).filter((f) => f.startsWith('review-accepted-')) : []);
  hive.replayReviewedDone('card-1');
  // The memory store stamps every write with a fresh mtime, so no real wait separates the two replays.
  hive.replayReviewedDone('card-1');
  assert.deepEqual(queued(), ['review-accepted-card-1.json']);
  const msg = JSON.parse(mh.store.readText(path.join(outbox, 'review-accepted-card-1.json')));
  assert.equal(msg.act, 'done');
  assert.equal(msg.cardId, 'card-1');
});
