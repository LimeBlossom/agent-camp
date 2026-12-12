'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { getEngines, engineFor, parseEngineList, chooseEngine } = loadTs('src/main/engineChoice.ts');

test('retired triage-local alias is absent from the engine registry and parser', () => {
  assert.equal(Object.hasOwn(getEngines(), 'local'), false);
  assert.equal(engineFor('claude', 'triage-local'), undefined);
  assert.deepEqual(parseEngineList(['local', 'claude']), ['claude']);
  assert.equal(chooseEngine(['local'], {}, () => true), null);
});

test('persisted local engine overrides cannot add a launchable engine', () => {
  assert.equal(Object.hasOwn(getEngines({ engines: { local: { provider: 'claude', model: 'triage-local' } } }), 'local'), false);
});
