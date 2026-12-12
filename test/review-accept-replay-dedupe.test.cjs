'use strict';

// replayReviewedDone runs at every Camp start for each accepted card still waiting to merge: the replayed done must
// replace the one already queued, not pile up beside it (2026-12-09: 667 queued dones across three worker outboxes).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');

test('replaying an accepted done twice leaves one queued done for the card', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-replay-dedupe-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  hive.stopRouter?.();
  hive.writeTasks([{ id: 'card-1', title: 'Accepted', assignee: 'w1', status: 'blocked', project: 'WWR', dependsOn: [], createdAt: '2026-12-09T00:00:00.000Z' }]);
  const outbox = path.join(home, 'hive', 'agents', 'w1', 'outbox');
  const queued = () => (fs.existsSync(outbox) ? fs.readdirSync(outbox).filter((f) => f.startsWith('review-accepted-')) : []);
  hive.replayReviewedDone('card-1');
  await new Promise((r) => setTimeout(r, 5));
  hive.replayReviewedDone('card-1');
  assert.deepEqual(queued(), ['review-accepted-card-1.json']);
  const msg = JSON.parse(fs.readFileSync(path.join(outbox, 'review-accepted-card-1.json'), 'utf8'));
  assert.equal(msg.act, 'done');
  assert.equal(msg.cardId, 'card-1');
});
