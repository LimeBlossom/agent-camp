'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');
const { getEngines, getEngineThresholds, parseEngineList, chooseEngine, limitSwitchPick, readEngine } = loadTs('src/main/engineChoice.ts');

test('engine config cannot replace IDs or admit prototype names and invalid providers', () => {
  assert.deepEqual(parseEngineList(['__proto__', 'constructor', 'toString']), []);
  assert.deepEqual(parseEngineList(['agy-argon']), ['agy'], 'the retired Argon engine maps to agy');
  const table = getEngines({ engines: { agy: { id: 'rogue', provider: 'rogue' } } });
  assert.equal(table.agy.id, 'agy');
  assert.equal(table.agy.provider, 'antigravity');
  assert.equal(chooseEngine(['rogue', 'constructor'], {}, () => true), null);
});

test('invalid thresholds fall back while zero margin and reset discount remain valid', () => {
  assert.deepEqual(getEngineThresholds({ engineThresholds: { fullPercent: 101, headroomMargin: -1, resetSoonMs: NaN } }), getEngineThresholds());
  assert.deepEqual(getEngineThresholds({ engineThresholds: { fullPercent: 0, headroomMargin: 0, resetSoonMs: 0 } }), { fullPercent: 85, headroomMargin: 0, resetSoonMs: 0 });
});

test('configured full cutoff also governs full-window reset and limit switching', () => {
  const reading = readEngine([{ percent: 88, resetsAtMs: 10_000_000 }], 0, { thresholds: { fullPercent: 90 } });
  assert.equal(reading.roomAtMs, undefined);
  const cands = [{ engine: 'agy', label: 'agy' }, { engine: 'codex', label: 'codex' }];
  const readings = { agy: { percent: 88 }, codex: { percent: 80 } };
  assert.equal(limitSwitchPick(cands, readings, 0).index, 1);
  assert.equal(limitSwitchPick(cands, readings, 0, { thresholds: { fullPercent: 90 } }).index, 0);
});
