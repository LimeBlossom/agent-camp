'use strict';

// Card 919: review strands. (1) a kind-review card never waits on review; (2) a held done is not dropped while its card
// is stored todo waiting on review.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { handedOffWait } = loadTs('src/shared/settleHandoff.ts');
const { symptomHoldSweep } = loadTs('src/main/symptomHold.ts');

test('a kind-review card holding a review field does not wait on review', () => {
  assert.equal(handedOffWait({ kind: 'review', review: { requestedAt: 'x' } }), false);
  assert.equal(handedOffWait({ kind: 'review', verifying: { since: 'x' } }), false);
  assert.equal(handedOffWait({ kind: 'code', review: { requestedAt: 'x' } }), true);
});

async function hive(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-919-'));
  t.after(() => rmTree(home));
  const h = new HiveManager(() => home);
  await h.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await h.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  return h;
}

const base = { assignee: 'w1', project: 'PokeCamp', dependsOn: [], createdAt: '2026-12-15T00:00:00Z', brief: '', notes: '' };

test('startup sweep clears a review wait stamped on a kind-review card', async (t) => {
  const h = await hive(t);
  h.writeTasks([
    { ...base, id: 'rv-1', title: 'Review: x', kind: 'review', status: 'todo', assignee: '', review: { requestedAt: 'x' }, handedOff: { at: '2026-12-13T00:00:00Z', by: 'w1' }, reviewOf: { card: 'c-1' } },
    { ...base, id: 'c-1', title: 'x', kind: 'code', status: 'todo', review: { requestedAt: 'x' }, handedOff: { at: '2026-12-13T00:00:00Z', by: 'w1' } }
  ]);
  const swept = h.sweepReviewCardWaits();
  assert.deepEqual(swept, ['rv-1']);
  const led = h.readLedger();
  assert.equal(led.find((c) => c.id === 'rv-1').handedOff, undefined);
  assert.equal(led.find((c) => c.id === 'rv-1').review, undefined);
  assert.ok(led.find((c) => c.id === 'c-1').handedOff, 'a code card keeps its hand-off');
  assert.deepEqual(h.sweepReviewCardWaits(), [], 'idempotent');
});

test('the hand-off migration never stamps a kind-review card', async (t) => {
  const h = await hive(t);
  h.writeTasks([{ ...base, id: 'rv-2', title: 'Review: y', kind: 'review', status: 'doing', review: { requestedAt: 'x' }, reviewOf: { card: 'c-2' } }]);
  h.migrateHandedOffDoingCards();
  const c = h.readLedger().find((x) => x.id === 'rv-2');
  assert.equal(c.status, 'doing');
  assert.equal(c.handedOff, undefined);
});

test('a held symptom done survives while its card is stored todo waiting on review', () => {
  const held = { from: 'w1', piece: 'symptomCheck', full: 'f', archived: 'a', heldAt: new Date().toISOString() };
  const fake = { registry: () => ({}), send() {}, appendLog() {} };
  const waiting = { id: 'c', status: 'todo', review: { requestedAt: 'x' }, handedOff: { at: 'x', by: 'w1' } };
  assert.notEqual(symptomHoldSweep.call(fake, 'c', held, waiting), 'drop');
  assert.equal(symptomHoldSweep.call(fake, 'c', held, { id: 'c', status: 'todo' }), 'drop', 'a sent-back card still drops');
});
