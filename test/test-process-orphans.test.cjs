'use strict';

// A test process killed outright (a suite timeout, SIGKILL) never runs t.after, so any long-lived child
// its tests started stays alive with ppid 1. Run the two tests that start such children, freeze and kill
// the test process while the children are up, and require that no descendant outlives it.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { spawn, spawnSync } = require('node:child_process');
const rmTree = require('../test-support/rm-tree.cjs');

const ROOT = path.join(__dirname, '..');
const POLL_MS = 20;
const APPEAR_MS = 60_000;
const GONE_MS = 10_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function processTable() {
  const out = spawnSync('ps', ['-e', '-o', 'pid=,ppid=,args='], { encoding: 'utf8' }).stdout;
  return out.split('\n').map((l) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l)).filter(Boolean)
    .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), args: m[3] }));
}
function descendants(root) {
  const table = processTable();
  const found = [];
  const queue = [root];
  while (queue.length) {
    const p = queue.pop();
    for (const row of table) if (row.ppid === p && !found.some((f) => f.pid === row.pid)) { found.push(row); queue.push(row.pid); }
  }
  return found;
}
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

async function orphansAfterKill(file, pattern, markers) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orphan-probe-'));
  const middle = spawn(process.execPath, [path.join(ROOT, 'test', file), '--test-name-pattern', pattern], {
    cwd: ROOT, stdio: 'ignore', detached: true, env: { ...process.env, TMPDIR: tmp, NODE_TEST_CONTEXT: undefined }
  });
  let tree = [];
  try {
    const deadline = Date.now() + APPEAR_MS;
    for (;;) {
      tree = descendants(middle.pid);
      if (markers.every((m) => tree.some((r) => r.args.includes(m)))) break;
      assert.ok(Date.now() < deadline, `${file}: children never appeared: ${tree.map((r) => r.args).join(' | ')}`);
      await sleep(POLL_MS);
    }
    process.kill(middle.pid, 'SIGSTOP');
    tree = descendants(middle.pid);
    process.kill(middle.pid, 'SIGKILL');
    const until = Date.now() + GONE_MS;
    while (Date.now() < until && tree.some((r) => alive(r.pid))) await sleep(100);
    return tree.filter((r) => alive(r.pid));
  } finally {
    for (const r of tree) { try { process.kill(r.pid, 'SIGKILL'); } catch { /* gone */ } }
    try { process.kill(middle.pid, 'SIGKILL'); } catch { /* gone */ }
    rmTree(tmp);
  }
}

test('a killed test process leaves no hung test file or grandchild behind (approved-merge timeout test)', async () => {
  const left = await orphansAfterKill('approved-merge-d.test.cjs', 'killed with every process it started', ['hang.test.cjs', 'setInterval']);
  assert.deepEqual(left.map((r) => r.args), []);
});

test('a killed test process leaves no lock holder, flock or cat behind (suite-lock holder test)', async () => {
  const left = await orphansAfterKill('suite-lock-real.test.cjs', 'holder process that is SIGKILLed', ['hold.cjs', 'flock']);
  assert.deepEqual(left.map((r) => r.args), []);
});

test('a killed test process leaves no flock holder behind (plain flock test)', async () => {
  const left = await orphansAfterKill('suite-lock-real.test.cjs', 'plain flock', ['flock -x']);
  assert.deepEqual(left.map((r) => r.args), []);
});
