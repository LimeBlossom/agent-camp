'use strict';

require('../test-support/fixture-identity.cjs');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { git } = loadTs('src/main/approvedMerge.ts');
const { spawnGit } = loadTs('src/main/worktreeRemove.ts');

test('git runners return status output past the 1 MiB default', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitbuf-'));
  try {
    execFileSync('git', ['init', '-q', dir]);
    const names = [];
    for (let i = 0; i < 14000; i++) names.push('f' + i + '_' + 'x'.repeat(80));
    for (const n of names) fs.writeFileSync(path.join(dir, n), '');
    for (const run of [git, spawnGit]) {
      const r = run(dir, ['status', '--porcelain']);
      assert.equal(r.status, 0, r.stderr);
      assert.ok(r.stdout.length > 1024 * 1024);
    }
  } finally {
    rmTree(dir);
  }
});
