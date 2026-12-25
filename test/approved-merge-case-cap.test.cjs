'use strict';

/** node's --test-timeout bounds a whole file, and every case on the approved-merge fixture drives real git:
 *  55 of them in one file ran past it under gate load. The fixture's test() caps what one file can register. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const FIXTURE = 'approved-merge-fixture.cjs';

test('every file on the approved-merge fixture registers its cases through the capped test()', () => {
  const users = fs.readdirSync(__dirname).filter((f) => f.endsWith('.test.cjs') && f !== path.basename(__filename))
    .map((f) => [f, fs.readFileSync(path.join(__dirname, f), 'utf8')])
    .filter(([, src]) => src.includes(`require('../test-support/${FIXTURE}')`));
  assert.ok(users.length > 1, 'the files were found');
  const bypass = users.filter(([, src]) => /^(const|let|var) [\w{}, ]+ = require\('node:test'\)/m.test(src)
    || !/(const \{[^}]*\btest\b[^}]*\}) = require\('\.\.\/test-support\/approved-merge-fixture\.cjs'\)/.test(src)).map(([f]) => f);
  assert.deepEqual(bypass, [], 'take test from the fixture, not node:test');
});

test('the fixture test() refuses the case past the cap', () => {
  const { cappedTest, MAX_CASES_PER_FILE } = require(`../test-support/${FIXTURE}`);
  const seen = [];
  const capped = cappedTest((name) => seen.push(name));
  for (let i = 0; i < MAX_CASES_PER_FILE; i++) capped(`case ${i}`);
  assert.throws(() => capped('one too many'), /split/);
  assert.equal(seen.length, MAX_CASES_PER_FILE);
});
