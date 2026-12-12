'use strict';

// A Boss hold (review with no reviewer) must not survive a pool re-queue, or the card sits in Review with nobody to act.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { cardColumn } = loadTs('src/shared/waitingOn.ts');

const NOW = '2026-12-11T12:00:00Z';
const HOLD = { requestedAt: NOW };

function card(id, extra = {}) {
  return { id, title: 'Card ' + id, status: 'todo', dependsOn: [], priority: 'high', createdAt: NOW, project: 'PokeCamp', kind: 'code', assignment: 'pool', assignee: '', ...extra };
}

async function setup(t, tasks) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-stale-hold-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker1', provider: 'claude', cwd: home, role: 'Developer' });
  hive.setLiveAgentSource(() => ['w1']);
  hive.setPoolWorkerUnavailableSource(() => false);
  hive.writeTasks(tasks);
  const all = () => hive.tasks().tasks;
  return { hive, get: (id) => all().find((x) => x.id === id), all };
}

test('requeuePoolCard clears a Boss hold, so the card leaves Review', async (t) => {
  const { hive, get, all } = await setup(t, [card('c1', { status: 'doing', assignee: 'w1', claimId: 'k', review: HOLD })]);
  assert.equal(hive.requeuePoolCard('c1', 're-queued to pool: w1 not free'), true);
  assert.equal(get('c1').review, undefined);
  assert.equal(cardColumn(get('c1'), all()), 'todo');
});

test('clearStaleReviewHolds clears only unassigned, unclaimed pool cards with a hold and no reviewer', async (t) => {
  const { hive, get } = await setup(t, [
    card('stale', { review: HOLD }),
    card('assigned', { assignee: 'w1', review: HOLD }),
    card('manual', { assignment: 'manual', review: HOLD }),
    card('reviewer', { review: { ...HOLD, by: 'rv', stage: 'reviewer' } }),
    card('done', { status: 'done', review: HOLD }),
  ]);
  assert.deepEqual(hive.clearStaleReviewHolds(), ['stale']);
  assert.equal(get('stale').review, undefined);
  for (const id of ['assigned', 'manual', 'reviewer', 'done']) assert.ok(get(id).review, id + ' keeps its review');
  assert.deepEqual(hive.clearStaleReviewHolds(), [], 'idempotent');
});
