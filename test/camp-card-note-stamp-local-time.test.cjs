'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { HiveManager } = loadTs('src/main/hive.ts');
const { setAgentTimeZoneReader } = loadTs('src/main/agentTime.ts');

// Asia/Kolkata is UTC+5:30 with no DST, and is not the zone of any machine Camp runs on, so a
// stamp that ignores the configured zone cannot pass by matching the machine's own zone.
const INSTANT = '2026-12-05T15:24:00.000Z';
const KOLKATA = 'Asia/Kolkata';
const LOCAL_STAMP = '2026-12-05 20:54 GMT+5:30';

function hiveRig(t, { zone = KOLKATA } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'camp-card-stamp-tz-'));
  const hive = new HiveManager(() => dir);
  hive.ensureHive();
  // The configured zone is what config.ts registers in the app; here it is pinned directly.
  setAgentTimeZoneReader(() => zone);
  // Every stamp reads the clock with new Date(): freeze it at INSTANT so the rendered text is exact.
  t.mock.timers.enable({ apis: ['Date'], now: new Date(INSTANT) });
  t.after(async () => {
    setAgentTimeZoneReader(null);
    try { await hive.flushCommits(); } finally { rmTree(dir); }
  });
  return hive;
}

function lastNoteLine(hive, id) {
  const card = hive.tasks().tasks.find(c => c.id === id);
  return card.notes.split('\n').at(-1);
}

test('appendCardNote stamps the note in the configured local zone, not UTC', t => {
  const hive = hiveRig(t);
  hive.writeTasks([{ id: 'card', title: 'Card', assignee: 'w', status: 'doing', dependsOn: [] }]);
  hive.appendCardNote('card', 'Boss restarted w');
  assert.equal(lastNoteLine(hive, 'card'), `${LOCAL_STAMP} Boss restarted w`);
  assert.doesNotMatch(lastNoteLine(hive, 'card'), /15:24/, 'not the UTC clock');
});

test('markJobWaiting stamps the job note in the configured local zone (card 2493)', t => {
  const hive = hiveRig(t);
  hive.writeTasks([{ id: 'card', title: 'Card', assignee: 'w', status: 'doing', notes: 'older', dependsOn: [] }]);
  assert.equal(hive.markJobWaiting('card', 'w', 'job j1 queued'), true);
  const card = hive.tasks().tasks.find(c => c.id === 'card');
  assert.ok(card.unityBroker, 'the job holds the card');
  assert.equal(card.notes.split('\n').at(-1), `${LOCAL_STAMP} job j1 queued`);
  assert.match(card.notes, /^older\n/);
});

test('parkAgentCards stamps the park note in the configured local zone', t => {
  const hive = hiveRig(t);
  hive.writeTasks([{ id: 'card', title: 'Card', assignee: 'w', status: 'doing', dependsOn: [] }]);
  assert.deepEqual(hive.parkAgentCards('w', 'wrap-up parked'), ['card']);
  const card = hive.tasks().tasks.find(c => c.id === 'card');
  assert.ok(card.parkedAt);
  assert.equal(card.notes.split('\n').at(-1), `${LOCAL_STAMP} wrap-up parked`);
});

test('a second zone renders the same instant with its own label', t => {
  const hive = hiveRig(t, { zone: 'America/Los_Angeles' });
  hive.writeTasks([{ id: 'card', title: 'Card', assignee: 'w', status: 'doing', dependsOn: [] }]);
  hive.appendCardNote('card', 'note');
  assert.equal(lastNoteLine(hive, 'card'), '2026-12-05 07:24 PST note');
});
