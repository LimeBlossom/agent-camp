'use strict';

/** A card whose branch a live agent's worktree holds waits for that agent instead of being reclaimed by the pool every pass. */

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { branchHeldWaitEnds } = loadTs('src/main/cardClone.ts');
const { computeWaitingOn, isCardBlocked, waitLabel } = loadTs('src/shared/waitingOn.ts');

const B = 'grookey/task-854';
const held = { holder: 'bulbasaur', path: '/scratch/bulbasaur/repo-854', branch: B, since: '2026-12-14T23:56:00Z' };

test('a branch-held wait blocks the card and names the holder', () => {
  const card = { id: '854', status: 'todo', assignment: 'pool', branchHeldWait: held };
  const w = computeWaitingOn(card, [card]).find((x) => x.kind === 'branch-held');
  assert.deepEqual(w, { kind: 'branch-held', holder: 'bulbasaur', path: held.path, since: held.since });
  assert.equal(isCardBlocked(card, [card]), true);
  assert.equal(waitLabel(w), 'branch held by bulbasaur');
});

test('a card without the wait is not blocked by it', () => {
  const card = { id: '854', status: 'todo', assignment: 'pool' };
  assert.equal(isCardBlocked(card, [card]), false);
});

test('the wait holds while the holder is mid-turn and Camp cannot tell where, and ends when its turn is elsewhere', () => {
  const ends = (session, folderOpen) => branchHeldWaitEnds({ path: held.path, checkedOut: B, live: { card: 'other', atRest: false, atRestKnown: true, session }, queuedUnity: 0, folderOpen }, B, '854');
  const elsewhere = { card: 'other', cwds: ['/scratch/bulbasaur/other'] };
  assert.equal(ends(undefined, () => 'free'), false);
  assert.equal(ends(elsewhere, () => 'unknown'), false);
  assert.equal(ends(elsewhere, () => 'using'), false);
  assert.equal(ends({ card: 'other', cwds: [held.path] }, () => 'free'), false);
  assert.equal(ends(elsewhere, () => 'free'), true);
});

test('the wait holds while the holder is at rest on this same card', () => {
  assert.equal(branchHeldWaitEnds({ checkedOut: B, live: { card: '854', atRest: true, atRestKnown: true }, queuedUnity: 0 }, B, '854'), false);
});

test('the wait ends when the holder is at rest on another card', () => {
  assert.equal(branchHeldWaitEnds({ checkedOut: B, live: { card: 'other', atRest: true, atRestKnown: true }, queuedUnity: 0 }, B, '854'), true);
});

test('the wait ends when the holder is no longer live', () => {
  assert.equal(branchHeldWaitEnds({ checkedOut: B, live: null, queuedUnity: 0 }, B, '854'), true);
});

test('the wait ends when the worktree is gone or off the branch', () => {
  const live = { card: 'other', atRest: false, atRestKnown: true };
  assert.equal(branchHeldWaitEnds({ checkedOut: null, live, queuedUnity: 0 }, B, '854'), true);
  assert.equal(branchHeldWaitEnds({ checkedOut: 'HEAD', live, queuedUnity: 0 }, B, '854'), true);
});

test('the wait holds while a Unity run is queued there, whatever the holder does, and ends with the run', () => {
  const live = { card: 'other', atRest: true, atRestKnown: true };
  assert.equal(branchHeldWaitEnds({ checkedOut: B, live, queuedUnity: 1 }, B, '854'), false);
  assert.equal(branchHeldWaitEnds({ checkedOut: B, live: null, queuedUnity: 1 }, B, '854'), false);
  assert.equal(branchHeldWaitEnds({ checkedOut: B, live, queuedUnity: 0 }, B, '854'), true);
  assert.equal(branchHeldWaitEnds({ checkedOut: 'HEAD', live, queuedUnity: 1 }, B, '854'), true);
});
