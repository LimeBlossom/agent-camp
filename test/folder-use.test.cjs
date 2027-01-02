'use strict';

/** Card camp-free-branch-of-finished-step: which unreadable processes leave a folder's use unknown. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { folderOpen } = loadTs('src/main/folderUse.ts');

test('only an unreadable process of the holder leaves the folder unknown', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-folder-use-'));
  t.after(() => rmTree(dir));
  const was = fs.readlinkSync;
  // Pid 20's folder cannot be read, as another user's cannot; the others are gone.
  fs.readlinkSync = (p, ...rest) => {
    if (!String(p).startsWith('/proc/')) return was(p, ...rest);
    throw Object.assign(new Error('no'), { code: p === '/proc/20/cwd' ? 'EACCES' : 'ENOENT' });
  };
  t.after(() => { fs.readlinkSync = was; });
  const proc = (pid, ppid) => ({ pid, ppid, pgid: pid, state: 'S', starttimeTicks: 1, argv: [] });
  const procs = [proc(10, 1), proc(15, 10), proc(20, 15), proc(30, 1)];
  assert.equal(folderOpen(dir, procs, [10]), 'unknown', 'below the holder');
  assert.equal(folderOpen(dir, procs, [30]), 'free', 'somebody else');
  assert.equal(folderOpen(dir, [], [10]), 'unknown', 'no process could be read');
  assert.equal(folderOpen(dir, procs, [undefined]), 'unknown', 'a session that names no process');
  assert.equal(folderOpen(dir, procs, [30, undefined]), 'unknown', 'one of two sessions names none');
  assert.equal(folderOpen(dir, procs, []), 'unknown', 'no session is known');
  assert.equal(folderOpen(dir, [proc(10, 1), proc(30, 1)], [undefined]), 'free', 'every process could be read');
});
