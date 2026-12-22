'use strict';

// campTempDir is the one maker of Camp's throwaway folders in the temp root: each folder's name carries its owner
// process (pid, start time, pid namespace), so liveness is a fact about the process and never a guess from the
// folder's age, and no instant exists in which a folder is made without its owner.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const {
  campTempDir, campTempDirAsync, campTempPrefix, parseCampTempName, ownerAlive, processStartTime, pidNamespace, thisOwner, isOrphan, CAMP_TEMP_PREFIX
} = loadTs('src/main/campTempDir.ts');

const DEAD_PID = 2 ** 31 - 2;
const root = (t) => {
  const r = fs.mkdtempSync(path.join(os.tmpdir(), 'camp-temp-dir-'));
  t.after(() => rmTree(r));
  return r;
};

test('the start time is field 22 of /proc/<pid>/stat', () => {
  const stat = fs.readFileSync('/proc/self/stat', 'utf8');
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  assert.equal(processStartTime(process.pid), fields[19]);
  assert.match(processStartTime(process.pid), /^\d+$/);
  assert.equal(processStartTime(2 ** 31 - 2), null);
});

test('the pid namespace is the inode of /proc/self/ns/pid', () => {
  assert.equal(pidNamespace(), /\[(\d+)\]/.exec(fs.readlinkSync('/proc/self/ns/pid'))[1]);
});

test('campTempDir makes camp-tmp-<kind>-<owner>-* under the root, empty, with the name naming this process', (t) => {
  const r = root(t);
  const dir = campTempDir('rebase', r);
  assert.equal(path.dirname(dir), r);
  assert.ok(path.basename(dir).startsWith(CAMP_TEMP_PREFIX + 'rebase-'));
  assert.deepEqual(fs.readdirSync(dir), [], 'no marker file');
  assert.deepEqual(parseCampTempName(dir), { kind: 'rebase', owner: thisOwner() });
  assert.equal(ownerAlive(parseCampTempName(dir).owner), true);
  assert.equal(isOrphan(dir, false, []), false);
});

test('the async maker names its owner the same way', async (t) => {
  const r = root(t);
  const dir = await campTempDirAsync('merge-suite', r);
  assert.deepEqual(parseCampTempName(dir), { kind: 'merge-suite', owner: thisOwner() });
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('a dead pid, and a live pid with another start time, are not owners; an unreadable start time falls back to the pid', () => {
  const ns = pidNamespace();
  assert.equal(ownerAlive({ pid: DEAD_PID, start: '1', pidns: ns }), false);
  assert.equal(ownerAlive({ pid: process.pid, start: String(Number(processStartTime(process.pid)) + 1), pidns: ns }), false);
  assert.equal(ownerAlive({ pid: process.pid, start: null, pidns: ns }), true);
});

test('an owner in another pid namespace counts as alive, whatever its pid says; an unknown namespace on either side keeps the pid check', () => {
  const here = pidNamespace();
  if (here === null) return;
  const other = String(Number(here) + 1);
  assert.equal(ownerAlive({ pid: DEAD_PID, start: '1', pidns: other }), true, 'foreign namespace: never swept');
  assert.equal(ownerAlive({ pid: DEAD_PID, start: '1', pidns: here }), false, 'same namespace: the pid decides');
  assert.equal(ownerAlive({ pid: DEAD_PID, start: '1', pidns: null }), false, 'unknown namespace: the pid decides');
  assert.equal(isOrphan(`/x/camp-tmp-rebase-${DEAD_PID}.1.${other}-abcdef`, false, []), false);
  assert.equal(isOrphan(`/x/camp-tmp-rebase-${DEAD_PID}.1.${here}-abcdef`, false, []), true);
});

test('a folder named for its owner is judged by that owner alone; any other is an orphan only when legacy or unparsable and no cwd is inside it', (t) => {
  const r = root(t);
  const gone = path.join(r, `camp-tmp-rebase-${DEAD_PID}.1.x-abcdef`);
  fs.mkdirSync(gone);
  assert.equal(isOrphan(gone, false, []), true, 'a dead owner, no marker file needed');
  assert.equal(isOrphan(gone, false, null), true, 'the name needs no process table');
  const plain = path.join(r, 'camp-rebase-x');
  fs.mkdirSync(plain);
  assert.equal(isOrphan(plain, false, []), false, 'not a legacy name');
  assert.equal(isOrphan(plain, true, null), false, 'no process table');
  assert.equal(isOrphan(plain, true, [fs.realpathSync(plain) + '/sub']), false, 'a process is inside');
  assert.equal(isOrphan(plain, true, ['/elsewhere']), true);
  const unparsable = path.join(r, 'camp-tmp-rebase-nope');
  fs.mkdirSync(unparsable);
  assert.equal(isOrphan(unparsable, false, ['/elsewhere']), true, 'a camp-tmp name that does not parse is treated as legacy');
  assert.equal(isOrphan(unparsable, false, [fs.realpathSync(unparsable)]), false);
  assert.equal(isOrphan(unparsable, false, null), false);
});

test('campTempPrefix builds the name the parser reads', () => {
  assert.equal(campTempPrefix('a-b', { pid: 5, start: null, pidns: '9' }), 'camp-tmp-a-b-5.x.9-');
});
