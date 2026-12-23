'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');
const { heldTerminalPids } = loadTs('src/main/procKill.ts');

// Children of a live hive host, 2026-12-22, plus an agent of another session.
const PS = [
  '2946641 2946091 2944970 ?',
  '2946840 2946091 2946840 ?',
  '2950505 2946091 2950505 pts/2',
  '2958609 2946091 2958609 pts/0',
  '3015961 2946091 3015961 ?',
  '1885171 1883600 1883600 pts/4',
  '1489322 1716128 1489322 pts/5'
].join('\n');

test('only the host\'s own terminals are listed: no helper, crash guard, display or other session', () => {
  assert.deepEqual(heldTerminalPids(2946091, PS), [2950505, 2958609]);
});

test('no host pid lists nothing', () => {
  assert.deepEqual(heldTerminalPids(undefined, PS), []);
});
