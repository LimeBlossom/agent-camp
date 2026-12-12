'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const rmTree = require('../test-support/rm-tree.cjs');
const loadTs = require('../test-support/load-ts.cjs');

// spawn throwing synchronously never reaches the 'error' event, so the launcher
// must release its stderr dir and fd itself and still reject.
test('a sync spawn throw rejects and leaves no camp-launch dir or open fd', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'camp-launch-throw-'));
  const oldTmp = process.env.TMPDIR;
  const realSpawn = cp.spawn;
  const realOpen = fs.openSync;
  const realClose = fs.closeSync;
  const open = new Set();
  process.env.TMPDIR = tmp;
  cp.spawn = () => { throw new Error('spawn boom'); };
  fs.openSync = (...a) => { const fd = realOpen(...a); open.add(fd); return fd; };
  fs.closeSync = (fd) => { open.delete(fd); return realClose(fd); };
  t.after(() => {
    cp.spawn = realSpawn; fs.openSync = realOpen; fs.closeSync = realClose;
    if (oldTmp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = oldTmp;
    rmTree(tmp);
  });
  const { launchAppImage } = loadTs('src/main/campAppImageLaunch.ts');
  await assert.rejects(launchAppImage('/bin/true', []), /spawn boom/);
  assert.deepEqual(fs.readdirSync(tmp), []);
  assert.equal(open.size, 0, 'stderr fd left open');
});
