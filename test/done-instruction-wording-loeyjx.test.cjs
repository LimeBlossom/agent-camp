const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');

function protocolText(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-done-wording-'));
  t.after(() => rmTree(dir));
  const hive = new HiveManager(() => dir);
  hive.ensureHive();
  const root = hive.root();
  return fs.readdirSync(root).filter((f) => f.endsWith('.md'))
    .map((f) => fs.readFileSync(path.join(root, f), 'utf8')).join('\n');
}

test('written protocol docs names review, not the Boss, as the closer', (t) => {
  const prompt = protocolText(t);
  assert.match(prompt, /Only review closes a card/);
  assert.match(prompt, /parks the card waiting on\s+review/);
  assert.doesNotMatch(prompt, /waiting on\s+Boss\s+review/);
  assert.doesNotMatch(prompt, /Only the Boss closes a card/);
});
