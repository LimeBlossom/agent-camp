'use strict';

/** Card camp-low-disk-guard: config.json `lowDisk`, beside scratchCleanup. */

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const settings = (raw) => loadTs('src/shared/lowDisk.ts').lowDiskSettings(raw);
const DEFAULTS = { enabled: true, cacheBelowGb: 300, holdBelowGb: 100, checkMinutes: 5, cacheWaitHours: 0.5, alertCommand: null };

test('lowDisk settings use their defaults when unset', () => {
  for (const raw of [undefined, null, {}, 'on', []]) assert.deepEqual(settings(raw), DEFAULTS);
});

test('valid lowDisk settings are used', () => {
  const raw = { enabled: false, cacheBelowGb: 400, holdBelowGb: 150, checkMinutes: 1, cacheWaitHours: 1, alertCommand: ['post', 'Camp: {message}'] };
  assert.deepEqual(settings(raw), raw);
});

test('each bad lowDisk value falls back to its default', () => {
  const bad = {
    enabled: ['false', 0, null],
    cacheBelowGb: ['400', NaN, Infinity, -5, 0, null],
    holdBelowGb: ['50', NaN, Infinity, -5, 0, null],
    checkMinutes: ['5', NaN, 0, 0.5, 61, -1, null],
    cacheWaitHours: ['1', NaN, 0, 0.25, 24 * 30 + 1, null],
    alertCommand: ['post {message}', [], ['post'], ['post', 5, '{message}'], null]
  };
  for (const [key, values] of Object.entries(bad)) {
    for (const v of values) assert.deepEqual(settings({ [key]: v }), DEFAULTS, `${key} = ${String(v)}`);
  }
  assert.equal(settings({ cacheBelowGb: 'x', checkMinutes: 10 }).checkMinutes, 10, 'one bad value leaves the others alone');
});

test('lowDisk limits out of order both use their defaults', () => {
  for (const raw of [{ cacheBelowGb: 100, holdBelowGb: 200 }, { cacheBelowGb: 200, holdBelowGb: 200 }, { holdBelowGb: 350 }, { cacheBelowGb: 80 }]) {
    const s = settings(raw);
    assert.deepEqual([s.cacheBelowGb, s.holdBelowGb], [300, 100], JSON.stringify(raw));
  }
});
