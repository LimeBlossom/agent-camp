'use strict';

// camp-held-work-sweep-reclassifies: a hold that does not say who it waits for is classified by its reason text at the
// next Camp start, so every writer says it.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const SRC = path.join(__dirname, '..', 'src', 'main');

// Converts a pre-hold blocked card on disk: nobody made that hold, so its text is all there is to go by.
const LEGACY = new Set(['autoUnblockDependents.ts']);

test('every bossTriage writer records waitingOn', () => {
  const bare = [];
  for (const file of fs.readdirSync(SRC, { recursive: true })) {
    if (!file.endsWith('.ts') || LEGACY.has(file)) continue;
    fs.readFileSync(path.join(SRC, file), 'utf8').split('\n').forEach((line, i) => {
      // A write stamps `at`; a probe handed to classifyBossHold does not.
      if (/\bbossTriage\s*[:=]\s*\{\s*at\b/.test(line) && !/\bwaitingOn\b/.test(line)) bare.push(`${file}:${i + 1}`);
    });
  }
  assert.deepEqual(bare, []);
});
