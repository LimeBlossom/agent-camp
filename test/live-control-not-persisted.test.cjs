'use strict';

// A halt pressed once must not come back from the saved roster after every restart.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { withoutLiveControl } = loadTs('src/renderer/src/store/liveControl.ts');

test('a saved or reloaded agent drops halted and toolsBlocked and keeps everything else', () => {
  const saved = { id: 'charmander-1', name: 'Charmander', status: 'idle', halted: true, toolsBlocked: true, note: 'x' };
  const out = withoutLiveControl(saved);
  assert.deepEqual(out, { id: 'charmander-1', name: 'Charmander', status: 'idle', note: 'x' });
  assert.equal(saved.halted, true, 'the live agent object is not mutated');
});

test('the roster store strips control flags on every save and load path', () => {
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '../src/renderer/src/store/store.ts'), 'utf8');
  assert.equal((src.match(/return withoutLiveControl\(rest\)/g) || []).length, 2, 'slimAgents and persistRestorable');
  assert.equal((src.match(/\.map\(withoutLiveControl\)/g) || []).length, 2, 'both persistedSlice branches');
});
