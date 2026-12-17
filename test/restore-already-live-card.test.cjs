const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const src = fs.readFileSync(path.join(__dirname, '../src/renderer/src/hooks/useRestoreTeam.ts'), 'utf8');

test('already-live restore branch adds a floor card when none exists', () => {
  const i = src.indexOf("includes('already exists')");
  assert.ok(i > 0);
  const branch = src.slice(i, src.indexOf('} else if (res.held)', i));
  assert.match(branch, /removeRestorableAgent\(a\.id\)/);
  assert.match(branch, /agents\.some\(\(x\) => x\.id === a\.id\)/);
  assert.match(branch, /return \{ \.\.\.a, ptyId, archived: false/);
});
