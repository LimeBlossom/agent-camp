'use strict';

require('../test-support/fixture-identity.cjs');

// A target that moves while a candidate's suite runs reruns the suite only when the moved commits touch the candidate's files;
// a base's failure list is run once per base sha.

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
const { runCampMergeSuite, clearBaselineRuns } = loadTs('src/main/campMergeSuite.ts');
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
const LINES = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
const lines = (edits = {}) => LINES.map((l, i) => edits[i] ?? l).join('\n') + '\n';

async function floor(t, onSuite, report) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-gate-norestart-'));
  t.after(() => rmTree(tmp));
  const repo = path.join(tmp, 'main-repo');
  const scratch = path.join(tmp, 'scratch');
  const wt = path.join(scratch, 'w1', 'MD-worker');
  git('init', '-q', '-b', TARGET, repo);
  commit(repo, 'shared.txt', lines());
  commit(repo, 'test/ok.test.cjs', "require('node:test')('ok', () => {});\n");
  git('-C', repo, 'branch', BRANCH);
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  git('-C', repo, 'worktree', 'add', '-q', wt, BRANCH);
  commit(wt, 'shared.txt', lines({ 0: 'A-by-worker' }));
  commit(wt, 'feature.txt', 'feature\n');
  const home = path.join(tmp, 'home');
  fs.mkdirSync(home);
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  hive.setFfMergeDeps({ repos: { Camp: repo, GT: path.join(home, 'no-gt'), HoHo: path.join(home, 'no-hoho') }, scratchRoot: scratch });
  const runs = [];
  hive.campSuiteRunner = async (plan, options) => {
    runs.push(plan);
    if (report) options?.onSnapshotSetup?.({ repo: plan.repo, revision: plan.candidate, setupMs: report.setupMs });
    if (runs.length === 1) onSuite(repo, wt);
    return { ok: true, line: 'node --test test/*.test.cjs: 1 tests, 0 failed' };
  };
  hive.writeTasks([{
    id: 'c', title: 'Card', assignee: 'w1', status: 'doing', project: 'PokeCamp', branch: BRANCH, steps: [{ title: 'work', kind: 'code' }],
    tokens: { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'boss', reason: 'fixture' }, dependsOn: [],
    createdAt: '2026-12-05T09:00:00Z', brief: 'x', notes: '', result: ''
  }]);
  fs.writeFileSync(path.join(home, 'hive', 'agents', 'w1', 'outbox', `done-${Date.now()}.json`), JSON.stringify({
    to: 'boss', act: 'done', subject: 'c done',
    body: `Branch: ${BRANCH}\nnode --test test/ok.test.cjs: 1 passed, 0 failed\nTokens: no change to turns, wakes, mails, nudges or prompt text per merge, net: same because only feature code changed.`
  }));
  hive.routeOnce();
  const logText = () => { try { return hiveLogText(hive); } catch { return ''; } };
  const merged = () => spawnSync('git', ['-C', repo, 'cat-file', '-e', `${TARGET}:feature.txt`]).status === 0;
  return { runs, logText, merged, repo };
}

test('a target that moved by disjoint commits during the suite reruns it on the commit that lands', async (t) => {
  const f = await floor(t, (repo) => commit(repo, 'other/unrelated.txt', 'moved\n'));
  await waitFor(() => f.merged());
  assert.equal(f.runs.length, 2, 'the suite ran again on the rebased candidate');
  assert.doesNotMatch(f.logText(), /reused-green-evidence/);
  assert.equal(f.runs[1].candidate, git('-C', f.repo, 'rev-parse', TARGET), 'the second run tested the commit that landed');
  assert.equal(git('-C', f.repo, 'show', `${TARGET}:shared.txt`), lines({ 0: 'A-by-worker' }).trim());
  assert.ok(fs.existsSync(path.join(f.repo, 'other', 'unrelated.txt')));
});

test('a candidate branch no worktree has checked out is rebased and tested again after a disjoint move', async (t) => {
  const f = await floor(t, (repo, wt) => {
    git('-C', wt, 'checkout', '-q', '-b', 'w1/next-card', TARGET);
    commit(repo, 'other/unrelated.txt', 'moved\n');
  });
  await waitFor(() => f.merged());
  assert.equal(f.runs.length, 2, 'the suite ran again on the rebased candidate');
  assert.doesNotMatch(f.logText(), /reused-green-evidence/);
});

test('a target that moved over a file the candidate changes reruns the suite', async (t) => {
  const f = await floor(t, (repo) => commit(repo, 'shared.txt', lines({ 6: 'G-by-other' })));
  await waitFor(() => f.merged());
  assert.equal(f.runs.length, 2, 'the suite ran again on the rebased candidate');
  assert.doesNotMatch(f.logText(), /reused-green-evidence/);
  assert.equal(git('-C', f.repo, 'show', `${TARGET}:shared.txt`), lines({ 0: 'A-by-worker', 6: 'G-by-other' }).trim());
});

test('a disjoint move whose rebase conflicts still declines and merges nothing', async (t) => {
  // feature.txt is a new file on both sides, so the file sets overlap and the rebase also conflicts.
  const f = await floor(t, (repo) => commit(repo, 'feature.txt', 'other feature\n'));
  await waitFor(() => /"suite-finished"[^\n]*"rebase-failure"/.test(f.logText()));
  assert.equal(f.merged() && git('-C', f.repo, 'show', `${TARGET}:feature.txt`) === 'feature', false);
  assert.equal(f.runs.length, 1);
});

test('the base-snapshot failure list is run once per base sha', async () => {
  clearBaselineRuns();
  const failure = { key: '["t",["x"]]', label: 't: x', comparable: true, mustPass: false };
  const calls = [];
  const runSnapshot = async (repo, head) => {
    calls.push(head);
    return { tests: 1, failed: 1, failures: [failure] };
  };
  const first = await runCampMergeSuite({ repo: '/r', candidate: 'cand1', base: 'basesha' }, { runSnapshot });
  const second = await runCampMergeSuite({ repo: '/r', candidate: 'cand2', base: 'basesha' }, { runSnapshot });
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.deepEqual(calls, ['cand1', 'basesha', 'cand2'], 'the second candidate reused the cached base run');
  await runCampMergeSuite({ repo: '/r', candidate: 'cand3', base: 'other' }, { runSnapshot });
  assert.deepEqual(calls.slice(3), ['cand3', 'other'], 'a different base runs its own baseline');
});

test('the base snapshot starts only after a red candidate finishes, a green candidate never starts it, and a throwing run is named', async () => {
  clearBaselineRuns();
  const failure = { key: '["t",["x"]]', label: 't: x', comparable: true, mustPass: false };
  const started = [];
  let active = 0;
  let peak = 0;
  const runSnapshot = async (repo, head) => {
    started.push(head);
    active += 1;
    peak = Math.max(peak, active);
    await sleep(20);
    active -= 1;
    if (head === 'boom') throw new Error('candidate blew up');
    if (head === 'basebad') throw new Error('base blew up');
    return head.startsWith('red') ? { tests: 1, failed: 1, failures: [failure] } : { tests: 1, failed: 0, failures: [] };
  };
  const green = await runCampMergeSuite({ repo: '/r', candidate: 'green1', base: 'b1' }, { runSnapshot });
  assert.equal(green.ok, true);
  await sleep(40);
  assert.deepEqual(started, ['green1'], 'a green candidate starts no base run');
  const red = await runCampMergeSuite({ repo: '/r', candidate: 'red0', base: 'b1' }, { runSnapshot });
  assert.equal(red.ok, false);
  assert.deepEqual(started.slice(1), ['red0', 'b1']);
  assert.equal(peak, 1, 'the base run started after the candidate finished');
  const thrown = await runCampMergeSuite({ repo: '/r', candidate: 'boom', base: 'b1' }, { runSnapshot });
  assert.match(thrown.reason, /could not verify boom/);
  clearBaselineRuns();
  const baseThrown = await runCampMergeSuite({ repo: '/r', candidate: 'red1', base: 'basebad' }, { runSnapshot });
  assert.equal(baseThrown.ok, false);
  assert.match(baseThrown.reason, /could not verify basebad/);
});

test('the job abort stops the candidate run, and a base run in flight', async () => {
  clearBaselineRuns();
  const failure = { key: '["t",["x"]]', label: 't: x', comparable: true, mustPass: false };
  const started = [];
  const aborted = [];
  const runSnapshot = (repo, head, signal) => new Promise((resolve, reject) => {
    started.push(head);
    // A finished run has nothing left to abort, so only a run still going records one.
    if (head.startsWith('red')) return resolve({ tests: 1, failed: 1, failures: [failure] });
    signal?.addEventListener('abort', () => { aborted.push(head); reject(new Error('aborted ' + head)); });
  });
  const hang = new AbortController();
  const hung = runCampMergeSuite({ repo: '/r', candidate: 'hang1', base: 'b-unused' }, { runSnapshot, signal: hang.signal });
  await sleep(30);
  hang.abort();
  assert.equal((await hung).ok, false);
  assert.deepEqual(aborted, ['hang1']);
  assert.deepEqual(started, ['hang1'], 'no base run was started for a candidate that never finished');
  const controller = new AbortController();
  const job = runCampMergeSuite({ repo: '/r', candidate: 'red1', base: 'b-hang' }, { runSnapshot, signal: controller.signal });
  await waitFor(() => started.includes('b-hang'));
  controller.abort();
  assert.equal((await job).ok, false);
  assert.deepEqual(aborted.slice(1), ['b-hang']);
});

test('a base run another candidate still holds is not aborted when one job aborts', async () => {
  clearBaselineRuns();
  const aborted = [];
  const started = [];
  const failure = { key: '["t",["x"]]', label: 't: x', comparable: true, mustPass: false };
  const runSnapshot = (repo, head, signal) => new Promise((resolve) => {
    started.push(head);
    signal?.addEventListener('abort', () => aborted.push(head));
    setTimeout(() => resolve({ tests: 1, failed: 1, failures: [failure] }), head === 'shared' ? 100 : 10);
  });
  const controller = new AbortController();
  const first = runCampMergeSuite({ repo: '/r', candidate: 'red2', base: 'shared' }, { runSnapshot, signal: controller.signal });
  const second = runCampMergeSuite({ repo: '/r', candidate: 'red3', base: 'shared' }, { runSnapshot });
  await waitFor(() => started.includes('shared'));
  controller.abort();
  assert.equal((await second).ok, true, 'the other candidate still got the base run');
  await first;
  assert.equal(started.filter((head) => head === 'shared').length, 1, 'both candidates shared one base run');
  assert.ok(!aborted.includes('shared'));
});

test('two real snapshots of one repo run in parallel and leave it clean with core.bare false', async (t) => {
  const { runSnapshot, withRepoGitLock } = loadTs('src/main/campMergeSuite.ts');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-gate-parsnap-'));
  t.after(() => rmTree(tmp));
  const repo = path.join(tmp, 'repo');
  git('init', '-q', '-b', TARGET, repo);
  commit(repo, 'test/ok.test.cjs', "require('node:test')('ok', () => {});\n");
  const base = git('-C', repo, 'rev-parse', 'HEAD');
  commit(repo, 'feature.txt', 'feature\n');
  const head = git('-C', repo, 'rev-parse', 'HEAD');
  const flips = [];
  const setups = [];
  const options = { onCoreBareRestored: (info) => flips.push(info), onSnapshotSetup: (info) => setups.push(info) };
  const [a, b] = await Promise.all([
    runSnapshot(process.execPath, repo, head, options),
    runSnapshot(process.execPath, repo, base, options),
  ]);
  assert.equal(a.failures.length, 0);
  assert.equal(b.failures.length, 0);
  assert.deepEqual(flips, []);
  assert.deepEqual(setups.map((s) => s.revision).sort(), [base, head].sort(), 'each real snapshot reported its setup time');
  for (const s of setups) assert.ok(Number.isFinite(s.setupMs) && s.setupMs >= 0);
  assert.equal(git('-C', repo, 'config', '--bool', 'core.bare'), 'false');
  assert.equal(git('-C', repo, 'worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('worktree ')).length, 1);
  // git steps on one repo never overlap
  let active = 0, peak = 0;
  const step = async () => { active += 1; peak = Math.max(peak, active); await sleep(20); active -= 1; };
  await Promise.all([withRepoGitLock(repo, step), withRepoGitLock(repo, step), withRepoGitLock(repo, step)]);
  assert.equal(peak, 1);
});

test('a suite that flips core.bare and then crashes leaves the repo non-bare', async (t) => {
  const { runSnapshot } = loadTs('src/main/campMergeSuite.ts');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-gate-crash-'));
  t.after(() => rmTree(tmp));
  const repo = path.join(tmp, 'repo');
  git('init', '-q', '-b', TARGET, repo);
  commit(repo, 'test/ok.test.cjs', "require('node:test')('ok', () => {});\n");
  const head = git('-C', repo, 'rev-parse', 'HEAD');
  const fake = path.join(tmp, 'fake-node.sh');
  fs.writeFileSync(fake, `#!/bin/sh\ngit -C '${repo}' config core.bare true\nexit 2\n`, { mode: 0o755 });
  const flips = [];
  await assert.rejects(runSnapshot(fake, repo, head, { onCoreBareRestored: (info) => flips.push(info) }));
  assert.equal(git('-C', repo, 'config', '--bool', 'core.bare'), 'false');
  assert.equal(flips.length, 1);
  assert.equal(flips[0].restored, true);
  assert.equal(git('-C', repo, 'worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('worktree ')).length, 1);
});

test('suite-finished carries the snapshot setup time the runner reports', async (t) => {
  const f = await floor(t, () => {}, { setupMs: 42 });
  await waitFor(() => f.merged());
  await waitFor(() => /"suite-finished"[^\n]*"snapshotSetupMs":42/.test(f.logText()), 10_000);
});
