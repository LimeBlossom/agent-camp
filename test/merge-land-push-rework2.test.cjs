'use strict';

/** Card 2232 rework 2: land deps default in production, the ff-route ASK ME is deferred, a push failure with no ASK ME inputs is loud. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

const hive = fs.readFileSync('src/main/hive.ts', 'utf8');
const ff = fs.readFileSync('src/main/harnessFfMerge.ts', 'utf8');
const camp = fs.readFileSync('src/main/campTools.ts', 'utf8');

test('every handleHarnessFfMerge call takes deps that always carry land', () => {
  assert.doesNotMatch(hive, /handleHarnessFfMerge\([^)]*this\.ffMergeDeps,/);
  assert.match(hive, /private ffDeps\(\)[\s\S]{0,200}land: this\.ffMergeDeps\?\.land \?\? this\.ffLandDeps\(\)/);
});

test('the ff routes defer their ASK ME and flush it after the card patch', () => {
  assert.match(hive, /private ffLandDeps\(\)[\s\S]{0,200}this\.deferredAsks\.push/);
  assert.match(hive, /recordAutoMergeSuccess\([^)]*\): void \{\s*try \{[\s\S]{0,400}flushDeferredAsks/);
});

test('the ff merge outcome carries the push state', () => {
  assert.match(ff, /land\?: LandOutcome/);
  assert.match(ff, /\.\.\.\(land \? \{ land \} : \{\}\)/);
});

test('merge tool: a failed push without card, hiveRoot or outbox reports askError', () => {
  assert.match(camp, /else if \(pushed\.push === 'failed'\)[\s\S]{0,300}askError = /);
});
