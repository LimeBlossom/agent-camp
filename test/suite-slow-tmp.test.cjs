'use strict';
// A /tmp on a spinning disk made full suites time out. The runner and the per-file temp roots stay off it.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const rmTree = require('../test-support/rm-tree.cjs');

const RUNNER = path.join(__dirname, '..', 'tools', 'run-suite.cjs');
const PRELOAD = path.join(__dirname, '..', 'test-support', 'tmp-cleanup.cjs');
const TMPFS_MAGIC = 0x01021994;

function rig(t) {
  // Directly in /tmp: a unix socket path has 107 bytes, and these tests are about how many are left.
  const dir = fs.mkdtempSync('/tmp/slow-');
  t.after(() => rmTree(dir));
  const out = path.join(dir, 'out');
  const file = path.join(dir, 'where.test.cjs');
  fs.writeFileSync(file, `require('node:test')('records', () => require('node:fs').writeFileSync(${JSON.stringify(out)}, require('node:os').tmpdir()));\n`);
  const env = { ...process.env, NODE_TEST_CONTEXT: undefined, CAMP_TMPDIR: undefined, CAMP_SUITE_SHORT_ROOT: undefined, CAMP_SUITE_TMP_LEDGER: undefined };
  return { dir, file, env, where: () => fs.readFileSync(out, 'utf8') };
}
const run = (args, env) => { const r = spawnSync(process.execPath, args, { env, encoding: 'utf8', timeout: 60_000 }); assert.equal(r.status, 0, r.stdout + r.stderr); };

test('a run started on /tmp works in ~/.cache/camp-tmp, unless /tmp is in memory', (t) => {
  const r = rig(t);
  run([RUNNER, r.file], { ...r.env, TMPDIR: '/tmp', HOME: r.dir });
  const inMemory = fs.statfsSync('/tmp').type === TMPFS_MAGIC;
  assert.equal(r.where().startsWith(path.join(r.dir, '.cache', 'camp-tmp') + path.sep), !inMemory, r.where());
});

test('CAMP_TMPDIR names the folder a run works in', (t) => {
  const r = rig(t);
  const fast = path.join(r.dir, 'fast');
  run([RUNNER, r.file], { ...r.env, TMPDIR: '/tmp', HOME: r.dir, CAMP_TMPDIR: fast });
  assert.ok(r.where().startsWith(fast + path.sep), r.where());
  assert.deepEqual(fs.readdirSync(fast), [], 'a passing run leaves nothing');
});

test('a failing run on that folder prunes old TAPs and keeps the newest', (t) => {
  const r = rig(t);
  const fast = path.join(r.dir, 'fast');
  fs.mkdirSync(fast);
  const DEAD = 4194304; // above the kernel's largest pid
  for (let i = 0; i < 25; i++) {
    const tap = path.join(fast, `camp-suite-${DEAD + i}.tap`);
    fs.writeFileSync(tap, '');
    fs.utimesSync(tap, 1000 + i, 1000 + i);
  }
  run([RUNNER, r.file], { ...r.env, TMPDIR: '/tmp', HOME: r.dir, CAMP_TMPDIR: fast });
  const left = fs.readdirSync(fast).sort();
  assert.equal(left.length, 20);
  assert.ok(left.includes(`camp-suite-${DEAD + 24}.tap`) && !left.includes(`camp-suite-${DEAD}.tap`), left.join(' '));
});

test('a deep run folder puts file roots in the short root, and in /tmp only when that is too deep as well', (t) => {
  const r = rig(t);
  const deep = path.join(r.dir, 'd'.repeat(90));
  const short = path.join(r.dir, 's');
  for (const d of [deep, short]) fs.mkdirSync(d);
  run(['--require', PRELOAD, '--test', r.file], { ...r.env, TMPDIR: deep, CAMP_SUITE_SHORT_ROOT: short });
  assert.equal(path.dirname(r.where()), short);
  assert.equal(fs.existsSync(r.where()), false, 'removed at exit');
  run(['--require', PRELOAD, '--test', r.file], { ...r.env, TMPDIR: deep, CAMP_SUITE_SHORT_ROOT: deep });
  assert.match(r.where(), /^\/tmp\/camp-file-/);
});
