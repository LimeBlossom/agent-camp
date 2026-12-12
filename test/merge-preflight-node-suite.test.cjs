'use strict';

/** merge_preflight's nodeSuite option: the standard Node suite runs detached with stdin closed
 *  and a bounded timeout, the full TAP is kept in a file, and the check reports compact totals,
 *  failed test names with a concise error, and the log path. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { mergePreflight } = loadTs('src/main/mergePreflight.ts');
const { handleCampMcpCall, CAMP_MCP_TOOLS } = loadTs('src/main/campTools.ts');

const git = (...a) => {
  const r = spawnSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@e.x', ...a], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr}`);
  return r.stdout;
};
const put = (dir, rel, text) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), text); };

/** A repo + worktree whose test/ folder holds the given files, committed on the branch. */
function rig(t, files, { nodeModules = true } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-pf-suite-'));
  t.after(() => rmTree(tmp));
  const repo = path.join(tmp, 'repo'), wt = path.join(tmp, 'wt');
  git('init', '-q', '-b', 'main', repo);
  put(repo, '.gitignore', 'node_modules\n');
  put(repo, 'a.txt', 'a');
  git('-C', repo, 'add', '.'); git('-C', repo, 'commit', '-qm', 'a');
  // The main checkout's dependencies (a stub `typescript`, which load-ts.cjs needs). On by default, as in a real checkout.
  if (nodeModules) put(repo, 'node_modules/typescript/index.js', 'module.exports = {};');
  git('-C', repo, 'worktree', 'add', '-q', '-b', 'feat', wt, 'main');
  for (const [name, text] of Object.entries(files)) put(wt, `test/${name}`, text);
  git('-C', wt, 'add', '.'); git('-C', wt, 'commit', '-qm', 'tests');
  return { opts: { repo, worktree: wt, branch: 'feat', target: 'main', nodeSuite: true } };
}
const tapOf = (c) => /^TAP: (.+)$/m.exec(c.detail)[1];
const testsCheck = (r) => r.checks.find((c) => c.name === 'tests');
const PASS = "require('node:test')('ok one', () => {}); require('node:test')('ok two', () => {});";
const FAIL = "const t = require('node:test'); t('breaks here', () => { throw new Error('expected 1 to be 2'); }); t('fine', () => {});";

test('a passing suite reports totals and the TAP path, not the output', (t) => {
  const { opts } = rig(t, { 'a.test.cjs': PASS });
  const r = mergePreflight(opts);
  const c = testsCheck(r);
  assert.equal(c.status, 'pass');
  assert.match(c.detail, /2 tests, 2 pass, 0 fail/);
  assert.ok(c.detail.length < 400, c.detail);
  assert.match(fs.readFileSync(tapOf(c), 'utf8'), /^ok 1 - ok one/m);
});

test('a failing suite names the failed tests with a concise error and keeps the full TAP', (t) => {
  const { opts } = rig(t, { 'a.test.cjs': PASS, 'b.test.cjs': FAIL });
  const r = mergePreflight(opts);
  const c = testsCheck(r);
  assert.equal(r.verdict, 'fail');
  assert.equal(c.status, 'fail');
  assert.match(c.detail, /4 tests, 3 pass, 1 fail/);
  assert.match(c.detail, /not ok \d+ - breaks here: expected 1 to be 2/);
  assert.ok(!/ok one/.test(c.detail), 'passing test names stay out of the report');
  assert.match(fs.readFileSync(tapOf(c), 'utf8'), /ok one/);
});

test('a stalled suite is cut off at the timeout and its whole process group is killed', (t) => {
  const marker = path.join(os.tmpdir(), `md-pf-stall-${process.pid}`);
  t.after(() => fs.rmSync(marker, { force: true }));
  const stall = `const t = require('node:test'); t('hangs', async () => { require('fs').writeFileSync(${JSON.stringify(marker)}, String(process.pid)); await new Promise(() => setInterval(() => {}, 1000)); });`;
  const { opts } = rig(t, { 'stall.test.cjs': stall });
  const started = Date.now();
  const r = mergePreflight({ ...opts, testTimeoutSec: 1 });
  assert.ok(Date.now() - started < 15000);
  const c = testsCheck(r);
  assert.equal(c.status, 'fail');
  assert.match(c.detail, /timed out after 1s/);
  assert.ok(tapOf(c));
  const pid = Number(fs.readFileSync(marker, 'utf8'));
  const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
  for (let i = 0; i < 40 && alive(); i++) spawnSync('sleep', ['0.05']);
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, 'the hung test process must not outlive the check');
});

test('an explicit testCommand wins and existing callers are unchanged', (t) => {
  const { opts } = rig(t, { 'a.test.cjs': FAIL });
  const r = mergePreflight({ ...opts, testCommand: 'true' });
  assert.equal(testsCheck(r).status, 'pass');
  assert.match(testsCheck(r).detail, /^true exited 0/);
  assert.doesNotMatch(testsCheck(r).detail, /TAP:/);
});

test('the tool carries nodeSuite and no caller-chosen output path', (t) => {
  const { opts } = rig(t, { 'a.test.cjs': PASS });
  const tool = CAMP_MCP_TOOLS.find((x) => x.name === 'merge_preflight');
  assert.equal(tool.inputSchema.properties.nodeSuite.type, 'boolean');
  assert.equal(tool.inputSchema.properties.tapPath, undefined);
  assert.equal(CAMP_MCP_TOOLS.filter((x) => x.name === 'merge_preflight').length, 1);
  const res = handleCampMcpCall('merge_preflight', opts, { hiveRoot: os.tmpdir(), agentId: 'god' });
  assert.equal(JSON.parse(res.content[0].text).verdict, 'pass');
});

test('a caller-supplied output path is ignored: TAP lands in a fresh private temp directory', (t) => {
  const { opts } = rig(t, { 'a.test.cjs': PASS });
  const victim = path.join(os.tmpdir(), `md-pf-victim-${process.pid}`);
  fs.writeFileSync(victim, 'keep me');
  t.after(() => fs.rmSync(victim, { force: true }));
  const r1 = mergePreflight({ ...opts, tapPath: victim });
  const r2 = mergePreflight({ ...opts, tapPath: victim });
  assert.equal(fs.readFileSync(victim, 'utf8'), 'keep me');
  const [p1, p2] = [tapOf(testsCheck(r1)), tapOf(testsCheck(r2))];
  assert.notEqual(path.dirname(p1), path.dirname(p2), 'each run gets a fresh directory');
  for (const p of [p1, p2]) {
    assert.ok(path.resolve(p).startsWith(path.resolve(os.tmpdir()) + path.sep));
    assert.equal(fs.statSync(path.dirname(p)).mode & 0o077, 0, 'directory is private');
  }
  t.after(() => { for (const p of [p1, p2]) fs.rmSync(path.dirname(p), { recursive: true, force: true }); });
});

test('invalid timeouts fall back to a finite bound instead of running unbounded', (t) => {
  const stall = "const t = require('node:test'); t('hangs', async () => { await new Promise(() => setInterval(() => {}, 1000)); });";
  const { opts } = rig(t, { 'stall.test.cjs': PASS });
  for (const bad of [0, -5, NaN, Infinity, 'soon']) {
    const r = mergePreflight({ ...opts, testTimeoutSec: bad });
    assert.equal(testsCheck(r).status, 'pass', String(bad));
  }
  const { runNodeSuite, NODE_SUITE_MAX_TIMEOUT_SEC, DEFAULT_TEST_TIMEOUT_SEC } = loadTs('src/main/mergePreflight.ts');
  assert.ok(Number.isFinite(NODE_SUITE_MAX_TIMEOUT_SEC) && NODE_SUITE_MAX_TIMEOUT_SEC >= DEFAULT_TEST_TIMEOUT_SEC);
  assert.equal(typeof runNodeSuite, 'function');
  void stall;
});

test('setup and read failures come back as failed checks, never throw', (t) => {
  const { opts } = rig(t, { 'a.test.cjs': PASS });
  const missing = mergePreflight({ ...opts, worktree: path.join(os.tmpdir(), 'md-pf-missing-' + process.pid) });
  assert.equal(testsCheck(missing).status, 'fail');
  const unreadable = rig(t, { 'a.test.cjs': PASS });
  const dir = path.join(unreadable.opts.worktree, 'test');
  fs.chmodSync(dir, 0o000);
  try {
    if (process.getuid && process.getuid() !== 0) {
      const c = loadTs('src/main/mergePreflight.ts').runNodeSuite(unreadable.opts.worktree);
      assert.equal(c.status, 'fail');
      assert.match(c.detail, /node suite could not run/);
    }
  } finally { fs.chmodSync(dir, 0o755); }
});

test('a timeout kills only the owned process tree', (t) => {
  const bystander = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  t.after(() => { try { bystander.kill('SIGKILL'); } catch { /* gone */ } });
  const marker = path.join(os.tmpdir(), `md-pf-own-${process.pid}`);
  t.after(() => fs.rmSync(marker, { force: true }));
  const stall = `const t = require('node:test'); t('hangs', async () => { require('fs').writeFileSync(${JSON.stringify(marker)}, String(process.pid)); await new Promise(() => setInterval(() => {}, 1000)); });`;
  const { opts } = rig(t, { 'stall.test.cjs': stall });
  mergePreflight({ ...opts, testTimeoutSec: 1 });
  assert.doesNotThrow(() => process.kill(bystander.pid, 0), 'an unrelated process survives');
});

// A test file that loads a module from node_modules, as load-ts.cjs does for every suite file.
const NEEDS_DEP = "require('typescript'); require('node:test')('uses a dep', () => {});";
const NEEDS_DEP_FAILS = "require('typescript'); require('node:test')('breaks', () => { throw new Error('boom'); });";
const noWorktreeDeps = (wt) => assert.throws(() => fs.lstatSync(path.join(wt, 'node_modules')), /ENOENT/);

test('a worktree without node_modules runs on the repo node_modules, then gives the link back', (t) => {
  const { opts } = rig(t, { 'dep.test.cjs': NEEDS_DEP }, { nodeModules: true });
  const c = testsCheck(mergePreflight(opts));
  assert.equal(c.status, 'pass', c.detail);
  assert.match(c.detail, /1 tests, 1 pass, 0 fail/);
  noWorktreeDeps(opts.worktree);
  assert.equal(git('-C', opts.worktree, 'status', '--porcelain'), '');
});

test('a failing suite still gives the node_modules link back', (t) => {
  const { opts } = rig(t, { 'dep.test.cjs': NEEDS_DEP_FAILS }, { nodeModules: true });
  const c = testsCheck(mergePreflight(opts));
  assert.equal(c.status, 'fail');
  assert.match(c.detail, /not ok \d+ - breaks: boom/);
  noWorktreeDeps(opts.worktree);
});

test('a worktree with its own node_modules keeps it and is not linked over', (t) => {
  const { opts } = rig(t, { 'dep.test.cjs': NEEDS_DEP }, { nodeModules: true });
  put(opts.worktree, 'node_modules/typescript/index.js', 'module.exports = {};');
  const c = testsCheck(mergePreflight(opts));
  assert.equal(c.status, 'pass', c.detail);
  const st = fs.lstatSync(path.join(opts.worktree, 'node_modules'));
  assert.ok(st.isDirectory() && !st.isSymbolicLink(), 'the worktree keeps its own folder');
});

test('no node_modules in the repo is one test-env check naming the folder, not hundreds of load errors', (t) => {
  const { opts } = rig(t, { 'dep.test.cjs': NEEDS_DEP }, { nodeModules: false });
  const r = mergePreflight(opts);
  assert.equal(r.verdict, 'fail');
  assert.deepEqual(r.checks.filter((x) => x.name === 'test-env').map((x) => x.status), ['fail']);
  assert.equal(r.checks.some((x) => x.name === 'tests'), false, 'the suite does not run');
  const env = r.checks.find((x) => x.name === 'test-env');
  assert.match(env.detail, new RegExp(path.join(opts.repo, 'node_modules').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(env.detail, /npm install/);
  noWorktreeDeps(opts.worktree);
});

test('real reporter output: nested suites list the failing leaf once with its error', (t) => {
  const nested = "const { describe, it } = require('node:test'); describe('outer', () => { describe('inner', () => { it('leaf fails', () => { throw new Error('leaf boom'); }); it('leaf ok', () => {}); }); });";
  const { opts } = rig(t, { 'n.test.cjs': nested });
  const c = testsCheck(mergePreflight(opts));
  assert.equal(c.status, 'fail');
  assert.match(c.detail, /leaf fails/);
  assert.match(c.detail, /leaf boom/);
  assert.ok((c.detail.match(/not ok/g) || []).length <= 3, c.detail);
});

test('real reporter output: a run cut off mid-way reports what it has without invented totals', (t) => {
  const cut = "const it = require('node:test'); it('first', () => {}); it('second', async () => { await new Promise((r) => setTimeout(r, 60000)); });";
  const { opts } = rig(t, { 'cut.test.cjs': cut });
  const c = testsCheck(mergePreflight({ ...opts, testTimeoutSec: 1 }));
  assert.equal(c.status, 'fail');
  assert.match(c.detail, /timed out after 1s/);
  assert.doesNotMatch(c.detail, /\d+ tests, \d+ pass/);
});

const { summarizeTap, boundedSuiteTimeoutSec, NODE_SUITE_MAX_TIMEOUT_SEC, DEFAULT_TEST_TIMEOUT_SEC } = loadTs('src/main/mergePreflight.ts');
const failedLines = (c) => c.detail.split('\n').filter((l) => /^not ok /.test(l));

test('arbitrary nesting: only the failing leaves are listed, each once, with exact names and errors', (t) => {
  const deep = `const { describe, it } = require('node:test');
describe('L1', () => { describe('L2', () => { describe('L3', () => { describe('L4', () => {
  it('deep leaf', () => { throw new Error('deep boom'); }); it('deep ok', () => {}); });
  it('mid leaf', () => { throw new Error('mid boom'); }); }); });
  describe('L2b', () => { it('side leaf', () => { throw new Error('side boom'); }); }); });
describe('Other', () => { it('fine', () => {}); });`;
  const { opts } = rig(t, { 'deep.test.cjs': deep });
  const c = testsCheck(mergePreflight(opts));
  assert.equal(c.status, 'fail');
  const lines = failedLines(c);
  assert.deepEqual(lines.map((l) => l.replace(/^not ok \d+ - /, '')),
    ['deep leaf: deep boom', 'mid leaf: mid boom', 'side leaf: side boom']);
  for (const agg of ['L1', 'L2', 'L2b', 'L3', 'L4']) assert.ok(!lines.some((l) => new RegExp(` - ${agg}(:|$)`).test(l)), `${agg} is only an aggregate`);
  const parsed = summarizeTap(fs.readFileSync(tapOf(c), 'utf8'));
  assert.equal(parsed.failed.length, 3);
});

test('a failing top-level test with no failing children is still reported', () => {
  const tap = 'TAP version 13\nnot ok 1 - lonely\n  ---\n  error: \'solo boom\'\n  ...\n1..1\n# tests 1\n# pass 0\n# fail 1\n';
  assert.deepEqual(summarizeTap(tap).failed, ['not ok 1 - lonely: solo boom']);
});

test('timeout validation: invalid values fall back to the default, large ones clamp, valid ones pass through', () => {
  for (const bad of [0, -1, NaN, Infinity, -Infinity, '5', null, undefined, {}, true]) assert.equal(boundedSuiteTimeoutSec(bad), DEFAULT_TEST_TIMEOUT_SEC, String(bad));
  assert.equal(boundedSuiteTimeoutSec(1e9), NODE_SUITE_MAX_TIMEOUT_SEC);
  assert.equal(boundedSuiteTimeoutSec(NODE_SUITE_MAX_TIMEOUT_SEC + 1), NODE_SUITE_MAX_TIMEOUT_SEC);
  assert.equal(boundedSuiteTimeoutSec(0.5), 0.5);
  assert.equal(boundedSuiteTimeoutSec(120), 120);
});

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const waitDead = (pid) => { for (let i = 0; i < 60 && alive(pid); i++) spawnSync('sleep', ['0.05']); return !alive(pid); };

/** A test file that leaves a descendant process behind (same process group) and records both pids. */
const leaver = (marker) => `const t = require('node:test'); const { spawn } = require('node:child_process');
t('leaves a descendant', () => {
  const d = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  d.unref(); require('fs').writeFileSync(${JSON.stringify(marker)}, String(d.pid));
});`;

test('a timeout terminates the owned descendants and leaves a bystander alone', (t) => {
  const marker = path.join(os.tmpdir(), `md-pf-desc-${process.pid}-a`);
  t.after(() => fs.rmSync(marker, { force: true }));
  const bystander = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  t.after(() => { try { bystander.kill('SIGKILL'); } catch { /* gone */ } });
  const hang = `${leaver(marker)}\nrequire('node:test')('hangs', async () => { await new Promise(() => setInterval(() => {}, 1000)); });`;
  const { opts } = rig(t, { 'h.test.cjs': hang });
  mergePreflight({ ...opts, testTimeoutSec: 1 });
  const desc = Number(fs.readFileSync(marker, 'utf8'));
  assert.ok(waitDead(desc), 'the owned descendant must not outlive the timeout');
  assert.ok(alive(bystander.pid), 'the unrelated bystander survives');
});

test('normal exit: a leftover descendant of the run is cleaned up as under the original contract; bystander survives', (t) => {
  const marker = path.join(os.tmpdir(), `md-pf-desc-${process.pid}-b`);
  t.after(() => fs.rmSync(marker, { force: true }));
  const bystander = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  t.after(() => { try { bystander.kill('SIGKILL'); } catch { /* gone */ } });
  const { opts } = rig(t, { 'l.test.cjs': leaver(marker) });
  const r = mergePreflight(opts);
  assert.equal(testsCheck(r).status, 'pass');
  const desc = Number(fs.readFileSync(marker, 'utf8'));
  assert.ok(waitDead(desc), 'a descendant left running after a normal exit is terminated');
  assert.ok(alive(bystander.pid));
  assert.match(fs.readFileSync(tapOf(testsCheck(r)), 'utf8'), /^ok 1 - leaves a descendant/m, 'TAP stays available');
});

test('a failed parent with its own hook failure stays listed next to its failing children, in TAP order', (t) => {
  const hooky = `const { describe, it, after } = require('node:test');
describe('A', () => { it('a leaf', () => { throw new Error('a boom'); }); });
describe('Hooky', () => { it('h child fails', () => { throw new Error('child boom'); }); it('h child ok', () => {}); after(() => { throw new Error('hook boom'); }); });
describe('B', () => { it('b leaf', () => { throw new Error('b boom'); }); });
it('top fails', () => { throw new Error('top boom'); });`;
  const { opts } = rig(t, { 'h.test.cjs': hooky });
  const c = testsCheck(mergePreflight(opts));
  assert.deepEqual(failedLines(c).map((l) => l.replace(/^not ok \d+ - /, '')),
    ['a leaf: a boom', 'h child fails: child boom', 'Hooky: hook boom', 'b leaf: b boom', 'top fails: top boom']);
});

test('preflight never signals a process group: ownership stays with a live supervisor', (t) => {
  const marker = path.join(os.tmpdir(), `md-pf-desc-${process.pid}-c`);
  t.after(() => fs.rmSync(marker, { force: true }));
  const { opts } = rig(t, { 'l.test.cjs': leaver(marker) });
  const realKill = process.kill;
  const calls = [];
  process.kill = (pid, sig) => { calls.push([pid, sig]); return realKill.call(process, pid, sig); };
  let r;
  try { r = mergePreflight(opts); } finally { process.kill = realKill; }
  assert.equal(testsCheck(r).status, 'pass');
  assert.deepEqual(calls.filter(([pid]) => pid < 0 || pid === 0), [], 'no group is addressed from the caller');
  assert.ok(waitDead(Number(fs.readFileSync(marker, 'utf8'))), 'the supervisor still cleaned up the descendant');
});

/** Fixture: the test file walks up from itself (test file -> nested node --test runner -> supervisor) with ps,
 *  and only signals the supervisor after its command line proves it is this run's supervisor script. No procfs,
 *  no process group. It records every pid it knows so the outer test can clean up what it owns. */
const supervisorKiller = (marker) => `const t = require('node:test'); const { spawn, spawnSync } = require('node:child_process'); const fs = require('node:fs');
const ps = (pid) => { const r = spawnSync('ps', ['-o', 'ppid=', '-o', 'command=', '-p', String(pid)], { encoding: 'utf8' }); const m = /^\\s*(\\d+)\\s+(.*)$/m.exec(r.stdout || ''); return m && { ppid: Number(m[1]), command: m[2] }; };
t('kills its real supervisor', () => {
  const d = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }); d.unref();
  const runner = process.ppid; const sup = ps(runner);
  const record = { desc: d.pid, runner, supervisor: sup && sup.ppid };
  fs.writeFileSync(${JSON.stringify(marker)}, JSON.stringify(record));
  const info = sup && ps(sup.ppid);
  if (!info || !/camp-preflight[^ ]*[\\/]supervisor\\.cjs/.test(info.command)) throw new Error('refusing to signal: not the supervisor: ' + (info && info.command));
  process.kill(sup.ppid, 'SIGKILL');
});`;

test('a supervisor that dies without a result: no status, bounded failure, bystander survives, owned children are cleaned up', (t) => {
  const marker = path.join(os.tmpdir(), `md-pf-desc-${process.pid}-d`);
  const bystander = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  t.after(() => {
    try { bystander.kill('SIGKILL'); } catch { /* gone */ }
    try { const r = JSON.parse(fs.readFileSync(marker, 'utf8')); for (const pid of [r.desc, r.runner]) try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } } catch { /* never written */ }
    fs.rmSync(marker, { force: true });
  });
  const { opts } = rig(t, { 'k.test.cjs': supervisorKiller(marker) });
  const started = Date.now();
  const c = testsCheck(mergePreflight({ ...opts, testTimeoutSec: 20 }));
  const rec = JSON.parse(fs.readFileSync(marker, 'utf8'));
  assert.equal(c.status, 'fail');
  assert.match(c.detail, /ended without a result from its supervisor/);
  assert.ok(Date.now() - started < 15000, 'fails well inside the timeout, not by waiting it out');
  assert.ok(alive(bystander.pid), 'the unrelated bystander survives');
  assert.ok(waitDead(rec.supervisor), 'the supervisor is really gone');
  assert.ok(waitDead(rec.runner), 'the nested runner does not outlive its lost supervisor');
  assert.ok(waitDead(rec.desc), 'the fixture-owned descendant does not outlive its lost supervisor');
});

// ---- review fixes: overlapping runs share the link; coverage gaps ----
const { nodeSuiteChecks } = loadTs('src/main/mergePreflight.ts');
const sleepMs = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const waitFor = (file, ms = 20000) => { for (let i = 0; i < ms / 25 && !fs.existsSync(file); i++) sleepMs(25); return fs.existsSync(file); };

test('an overlapping run that finishes first does not take the link out from under a run still using it', (t) => {
  const { opts } = rig(t, { 'x.test.cjs': PASS }, { nodeModules: true });
  const sig = fs.mkdtempSync(path.join(os.tmpdir(), 'md-pf-sig-'));
  t.after(() => rmTree(sig));
  const [aReady, bReady, aDone] = ['a-ready', 'b-ready', 'a-done'].map((n) => path.join(sig, n));
  const wait = (f) => `const end = Date.now() + 20000; while (!fs.existsSync(${JSON.stringify(f)}) && Date.now() < end) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);`;
  // One suite file, two roles. A: signal, wait until B is inside its own run, then finish. B: signal, wait until A is
  // gone, then load a dependency.
  put(opts.worktree, 'test/role.test.cjs', `const fs = require('fs');
require('node:test')('role', () => {
  if (process.env.PF_ROLE === 'A') { fs.writeFileSync(${JSON.stringify(aReady)}, 'x'); ${wait(bReady)} }
  else { fs.writeFileSync(${JSON.stringify(bReady)}, 'x'); ${wait(aDone)} require('typescript'); }
});`);
  git('-C', opts.worktree, 'add', '.'); git('-C', opts.worktree, 'commit', '-qm', 'role');
  const childSrc = `const loadTs = require(${JSON.stringify(path.resolve(__dirname, '../test-support/load-ts.cjs'))});
const { nodeSuiteChecks } = loadTs('src/main/mergePreflight.ts');
nodeSuiteChecks(${JSON.stringify(opts.repo)}, ${JSON.stringify(opts.worktree)});
require('fs').writeFileSync(${JSON.stringify(aDone)}, 'x');`;
  const A = require('node:child_process').spawn(process.execPath, ['-e', childSrc], { cwd: path.resolve(__dirname, '..'), stdio: 'ignore', env: { ...process.env, PF_ROLE: 'A' } });
  t.after(() => { try { A.kill('SIGKILL'); } catch { /* gone */ } });
  assert.ok(waitFor(aReady), 'run A is inside its suite with the link');
  process.env.PF_ROLE = 'B';
  let c;
  try { c = nodeSuiteChecks(opts.repo, opts.worktree); } finally { delete process.env.PF_ROLE; }
  const tests = c.find((x) => x.name === 'tests');
  assert.equal(tests.status, 'pass', tests.detail);
  assert.ok(fs.existsSync(aDone), 'A finished (and released) while B was still running');
  noWorktreeDeps(opts.worktree);
});

test('a joiner after a crashed holder still takes a lease, so a later release does not unlink under it', (t) => {
  const { opts } = rig(t, { 'x.test.cjs': PASS }, { nodeModules: true });
  const { acquireWorktreeDepsSync } = loadTs('src/main/worktreeDeps.ts');
  // The crashed holder made the link and its marker, then died without releasing.
  const dead = spawnSync(process.execPath, ['-e', `const loadTs = require(${JSON.stringify(path.resolve(__dirname, '../test-support/load-ts.cjs'))}); loadTs('src/main/worktreeDeps.ts').acquireWorktreeDepsSync(${JSON.stringify(opts.repo)}, ${JSON.stringify(opts.worktree)});`], { cwd: path.resolve(__dirname, '..') });
  assert.equal(dead.status, 0, String(dead.stderr));
  const a = acquireWorktreeDepsSync(opts.repo, opts.worktree);   // joins over the dead lease
  const b = acquireWorktreeDepsSync(opts.repo, opts.worktree);
  b.release();
  assert.ok(fs.lstatSync(path.join(opts.worktree, 'node_modules')).isSymbolicLink(), 'A still has its deps after B released');
  a.release();
  noWorktreeDeps(opts.worktree);
});

test('a lock held by a live process past the wait is an error, not a lock to steal', (t) => {
  const { opts } = rig(t, { 'x.test.cjs': PASS }, { nodeModules: true });
  const { acquireWorktreeDepsSync } = loadTs('src/main/worktreeDeps.ts');
  const dir = path.join(os.tmpdir(), 'camp-deps-leases', require('node:crypto').createHash('sha1').update(path.resolve(opts.worktree)).digest('hex'));
  fs.mkdirSync(path.join(dir, 'lock'), { recursive: true });
  t.after(() => rmTree(dir));
  const r = acquireWorktreeDepsSync(opts.repo, opts.worktree, { lockWaitMs: 200 });
  assert.equal(r.ok, false);
  assert.match(r.error, /lock/i);
  assert.ok(fs.existsSync(path.join(dir, 'lock')), 'the other holder\'s lock is left in place');
  noWorktreeDeps(opts.worktree);
});

test('a testCommand run on a worktree without node_modules gets the repo deps, then gives the link back', (t) => {
  const { opts } = rig(t, { 'x.test.cjs': PASS }, { nodeModules: true });
  const { nodeSuite, ...o } = opts;
  const r = mergePreflight({ ...o, testCommand: `node -e "require('typescript')"` });
  const c = testsCheck(r);
  assert.equal(c.status, 'pass', c.detail);
  noWorktreeDeps(opts.worktree);
  assert.equal(git('-C', opts.worktree, 'status', '--porcelain'), '');
});

test('a testCommand that fails still gives the link back, and a link failure is a test-env check', (t) => {
  const { opts } = rig(t, { 'x.test.cjs': PASS }, { nodeModules: true });
  const { nodeSuite, ...o } = opts;
  const c = testsCheck(mergePreflight({ ...o, testCommand: `node -e "require('typescript'); process.exit(3)"` }));
  assert.equal(c.status, 'fail');
  assert.match(c.detail, /exited 3/);
  noWorktreeDeps(opts.worktree);
  const realSymlink = fs.symlinkSync;
  fs.symlinkSync = () => { throw new Error('EACCES: simulated'); };
  let r;
  try { r = mergePreflight({ ...o, testCommand: 'true' }); } finally { fs.symlinkSync = realSymlink; }
  assert.match(r.checks.find((x) => x.name === 'test-env').detail, /could not link .*EACCES: simulated/);
});

test('the link stays until the last overlapping user releases it, and goes then', (t) => {
  const { opts } = rig(t, { 'a.test.cjs': PASS }, { nodeModules: true });
  const { acquireWorktreeDepsSync } = loadTs('src/main/worktreeDeps.ts');
  const a = acquireWorktreeDepsSync(opts.repo, opts.worktree);
  const b = acquireWorktreeDepsSync(opts.repo, opts.worktree);
  assert.ok(a.ok && b.ok);
  a.release();
  assert.ok(fs.lstatSync(path.join(opts.worktree, 'node_modules')).isSymbolicLink(), 'B still has its deps');
  b.release();
  noWorktreeDeps(opts.worktree);
});

test('a lease whose owner process died does not keep the link alive', (t) => {
  const { opts } = rig(t, { 'a.test.cjs': PASS }, { nodeModules: true });
  const { acquireWorktreeDepsSync } = loadTs('src/main/worktreeDeps.ts');
  const dead = spawnSync(process.execPath, ['-e', `const loadTs = require(${JSON.stringify(path.resolve(__dirname, '../test-support/load-ts.cjs'))}); loadTs('src/main/worktreeDeps.ts').acquireWorktreeDepsSync(${JSON.stringify(opts.repo)}, ${JSON.stringify(opts.worktree)});`], { cwd: path.resolve(__dirname, '..') });
  assert.equal(dead.status, 0, String(dead.stderr));
  const b = acquireWorktreeDepsSync(opts.repo, opts.worktree);
  b.release();
  noWorktreeDeps(opts.worktree);
});

const leaseDirOf = (wt) => path.join(os.tmpdir(), 'camp-deps-leases', require('node:crypto').createHash('sha1').update(path.resolve(wt)).digest('hex'));
const isLink = (p) => { try { return fs.lstatSync(p).isSymbolicLink(); } catch { return false; } };
const crashedHolder = (opts) => spawnSync(process.execPath, ['-e', `const loadTs = require(${JSON.stringify(path.resolve(__dirname, '../test-support/load-ts.cjs'))}); loadTs('src/main/worktreeDeps.ts').acquireWorktreeDepsSync(${JSON.stringify(opts.repo)}, ${JSON.stringify(opts.worktree)});`], { cwd: path.resolve(__dirname, '..') });

test('a stale marker never makes a later release unlink a node_modules link the user made', (t) => {
  const { opts } = rig(t, { 'x.test.cjs': PASS }, { nodeModules: true });
  const { acquireWorktreeDepsSync } = loadTs('src/main/worktreeDeps.ts');
  const dead = crashedHolder(opts);   // made the link and its marker, then died without releasing
  assert.equal(dead.status, 0, String(dead.stderr));
  const wnm = path.join(opts.worktree, 'node_modules');
  fs.unlinkSync(wnm);                                          // the crashed run's link is gone
  fs.symlinkSync(path.join(opts.repo, 'node_modules'), wnm);   // the user links the base deps by hand
  const b = acquireWorktreeDepsSync(opts.repo, opts.worktree);
  assert.ok(b.ok);
  b.release();
  assert.ok(isLink(wnm), 'the user link survives a joiner\'s release');
  fs.rmSync(wnm, { force: true });
  rmTree(leaseDirOf(opts.worktree));
});

const markerOf = (wt) => path.join(leaseDirOf(wt), 'created');

test('a marker with the link\'s dev:ino but another change time (a reused inode) does not own the link', (t) => {
  const { opts } = rig(t, { 'x.test.cjs': PASS }, { nodeModules: true });
  const { acquireWorktreeDepsSync } = loadTs('src/main/worktreeDeps.ts');
  const wnm = path.join(opts.worktree, 'node_modules');
  const a = acquireWorktreeDepsSync(opts.repo, opts.worktree);
  assert.ok(a.ok);
  const [dev, ino] = fs.readFileSync(markerOf(opts.worktree), 'utf8').split(':');
  fs.writeFileSync(markerOf(opts.worktree), `${dev}:${ino}:1`);
  a.release();
  assert.ok(isLink(wnm), 'a mismatched change time leaves the link alone');
  fs.rmSync(wnm, { force: true });
  rmTree(leaseDirOf(opts.worktree));
});

test('a marker matching the link\'s dev:ino:ctime owns it, and the last release removes it', (t) => {
  const { opts } = rig(t, { 'x.test.cjs': PASS }, { nodeModules: true });
  const { acquireWorktreeDepsSync } = loadTs('src/main/worktreeDeps.ts');
  const a = acquireWorktreeDepsSync(opts.repo, opts.worktree);
  assert.equal(fs.readFileSync(markerOf(opts.worktree), 'utf8').split(':').length, 3);
  a.release();
  noWorktreeDeps(opts.worktree);
});

test('a legacy dev:ino marker (written before the upgrade) still owns its link', (t) => {
  const { opts } = rig(t, { 'x.test.cjs': PASS }, { nodeModules: true });
  const { acquireWorktreeDepsSync } = loadTs('src/main/worktreeDeps.ts');
  const a = acquireWorktreeDepsSync(opts.repo, opts.worktree);
  const [dev, ino] = fs.readFileSync(markerOf(opts.worktree), 'utf8').split(':');
  fs.writeFileSync(markerOf(opts.worktree), `${dev}:${ino}`);
  a.release();
  noWorktreeDeps(opts.worktree);
});

test('a 2-part marker for another inode does not own the link, and a malformed marker never does', (t) => {
  const { opts } = rig(t, { 'x.test.cjs': PASS }, { nodeModules: true });
  const { acquireWorktreeDepsSync } = loadTs('src/main/worktreeDeps.ts');
  const wnm = path.join(opts.worktree, 'node_modules');
  const a = acquireWorktreeDepsSync(opts.repo, opts.worktree);
  assert.ok(a.ok);
  const [dev, ino] = fs.readFileSync(markerOf(opts.worktree), 'utf8').split(':');
  // Another inode whose digits extend this one: a prefix match would wrongly accept it.
  fs.writeFileSync(markerOf(opts.worktree), `${dev}:${ino}0`);
  a.release();
  assert.ok(isLink(wnm), 'a 2-part marker for another inode leaves the link alone');
  fs.rmSync(wnm, { force: true });
  rmTree(leaseDirOf(opts.worktree));
});

test('empty, one-field and four-or-more-field markers never own the link', (t) => {
  const { opts } = rig(t, { 'x.test.cjs': PASS }, { nodeModules: true });
  const { acquireWorktreeDepsSync } = loadTs('src/main/worktreeDeps.ts');
  const wnm = path.join(opts.worktree, 'node_modules');
  for (const bad of ['', 'dev', 'dev:ino:ctime:', 'dev:ino:ctime:extra']) {
    const a = acquireWorktreeDepsSync(opts.repo, opts.worktree);
    assert.ok(a.ok);
    fs.writeFileSync(markerOf(opts.worktree), bad);
    a.release();
    assert.ok(isLink(wnm), `marker ${JSON.stringify(bad)} leaves the link alone`);
    fs.rmSync(wnm, { force: true });
    rmTree(leaseDirOf(opts.worktree));
  }
});

test('joining a lease on a link with a matching legacy marker rewrites it to the full identity', (t) => {
  const { opts } = rig(t, { 'x.test.cjs': PASS }, { nodeModules: true });
  const { acquireWorktreeDepsSync } = loadTs('src/main/worktreeDeps.ts');
  const wnm = path.join(opts.worktree, 'node_modules');
  const a = acquireWorktreeDepsSync(opts.repo, opts.worktree);
  const [dev, ino, ctime] = fs.readFileSync(markerOf(opts.worktree), 'utf8').split(':');
  fs.writeFileSync(markerOf(opts.worktree), `${dev}:${ino}`);
  const b = acquireWorktreeDepsSync(opts.repo, opts.worktree);
  assert.ok(b.ok);
  assert.equal(fs.readFileSync(markerOf(opts.worktree), 'utf8'), `${dev}:${ino}:${ctime}`);
  b.release();
  assert.ok(isLink(wnm), 'A still has its deps after B released');
  a.release();
  noWorktreeDeps(opts.worktree);
});

test('a release that cannot take the lock is an error after the wait it was given, and its lease does not stay behind', (t) => {
  const { opts } = rig(t, { 'x.test.cjs': PASS }, { nodeModules: true });
  const { acquireWorktreeDepsSync } = loadTs('src/main/worktreeDeps.ts');
  const dir = leaseDirOf(opts.worktree);
  t.after(() => rmTree(dir));
  const lease = acquireWorktreeDepsSync(opts.repo, opts.worktree, { lockWaitMs: 200 });
  assert.equal(lease.ok, true);
  fs.mkdirSync(path.join(dir, 'lock'));   // another process holds the lock when this run lets go
  const started = Date.now();
  const gone = lease.release();
  assert.ok(Date.now() - started < 5000, 'the release waited the 200 ms it was given, not the default 10 s');
  assert.equal(gone.ok, false);
  assert.match(gone.error, /waiting for the lease lock/);
  assert.deepEqual(fs.readdirSync(dir).filter((n) => n.startsWith('lease-')), [], 'the run\'s own lease is not left behind');
  fs.rmSync(path.join(dir, 'lock'), { recursive: true, force: true });
  fs.rmSync(path.join(opts.worktree, 'node_modules'), { force: true });   // the link a failed release leaves for the next run to clear
});

test('a link that fails is its own test-env check next to the real tests check', (t) => {
  const { opts } = rig(t, { 'a.test.cjs': PASS }, { nodeModules: true });
  const realSymlink = fs.symlinkSync;
  fs.symlinkSync = () => { throw new Error('EACCES: simulated'); };
  let r;
  try { r = mergePreflight(opts); } finally { fs.symlinkSync = realSymlink; }
  const env = r.checks.find((x) => x.name === 'test-env');
  assert.equal(env.status, 'fail');
  assert.match(env.detail, /could not link .*node_modules.*EACCES: simulated/);
  assert.ok(testsCheck(r), 'the tests check is still there');
  assert.equal(r.verdict, 'fail');
});

test('a failed link removal is a test-env failure in the result, not a console line, and does not throw', (t) => {
  const { opts } = rig(t, { 'a.test.cjs': PASS }, { nodeModules: true });
  const realUnlink = fs.unlinkSync, realWarn = console.warn;
  const warned = [];
  fs.unlinkSync = (p) => { if (String(p).endsWith('node_modules')) throw new Error('EPERM: simulated'); return realUnlink(p); };
  console.warn = (...a) => warned.push(a.join(' '));
  let r;
  try { r = mergePreflight(opts); } finally { fs.unlinkSync = realUnlink; console.warn = realWarn; fs.rmSync(path.join(opts.worktree, 'node_modules'), { force: true }); }
  assert.equal(testsCheck(r).status, 'pass');
  const env = r.checks.find((x) => x.name === 'test-env' && /could not remove the node_modules link/.test(x.detail));
  assert.ok(env, JSON.stringify(r.checks.map((x) => x.name)));
  assert.equal(env.status, 'fail');
  assert.match(env.detail, /EPERM: simulated/);
  assert.equal(r.ok, false);
  assert.deepEqual(warned, [], 'the failure is reported in the result, not on the console');
});

test('a symlink the worktree already had is used and left alone, not removed', (t) => {
  const { opts } = rig(t, { 'dep.test.cjs': NEEDS_DEP }, { nodeModules: true });
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'md-pf-other-'));
  t.after(() => rmTree(other));
  put(other, 'typescript/index.js', 'module.exports = {};');
  fs.symlinkSync(other, path.join(opts.worktree, 'node_modules'));
  const c = testsCheck(mergePreflight(opts));
  assert.equal(c.status, 'pass', c.detail);
  assert.equal(fs.readlinkSync(path.join(opts.worktree, 'node_modules')), other);
});

test('a dangling node_modules symlink is left alone and the suite still gets one real answer', (t) => {
  const { opts } = rig(t, { 'dep.test.cjs': NEEDS_DEP }, { nodeModules: true });
  const nm = path.join(opts.worktree, 'node_modules');
  fs.symlinkSync(path.join(os.tmpdir(), 'md-pf-nowhere-' + process.pid), nm);
  const r = mergePreflight(opts);
  assert.equal(fs.readlinkSync(nm), path.join(os.tmpdir(), 'md-pf-nowhere-' + process.pid), 'link untouched');
  assert.ok(testsCheck(r), 'a tests check is reported');
});

test('repo without node_modules but a worktree with its own: the suite runs', (t) => {
  const { opts } = rig(t, { 'dep.test.cjs': NEEDS_DEP }, { nodeModules: false });
  put(opts.worktree, 'node_modules/typescript/index.js', 'module.exports = {};');
  const r = mergePreflight(opts);
  assert.equal(r.checks.some((x) => x.name === 'test-env'), false);
  assert.equal(testsCheck(r).status, 'pass', testsCheck(r).detail);
});

// nodeSuiteFiles: a scoped run of the node suite over named test files only.
const SCOPED_TOTALS = /node suite \(test\/a\.test\.cjs\): 2 tests, 2 pass, 0 fail/;

test('nodeSuiteFiles runs only the named files and reports only their totals', (t) => {
  const { opts } = rig(t, { 'a.test.cjs': PASS, 'b.test.cjs': FAIL });
  const r = mergePreflight({ ...opts, nodeSuiteFiles: ['test/a.test.cjs'] });
  const c = testsCheck(r);
  assert.equal(c.status, 'pass', c.detail);
  assert.match(c.detail, SCOPED_TOTALS);
  assert.doesNotMatch(c.detail, /breaks here|b\.test\.cjs/, 'the unnamed failing file must not run');
  assert.match(fs.readFileSync(tapOf(c), 'utf8'), /ok one/);
});

test('nodeSuiteFiles picks up a failure in the named file and names it', (t) => {
  const { opts } = rig(t, { 'a.test.cjs': PASS, 'b.test.cjs': FAIL });
  const c = testsCheck(mergePreflight({ ...opts, nodeSuite: false, nodeSuiteFiles: ['test/b.test.cjs'] }));
  assert.equal(c.status, 'fail');
  assert.match(c.detail, /node suite \(test\/b\.test\.cjs\): 2 tests, 1 pass, 1 fail/);
  assert.match(c.detail, /not ok \d+ - breaks here: expected 1 to be 2/);
});

test('an unknown test file is reported and nothing runs', (t) => {
  const { opts } = rig(t, { 'a.test.cjs': PASS });
  const c = testsCheck(mergePreflight({ ...opts, nodeSuiteFiles: ['test/a.test.cjs', 'test/nope.test.cjs'] }));
  assert.equal(c.status, 'fail');
  assert.match(c.detail, /not run, unknown test file\(s\).*test\/nope\.test\.cjs/);
  assert.doesNotMatch(c.detail, /TAP:/, 'a run that named an unknown file must not report totals');
});

test('a name outside test/ or not a .test.cjs file is unknown, even when it exists', (t) => {
  const { opts } = rig(t, { 'a.test.cjs': PASS });
  for (const bad of ['a.txt', 'test/a.txt', '../test/a.test.cjs', 'test/../a.txt', '/etc/passwd']) {
    const c = testsCheck(mergePreflight({ ...opts, nodeSuiteFiles: [bad] }));
    assert.equal(c.status, 'fail', bad);
    assert.match(c.detail, /unknown test file/, bad);
  }
});

test('an empty nodeSuiteFiles list fails rather than running every file', (t) => {
  const { opts } = rig(t, { 'a.test.cjs': PASS });
  const c = testsCheck(mergePreflight({ ...opts, nodeSuiteFiles: [] }));
  assert.equal(c.status, 'fail');
  assert.match(c.detail, /names no files, so nothing ran/);
});

test('the tool takes nodeSuiteFiles as an array of names, a lone name is wrapped, a bad entry is named', (t) => {
  const { opts } = rig(t, { 'a.test.cjs': PASS, 'b.test.cjs': FAIL });
  const tool = CAMP_MCP_TOOLS.find((x) => x.name === 'merge_preflight');
  assert.equal(tool.inputSchema.properties.nodeSuiteFiles.type, 'array');
  const ctx = { hiveRoot: os.tmpdir(), agentId: 'god' };
  const one = JSON.parse(handleCampMcpCall('merge_preflight', { ...opts, nodeSuite: undefined, nodeSuiteFiles: 'test/a.test.cjs' }, ctx).content[0].text);
  assert.equal(one.verdict, 'pass');
  assert.match(one.checks.find((x) => x.name === 'tests').detail, SCOPED_TOTALS);
  const bad = JSON.parse(handleCampMcpCall('merge_preflight', { ...opts, nodeSuite: undefined, nodeSuiteFiles: [5] }, ctx).content[0].text);
  assert.equal(bad.verdict, 'fail');
  assert.match(bad.checks.find((x) => x.name === 'tests').detail, /unknown test file\(s\) in .*: 5 \(each must/);
});
