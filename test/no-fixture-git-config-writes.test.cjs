'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// A `git config user.*` write lands in whatever repo git resolves from the cwd; a fixture whose
// cwd resolved into the real Camp repo once stamped every worker commit as Fixture.
const CONFIG_WRITE = /config['"]?[,\s]+['"]?user\.(?:name|email)/;
const TEST_DIR = __dirname;

test('no test file writes git user.name or user.email into a repo config', () => {
  const offenders = [];
  for (const name of fs.readdirSync(TEST_DIR)) {
    if (!name.endsWith('.cjs') || name === path.basename(__filename)) continue;
    const lines = fs.readFileSync(path.join(TEST_DIR, name), 'utf8').split('\n');
    lines.forEach((line, i) => { if (CONFIG_WRITE.test(line)) offenders.push(`${name}:${i + 1}: ${line.trim()}`); });
  }
  assert.deepEqual(offenders, [], 'commit identity comes from test-support/fixture-identity.cjs or git -c, never git config');
});

test('fixture-identity exports the identity it puts in the environment', () => {
  const { FIXTURE_NAME, FIXTURE_EMAIL } = require('../test-support/fixture-identity.cjs');
  assert.equal(process.env.GIT_AUTHOR_NAME, FIXTURE_NAME);
  assert.equal(process.env.GIT_COMMITTER_EMAIL, FIXTURE_EMAIL);
});
