'use strict';

// A test process killed outright (a suite timeout, SIGKILL) never runs t.after, so any long-lived child
// its tests started stays alive with ppid 1. Each probe runs a parked fixture that starts such children the way
// the real tests do, waits for it to report them up, kills it, and requires that none of them outlives it.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { spawn, spawnSync } = require('node:child_process');
const rmTree = require('../test-support/rm-tree.cjs');
const { until } = require('../test-support/wait.cjs');
const { FIXTURE, MAX_TIMER_MS } = require('../test-support/parked-fixtures.cjs');
const { spawnHeld } = require('../test-support/held-child.cjs');

const ROOT = path.join(__dirname, '..');

// The processes each kind must have up: a marker in its argv, beside the fixture's own token (its folder).
const ROLES = {
  approved: { 'hung test file': 'hang.test.cjs', grandchild: 'setInterval' },
  holder: { holder: 'hold.cjs', flock: 'flock -x' },
  flock: { flock: 'flock -x' },
  stray: { stray: 'setInterval' }
};

function processTable() {
  // No size cap: past the 1 MiB default the newest processes, the probe's own, fall off the end.
  const { status, error, stdout: out } = spawnSync('ps', ['-e', '-o', 'pid=,ppid=,stat=,args='], { encoding: 'utf8', maxBuffer: Infinity });
  assert.equal(status, 0, `ps failed: ${error?.message}`);
  return out.split('\n').map((l) => /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(l)).filter((m) => m && !m[3].startsWith('Z'))
    .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), args: m[4] }));
}
function descendants(root, table = processTable()) {
  const found = [];
  const queue = [root];
  while (queue.length) {
    const p = queue.pop();
    for (const row of table) if (row.ppid === p && !found.some((f) => f.pid === row.pid)) { found.push(row); queue.push(row.pid); }
  }
  return found;
}
const tokenRows = (dir, except) => processTable().filter((r) => r.args.includes(dir) && r.pid !== except);
const missingRoles = (rows, dir, kind) => Object.entries(ROLES[kind]).filter(([, marker]) => !rows.some((r) => r.args.includes(marker) && r.args.includes(dir))).map(([role]) => role);
const kill = (pid) => { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } };

/** True once none of `rows`, and nothing carrying the token, is left. */
function allGone(rows, dir) {
  const live = processTable();
  return !live.some((r) => r.args.includes(dir) || rows.some((s) => s.pid === r.pid));
}

const fixtureEnv = (dir) => ({
  ...process.env, TMPDIR: dir, NODE_TEST_CONTEXT: undefined,
  CAMP_SUITE_LOCK: path.join(dir, 'suite.lock'), CAMP_PARKED_TIMERS: path.join(dir, 'timers'),
  NODE_OPTIONS: `${process.env.NODE_OPTIONS || ''} --require ${JSON.stringify(path.join(ROOT, 'test-support', 'record-timers.cjs'))}`
});
const timersOf = (dir) => { try { return fs.readFileSync(path.join(dir, 'timers'), 'utf8').split('\n').filter(Boolean).map(Number); } catch { return []; } };

function cleanup(f) {
  const left = [...f.seen, ...descendants(f.child.pid), ...tokenRows(f.dir)];
  for (const r of left) kill(r.pid);
  kill(f.child.pid);
}

/** Starts a parked fixture. Cleanup runs when the test ends, even by the runner's cap, and names what survived. */
function start(t, kind, { omit = '' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orphan-probe-'));
  const child = spawn(process.execPath, [FIXTURE, kind, dir, String(process.pid), omit], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], env: fixtureEnv(dir) });
  const f = { dir, child, kind, seen: [], out: '', errors: '', exited: false };
  child.stdout.on('data', (chunk) => { f.out += chunk; });
  // Piped, not inherited: a survivor holding the runner's own stderr would stall the whole suite.
  child.stderr.on('data', (chunk) => { f.errors += chunk; });
  child.on('exit', () => { f.exited = true; });
  t.after(() => {
    const survivors = tokenRows(dir, child.pid);
    if (f.killing && survivors.length) t.diagnostic(`survivors: ${survivors.map((r) => `${r.pid} ${r.args}`).join(' | ')}`);
    cleanup(f);
    rmTree(dir);
  });
  return f;
}

/** Resolves once the fixture's children are up and recorded in f.seen; fails if it exits first or lacks a role. */
async function parked(f) {
  await until(() => f.out.includes('ready') || f.exited);
  assert.ok(!f.exited, `the ${f.kind} fixture exited early: ${f.errors}`);
  f.seen = descendants(f.child.pid);
  assert.deepEqual(missingRoles(f.seen, f.dir, f.kind), [], f.seen.map((r) => r.args).join(' | '));
}

/** Kills a parked fixture outright and waits until nothing it started is left. */
async function probe(t, kind, { check, f = start(t, kind) } = {}) {
  try {
    await parked(f);
    check?.();
    f.child.kill('SIGKILL');
    f.killing = true;
    await until(() => allGone(f.seen, f.dir));
    f.killing = false;
  } finally {
    cleanup(f);
  }
}

test('a killed test process leaves no hung test file or grandchild behind (approved-merge timeout test)', (t) => probe(t, 'approved'));

test('a killed test process leaves no lock holder, flock or cat behind (suite-lock holder test)', (t) => probe(t, 'holder'));

test('a killed test process leaves no flock holder behind (plain flock test)', (t) => probe(t, 'flock'));

test('a probe fixture holds its processes until it is killed', async (t) => {
  for (const kind of ['approved', 'holder', 'flock']) {
    const f = start(t, kind);
    await parked(f);
    assert.deepEqual(missingRoles(descendants(f.child.pid), f.dir, kind), [], `${kind}: still up`);
    assert.equal(f.exited, false);
  }
});

test('no probe fixture arms a finite timer', async (t) => {
  for (const kind of ['approved', 'holder', 'flock']) {
    const f = start(t, kind);
    await parked(f);
    if (kind !== 'flock') await until(() => timersOf(f.dir).length > 0);
    assert.deepEqual(timersOf(f.dir).filter((ms) => ms !== MAX_TIMER_MS), [], kind);
  }
});

test('a probe does not count another process\'s role as its own', async (t) => {
  const f = start(t, 'approved', { omit: 'grandchild' });
  const decoy = spawnHeld({ args: ['another-fixture'] });
  t.after(() => decoy.kill('SIGKILL'));
  await until(() => f.out.includes('ready') || f.exited);
  const rows = [...descendants(f.child.pid), ...processTable().filter((r) => r.pid === decoy.pid)];
  assert.ok(rows.some((r) => r.pid === decoy.pid), 'the decoy is running');
  assert.deepEqual(missingRoles(rows, f.dir, 'approved'), ['grandchild']);
});

test('a failed probe leaves no process behind', async (t) => {
  const f = start(t, 'approved');
  await assert.rejects(probe(t, 'approved', { f, check: () => assert.fail('a marker check failed') }), /a marker check failed/);
  await until(() => allGone(f.seen, f.dir));
});

test('a probe whose fixture exits early kills the reparented children', async (t) => {
  const f = start(t, 'stray');
  await until(() => f.exited);
  assert.deepEqual(missingRoles(tokenRows(f.dir), f.dir, 'stray'), [], 'the stray outlived its fixture');
  await assert.rejects(probe(t, 'stray', { f }), /exited early/);
  await until(() => allGone([], f.dir));
});

test('a parked fixture exits when the probe process dies', async (t) => {
  for (const kind of ['approved', 'holder', 'flock']) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orphan-probe-'));
    // A stand-in for this probe process: it starts the fixture as its owner, then is killed outright.
    const source = `require('node:child_process').spawn(process.execPath, [${JSON.stringify(FIXTURE)}, ${JSON.stringify(kind)}, process.argv[1], String(process.pid)], { stdio: ['ignore', 'inherit', 'inherit'] }); setInterval(() => {}, 1000);`;
    const standIn = spawn(process.execPath, ['-e', source, dir], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], env: fixtureEnv(dir) });
    let out = '';
    let errors = '';
    let exited = false;
    let seen = [];
    standIn.stdout.on('data', (chunk) => { out += chunk; });
    standIn.stderr.on('data', (chunk) => { errors += chunk; });
    standIn.on('exit', () => { exited = true; });
    t.after(() => {
      for (const r of [...seen, ...tokenRows(dir)]) kill(r.pid);
      kill(standIn.pid);
      rmTree(dir);
    });
    await until(() => out.includes('ready') || exited);
    assert.ok(out.includes('ready'), `${kind}: ${errors}`);
    seen = descendants(standIn.pid);
    standIn.kill('SIGKILL');
    await until(() => allGone(seen, dir));
  }
});

// ── The flag order that made these probes run whole test files ─────────────────
