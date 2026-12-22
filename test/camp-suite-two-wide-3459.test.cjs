'use strict';

// Card 3459: the Camp lane runs up to two suites at once, while routing and merging stay serial. The second slot takes
// only a job on another repo or target: a batch gate covers a target's queue, and since e0c39f6c5 any landed merge
// makes a same-target suite rerun, so two suites on one target would cost more than running them in turn.

require('../test-support/fixture-identity.cjs');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');

const git = (cwd, args) => {
  const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
};
const must = (cwd, ...args) => {
  const r = git(cwd, args);
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** A repo with targets lime/local, dev and rc; each [branch, target] holds one commit (its own file) on its target. */
function floor(t, branches) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-two-wide-'));
  t.after(() => rmTree(home));
  fs.mkdirSync(path.join(home, 'hive'), { recursive: true });
  fs.writeFileSync(path.join(home, 'hive', 'tasks.json'), JSON.stringify({ tasks: [] }));
  const repo = path.join(home, 'repo');
  fs.mkdirSync(repo);
  must(repo, 'init', '-q', '-b', 'lime/local');
  fs.writeFileSync(path.join(repo, 'base.txt'), 'base\n');
  must(repo, 'add', '.');
  must(repo, 'commit', '-qm', 'base');
  must(repo, 'branch', 'dev');
  must(repo, 'branch', 'rc');
  for (const [branch, target] of branches) {
    must(repo, 'checkout', '-qb', branch, target);
    fs.writeFileSync(path.join(repo, branch.replace('/', '-') + '.txt'), branch + '\n');
    must(repo, 'add', '.');
    must(repo, 'commit', '-qm', branch);
  }
  must(repo, 'checkout', '-q', 'lime/local');
  const hive = new HiveManager(() => home);
  hive.setFfMergeDeps({ repos: { Camp: repo } });
  const targetOf = Object.fromEntries(branches);
  const plan = (branch) => ({ repo, target: targetOf[branch], branch, worktree: '.', base: must(repo, 'rev-parse', targetOf[branch]), candidate: must(repo, 'rev-parse', branch) });
  // Each green result lands at once as a fast-forward, the way the merge does.
  const land = (branch) => (evidence) => { if (!('rebaseFailure' in evidence) && evidence.result.ok) must(repo, 'update-ref', 'refs/heads/' + targetOf[branch], evidence.candidate); };
  return { hive, repo, plan, land };
}

/** Stress check: 64 busy-loops on 32 cores, `node --test` repeated. The old timer-based runner failed 4/16 and 1/12; this gate 0/16 and 0/12.
 *  A suite runner that counts how many run at once; each waits for a second one to start, or for c.release() when given a gate. */
function counting(f, gated = false) {
  const c = { calls: 0, running: 0, peak: 0 };
  let open;
  const gate = new Promise((r) => { open = r; });
  const firstRan = new Promise((r) => { c.onFirst = r; });
  c.firstRan = firstRan;
  c.release = open;
  let second;
  const started = new Promise((r) => { second = r; });
  f.hive.campSuiteRunner = async () => {
    c.calls++;
    c.running++;
    c.peak = Math.max(c.peak, c.running);
    if (c.running === 2) second();
    if (c.calls === 1) c.onFirst();
    // Ungated: a second suite starting (or the 400 ms bound on one target) frees the run. Gated: only the test does.
    await (gated ? gate : Promise.race([started, sleep(400)]));
    c.running--;
    return { ok: true, line: 'camp green' };
  };
  return c;
}

// No deadline of its own: the test runner's timeout bounds a hang, a loaded machine cannot cut the wait short.
const untilDone = async (done, n) => { while (done.length < n) await sleep(10); };

test('two Camp suites on different targets run at once', async (t) => {
  const f = floor(t, [['w/a', 'lime/local'], ['w/b', 'dev']]);
  const c = counting(f);
  const done = [];
  for (const b of ['w/a', 'w/b']) f.hive.queueCampSuite(f.plan(b), () => true, (e) => { f.land(b)(e); done.push(b); });
  await untilDone(done, 2);
  assert.equal(c.peak, 2, 'the second suite waited for the first to finish');
  assert.deepEqual([...done].sort(), ['w/a', 'w/b']);
});

test('a job never runs beside one on its own target, and lands on the merge before it', async (t) => {
  const f = floor(t, [['w/a', 'lime/local'], ['w/b', 'lime/local']]);
  const c = counting(f, true);
  const results = {};
  const done = [];
  f.hive.queueCampSuite(f.plan('w/a'), () => true, (e) => { f.land('w/a')(e); results['w/a'] = e; done.push('w/a'); });
  // w/b arrives while w/a's lone suite runs, so no batch covers it.
  await c.firstRan;
  f.hive.queueCampSuite(f.plan('w/b'), () => true, (e) => { f.land('w/b')(e); results['w/b'] = e; done.push('w/b'); });
  // Let the lane see w/b while w/a's suite is still held, then free it.
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  c.release();
  await untilDone(done, 2);
  assert.equal(c.peak, 1, 'two suites ran on one target at once');
  assert.deepEqual(done, ['w/a', 'w/b']);
  assert.equal(results['w/b'].base, results['w/a'].candidate, 'w/b was judged on the target before w/a landed');
});

test('two Camp slots route and merge one at a time', async (t) => {
  const f = floor(t, [['w/a', 'lime/local'], ['w/b', 'dev']]);
  counting(f);
  let routing = 0;
  let peakRouting = 0;
  const done = [];
  const route = (b) => (e) => {
    routing++;
    peakRouting = Math.max(peakRouting, routing);
    // The merge lands later: the next route waits for it.
    return sleep(60).then(() => { f.land(b)(e); routing--; done.push(b); });
  };
  for (const b of ['w/a', 'w/b']) f.hive.queueCampSuite(f.plan(b), () => true, route(b));
  await untilDone(done, 2);
  assert.equal(peakRouting, 1, 'two merges routed at once');
  assert.deepEqual([...done].sort(), ['w/a', 'w/b']);
});

test('the Camp lane runs at most two suites at once, and every job still finishes', async (t) => {
  const f = floor(t, [['w/a', 'lime/local'], ['w/b', 'dev'], ['w/c', 'rc'], ['w/d', 'lime/local']]);
  const c = counting(f);
  const done = [];
  for (const b of ['w/a', 'w/b', 'w/c', 'w/d']) f.hive.queueCampSuite(f.plan(b), () => true, (e) => { f.land(b)(e); done.push(b); });
  await untilDone(done, 4);
  assert.equal(c.peak, 2, `peak ${c.peak}`);
  assert.deepEqual([...done].sort(), ['w/a', 'w/b', 'w/c', 'w/d']);
  await f.hive.campSuiteQueue;
  assert.equal(f.hive.campRunningKeys.size, 0);
});

test('two overlapping batch gates: the first to finish leaves the other marked for the drain', async () => {
  const hive = Object.create(HiveManager.prototype);
  hive.batchGateRuns = new Set();
  let endA, endB;
  const a = hive.withBatchGateRun('w/a', () => new Promise((r) => { endA = r; }));
  await sleep(5);
  const b = hive.withBatchGateRun('w/b', () => new Promise((r) => { endB = r; }));
  assert.equal(hive.batchGateRun.branch, 'w/a', 'the drain sees the oldest gate');
  endA(); await a;
  assert.equal(hive.batchGateRun?.branch, 'w/b', 'a finishing gate does not clear the one still running');
  endB(); await b;
  assert.equal(hive.batchGateRun, null);
});

// Stale evidence (card 3459 items 2 and 3). Since e0c39f6c5 a target move reruns the suite whether or not it touches the
// candidate's paths (file-name disjointness missed semantic conflicts), so both an overlapping and a disjoint move send
// the candidate back for a fresh suite, and the merge never lands on a green that ran against an older target.
const { evaluateAndExecuteFfMerge } = loadTs('src/main/harnessFfMerge.ts');

function movedTarget(t, movedFile) {
  const f = floor(t, []);
  const commit = (file, text, msg) => {
    fs.writeFileSync(path.join(f.repo, file), text);
    must(f.repo, 'add', '.');
    must(f.repo, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-qm', msg);
  };
  commit('shared.txt', 'one\ntwo\nthree\nfour\nfive\n', 'shared');
  const oldBase = must(f.repo, 'rev-parse', 'lime/local');
  must(f.repo, 'checkout', '-qb', 'w/a');
  commit('shared.txt', 'ONE\ntwo\nthree\nfour\nfive\n', 'w/a edits line 1');
  const candidate = must(f.repo, 'rev-parse', 'w/a');
  must(f.repo, 'checkout', '-q', 'lime/local');
  // The green this candidate earned ran on the old target; an outside merge then moves the target.
  const evidence = { repo: f.repo, base: oldBase, candidate, result: { ok: true, line: 'camp green' } };
  if (movedFile === 'shared.txt') commit('shared.txt', 'one\ntwo\nthree\nfour\nFIVE\n', 'outside edits line 5');
  else commit(movedFile, 'other\n', 'outside adds ' + movedFile);
  const newBase = must(f.repo, 'rev-parse', 'lime/local');
  const out = evaluateAndExecuteFfMerge({ repo: f.repo, kind: 'Camp', target: 'lime/local', branch: 'w/a', text: 'done', worktree: f.repo, campSuite: evidence });
  return { f, out, oldBase, newBase, candidate };
}

test('a landed diff overlapping the candidate\'s paths forces a fresh suite on the moved target', (t) => {
  const { f, out, newBase, candidate } = movedTarget(t, 'shared.txt');
  assert.equal(out.ok, false, JSON.stringify(out));
  assert.ok(out.pendingSuite, `the old green must not stand: ${JSON.stringify(out)}`);
  assert.equal(out.pendingSuite.base, newBase, 'the rerun is against the target as it is now');
  assert.equal(out.pendingSuite.candidate, candidate);
  assert.equal(must(f.repo, 'rev-parse', 'lime/local'), newBase, 'nothing landed on the stale green');
});

test('a disjoint landed diff also forces a fresh suite (e0c39f6c5 supersedes the disjoint skip)', (t) => {
  const { f, out, newBase } = movedTarget(t, 'unrelated.txt');
  assert.equal(out.ok, false, JSON.stringify(out));
  assert.ok(out.pendingSuite, `a disjoint move must not reuse the old green: ${JSON.stringify(out)}`);
  assert.equal(out.pendingSuite.base, newBase);
  assert.equal(must(f.repo, 'rev-parse', 'lime/local'), newBase, 'nothing landed on the stale green');
});

test('the merge never lands on evidence from an older target, even for a candidate that fast-forwards onto the new one', (t) => {
  const f = floor(t, []);
  const oldBase = must(f.repo, 'rev-parse', 'lime/local');
  must(f.repo, 'checkout', '-qb', 'w/a');
  fs.writeFileSync(path.join(f.repo, 'a.txt'), 'a\n');
  must(f.repo, 'add', '.');
  must(f.repo, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-qm', 'w/a');
  must(f.repo, 'checkout', '-q', 'lime/local');
  fs.writeFileSync(path.join(f.repo, 'outside.txt'), 'o\n');
  must(f.repo, 'add', '.');
  must(f.repo, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-qm', 'outside');
  const newBase = must(f.repo, 'rev-parse', 'lime/local');
  // The worker rebased, so the tip fast-forwards onto the new target, but its green names the old one.
  must(f.repo, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'rebase', '-q', 'lime/local', 'w/a');
  must(f.repo, 'checkout', '-q', 'lime/local');
  const candidate = must(f.repo, 'rev-parse', 'w/a');
  const out = evaluateAndExecuteFfMerge({ repo: f.repo, kind: 'Camp', target: 'lime/local', branch: 'w/a', text: 'done', worktree: f.repo, campSuite: { repo: f.repo, base: oldBase, candidate, result: { ok: true, line: 'camp green' } } });
  assert.ok(!out.ok && out.pendingSuite, JSON.stringify(out));
  assert.equal(out.pendingSuite.base, newBase);
  assert.equal(must(f.repo, 'rev-parse', 'lime/local'), newBase, 'nothing landed on the older-target green');
});
