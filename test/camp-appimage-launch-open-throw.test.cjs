'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const rmTree = require('../test-support/rm-tree.cjs');
const loadTs = require('../test-support/load-ts.cjs');

// openSync throwing synchronously after mkdtempSync must reject and leave no camp-launch dir.
test('a sync openSync throw rejects and leaves no camp-launch dir', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'camp-launch-open-throw-'));
  const oldTmp = process.env.TMPDIR;
  const realOpen = fs.openSync;
  process.env.TMPDIR = tmp;
  fs.openSync = () => { throw new Error('open boom'); };
  t.after(() => {
    fs.openSync = realOpen;
    if (oldTmp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = oldTmp;
    rmTree(tmp);
  });
  const { launchAppImage } = loadTs('src/main/campAppImageLaunch.ts');
  await assert.rejects(launchAppImage('/bin/true', []), /open boom/);
  assert.deepEqual(fs.readdirSync(tmp), []);
});
