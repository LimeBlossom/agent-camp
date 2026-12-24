'use strict';

require('../test-support/fixture-identity.cjs');

// Card 693: a done held because its files timed out is retried when the machine can run it, a bounded number of times,
// then the Boss gets one mail. The branch is never declined or sent back for it, and the log row names every red file.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { until } = require('../test-support/wait.cjs');
const { logRows } = require('../test-support/hive-log.cjs');
const { batchFloor, drained } = require('../test-support/camp-batch-gate-fixture.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { GATE_HOLD_MAX_ATTEMPTS, GATE_HOLD_MAX_BUSY_WAITS } = loadTs('src/main/gateHolds.ts');
const TARGET = 'lime/local';
const BRANCH = 'w1/feature';
const FILE = 'test/approved-merge-a.test.cjs';
const GREEN = { ok: true, line: 'node --test test/*.test.cjs: 1 tests, 0 failed' };
const REDS = [{ file: FILE, timeout: true, rerun: 'error', rerunError: 'boom' }];
// "timed out after" is the text the gate mails the Boss on for a run that never ended.
const UNVERIFIED = { ok: false, reason: `Full Camp suite could not verify abc12345: ${FILE}: test timed out after 120000ms`, failing: [], unverified: true, reds: REDS };
const git = (...args) => {
  const r = spawnSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr || r.stdout}`);
  return r.stdout.trim();
};
const commit = (dir, rel, text) => {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
  git('-C', dir, 'add', rel);
  git('-C', dir, 'commit', '-qm', rel);
};

async function floor(t, runner) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-gate-timeout-'));
  t.after(() => rmTree(tmp));
  const repo = path.join(tmp, 'main-repo');
  const scratch = path.join(tmp, 'scratch');
  const wt = path.join(scratch, 'w1', 'MD-worker');
  git('init', '-q', '-b', TARGET, repo);
  commit(repo, 'test/ok.test.cjs', "require('node:test')('ok', () => {});\n");
  git('-C', repo, 'branch', BRANCH);
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  git('-C', repo, 'worktree', 'add', '-q', wt, BRANCH);
  commit(wt, 'feature.txt', 'feature\n');
  const home = path.join(tmp, 'home');
  fs.mkdirSync(home);
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  hive.setFfMergeDeps({ repos: { Camp: repo, GT: path.join(home, 'no-gt'), HoHo: path.join(home, 'no-hoho') }, scratchRoot: scratch });
  const f = { hive, busy: false, runs: 0, mails: [] };
  hive.campSuiteRunner = async () => { f.runs += 1; return runner(f.runs); };
  hive.gateMachineBusy = () => f.busy;
  const send = hive.send.bind(hive);
  hive.send = (m, from) => { f.mails.push(m); return send(m, from); };
  hive.writeTasks([{
    id: 'c', title: 'Card', assignee: 'w1', status: 'doing', project: 'PokeCamp', branch: BRANCH, steps: [{ title: 'work', kind: 'code' }],
    tokens: { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'boss', reason: 'fixture' }, dependsOn: [],
    createdAt: '2026-12-05T09:00:00Z', brief: 'x', notes: '', result: ''
  }]);
  fs.writeFileSync(path.join(home, 'hive', 'agents', 'w1', 'outbox', 'done.json'), JSON.stringify({
    to: 'boss', act: 'done', subject: 'c done',
    body: `Branch: ${BRANCH}\nnode --test test/ok.test.cjs: 1 passed, 0 failed\nTokens: no change to turns, wakes, mails, nudges or prompt text per merge, net: same because only feature code changed.`
  }));
  f.rows = () => logRows(hive);
  /** The log is appended in the background, so a row can land after the state it belongs to. */
  f.finished = async () => { const find = () => f.rows().find((r) => r.kind === 'suite-finished'); await until(find); return find(); };
  f.held = () => Object.values(hive.gateHolds.snapshot());
  f.merged = () => spawnSync('git', ['-C', repo, 'cat-file', '-e', `${TARGET}:feature.txt`]).status === 0;
  /** Ends the wait of every held row, as if its retry time had come. */
  f.due = () => { for (const p of hive.gateHolds.paths()) hive.gateHolds.get(p).retryAt = 0; for (const r of hive.gateHolds.heads.values()) r.retryAt = 0; };
  f.doneFile = path.join(home, 'hive', 'agents', 'w1', 'outbox', 'done.json');
  f.worktree = wt;
  /** Routes until the hold spent its attempts and the Boss was told. */
  f.park = async () => {
    while (!f.held()[0]?.parked) { await f.route(); f.due(); }
    f.parkedRuns = f.runs;
  };
  f.route = async () => { await hive.routeSettled(); await drained(hive); await hive.routeSettled(); };
  f.bossMails = () => f.mails.filter((m) => m.to === 'god-1' && /could not verify|timed out/.test(`${m.subject} ${m.body}`));
  return f;
}
const DECLINED = /suite-decline-pooled|Auto-merge declined/;

test('a timeout hold retries to its bound, then sends the Boss one mail; the branch is not declined or sent back', async (t) => {
  const f = await floor(t, () => UNVERIFIED);
  for (let i = 1; i <= GATE_HOLD_MAX_ATTEMPTS; i += 1) {
    await f.route();
    await until(() => f.runs === i && f.held()[0]?.attempts === i);
    assert.deepEqual(f.bossMails(), [], `no mail while attempt ${i} is held`);
    f.due();
  }
  await f.route();
  await until(() => f.bossMails().length > 0);
  f.due();
  await f.route();
  assert.equal(f.bossMails().length, 1, JSON.stringify(f.bossMails()));
  assert.match(`${f.bossMails()[0].subject} ${f.bossMails()[0].body}`, /w1\/feature/);
  assert.ok(f.bossMails()[0].body.includes(FILE), 'the mail names the file that timed out');
  assert.deepEqual(f.mails.filter((m) => m.to === 'w1'), [], 'nothing goes back to the worker');
  assert.doesNotMatch(JSON.stringify(f.rows()), DECLINED);
  assert.equal(f.hive.cardRecord('c').queueDecline, undefined);
  assert.equal(f.merged(), false);
});

test('a held done waits while the machine is busy without spending an attempt, then runs and merges', async (t) => {
  const f = await floor(t, (n) => (n === 1 ? UNVERIFIED : GREEN));
  await f.route();
  await until(() => f.held()[0]?.attempts === 1);
  f.busy = true;
  f.due();
  await f.route();
  assert.equal(f.runs, 1, 'no suite starts on a busy machine');
  assert.equal(f.held()[0].attempts, 1);
  f.busy = false;
  f.due();
  await f.route();
  await until(() => f.merged());
  assert.equal(f.runs, 2);
});

test('a machine that stays busy does not hold the done for ever', async (t) => {
  assert.ok(GATE_HOLD_MAX_BUSY_WAITS > 0);
  const f = await floor(t, () => UNVERIFIED);
  await f.route();
  await until(() => f.held()[0]?.attempts === 1);
  f.busy = true;
  for (let i = 0; i <= GATE_HOLD_MAX_BUSY_WAITS; i += 1) { f.due(); await f.route(); }
  assert.equal(f.runs, 2, 'the wait is bounded, then the suite runs');
});

test('a parked done sent again under the same name is tried again and merges', async (t) => {
  let green = false;
  const f = await floor(t, () => (green ? GREEN : UNVERIFIED));
  await f.park();
  assert.equal(f.runs, GATE_HOLD_MAX_ATTEMPTS);
  await f.route();
  assert.equal(f.runs, f.parkedRuns, 'parked: no further run on its own');
  green = true;
  const later = new Date(fs.statSync(f.doneFile).mtimeMs + 5000);
  fs.utimesSync(f.doneFile, later, later);
  await until(async () => { await f.route(); return f.merged(); });
  assert.equal(f.runs, f.parkedRuns + 1);
});

test('a parked done is tried again when the branch moves', async (t) => {
  let green = false;
  const f = await floor(t, () => (green ? GREEN : UNVERIFIED));
  await f.park();
  green = true;
  commit(f.worktree, 'fix.txt', 'fix\n');
  await until(async () => { await f.route(); return f.merged(); });
  assert.equal(f.runs, f.parkedRuns + 1);
});

test('the suite-finished row of a run that could not verify names every red file, its rerun and the rerun error', async (t) => {
  const f = await floor(t, () => UNVERIFIED);
  await f.route();
  await until(() => f.held()[0]?.attempts === 1);
  assert.deepEqual((await f.finished()).reds, REDS);
});

test('the suite-finished row of a green run keeps the files the rerun excused', async (t) => {
  const reds = [{ file: FILE, timeout: true, rerun: 'green' }];
  const f = await floor(t, () => ({ ...GREEN, reds }));
  await f.route();
  await until(() => f.merged());
  assert.deepEqual((await f.finished()).reds, reds);
});

test('the batch run row names the red files too', async (t) => {
  const f = batchFloor(t, ['w/a', 'w/b']);
  const logs = [];
  const log = f.hive.appendLog.bind(f.hive);
  f.hive.appendLog = (e) => { logs.push(e); return log(e); };
  f.hive.campSuiteRunner = async () => UNVERIFIED;
  await drained(f.hive);
  assert.deepEqual(logs.find((e) => e.kind === 'camp-batch-gate-run')?.reds, REDS);
});
