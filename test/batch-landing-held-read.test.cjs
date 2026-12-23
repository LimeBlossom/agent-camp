'use strict';

// A batch member whose done is set aside only while its symptom-check head read is in flight has not gone: the lane
// stays held so the next member does not read the target before it lands. A hold with a real reason still releases.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { until, cardOf, batchOfThree } = require('../test-support/batch-verdict-landing-931-fixture.cjs');

function holdAside(f, b, extra) {
  // The head read has not answered on this pass, so the replay pass leaves the done set aside.
  f.hive.replayPieceHeldDones = () => 0;
  const full = f.fulls[b];
  const archived = `${full}.held`;
  fs.renameSync(full, archived);
  f.hive.loadPieceHeldDones();
  f.hive.pieceHeldDones.set(cardOf(b), { from: 'w1', full, archived, piece: 'symptomCheck', ...extra });
  return { full, archived };
}

test('done held for a pending head read keeps the suite lane held', async (t) => {
  const f = await batchOfThree(t);
  const { full, archived } = holdAside(f, 'w/a', { readPending: true });
  f.sweep();
  await f.hive.routeSettled();
  assert.equal(await f.laneHeld(), 'pending', 'the held done is coming back: its landing still holds the lane');
  assert.equal(f.started('w/b'), 0, 'w/b must not read the target before w/a lands');
  assert.ok(!f.kinds('suite-queue-state-dropped').some((e) => e.branch === 'w/a' && e.reason === 'file-gone'));
  f.hive.pieceHeldDones.delete(cardOf('w/a'));
  fs.renameSync(archived, full);
  f.merge('w/a');
  await until(() => f.results['w/b']);
  assert.deepEqual(f.kinds('camp-batch-verdict-used').map((e) => e.branch), ['w/b']);
});

test('done held for a missing symptom check still releases the suite lane', async (t) => {
  const f = await batchOfThree(t);
  holdAside(f, 'w/a', { reason: 'card w/a fixes a reported defect' });
  f.sweep();
  await until(() => f.started('w/b') === 1);
  assert.ok(f.kinds('suite-queue-state-dropped').some((e) => e.branch === 'w/a' && e.reason === 'file-gone'));
});
