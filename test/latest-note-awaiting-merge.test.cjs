'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { latestNoteAwaitingMerge } = loadTs('src/main/mergeNote.ts');

// Only the one-time blocked-card migration still reads this note; live waiting state is the typed review (card 2397).
const SUPERSEDED = '11-20 done, awaiting boss merge\n11-21 06:45 boss standup: nothing to merge (Steamworks-only). Waits on shots.';
const CURRENT = '11-20 started\n11-21 awaiting boss merge, sha abc123';

test('latestNoteAwaitingMerge reads only the last non-empty note line or array entry', () => {
  assert.equal(latestNoteAwaitingMerge(SUPERSEDED), false);
  assert.equal(latestNoteAwaitingMerge(CURRENT), true);
  assert.equal(latestNoteAwaitingMerge(CURRENT + '\n\n  '), true);
  assert.equal(latestNoteAwaitingMerge(['awaiting boss merge', 'nothing to merge here']), false);
  assert.equal(latestNoteAwaitingMerge(['started', 'awaiting boss merge']), true);
  assert.equal(latestNoteAwaitingMerge('03:46 not awaiting boss merge: waits on shots'), false);
  assert.equal(latestNoteAwaitingMerge('no longer awaiting boss merge'), false);
  assert.equal(latestNoteAwaitingMerge(undefined), false);
  assert.equal(latestNoteAwaitingMerge(''), false);
});
