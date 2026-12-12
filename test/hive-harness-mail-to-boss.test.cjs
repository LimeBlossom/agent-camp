'use strict';

/**
 * Worker mail addressed to "harness" is not an agent id, so it used to fall
 * through to the no-inbox drop and bounce to the Boss as "[undeliverable]".
 * A worker replying to a harness dispatch (for example a rebuild onto
 * lime/local) sends its inform or done to "harness". That mail belongs to the
 * Boss, so "harness" resolves to the orchestrator exactly as "boss" does.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');

async function floor(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-harness-to-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Michael', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'jim-1', name: 'Jim', provider: 'claude', cwd: home });
  return { home, hive };
}

const entries = (hive, kind) => hive.logTail(500).filter((e) => e.kind === kind);

test('an inform to "harness" reaches the Boss, not an undeliverable bounce', async (t) => {
  const { hive } = await floor(t);

  hive.send({ to: 'harness', act: 'inform', subject: 'rebased onto lime/local', body: 'done' }, 'jim-1');

  const got = hive.inbox('god-1');
  assert.equal(got.length, 1, 'the Boss receives the worker reply');
  assert.equal(got[0].subject, 'rebased onto lime/local', 'the subject is the worker subject, not a bounce');
  assert.equal(got[0].body, 'done');
  assert.equal(entries(hive, 'drop').length, 0, 'nothing is dropped');
  assert.equal(hive.inbox('jim-1').length, 0);
});

test('a done to "harness" is logged as delivered to the Boss', async (t) => {
  const { hive } = await floor(t);

  hive.send({ to: 'harness', act: 'done', subject: 'finished' }, 'jim-1');

  const [msg] = entries(hive, 'message');
  assert.deepEqual(msg.delivered, ['god-1'], 'the log names the Boss as the delivered target');
  assert.equal(entries(hive, 'drop').filter((e) => e.reason === 'no-inbox').length, 0);
});
