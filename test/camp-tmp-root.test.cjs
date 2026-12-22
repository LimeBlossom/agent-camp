'use strict';

// Camp picks its own temp root at process start, so a launch path that skips the launcher's TMPDIR still keeps
// merge suites off a root-disk /tmp.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');

const { chooseCampTmpRoot } = loadTs('src/main/campTmpRoot.ts');
const base = { env: {}, platform: 'linux', home: '/home/u', currentTmp: '/tmp' };

test('a Linux Camp on /tmp moves to ~/.cache/camp-tmp', () => {
  assert.equal(chooseCampTmpRoot(base), '/home/u/.cache/camp-tmp');
  assert.equal(chooseCampTmpRoot({ ...base, currentTmp: '/var/tmp' }), '/home/u/.cache/camp-tmp');
});

test('CAMP_TMPDIR wins, a TMPDIR already off /tmp is kept, other platforms are left alone', () => {
  assert.equal(chooseCampTmpRoot({ ...base, env: { CAMP_TMPDIR: '/fast/t' } }), '/fast/t');
  assert.equal(chooseCampTmpRoot({ ...base, currentTmp: '/home/u/.cache/camp-tmp' }), null);
  assert.equal(chooseCampTmpRoot({ ...base, platform: 'darwin' }), null);
});

test('every Camp process entry imports campTmpRoot before anything else', () => {
  for (const entry of ['src/main/index.ts', 'src/main/hiveHost.ts']) {
    const src = fs.readFileSync(path.join(__dirname, '..', entry), 'utf8');
    const first = src.split('\n').find((l) => /^import\b/.test(l));
    assert.equal(first, "import './campTmpRoot';", entry);
  }
});
