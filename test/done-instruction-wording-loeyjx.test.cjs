const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { memoryHive } = require('../test-support/memory-hive.cjs');


function protocolText() {
  const mh = memoryHive();
  const root = mh.hive.root();
  return mh.store.readdir(root).filter((f) => f.endsWith('.md'))
    .map((f) => mh.store.readText(path.join(root, f))).join('\n');
}

test('written protocol docs names review, not the Boss, as the closer', () => {
  const prompt = protocolText();
  assert.match(prompt, /Only review closes a card/);
  assert.match(prompt, /parks the card waiting on\s+review/);
  assert.doesNotMatch(prompt, /waiting on\s+Boss\s+review/);
  assert.doesNotMatch(prompt, /Only the Boss closes a card/);
});
