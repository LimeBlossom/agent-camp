'use strict';

// Card lol2ts: a stuck-escalator hold types nothing, so the stall ladder's todo nudge must report undelivered
// while TodoNudger's own call still gets true (it latches the held set).

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { indexSource } = require('../test-support/main-source.cjs');

const src = indexSource();

test('sendTodoNudge answers false to the ladder on a hold, true to TodoNudger', () => {
  assert.match(src, /stuckEscalator\.holds\(agentId, open\)\) return !opts\.ladder;/);
});

test('only the ladder delivery passes ladder: true; TodoNudger and manual calls do not', () => {
  assert.match(src, /sendTodo: \(id, cards\) => sendTodoNudge\(id, cards, \{ ladder: true \}\)/);
  assert.match(src, /nudge: \(agentId, cards\) => sendTodoNudge\(agentId, cards\),/);
  assert.equal((src.match(/ladder: true/g) ?? []).length, 1);
});
