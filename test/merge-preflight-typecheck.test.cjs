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

const { mergePreflight, typecheckScript, doneTypecheckRefusalAsync, DoneTypechecks } = loadTs('src/main/mergePreflight.ts');

const git = (...a) => {
  const r = spawnSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@e.x', ...a], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr}`);
  return r.stdout;
};
const put = (dir, rel, text) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), text); };

/** A repo with a stub typescript in its node_modules and a package.json whose typecheck script fails while a file
 *  carries the marker TYPE_ERROR (a stand-in for tsc). The worker's branch adds src/b.ts with `typeText`. */
function rig(t, { typeText = 'export const b = 1;', typecheck = true, testCommand } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-pf-tc-'));
  t.after(() => rmTree(tmp));
  const repo = path.join(tmp, 'repo'), wt = path.join(tmp, 'wt');
  git('init', '-q', '-b', 'main', repo);
  put(repo, '.gitignore', 'node_modules\n');
  put(repo, 'a.txt', 'a');
  put(repo, 'node_modules/typescript/index.js', 'module.exports = {};');
  put(repo, 'check-types.cjs', "const fs = require('node:fs'); if (fs.readFileSync('src/b.ts', 'utf8').includes('TYPE_ERROR')) { console.error('src/b.ts: TS2322'); process.exit(2); }");
  put(repo, 'package.json', JSON.stringify({ name: 'x', scripts: typecheck ? { typecheck: 'node check-types.cjs' } : {} }));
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

test('doneTypecheckRefusalAsync names the failing tree; a clean tree or a repo without the script has no refusal', async (t) => {
  const bad = rig(t, { typeText: 'TYPE_ERROR' });
  assert.match(await doneTypecheckRefusalAsync(bad.wt), /typecheck failed in .*TS2322|TS2322/);
  const good = rig(t);
  assert.equal(await doneTypecheckRefusalAsync(good.wt), null);
  const none = rig(t, { typecheck: false, typeText: 'TYPE_ERROR' });
  assert.equal(await doneTypecheckRefusalAsync(none.wt), null);
});

test('doneTypecheckRefusalAsync returns before tsc exits, so the caller thread is not held for the run', async (t) => {
  const bad = rig(t, { typeText: 'TYPE_ERROR' });
  let settled = false;
  const run = doneTypecheckRefusalAsync(bad.wt).then((r) => { settled = true; return r; });
  assert.equal(settled, false);
  assert.match(await run, /TS2322/);
});

test('DoneTypechecks answers pending until its run settles, then the same refusal for every done at that head', async () => {
  let release;
  let runs = 0;
  const checks = new DoneTypechecks(() => { runs++; return new Promise((r) => { release = r; }); }, () => true);
  assert.deepEqual(checks.take('/wt', 'h1'), { pending: true });
  assert.deepEqual(checks.take('/wt', 'h1'), { pending: true });
  assert.equal(runs, 1);
  release('typecheck failed in /wt: TS2322');
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(checks.take('/wt', 'h1'), { pending: false, refusal: 'typecheck failed in /wt: TS2322' });
  assert.deepEqual(checks.take('/wt', 'h1'), { pending: false, refusal: 'typecheck failed in /wt: TS2322' });
  assert.equal(runs, 1, 'a second done at the same head reuses the result');
  assert.equal(checks.isPending('/wt', 'h1'), false);
  assert.deepEqual(checks.take('/wt', 'h2'), { pending: true });
  assert.equal(checks.isPending('/wt', 'h2'), true);
  assert.equal(runs, 2, 'a new head runs again');
});

test('DoneTypechecks answers at once, with no run, for a worktree with no typecheck script', () => {
  let runs = 0;
  const checks = new DoneTypechecks(() => { runs++; return Promise.resolve('never'); }, () => false);
  assert.deepEqual(checks.take('/wt', 'h1'), { pending: false, refusal: null });
  assert.equal(runs, 0);
});

test('DoneTypechecks turns a check that throws into a refusal, not a pass', async () => {
  const checks = new DoneTypechecks(() => Promise.reject(new Error('spawn EAGAIN')), () => true);
  checks.take('/wt', 'h1');
  await new Promise((r) => setImmediate(r));
  const v = checks.take('/wt', 'h1');
  assert.equal(v.pending, false);
  assert.match(v.refusal, /could not run.*EAGAIN/);
});

test('DoneTypechecks runs at most its limit at once and starts the next as one settles', async () => {
  const pending = [];
  const q = new DoneTypechecks((wt) => new Promise((resolve) => pending.push({ wt, resolve })), () => true, 2);
  for (let i = 0; i < 5; i++) assert.deepEqual(q.take('/wt' + i, 'h'), { pending: true });
  assert.deepEqual(pending.map((p) => p.wt), ['/wt0', '/wt1']);
  pending[0].resolve(null);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(pending.map((p) => p.wt), ['/wt0', '/wt1', '/wt2']);
  assert.deepEqual(q.take('/wt0', 'h'), { pending: false, refusal: null });
  assert.equal(q.isPending('/wt4', 'h'), true, 'a queued run is pending');
});
