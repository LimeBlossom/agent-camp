'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-hot-paths-'));
const electron = require.resolve('electron');
require.cache[electron] = { id: electron, filename: electron, loaded: true, exports: { app: { getPath: () => userDataDir } } };
test.after(() => rmTree(userDataDir));

const { isCardBlocked, ledgerPositionStats } = loadTs('src/shared/waitingOn.ts');
const { sortOpenCards } = loadTs('src/shared/openCards.ts');
const { memoryWriteConflict } = loadTs('src/main/hiveSendReceipt.ts');
const { readConfig, readConfigField, writeConfig } = loadTs('src/main/config.ts');

const parkedOn = (id, target) => ({ id, status: 'todo', workerWait: { kind: 'card', id: target } });

test('a board of cards parked on other cards is indexed once, not once per card', () => {
  const ledger = [{ id: 'target', status: 'doing' }];
  for (let i = 0; i < 500; i++) ledger.push(parkedOn('c' + i, 'target'));
  const before = ledgerPositionStats.builds;
  for (const c of ledger.slice(1)) assert.equal(isCardBlocked(c, ledger), true);
  sortOpenCards(ledger.slice(1), ledger);
  assert.equal(ledgerPositionStats.builds - before, 1);
});

test('the open check follows the ledger as it changes under the same array', () => {
  const target = { id: 'target', status: 'doing' };
  const waiter = parkedOn('waiter', 'target');
  const ledger = [target, waiter];
  assert.equal(isCardBlocked(waiter, ledger), true);
  target.status = 'done';
  assert.equal(isCardBlocked(waiter, ledger), false, 'a status change on the same object is read live');
  ledger[0] = { id: 'target', status: 'todo' };
  assert.equal(isCardBlocked(waiter, ledger), true, 'a slot replaced in place is read from the array');
  ledger[0] = { id: 'other', status: 'todo' };
  assert.equal(isCardBlocked(waiter, ledger), false, 'a slot that now holds another card no longer answers for the old id');
  ledger[0] = { id: 'target', status: 'todo' };
  assert.equal(isCardBlocked(waiter, ledger), true, 'an id that came back at the same length is found by the full scan');
  assert.equal(isCardBlocked(parkedOn('w2', 'missing'), ledger), false);
});

test('the memory guard reads the log only for a memory write that uses a failure word', () => {
  const agentDir = '/hive/agents/sender';
  let reads = 0;
  const row = JSON.stringify({ kind: 'message', id: 'send-1', to: 'bulbasaur', delivered: ['bulbasaur'] });
  const log = () => { reads++; return ['{"kind":"hook-event","cut short', row, '{"kind":"tasks","count":3}'].join('\n') + '\n'; };
  const write = (content) => "printf '%s' '" + content + "' >> \"$AGENT_DIR/memory.md\"";
  assert.equal(memoryWriteConflict(write('Decided to keep the queue serial.'), agentDir, log), null);
  assert.equal(memoryWriteConflict('cat "$AGENT_DIR/memory.md" | grep failed', agentDir, log), null);
  assert.equal(reads, 0);
  assert.equal(memoryWriteConflict(write('send-1 failed to deliver'), agentDir, log).id, 'send-1', 'a cut-short row of another kind does not hide the delivery');
  assert.equal(reads, 1);
});

test('readConfigField returns the same value as readConfig and follows a write', () => {
  writeConfig({ timeZone: 'America/Chicago' });
  assert.equal(readConfigField('timeZone'), readConfig().timeZone);
  assert.equal(readConfigField('harnessHome'), readConfig().harnessHome);
  writeConfig({ timeZone: 'America/Los_Angeles' });
  assert.equal(readConfigField('timeZone'), 'America/Los_Angeles');
});
