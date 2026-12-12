'use strict';

/**
 * Card task-20261208043441-2338: every agent `mempalace search` leaves one row
 * ({ts, agent, queryLen, hits, exitCode}) in <agentDir>/memory-search-log.jsonl so a later
 * review can total real usage. Other subcommands leave none; output and exit code pass through.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { MEMPALACE_SEARCH_LOG_CJS } = loadTs('src/main/mempalaceSearchLog.ts');
const { withHiveSearchLog } = loadTs('src/main/pty.ts');
const POSIX = process.platform !== 'win32';
const RUN_TIMEOUT_MS = 10000;

function rig(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-searchlog-'));
  t.after(() => rmTree(home));
  const realDir = path.join(home, 'real'), shimDir = path.join(home, 'bin', 'search-log'), agent = path.join(home, 'agent');
  for (const d of [realDir, shimDir, agent]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(realDir, 'mempalace'), '#!/bin/sh\ncase " $* " in *" search "*) printf "  [1] a / general\\n      Source: x.md\\n  [2] b / general\\n"; exit 0;; esac\necho other "$@"; exit 3\n');
  fs.chmodSync(path.join(realDir, 'mempalace'), 0o755);
  const cjs = path.join(home, 'bin', 'shim.cjs');
  fs.writeFileSync(cjs, MEMPALACE_SEARCH_LOG_CJS);
  fs.writeFileSync(path.join(shimDir, 'mempalace'), `#!/bin/sh\nexec "${process.execPath}" "${cjs}" "$@"\n`);
  fs.chmodSync(path.join(shimDir, 'mempalace'), 0o755);
  const runWith = (pathVar, ...args) => spawnSync(path.join(shimDir, 'mempalace'), args, {
    encoding: 'utf8', timeout: RUN_TIMEOUT_MS, env: { PATH: pathVar, AGENT_DIR: agent, AGENT_ID: 'a1' }
  });
  const run = (...args) => runWith(`${shimDir}${path.delimiter}${realDir}:/usr/bin:/bin`, ...args);
  return { agent, run, runWith, shimDir, home };
}

test('a wrapped search writes one row and passes output through', { skip: !POSIX }, (t) => {
  const { agent, run } = rig(t);
  const r = run('--palace', '/p', 'search', 'hello world', '--results', '5');
  assert.equal(r.status, 0);
  assert.match(r.stdout, /Source: x\.md/);
  const rows = fs.readFileSync(path.join(agent, 'memory-search-log.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(rows.length, 1);
  assert.deepEqual({ ...rows[0], ts: 'x' }, { ts: 'x', agent: 'a1', queryLen: 11, hits: 2, exitCode: 0 });
  assert.ok(!Number.isNaN(Date.parse(rows[0].ts)));
});

test('other subcommands log nothing and keep their exit code', { skip: !POSIX }, (t) => {
  const { agent, run } = rig(t);
  const r = run('wake-up');
  assert.equal(r.status, 3);
  assert.match(r.stdout, /other wake-up/);
  assert.equal(fs.existsSync(path.join(agent, 'memory-search-log.jsonl')), false);
});

test('withHiveSearchLog prepends the shim dir only when it exists', { skip: !POSIX }, (t) => {
  const { home } = rig(t);
  const out = withHiveSearchLog('/usr/bin:/bin', home);
  assert.equal(out.split(path.delimiter)[0], path.join(home, 'bin', 'search-log'));
  assert.equal(withHiveSearchLog(out, home), out);
  assert.equal(withHiveSearchLog('/usr/bin', path.join(home, 'nope')), '/usr/bin');
});

test('with no real mempalace on PATH the shim exits 127 instead of running itself', { skip: !POSIX }, (t) => {
  const { runWith, shimDir } = rig(t);
  const r = runWith(`${shimDir}:/usr/bin:/bin`, 'search', 'q');
  assert.equal(r.error, undefined);
  assert.equal(r.status, 127);
  assert.match(r.stderr, /not installed/);
});

test('a shim started by a shim refuses to run', { skip: !POSIX }, (t) => {
  const { shimDir } = rig(t);
  const r = spawnSync(path.join(shimDir, 'mempalace'), ['search', 'q'], {
    encoding: 'utf8', timeout: RUN_TIMEOUT_MS, env: { PATH: '/usr/bin:/bin', HIVE_MEMPALACE_SHIM: '1' }
  });
  assert.equal(r.status, 127);
  assert.match(r.stderr, /ran itself/);
});
