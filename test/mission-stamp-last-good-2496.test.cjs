'use strict';

// Card 2496: stampMissionFired wrote the file but left the last-good copy at the older
// lastFiredAt, so a fallback after a bad config write restored an old stamp and a mission
// that had already fired could fire again early.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'md-mission-lastgood-'));
const electron = require.resolve('electron');
require.cache[electron] = { id: electron, filename: electron, loaded: true, exports: { app: { getPath: () => userData } } };

const { writeConfig, readConfig, onConfigWritten, stampMissionFired, configPath } = loadTs('src/main/config.ts');

test.after(() => fs.rmSync(userData, { recursive: true, force: true }));

const mission = (id, extra = {}) => ({ id, label: id, intervalMs: 3_600_000, to: 'god', body: 'b', enabled: true, ...extra });
const firedAt = (id) => readConfig().missions.find((m) => m.id === id).lastFiredAt;

test('a fallback to the last-good copy keeps a stamp written after the last read', () => {
  writeConfig({ missions: [mission('m1', { lastFiredAt: 5 }), mission('m2')] });
  readConfig();
  stampMissionFired('m1', 9000);
  // No read between the stamp and the bad write: the last-good copy is all the fallback has.
  fs.writeFileSync(configPath(), '{ not json', 'utf8');
  assert.equal(firedAt('m1'), 9000, 'the fallback must not restore the older lastFiredAt');
});

test('the last-good refresh runs no config listeners', () => {
  writeConfig({ missions: [mission('m1', { lastFiredAt: 5 })] });
  readConfig();
  const seen = [];
  const off = onConfigWritten((next) => seen.push(next));
  stampMissionFired('m1', 9100);
  off();
  assert.equal(seen.length, 0);
  fs.writeFileSync(configPath(), '[]', 'utf8');
  assert.equal(firedAt('m1'), 9100);
});

test('a stamp for an unknown mission leaves the last-good copy alone', () => {
  writeConfig({ missions: [mission('m1', { lastFiredAt: 7 })] });
  readConfig();
  stampMissionFired('nope', 1);
  fs.writeFileSync(configPath(), 'garbage', 'utf8');
  assert.equal(firedAt('m1'), 7);
});
