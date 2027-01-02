'use strict';

require('../test-support/fixture-identity.cjs');

// Card 807: a could-not-verify result is kept per repo+target+rebased head, so sibling outbox files at that head are held without a new suite run.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { logText: hiveLogText } = require('../test-support/hive-log.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { AsyncGitReads, GitReadPending } = loadTs('src/main/asyncGitReads.ts');
const { GateHoldTable, GATE_HOLD_MAX_ATTEMPTS, GATE_HOLD_RETRY_MS } = loadTs('src/main/gateHolds.ts');
/** The router treats a git read as fresh only when it started at or after the done file's mtime, which is real time. A fake clock that started at load time falls behind real time as the file runs, so no read ever counts as fresh and every pass re-reads git until the fake clock catches up (each later test spun longer: 1 s, 3 s, 7 s, 19 s, 240 s). Starting the fake clock this far ahead keeps every read fresh. */
const FAKE_LEAD_MS = 24 * 60 * 60 * 1000;
/** The hold code reads Date.now() for retryAt and waits(). A wall clock let a stall under load pass the 5 minute
 *  window mid-test, so a held row came due and the suite ran again. This clock moves 1 ms per read, never with real
 *  time: a row comes due only when a test expires it, and each read is later than the one before. */
const REAL_START = Date.now();
const START = REAL_START + FAKE_LEAD_MS;
const clock = { reads: 0 };
Date.now = () => { clock.reads += 1; return START + clock.reads; };
const TARGET = 'lime/local';
const BRANCH = 'w1/feature';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** Polls with no wall-clock deadline: a job that never lands ends at the gate's per-file timeout, not at a cap that load can trip. */
async function waitFor(cond) {
  while (!cond()) await sleep(10);
}
/** The invariant FAKE_LEAD_MS exists for, through the router's own freshness check: a done file written a moment after load
 *  (its mtime is real time, set 1 s ahead so no gap of milliseconds decides it) must not make a git read look stale. With a
 *  clock that started at load time the read stays pending and git is spawned on every pass (the 240 s test 5). */
test('a git read started on the fake clock counts as fresh for a done file written after load', () => {
  const p = path.join(os.tmpdir(), `gate-hold-807-clock-${process.pid}`);
  fs.writeFileSync(p, 'x');
  const wrote = new Date(REAL_START + 1000);
  fs.utimesSync(p, wrote, wrote);
  const mtime = fs.statSync(p).mtimeMs;
  fs.rmSync(p);
  let spawns = 0;
  const reads = new AsyncGitReads(() => {}, async () => { spawns += 1; return { status: 0, stdout: 'ok', stderr: '' }; });
  const pass = () => { try { return reads.read('/repo', ['rev-parse', 'HEAD'], mtime, true); } catch (e) { if (e instanceof GitReadPending) return null; throw e; } };
  assert.equal(pass(), null);
  return Promise.all(reads.inFlight()).then(() => {
    assert.ok(pass(), 'the settled read is fresh');
    assert.equal(spawns, 1);
  });
});
const git = (...args) => {
  const r = spawnSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr || r.stdout}`);
  return r.stdout.trim();
};
const commit = (dir, rel, text) => {
  const full = path.join(dir, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, text);
  git('-C', dir, 'add', rel);
  git('-C', dir, 'commit', '-qm', rel);
};
const GREEN = { ok: true, line: 'node --test test/*.test.cjs: 1 tests, 0 failed' };

async function floor(t, runner) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-gate-hold-'));
  t.after(() => rmTree(tmp));
  const repo = path.join(tmp, 'main-repo');
  const scratch = path.join(tmp, 'scratch');
  const wt = path.join(scratch, 'w1', 'MD-worker');
  git('init', '-q', '-b', TARGET, repo);
  commit(repo, 'base.txt', 'base\n');
  commit(repo, 'test/ok.test.cjs', "require('node:test')('ok', () => {});\n");
  git('-C', repo, 'branch', BRANCH);
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  git('-C', repo, 'worktree', 'add', '-q', wt, BRANCH);
  commit(wt, 'feature.txt', 'feature\n');
  const home = path.join(tmp, 'home');
  fs.mkdirSync(home);
  const calls = { n: 0 };
  const boot = async () => {
    const hive = new HiveManager(() => home);
    await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
    await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
    hive.setFfMergeDeps({ repos: { Camp: repo, GT: path.join(home, 'no-gt'), HoHo: path.join(home, 'no-hoho') }, scratchRoot: scratch });
    hive.campSuiteRunner = async (plan, options) => { calls.n += 1; return runner(calls.n, plan, options); };
    return hive;
  };
  const hive = await boot();
  hive.writeTasks([{
    id: 'c', title: 'Card', assignee: 'w1', status: 'doing', project: 'PokeCamp', branch: BRANCH, steps: [{ title: 'work', kind: 'code' }],
    tokens: { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'boss', reason: 'fixture' }, dependsOn: [],
    createdAt: '2026-12-05T09:00:00Z', brief: 'x', notes: '', result: ''
  }]);
  const doneFile = path.join(home, 'hive', 'agents', 'w1', 'outbox', 'done.json');
  fs.writeFileSync(doneFile, JSON.stringify({
    to: 'boss', act: 'done', subject: 'c done',
    body: `Branch: ${BRANCH}\nnode --test test/ok.test.cjs: 1 passed, 0 failed\nTokens: no change to turns, wakes, mails, nudges or prompt text per merge, net: same because only feature code changed.`
  }));
  const logText = () => { try { return hiveLogText(hive); } catch { return ''; } };
  const merged = () => spawnSync('git', ['-C', repo, 'cat-file', '-e', `${TARGET}:feature.txt`]).status === 0;
  const holdsFile = path.join(home, 'hive', 'gate-holds.json');
  const holds = () => (fs.existsSync(holdsFile) ? JSON.parse(fs.readFileSync(holdsFile, 'utf8')) : {});
  /** Ends the wait of every held row, as if its retry time had come. */
  const dueNow = (h) => { for (const p of Object.keys(h.gateHolds.snapshot())) h.gateHolds.get(p).retryAt = 0; };
  return { hive, boot, calls, doneFile, logText, merged, holds, holdsFile, dueNow, repo };
}


/** A second outbox file for the same card and head, as a review-accepted sibling of the done. */
function sibling(f, name = 'review-accepted') {
  const file = path.join(path.dirname(f.doneFile), `${name}.json`);
  fs.copyFileSync(f.doneFile, file);
  return file;
}
const heldFiles = (f) => Object.keys(f.holds()).filter((k) => !k.startsWith('__'));
/** Every job queued or running has finished (a landing is awaited in quiet: suiteLaneLanding keeps its settled promise, so its size never returns to 0), so nothing is left that could still write a hold row or call the runner. */
const jobsIdle = (h) => h.campSuitePending === 0 && h.runningSuites.size === 0 && h.suiteJobInFlight.size === 0;
/** Routes until the router's reads, prechecks and suite jobs have all landed (no sleep): a pass that starts nothing new ends it. */
const quiet = async (f) => {
  for (let i = 0; i < 20; i += 1) {
    await f.hive.routeSettled();
    await waitFor(() => jobsIdle(f.hive));
    await Promise.all([...f.hive.suiteLaneLanding.values()]);
    await waitFor(() => jobsIdle(f.hive));
    const n = f.calls.n;
    await f.hive.routeSettled();
    f.hive.flushWritesSync();
    assert.ok(clock.reads < GATE_HOLD_RETRY_MS, 'clock reads alone can never make a held row due');
    if (f.calls.n === n && jobsIdle(f.hive)) return;
  }
  assert.fail('routing never went quiet');
};
const settle = async (f, n) => { await quiet(f); assert.ok(f.calls.n >= n, 'runner called'); };

const headRows = (f) => [...f.hive.gateHolds.heads.values()];
const expireHeads = (f) => { f.dueNow(f.hive); for (const r of headRows(f)) r.retryAt = 0; };
const TIMEOUT = () => { throw new Error('Camp suite timed out after 1000 ms'); };

test('first run could-not-verify records a head row keyed on the rebased head and holds file a', async (t) => {
  const f = await floor(t, TIMEOUT);
  await settle(f, 1);
  assert.equal(heldFiles(f).length, 1);
  const live = git('-C', f.repo, 'rev-parse', BRANCH);
  assert.equal(headRows(f).length, 1);
  assert.equal(headRows(f)[0].runs, 1);
  assert.match([...f.hive.gateHolds.heads.keys()][0], new RegExp(live));
  assert.equal(f.holds()[heldFiles(f)[0]].headKey, [...f.hive.gateHolds.heads.keys()][0]);
});

test("two outbox files one head runs the suite once and holds b with a's reason", async (t) => {
  const f = await floor(t, TIMEOUT);
  sibling(f);
  await settle(f, 1);
  assert.equal(heldFiles(f).length, 2);
  assert.equal(f.calls.n, 1, 'one suite run for two files');
  const rows = heldFiles(f).map((k) => f.holds()[k]);
  assert.ok(rows.every((r) => r.state === 'held' && /timed out/.test(r.reason)));
  assert.equal(rows[0].retryAt, headRows(f)[0].retryAt, 'A keeps the head row retryAt');
  assert.equal(rows[1].retryAt, headRows(f)[0].retryAt, 'B keeps the head row retryAt');
  assert.equal(rows[0].headKey, rows[1].headKey);
  await quiet(f);
  assert.equal(f.calls.n, 1);
});

test('rebased, unmoved head: plan.candidate x differs from the key y, yet b stays held (not dropped early) and runner count stays 1', async (t) => {
  const f = await floor(t, TIMEOUT);
  commit(f.repo, 'other.txt', 'target moved\n'); // the target moved before A, so A's rebase moves the ref
  const planHead = git('-C', f.repo, 'rev-parse', BRANCH);
  sibling(f);
  await settle(f, 1);
  assert.equal(heldFiles(f).length, 2);
  const live = git('-C', f.repo, 'rev-parse', BRANCH);
  assert.notEqual(live, planHead, 'the gate rebase moved the ref');
  assert.match(f.holds()[heldFiles(f)[0]].headKey, new RegExp(live));
  await quiet(f);
  assert.equal(f.calls.n, 1, 'B was not dropped early');
  assert.equal(heldFiles(f).length, 2);
});

test('held sibling b runs on the new head without waiting out the old retryat (asserts b routed, runner called for z)', async (t) => {
  const f = await floor(t, TIMEOUT);
  sibling(f);
  await settle(f, 1);
  assert.equal(heldFiles(f).length, 2);
  commit(path.join(path.dirname(f.repo), 'scratch', 'w1', 'MD-worker'), 'more.txt', 'new head\n');
  await settle(f, 2);
});

test('new head after a hold runs the suite again', async (t) => {
  const f = await floor(t, TIMEOUT);
  await settle(f, 1);
  assert.equal(heldFiles(f).length, 1);
  const before = [...f.hive.gateHolds.heads.keys()][0];
  commit(path.join(path.dirname(f.repo), 'scratch', 'w1', 'MD-worker'), 'more.txt', 'new head\n');
  sibling(f, 'fresh');
  await settle(f, 2);
  assert.ok(!f.hive.gateHolds.heads.has(before), 'rows for the other head are dropped');
});

test('expired head row below cap lets exactly one new run through for two files', async (t) => {
  const f = await floor(t, TIMEOUT);
  sibling(f);
  await settle(f, 1);
  assert.equal(heldFiles(f).length, 2);
  expireHeads(f);
  await quiet(f);
  assert.equal(f.calls.n, 2, 'exactly one new run for the two files');
  assert.equal(headRows(f)[0].runs, 2);
});

test('one routing pass on a capped row: c ends dropped, no row for c, runner count stays 4, a second poll does not re-route c; fake clock, retryat future and past', async (t) => {
  for (const past of [false, true]) {
    const f = await floor(t, TIMEOUT);
    for (let i = 1; i <= GATE_HOLD_MAX_ATTEMPTS; i += 1) {
      await quiet(f);
      assert.equal(f.calls.n, i);
      expireHeads(f);
    }
    if (!past) for (const r of headRows(f)) r.retryAt = Number.MAX_SAFE_INTEGER; // due at no clock time: the row stays held
    const c = sibling(f, 'c');
    await quiet(f);
    assert.match(f.logText(), /head-cap/);
    assert.equal(f.calls.n, GATE_HOLD_MAX_ATTEMPTS);
    assert.equal(f.hive.gateHolds.get(c), undefined, 'no row for C');
    assert.equal(headRows(f).length, 1, 'the head row stays');
    const logged = f.logText().split('head-cap').length;
    await quiet(f);
    assert.equal(f.logText().split('head-cap').length, logged, 'a second poll does not re-route C');
  }
});

const killedOn = (...files) => ({ ok: false, reason: `Full Camp suite could not verify abc12345: still running when it was killed: ${files.join(', ')}`, failing: [], killed: files });

test('the same files running at the limit twice declines the head, naming them, with no third run', async (t) => {
  const f = await floor(t, () => killedOn('test/hung.test.cjs'));
  await settle(f, 1);
  assert.equal(heldFiles(f).length, 1, 'one kill is retried');
  expireHeads(f);
  await settle(f, 2);
  assert.equal(heldFiles(f).length, 0);
  assert.match(f.logText(), /"state":"dropped"[^\n]*test\/hung\.test\.cjs/);
  expireHeads(f);
  await quiet(f);
  assert.equal(f.calls.n, 2);
});

test('different files running at the limit keep the retries', async (t) => {
  const f = await floor(t, (n) => killedOn(`test/${n}.test.cjs`));
  await settle(f, 1);
  expireHeads(f);
  await settle(f, 2);
  assert.equal(heldFiles(f).length, 1);
  assert.equal(headRows(f)[0].runs, 2);
});

test('stops at four suite runs', async (t) => {
  const f = await floor(t, TIMEOUT);
  for (const n of ['a', 'b', 'c', 'd', 'e']) sibling(f, n);
  for (let i = 1; i <= GATE_HOLD_MAX_ATTEMPTS; i += 1) {
    await quiet(f);
    assert.equal(f.calls.n, i);
    expireHeads(f);
  }
  await quiet(f);
  assert.equal(f.calls.n, GATE_HOLD_MAX_ATTEMPTS, 'no fifth run');
  assert.match(f.logText(), /head-cap/);
});

test('verdict or rebasefailure leaves no head row and does not hold the sibling; b routes after green', async (t) => {
  const f = await floor(t, (n) => { if (n === 1) throw new Error('Camp suite timed out after 1000 ms'); return GREEN; });
  await settle(f, 1);
  assert.equal(heldFiles(f).length, 1);
  expireHeads(f);
  await quiet(f);
  assert.ok(f.merged(), 'b landed');
  assert.equal(headRows(f).length, 0);
  assert.equal(heldFiles(f).length, 0);
});

test('sibling file row ends with the head row expiry', async (t) => {
  const f = await floor(t, TIMEOUT);
  sibling(f);
  await settle(f, 1);
  assert.equal(heldFiles(f).length, 2);
  const [a, b] = heldFiles(f).map((k) => f.hive.gateHolds.get(k));
  assert.equal(a.retryAt, headRows(f)[0].retryAt);
  assert.equal(b.retryAt, headRows(f)[0].retryAt);
  expireHeads(f);
  assert.equal(f.hive.gateHolds.waits(heldFiles(f)[1], Date.now()), false, 'B is let through with the head row expiry');
});

test('gone file leaves other heads unblocked', async (t) => {
  const f = await floor(t, TIMEOUT);
  const b = sibling(f);
  await settle(f, 1);
  assert.equal(heldFiles(f).length, 2);
  fs.rmSync(b);
  await quiet(f);
  assert.equal(heldFiles(f).length, 1);
  commit(path.join(path.dirname(f.repo), 'scratch', 'w1', 'MD-worker'), 'more.txt', 'new head\n');
  await settle(f, 2);
});

test('restart keeps head row (incl. capped), loads old path-only file', async (t) => {
  const f = await floor(t, TIMEOUT);
  sibling(f);
  await settle(f, 1);
  assert.equal(heldFiles(f).length, 2);
  assert.equal(Object.keys(f.holds().__heads ?? {}).length, 1);
  const again = await f.boot();
  assert.equal(again.gateHolds.heads.size, 1);
  await quiet({ hive: again, calls: f.calls });
  assert.equal(f.calls.n, 1);
  const old = { [f.doneFile]: { path: f.doneFile, cardId: 'c', branch: BRANCH, state: 'held', attempts: 1, reason: 'x', since: new Date().toISOString(), retryAt: 0 } };
  fs.writeFileSync(f.holdsFile, JSON.stringify(old));
  const third = await f.boot();
  assert.equal(third.gateHolds.get(f.doneFile).attempts, 1);
});
