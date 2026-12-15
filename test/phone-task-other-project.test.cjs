const test = require('node:test');
const assert = require('node:assert');
const fs = require('../test-support/repo-read.cjs');
const path = require('node:path');

test('phone task list shows the chip for a real Other project', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'phonePage.ts'), 'utf8');
  assert.ok(!/p !== 'Other'/.test(src), "task list must not hide a project named 'Other'");
});
