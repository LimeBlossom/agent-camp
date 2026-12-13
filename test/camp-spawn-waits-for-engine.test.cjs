'use strict';

// A spawn request whose only reason for failing is quota (engine installed, not refused)
// is parked and started when that engine's meter drops under the request's cap.
// An uninstalled or refused engine is still rejected.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { indexSource } = require('../test-support/main-source.cjs');

const REPO = path.join(__dirname, '..');
const { chooseSpawnEngine } = loadTs('src/main/engineChoice.ts');
const { SpawnParking } = loadTs('src/main/spawnParking.ts');

const installed = () => true;
const notRefused = () => false;

test('quota-only: codex at its cap is parked, not rejected', () => {
  const r = chooseSpawnEngine([{ engine: 'codex', maxPercent: 90 }], { codex: 100 }, installed, notRefused);
  assert.ok('wait' in r, JSON.stringify(r));
  assert.ok(!('error' in r));
  assert.match(r.wait, /codex/);
});

test('capacity returns: the same request now picks codex', () => {
  const r = chooseSpawnEngine([{ engine: 'codex', maxPercent: 90 }], { codex: 40 }, installed, notRefused);
  assert.equal(r.choice.engine.id, 'codex');
});

test('uninstalled engine is still rejected', () => {
  const r = chooseSpawnEngine([{ engine: 'codex', maxPercent: 90 }], { codex: 100 }, () => false, notRefused);
  assert.ok('error' in r && !('wait' in r), JSON.stringify(r));
  assert.match(r.error, /installed/);
});

test('refused engine is still rejected', () => {
  const r = chooseSpawnEngine([{ engine: 'codex', maxPercent: 90 }], { codex: 100 }, installed, () => true);
  assert.ok('error' in r && !('wait' in r), JSON.stringify(r));
});

test('one engine uninstalled, the other capped: parked for the one that can come back', () => {
  const only = (p) => p === 'codex';
  const r = chooseSpawnEngine([{ engine: 'codex', maxPercent: 50 }, 'claude'], { codex: 80 }, only, notRefused);
  assert.ok('wait' in r, JSON.stringify(r));
});

test('parking mails the Boss once when parked and once when started, spawning once', () => {
  const p = new SpawnParking();
  assert.equal(p.park('/q/req.json'), true, 'first park mails');
  assert.equal(p.park('/q/req.json'), false, 'each retry tick stays silent');
  assert.equal(p.park('/q/req.json'), false);
  assert.equal(p.started('/q/req.json'), true, 'start after a park mails');
  assert.equal(p.started('/q/req.json'), false, 'and only once');
  assert.equal(p.started('/q/never-parked.json'), false, 'a request that never waited sends no started mail');
});

test('a request dropped while parked is forgotten, so a resubmit mails again', () => {
  const p = new SpawnParking();
  p.park('/q/a.json');
  p.forget('/q/a.json');
  assert.equal(p.started('/q/a.json'), false);
  assert.equal(p.park('/q/a.json'), true);
});

test('wiring: processSpawnRequest parks on wait and mails through the parking tracker', () => {
  const src = indexSource();
  assert.match(src, /'wait' in chosen/);
  assert.match(src, /spawnParking\.park\(filePath\)/);
  assert.match(src, /spawnParking\.started\(filePath\)/);
});
