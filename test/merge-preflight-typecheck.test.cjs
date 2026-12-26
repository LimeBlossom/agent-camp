'use strict';

/** merge_preflight runs the repo's own `typecheck` script whenever the worktree declares one, whatever testCommand
 *  says, and a done's worktree is typechecked the same way before the done reaches the Boss. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { mergePreflight, mergePreflightInPlace, typecheckScript, doneTypecheckAsync, DoneTypechecks } = loadTs('src/main/mergePreflight.ts');
const { classifyTypecheck, noVerdict } = loadTs('src/main/typecheckOutcome.ts');

const git = (...a) => {
  const r = spawnSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@e.x', ...a], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr}`);
  return r.stdout;
};
const put = (dir, rel, text) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), text); };

/** A repo with a stub typescript in its node_modules and a package.json whose typecheck script fails while a file
 *  carries the marker TYPE_ERROR (a stand-in for tsc). The worker's branch adds src/b.ts with `typeText`. */
function rig(t, { typeText = 'export const b = 1;', typecheck = true, script = 'node check-types.cjs', testCommand } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-pf-tc-'));
  t.after(() => rmTree(tmp));
  const repo = path.join(tmp, 'repo'), wt = path.join(tmp, 'wt');
  git('init', '-q', '-b', 'main', repo);
  put(repo, '.gitignore', 'node_modules\n');
  put(repo, 'a.txt', 'a');
  put(repo, 'node_modules/typescript/index.js', 'module.exports = {};');
  put(repo, 'check-types.cjs', "const fs = require('node:fs'); if (fs.readFileSync('src/b.ts', 'utf8').includes('TYPE_ERROR')) { console.error('src/b.ts: TS2322'); process.exit(2); }");
  put(repo, 'package.json', JSON.stringify({ name: 'x', scripts: typecheck ? { typecheck: script } : {} }));
  git('-C', repo, 'add', '.'); git('-C', repo, 'commit', '-qm', 'a');
  git('-C', repo, 'worktree', 'add', '-q', '-b', 'feat', wt, 'main');
  put(wt, 'src/b.ts', typeText);
  git('-C', wt, 'add', '.'); git('-C', wt, 'commit', '-qm', 'b');
  return { repo, wt, opts: { repo, worktree: wt, branch: 'feat', target: 'main', testCommand: testCommand ?? "node -e \"process.exit(0)\"" } };
}
const tc = (r) => r.checks.find((c) => c.name === 'typecheck');

test('a branch that fails the typecheck is refused even when testCommand passes', (t) => {
  const { opts } = rig(t, { typeText: 'export const b: number = "TYPE_ERROR";' });
  const r = mergePreflight(opts);
  assert.equal(r.verdict, 'fail');
  assert.equal(tc(r).status, 'fail');
  assert.match(tc(r).detail, /TS2322/);
  assert.equal(r.checks.find((c) => c.name === 'tests').status, 'pass');
});

test('a clean branch passes the typecheck check alongside the tests', (t) => {
  const { opts } = rig(t);
  const r = mergePreflight(opts);
  assert.equal(r.verdict, 'pass');
  assert.equal(tc(r).status, 'pass');
});

test('a merge that skips tests still typechecks, so the skip cannot land a type error', (t) => {
  const { opts } = rig(t, { typeText: 'TYPE_ERROR' });
  const r = mergePreflight({ ...opts, testCommand: undefined, skipTests: true });
  assert.equal(tc(r).status, 'fail');
  assert.equal(r.ok, false);
});

test('a repo with no typecheck script gets no typecheck check', (t) => {
  const { opts } = rig(t, { typecheck: false });
  const r = mergePreflight(opts);
  assert.equal(typecheckScript(opts.worktree), null);
  assert.equal(tc(r), undefined);
  assert.equal(r.verdict, 'pass');
});

test('the typecheck runs in the worker tree, so a worktree off the branch tip is refused, not typechecked', (t) => {
  const { wt, opts } = rig(t, { typeText: 'TYPE_ERROR' });
  git('-C', wt, 'checkout', '-q', '--detach', 'main');
  const r = mergePreflight(opts);
  assert.equal(tc(r).status, 'fail');
  assert.match(tc(r).detail, /not run: the worktree is not at the branch tip/);
});

/** What a shell reports for a child killed by SIGKILL. Exiting with it is safe under spawnSync, which shares this process group. */
const KILLED_SCRIPT = 'exit 137';

test('preflight: signal - a typecheck killed by a signal is no verdict, not a pass and not a failure either', async (t) => {
  const { opts } = rig(t, { script: KILLED_SCRIPT });
  for (const r of [mergePreflight(opts), await mergePreflightInPlace(opts)]) {
    assert.equal(tc(r).status, 'no-verdict', tc(r).detail);
    assert.equal(r.verdict, 'no-verdict');
    assert.equal(r.ok, false, 'no verdict never lands a merge');
    assert.match(tc(r).detail, /not a type error/);
  }
});

/** Runs until killed; it ends on its own long after the limit under test, so code that ignores the limit fails and does not hang. */
const HANG_ENDS_MS = 60_000;
const HANG_SCRIPT = `node -e "setTimeout(() => process.exit(2), ${HANG_ENDS_MS})"`;

test('a typecheck stopped at its limit is no verdict in the preflight, not a failure', (t) => {
  const { opts } = rig(t, { script: HANG_SCRIPT });
  const r = mergePreflight({ ...opts, typecheckTimeoutMs: 1000 });
  assert.equal(tc(r).status, 'no-verdict', tc(r).detail);
  assert.equal(r.verdict, 'no-verdict');
  assert.match(tc(r).detail, /timed out after 1s/);
});

test('a failed check beside a typecheck with no verdict still fails the preflight', (t) => {
  const { opts } = rig(t, { script: KILLED_SCRIPT, testCommand: 'node -e "process.exit(1)"' });
  const r = mergePreflight(opts);
  assert.equal(tc(r).status, 'no-verdict');
  assert.equal(r.verdict, 'fail');
});

test('classifyTypecheck: only an exit the checker chose is a pass or a failure', () => {
  const end = (x) => { const r = classifyTypecheck({ status: null, signal: null, timedOut: false, output: 'out', durationMs: 275_000, ...x }); return r.cause ?? r.outcome; };
  assert.equal(end({ status: 0 }), 'passed');
  assert.equal(end({ status: 1 }), 'failed');
  assert.equal(end({ status: 2 }), 'failed');
  assert.equal(end({ status: 255 }), 'failed');
  assert.equal(end({ signal: 'SIGKILL', timedOut: true }), 'timeout');
  assert.equal(end({ status: 1, timedOut: true }), 'timeout', 'npm may turn the kill into its own exit code');
  assert.equal(end({ signal: 'SIGKILL' }), 'signal');
  assert.equal(end({ status: 134 }), 'signal');
  assert.equal(end({ error: 'spawn sh EAGAIN' }), 'not-started');
  assert.equal(end({ status: 127 }), 'not-started');
  const killed = classifyTypecheck({ status: null, signal: 'SIGKILL', timedOut: true, output: '', durationMs: 300_000 });
  assert.equal(killed.durationMs, 300_000);
  assert.equal(typeof killed.load1, 'number');
});

test('doneTypecheckAsync names the failing tree; a clean tree or a repo without the script passes', async (t) => {
  const bad = rig(t, { typeText: 'TYPE_ERROR' });
  const failed = await doneTypecheckAsync(bad.wt);
  assert.equal(failed.outcome, 'failed');
  assert.match(failed.detail, /typecheck failed in [^]*TS2322/);
  const good = rig(t);
  assert.equal((await doneTypecheckAsync(good.wt)).outcome, 'passed');
  const none = rig(t, { typecheck: false, typeText: 'TYPE_ERROR' });
  assert.equal((await doneTypecheckAsync(none.wt)).outcome, 'passed');
});

test('doneTypecheckAsync returns before tsc exits, so the caller thread is not held for the run', async (t) => {
  const bad = rig(t, { typeText: 'TYPE_ERROR' });
  let settled = false;
  const run = doneTypecheckAsync(bad.wt).then((r) => { settled = true; return r; });
  assert.equal(settled, false);
  assert.match((await run).detail, /TS2322/);
});

test('DoneTypechecks answers pending until its run settles, then the same outcome for every done at that head', async () => {
  let release;
  let runs = 0;
  const checks = new DoneTypechecks(() => { runs++; return new Promise((r) => { release = r; }); }, () => true);
  assert.deepEqual(checks.take('/wt', 'h1'), { pending: true });
  assert.deepEqual(checks.take('/wt', 'h1'), { pending: true });
  assert.equal(runs, 1);
  release({ outcome: 'failed', detail: 'typecheck failed in /wt: TS2322' });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(checks.take('/wt', 'h1'), { pending: false, outcome: 'failed', detail: 'typecheck failed in /wt: TS2322' });
  checks.forgetNoVerdict('/wt', 'h1');
  assert.deepEqual(checks.take('/wt', 'h1'), { pending: false, outcome: 'failed', detail: 'typecheck failed in /wt: TS2322' }, 'a real failure is never dropped for a re-run');
  assert.equal(runs, 1, 'a second done at the same head reuses the result');
  assert.equal(checks.isPending('/wt', 'h1'), false);
  assert.deepEqual(checks.take('/wt', 'h2'), { pending: true });
  assert.equal(checks.isPending('/wt', 'h2'), true);
  assert.equal(runs, 2, 'a new head runs again');
});

test('DoneTypechecks answers at once, with no run, for a worktree with no typecheck script', () => {
  let runs = 0;
  const checks = new DoneTypechecks(() => { runs++; return Promise.resolve({ outcome: 'failed', detail: 'never' }); }, () => false);
  const v = checks.take('/wt', 'h1');
  assert.equal(v.pending, false);
  assert.equal(v.outcome, 'passed');
  assert.equal(runs, 0);
});

test('DoneTypechecks re-runs a head with no verdict only when asked, and one re-run serves every done on it', async () => {
  const ends = [];
  const checks = new DoneTypechecks(() => new Promise((r) => { ends.push(r); }), () => true);
  checks.take('/wt', 'h1');
  ends[0](noVerdict('timeout', 'killed', 300_000));
  await new Promise((r) => setImmediate(r));
  assert.equal(checks.take('/wt', 'h1').outcome, 'no-verdict');
  assert.equal(checks.take('/wt', 'h1').outcome, 'no-verdict');
  assert.equal(ends.length, 1, 'reading the result starts nothing');
  checks.forgetNoVerdict('/wt', 'h1');
  assert.deepEqual(checks.take('/wt', 'h1'), { pending: true });
  checks.forgetNoVerdict('/wt', 'h1');
  assert.deepEqual(checks.take('/wt', 'h1'), { pending: true });
  assert.equal(ends.length, 2, 'a run still going is not started twice');
});

test('DoneTypechecks turns a check that throws into no verdict, not a pass', async () => {
  const checks = new DoneTypechecks(() => Promise.reject(new Error('spawn EAGAIN')), () => true);
  checks.take('/wt', 'h1');
  await new Promise((r) => setImmediate(r));
  const v = checks.take('/wt', 'h1');
  assert.equal(v.pending, false);
  assert.equal(v.outcome, 'no-verdict');
  assert.equal(v.cause, 'not-started');
  assert.match(v.detail, /could not run.*EAGAIN/);
});

test('DoneTypechecks runs at most its limit at once and starts the next as one settles', async () => {
  const pending = [];
  const q = new DoneTypechecks((wt) => new Promise((resolve) => pending.push({ wt, resolve })), () => true, 2);
  for (let i = 0; i < 5; i++) assert.deepEqual(q.take('/wt' + i, 'h'), { pending: true });
  assert.deepEqual(pending.map((p) => p.wt), ['/wt0', '/wt1']);
  pending[0].resolve({ outcome: 'passed', detail: '' });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(pending.map((p) => p.wt), ['/wt0', '/wt1', '/wt2']);
  assert.deepEqual(q.take('/wt0', 'h'), { pending: false, outcome: 'passed', detail: '' });
  assert.equal(q.isPending('/wt4', 'h'), true, 'a queued run is pending');
});

test('NEW: stub MergeEvalHost, read the options sent; red on parent (the live typecheck timeout reaches the child)', async (t) => {
  const { MergeEvalHost } = loadTs('src/main/mergeEvalHost.ts');
  const { mergePreflightAsync } = loadTs('src/main/mergePreflight.ts');
  const { setTimingsConfigReader } = loadTs('src/main/timings.ts');
  const sent = [];
  t.mock.method(MergeEvalHost.prototype, 'available', () => true);
  t.mock.method(MergeEvalHost.prototype, 'preflight', async (o) => { sent.push(o.typecheckTimeoutMs); return { ok: true, verdict: 'pass', checks: [] }; });
  setTimingsConfigReader(() => ({ timings: { typecheckTimeoutMs: 777_000 } }));
  t.after(() => setTimingsConfigReader(null));
  const { opts } = rig(t);
  await mergePreflightAsync(opts);
  await mergePreflightAsync({ ...opts, typecheckTimeoutMs: 5000 });
  assert.deepEqual(sent, [777_000, 5000]);
});

test('NEW: hung stub, short o.typecheckTimeoutMs, cause timeout (mergePreflightInPlace, as the child runs it)', async (t) => {
  const { opts } = rig(t, { script: HANG_SCRIPT });
  const r = await mergePreflightInPlace({ ...opts, typecheckTimeoutMs: 1000 });
  assert.equal(tc(r).status, 'no-verdict', tc(r).detail);
  assert.match(tc(r).detail, /timed out after 1s/);
});

test('NEW: mergePreflight with no option and a config file, cause timeout (from CAMP_CONFIG_PATH)', (t) => {
  const { opts, repo } = rig(t, { script: HANG_SCRIPT });
  const config = path.join(path.dirname(repo), 'config.json');
  fs.writeFileSync(config, JSON.stringify({ timings: { typecheckTimeoutMs: 1000 } }));
  const saved = process.env.CAMP_CONFIG_PATH;
  process.env.CAMP_CONFIG_PATH = config;
  t.after(() => { if (saved === undefined) delete process.env.CAMP_CONFIG_PATH; else process.env.CAMP_CONFIG_PATH = saved; });
  const r = mergePreflight(opts);
  assert.equal(tc(r).status, 'no-verdict', tc(r).detail);
  assert.match(tc(r).detail, /timed out after 1s/);
});
