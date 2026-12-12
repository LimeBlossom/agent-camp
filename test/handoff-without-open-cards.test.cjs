'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');
const { withoutOpenCards } = loadTs('src/main/handoff.ts');

test('the start-packet handoff drops the Open cards section and keeps the rest', () => {
  const h = '# Handoff\n\nhead\n\n## Open cards\n- `c1` doing: x\n  yours because: y\n\n## Memory\nmem\n\n## Git: /r\nclean\n';
  const out = withoutOpenCards(h);
  assert.doesNotMatch(out, /Open cards|c1/);
  assert.match(out, /## Memory\nmem/);
  assert.match(out, /## Git: \/r/);
});

test('an Open cards section at the end is dropped too', () => {
  const out = withoutOpenCards('head\n\n## Open cards\n- `c1` todo: x\n');
  assert.equal(out.trim(), 'head');
});
