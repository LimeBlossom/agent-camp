'use strict';

/**
 * Race: the checkpoint's "implement now" mail reached the OLD session while the restart
 * waited for a quiet point; the fresh session then woke with no card. Pins both fixes.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { hiveSource, indexSource } = require('../test-support/main-source.cjs');

const { restartVerdict, createCheckpointMail } = loadTs('src/main/restartGuard.ts');
const read = (rel) => readFileSync(join(__dirname, '..', rel), 'utf8');

test('a restart with no open card left is cancelled and says why', () => {
  const v = restartVerdict('bulbasaur', { from: 'sonnet', to: 'sonnet' }, undefined);
  assert.equal(v.run, false);
  assert.equal(v.logRow.kind, 'restart-cancelled');
  assert.equal(v.logRow.agentId, 'bulbasaur');
  assert.match(v.reason, /no todo or doing card/);
});

test('a restart with an open card runs', () => {
  assert.deepEqual(restartVerdict('bulbasaur', { from: 'a', to: 'b' }, 'c1'), { run: true });
});

test('the god with no open card still restarts', () => {
  assert.deepEqual(restartVerdict('god', { from: 'a', to: 'b' }, undefined, 'god'), { run: true });
  assert.equal(restartVerdict('bulbasaur', { from: 'a', to: 'b' }, undefined, 'god').run, false);
});

test('the checkpoint mail is sent only on release, once, and never after a drop', () => {
  const sent = [];
  const m = createCheckpointMail((id) => sent.push(id));
  m.hold('a', 'c1');
  assert.deepEqual(sent, []);
  m.release('a'); m.release('a');
  assert.deepEqual(sent, ['c1']);
  m.hold('b', 'c2'); m.drop('b'); m.release('b');
  assert.deepEqual(sent, ['c1']);
});

test('settling the checkpoint no longer mails; sendCheckpointMail does', () => {
  const hive = hiveSource();
  const settle = hive.slice(hive.indexOf('settleTestsCheckpoint(cardId'), hive.indexOf('sendCheckpointMail(cardId'));
  assert.ok(!settle.includes('CHECKPOINT passed'), 'settle must not send the mail');
  assert.ok(hive.includes('CHECKPOINT passed'));
});

test('the limitSwitch handler consults the verdict and releases the mail after the restart', () => {
  const idx = indexSource();
  const h = idx.slice(idx.indexOf("ipcMain.handle('hive:limitSwitch'"));
  const body = h.slice(0, h.indexOf('\n});'));
  assert.ok(body.includes('restartVerdict('));
  assert.ok(body.includes('checkpointMail.release(agentId)'));
  assert.ok(body.includes('checkpointMail.drop(agentId)'));
});
