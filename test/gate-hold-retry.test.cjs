'use strict';

require('../test-support/fixture-identity.cjs');

// A suite that fails on its own setup (leak, timeout, broken prep) holds the reviewed done for a retry: no decline, no pool.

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
const { GateHoldTable, GATE_HOLD_MAX_ATTEMPTS, GATE_HOLD_MAX_TARGET_ATTEMPTS, GATE_HOLD_RETRY_MS } = loadTs('src/main/gateHolds.ts');
const TARGET = 'lime/local';
const BRANCH = 'w1/feature';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond, ms = 60_000) {
  const end = Date.now() + ms;
  while (Date.now() < end && !cond()) await sleep(50);
  assert.ok(cond(), 'waitFor timed out');
}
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
  const doneFile = path.join(home, 'hive', 'agents', 'w1', 'outbox', `done-${Date.now()}.json`);
  fs.writeFileSync(doneFile, JSON.stringify({
    to: 'boss', act: 'done', subject: 'c done',
    body: `Branch: ${BRANCH}\nnode --test test/ok.test.cjs: 1 passed, 0 failed\nTokens: no change to turns, wakes, mails, nudges or prompt text per merge, net: same because only feature code changed.`
  }));
  const logText = () => { try { return hiveLogText(hive); } catch { return ''; } };
  const merged = () => spawnSync('git', ['-C', repo, 'cat-file', '-e', `${TARGET}:feature.txt`]).status === 0;
  const holdsFile = path.join(home, 'hive', 'gate-holds.json');
  // __heads (card 807) holds the head rows, not a file row.
  const holds = () => (fs.existsSync(holdsFile) ? Object.fromEntries(Object.entries(JSON.parse(fs.readFileSync(holdsFile, 'utf8'))).filter(([k]) => !k.startsWith('__'))) : {});
  /** Ends the wait of every held row, as if its retry time had come. */
  const dueNow = (h) => { for (const p of Object.keys(h.gateHolds.snapshot())) h.gateHolds.get(p).retryAt = 0; for (const r of h.gateHolds.heads.values()) r.retryAt = 0; };
  return { hive, boot, calls, doneFile, logText, merged, holds, holdsFile, dueNow, repo };
}

test('a gate-side suite failure holds the done: kept in the outbox, not declined, review and verifying kept', async (t) => {
  const f = await floor(t, (n) => { throw new Error('suite leaked temp folders: camp-launch-x'); });
  f.hive.routeOnce();
  await waitFor(() => Object.keys(f.holds()).length === 1);
  const row = Object.values(f.holds())[0];
  assert.equal(row.state, 'held');
  assert.equal(row.cardId, 'c');
  assert.equal(row.attempts, 1);
  assert.match(row.reason, /leaked/);
  assert.ok(fs.existsSync(f.doneFile), 'the done stays in the outbox');
  assert.doesNotMatch(f.logText(), /suite-decline-pooled|Auto-merge declined/);
  assert.equal(f.merged(), false);
  const card = f.hive.cardRecord('c');
  assert.equal(card.status, 'todo', 'handed off to the gate: stored todo (card 3390)');
  assert.equal(card.verifying?.branch, BRANCH);
  // Routing again before the retry time does not rerun the suite.
  f.hive.routeOnce();
  await sleep(300);
  assert.equal(f.calls.n, 1);
});

test('a held done is retried once the wait ends and merges on a working gate; the row is released', async (t) => {
  const f = await floor(t, (n) => { if (n === 1) throw new Error('Camp suite timed out after 1000 ms'); return GREEN; });
  f.hive.routeOnce();
  await waitFor(() => Object.keys(f.holds()).length === 1);
  f.dueNow(f.hive);
  f.hive.routeOnce();
  await waitFor(() => f.merged());
  assert.equal(f.calls.n, 2);
  await waitFor(() => /"kind":"gate-hold"[^\n]*"state":"released"/.test(f.logText()), 10_000);
  assert.equal(Object.keys(f.holds()).length, 0);
  assert.match(f.logText(), /"kind":"gate-hold"[^\n]*"state":"retried"/);
  assert.match(f.logText(), /"kind":"gate-hold"[^\n]*"state":"released"/);
  assert.equal(f.hive.cardRecord('c').verifying, undefined);
});

test('a hold survives a Camp restart: the new Camp waits, then retries and merges', async (t) => {
  const f = await floor(t, (n) => { if (n === 1) throw new Error('suite leaked temp folders'); return GREEN; });
  f.hive.routeOnce();
  await waitFor(() => Object.keys(f.holds()).length === 1);
  const restarted = await f.boot();
  restarted.routeOnce();
  await sleep(300);
  assert.equal(f.calls.n, 1, 'the restarted Camp keeps waiting');
  assert.equal(f.merged(), false);
  const saved = f.holds();
  for (const p of Object.keys(saved)) saved[p].retryAt = 0;
  fs.writeFileSync(f.holdsFile, JSON.stringify(saved));
  const again = await f.boot();
  again.routeOnce();
  await waitFor(() => f.merged());
  assert.equal(f.calls.n, 2);
});

test('a gate that stays broken past the cap drops the hold and declines as before', async (t) => {
  const f = await floor(t, () => { throw new Error('suite leaked temp folders'); });
  for (let i = 1; i <= GATE_HOLD_MAX_ATTEMPTS; i += 1) {
    f.hive.routeOnce();
    await waitFor(() => f.calls.n === i && Object.values(f.holds())[0]?.attempts === i);
    f.dueNow(f.hive);
  }
  f.hive.routeOnce();
  await waitFor(() => /"state":"dropped"/.test(f.logText()));
  await waitFor(() => Object.keys(f.holds()).length === 0);
  assert.equal(f.merged(), false);
});

test('GateHoldTable: held, retried and ended rows', () => {
  const table = new GateHoldTable();
  assert.equal(table.fail('/p', { branch: 'b' , reason: 'r' }, 1000), 'held');
  assert.equal(table.waits('/p', 1000 + GATE_HOLD_RETRY_MS - 1), true);
  assert.equal(table.waits('/p', 1000 + GATE_HOLD_RETRY_MS), false);
  assert.equal(table.get('/p').state, 'retried');
  assert.equal(table.end('/p'), true);
  assert.equal(table.end('/p'), false);
});
test('a target run that could not verify keeps the hold without spending the branch attempts, then merges', async (t) => {
  const failures = GATE_HOLD_MAX_ATTEMPTS + 1;
  const f = await floor(t, (n) => (n <= failures
    ? { ok: false, reason: 'WWR gate could not verify 60723c8d: Unity exited 255', failing: [], onTarget: true }
    : GREEN));
  for (let i = 1; i <= failures; i += 1) {
    f.hive.routeOnce();
    await waitFor(() => f.calls.n === i && Object.values(f.holds())[0]?.targetAttempts === i);
    assert.equal(Object.values(f.holds())[0].attempts, 0, 'the branch keeps every attempt');
    f.dueNow(f.hive);
  }
  assert.doesNotMatch(f.logText(), /"state":"dropped"/);
  f.hive.routeOnce();
  await waitFor(() => f.merged());
  assert.equal(f.calls.n, failures + 1);
});

test('GateHoldTable: target failures have their own cap', () => {
  const table = new GateHoldTable();
  for (let i = 1; i <= GATE_HOLD_MAX_TARGET_ATTEMPTS; i += 1) assert.equal(table.fail('/p', { branch: 'b', reason: 'r', onTarget: true }, 1000), 'held');
  assert.equal(table.get('/p').attempts, 0);
  assert.equal(table.fail('/p', { branch: 'b', reason: 'r' }, 1000), 'held', 'a branch-side failure still counts from zero');
  assert.equal(table.get('/p').attempts, 1);
  assert.equal(table.fail('/p', { branch: 'b', reason: 'r', onTarget: true }, 1000), 'dropped');
});

test('a runCampMergeSuite verdict of ok:false with empty failing (leak or runner crash) holds the done', async (t) => {
  const f = await floor(t, (n) => (n === 1
    ? { ok: false, reason: 'Full Camp suite could not verify abc12345: suite leaked temp folders: camp-launch-x', failing: [] }
    : GREEN));
  f.hive.routeOnce();
  await waitFor(() => Object.keys(f.holds()).length === 1);
  const row = Object.values(f.holds())[0];
  assert.equal(row.state, 'held');
  assert.match(row.reason, /could not verify/);
  assert.ok(fs.existsSync(f.doneFile), 'the done stays in the outbox');
  assert.doesNotMatch(f.logText(), /suite-decline-pooled|Auto-merge declined/);
  assert.equal(f.hive.cardRecord('c').status, 'todo', 'handed off to the gate: stored todo (card 3390)');
  f.dueNow(f.hive);
  f.hive.routeOnce();
  await waitFor(() => f.merged());
  assert.equal(f.calls.n, 2);
});

test('an ok:false verdict that names failing tests still declines and holds nothing', async (t) => {
  const f = await floor(t, () => ({ ok: false, reason: 'Full Camp suite found regressions against abc12345:\n- a.test.cjs > x', failing: ['a.test.cjs > x'] }));
  f.hive.routeOnce();
  await waitFor(() => /suite-finished/.test(f.logText()) && !fs.existsSync(f.doneFile), 20_000);
  assert.equal(Object.keys(f.holds()).length, 0);
  assert.equal(f.merged(), false);
  assert.equal(f.calls.n, 1);
});


test('suite-finished logs the snapshot setup time the runner reported', async (t) => {
  const f = await floor(t, (n, plan, options) => { options.onSnapshotSetup({ repo: plan.repo, revision: plan.candidate, setupMs: 1234 }); return GREEN; });
  f.hive.routeOnce();
  await waitFor(() => f.merged());
  await waitFor(() => /"kind":"suite-finished"[^\n]*"snapshotSetupMs":1234/.test(f.logText()), 10_000);
});
