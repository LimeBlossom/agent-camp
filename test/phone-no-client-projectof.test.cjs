'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('../test-support/repo-read.cjs');
const path = require('node:path');

test('phone page has no client-side title-prefix projectOf; the task row uses the server project', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src/main/phonePage.ts'), 'utf8');
  assert.ok(!/function projectOf\(/.test(src), 'client projectOf fallback is dead code');
  assert.ok(src.includes("var p = t.project;"));
});
