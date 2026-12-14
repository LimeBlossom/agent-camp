'use strict';

// The Camp merge gate batches like the WWR one: queued dones for one repo and target share one suite run on their
// combined candidate, and only a red run bisects. Real git.

require('../test-support/fixture-identity.cjs');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { CAMP_BATCH_RUNS_MAX } = loadTs('src/main/hiveTypes.ts');

const { spawnSync } = require('node:child_process');
const git = (cwd, ...args) => {
  const r = spawnSync('git', ['-C', cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr || r.stdout}`);
  return r.stdout.trim();
};

function batchFloor(t, branches, redFile, opts = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-camp-batch-'));
  t.after(() => rmTree(home));
  fs.mkdirSync(path.join(home, 'hive'), { recursive: true });
  fs.writeFileSync(path.join(home, 'hive', 'tasks.json'), JSON.stringify({ tasks: opts.cards ?? [] }));
  const repo = path.join(home, 'camp');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'master');
  const commit = (name) => { fs.writeFileSync(path.join(repo, name), name + '\n'); git(repo, 'add', name); git(repo, 'commit', '-qm', name); };
  commit('base.txt');
  for (const branch of [...branches, ...(opts.later ?? [])]) {
    git(repo, 'checkout', '-q', '-b', branch, 'master');
    commit(`${branch.replace('/', '-')}.txt`);
  }
  git(repo, 'checkout', '-q', 'master');
  const hive = new HiveManager(() => home);
  hive.setFfMergeDeps({ repos: { Camp: repo, GT: home } });
  const gates = [];
  const f = {};
  hive.campSuiteRunner = async (plan) => {
    if (gates.length === 0 && f.duringFirstGate) f.duringFirstGate();
    const files = git(repo, 'ls-tree', '--name-only', plan.candidate).split('\n');
    gates.push(files.filter((f) => f !== 'base.txt').sort());
    const red = (Array.isArray(redFile) ? redFile : [redFile]).find((r) => r && files.includes(r));
    return red
      ? { ok: false, reason: `Camp suite found regressions:\n- EditMode: Broken.By.${red}`, failing: [`EditMode: Broken.By.${red}`] }
      : { ok: true, line: 'camp green' };
  };
  const results = {};
  const base = git(repo, 'rev-parse', 'master');
  const queue = (branch) => {
    const plan = { repo, target: 'master', branch, worktree: '.', base, candidate: git(repo, 'rev-parse', branch) };
    hive.queueCampSuite(plan, () => true, (evidence) => {
      results[branch] = evidence;
      // What the merge does next: a green done lands on the target before the next job reads it.
      if (!evidence.result?.ok || opts.unmerged?.includes(branch)) return;
      if (!opts.asyncLand) { git(repo, 'update-ref', 'refs/heads/master', evidence.candidate); return; }
      // The real merge runs after a merge review, so it lands only after the job that queued it has returned.
      hive.holdSuiteLaneFor(false, new Promise((resolve) => setTimeout(() => { git(repo, 'update-ref', 'refs/heads/master', evidence.candidate); resolve(); }, 30)));
    });
  };
  for (const branch of branches) queue(branch);
  return Object.assign(f, { hive, home, repo, gates, results, queue });
}


test('three queued Camp dones run the suite once, the others take the cached verdict', async (t) => {
  const f = batchFloor(t, ['w/a', 'w/b', 'w/c']);
  const logs = [];
  const log = f.hive.appendLog.bind(f.hive);
  f.hive.appendLog = (e) => { logs.push(e); return log(e); };
  await f.hive.campSuiteQueue;
  assert.equal(f.gates.length, 1, JSON.stringify(f.gates));
  assert.deepEqual(f.gates[0], ['w-a.txt', 'w-b.txt', 'w-c.txt']);
  for (const b of ['w/a', 'w/b', 'w/c']) assert.equal(f.results[b].result?.ok, true, JSON.stringify(f.results[b]));
  assert.match(f.results['w/a'].result.line, /one gate on 3 queued dones/);
  assert.equal(logs.filter((e) => e.kind === 'camp-batch-verdict-used').length, 2, 'the two covered dones use the verdict, no rerun of their own');
  assert.equal(logs.filter((e) => e.kind === 'camp-batch-gate').length, 1);
});

test('a red Camp batch bisects: only the bad done is declined', async (t) => {
  const f = batchFloor(t, ['w/a', 'w/b', 'w/c'], 'w-b.txt');
  await f.hive.campSuiteQueue;
  assert.deepEqual(f.gates[0], ['w-a.txt', 'w-b.txt', 'w-c.txt']);
  assert.equal(f.results['w/a'].result?.ok, true, JSON.stringify(f.results['w/a']));
  assert.equal(f.results['w/c'].result?.ok, true, JSON.stringify(f.results['w/c']));
  assert.equal(f.results['w/b'].result?.ok, false);
  assert.deepEqual(f.results['w/b'].result.failing, ['EditMode: Broken.By.w-b.txt']);
  assert.ok(f.gates.length <= 4, JSON.stringify(f.gates));
  assert.deepEqual(git(f.repo, 'ls-tree', '--name-only', 'master').split('\n').sort(), ['base.txt', 'w-a.txt', 'w-c.txt']);
});

test('a lone Camp done runs its own suite as before', async (t) => {
  const f = batchFloor(t, ['w/a']);
  await f.hive.campSuiteQueue;
  assert.deepEqual(f.gates, [['w-a.txt']]);
  assert.equal(f.results['w/a'].result?.line, 'camp green');
});

async function drained(hive) {
  for (;;) { const q = hive.campSuiteQueue; await q; if (q === hive.campSuiteQueue) return; }
}

test('passed dones of a batch land in batch order even when card priority would interleave them', async (t) => {
  const card = (priority) => ({ tasks: [{ id: 'card-c', title: 'c', status: 'doing', priority, branch: 'w/c' }] });
  const f = batchFloor(t, ['w/a', 'w/b', 'w/c'], 'w-a.txt', { cards: card('low').tasks });
  // c's card turns urgent while the batch runs, so priority alone would run c before b.
  f.duringFirstGate = () => fs.writeFileSync(path.join(f.home, 'hive', 'tasks.json'), JSON.stringify(card('next')));
  const logs = [];
  const log = f.hive.appendLog.bind(f.hive);
  f.hive.appendLog = (e) => { logs.push(e); return log(e); };
  await drained(f.hive);
  const batchGates = logs.filter((e) => e.kind === 'camp-batch-gate');
  assert.equal(batchGates.length, 1, JSON.stringify(f.gates));
  assert.equal(logs.filter((e) => e.kind === 'camp-batch-verdict-used').length, 2);
  assert.equal(f.results['w/a'].result?.ok, false);
  for (const b of ['w/b', 'w/c']) assert.equal(f.results[b].result?.ok, true, b);
  assert.deepEqual(git(f.repo, 'ls-tree', '--name-only', 'master').split('\n').sort(), ['base.txt', 'w-b.txt', 'w-c.txt']);
});

test('a batch larger than the verdict cap still covers every passed done', async (t) => {
  const branches = Array.from({ length: 40 }, (_, i) => `w/d${String(i).padStart(2, '0')}`);
  const f = batchFloor(t, branches);
  await drained(f.hive);
  assert.equal(f.gates.length, 1, `${f.gates.length} gates`);
  for (const b of branches) assert.equal(f.results[b].result?.ok, true, b);
});


test('with a deep queue, a covered done waits for the merge before it, so its cached verdict still matches', async (t) => {
  const branches = Array.from({ length: 6 }, (_, i) => `w/d${i}`);
  const f = batchFloor(t, branches, null, { asyncLand: true });
  const logs = [];
  const log = f.hive.appendLog.bind(f.hive);
  f.hive.appendLog = (e) => { logs.push(e); return log(e); };
  await drained(f.hive);
  assert.equal(f.gates.length, 1, JSON.stringify(f.gates));
  assert.equal(logs.filter((e) => e.kind === 'camp-batch-verdict-used').length, 5);
  for (const b of branches) assert.ok(git(f.repo, 'ls-tree', '--name-only', 'master').split('\n').includes(`${b.replace('/', '-')}.txt`), b);
});


test('a done waiting on its reviewer runs alone at the head and goes last in a batch, so the dones that merge keep their cached verdicts', async (t) => {
  const branches = ['w/a', 'w/b', 'w/c', 'w/d'];
  const reviewBound = ['w/a', 'w/c'];
  const cards = branches.map((b) => ({ id: `card-${b.slice(2)}`, title: b, status: 'doing', branch: b }));
  const f = batchFloor(t, branches, null, { cards, unmerged: reviewBound });
  f.hive.reviewWaitingOnMerge = (id) => reviewBound.some((b) => id === `card-${b.slice(2)}`);
  f.hive.reviewerPassedAtTip = () => false;
  const logs = [];
  const log = f.hive.appendLog.bind(f.hive);
  f.hive.appendLog = (e) => { logs.push(e); return log(e); };
  await drained(f.hive);
  assert.deepEqual(f.gates, [['w-a.txt'], ['w-b.txt', 'w-c.txt', 'w-d.txt']]);
  assert.deepEqual(logs.filter((e) => e.kind === 'camp-batch-gate').map((e) => e.branches), [['w/b', 'w/d', 'w/c']]);
  assert.deepEqual(logs.filter((e) => e.kind === 'camp-batch-verdict-used').map((e) => e.branch), ['w/d', 'w/c']);
  for (const b of branches) assert.equal(f.results[b].result?.ok, true, b);
  assert.deepEqual(git(f.repo, 'ls-tree', '--name-only', 'master').split('\n').sort(), ['base.txt', 'w-b.txt', 'w-d.txt']);
});

test('a batch with many red dones stops bisecting at its run budget and leaves the rest to their own jobs', async (t) => {
  const branches = Array.from({ length: 24 }, (_, i) => `w/r${String(i).padStart(2, '0')}`);
  const reds = branches.filter((_, i) => i % 2 === 1);
  const f = batchFloor(t, branches, reds.map((b) => `${b.replace('/', '-')}.txt`));
  const logs = [];
  const log = f.hive.appendLog.bind(f.hive);
  f.hive.appendLog = (e) => { logs.push(e); return log(e); };
  await drained(f.hive);
  const batches = logs.filter((e) => e.kind === 'camp-batch-gate');
  assert.ok(batches.length >= 1);
  for (const b of batches) assert.ok(b.runs <= CAMP_BATCH_RUNS_MAX, `batch of ${b.branches.length} ran ${b.runs} gates`);
  for (const b of branches) assert.equal(f.results[b].result?.ok, !reds.includes(b), b);
  const landed = git(f.repo, 'ls-tree', '--name-only', 'master').split('\n');
  for (const b of branches) assert.equal(landed.includes(`${b.replace('/', '-')}.txt`), !reds.includes(b), b);
});


test('a done a batch declined is left out of later batches until its branch moves', async (t) => {
  const branches = ['w/a', 'w/b', 'w/c', 'w/d', 'w/e'];
  // The passed dones never land, so the declined one's cached verdict misses and it stays queued behind later heads.
  const f = batchFloor(t, branches, 'w-c.txt', { unmerged: branches });
  const logs = [];
  const log = f.hive.appendLog.bind(f.hive);
  f.hive.appendLog = (e) => { logs.push(e); return log(e); };
  await drained(f.hive);
  const batches = logs.filter((e) => e.kind === 'camp-batch-gate');
  assert.ok(batches.length >= 2, JSON.stringify(batches));
  assert.deepEqual(batches[0].declined, ['w/c']);
  for (const b of batches.slice(1)) assert.ok(!b.branches.slice(1).includes('w/c'), JSON.stringify(b));
  assert.equal(f.results['w/c'].result?.ok, false);
  for (const b of ['w/a', 'w/b', 'w/d', 'w/e']) assert.equal(f.results[b].result?.ok, true, b);
});

test('a declined done whose branch moved rejoins the next batch', async (t) => {
  const f = batchFloor(t, ['w/a', 'w/b', 'w/c'], 'w-b.txt', { unmerged: ['w/a', 'w/b', 'w/c'] });
  await drained(f.hive);
  assert.equal(f.results['w/b'].result?.ok, false);
  // The worker fixes w/b; its new tip is green, so a later batch takes it in again.
  git(f.repo, 'checkout', '-q', 'w/b');
  git(f.repo, 'rm', '-q', 'w-b.txt');
  fs.writeFileSync(path.join(f.repo, 'w-b-fixed.txt'), 'fixed\n');
  git(f.repo, 'add', 'w-b-fixed.txt');
  git(f.repo, 'commit', '-qm', 'fix');
  git(f.repo, 'checkout', '-q', '-b', 'w/d', 'master');
  fs.writeFileSync(path.join(f.repo, 'w-d.txt'), 'd\n');
  git(f.repo, 'add', 'w-d.txt');
  git(f.repo, 'commit', '-qm', 'd');
  git(f.repo, 'checkout', '-q', 'master');
  const logs = [];
  const log = f.hive.appendLog.bind(f.hive);
  f.hive.appendLog = (e) => { logs.push(e); return log(e); };
  f.queue('w/d');
  f.queue('w/b');
  await drained(f.hive);
  const batches = logs.filter((e) => e.kind === 'camp-batch-gate');
  assert.deepEqual(batches.map((b) => b.branches), [['w/d', 'w/b']]);
  assert.equal(f.results['w/b'].result?.ok, true, JSON.stringify(f.results['w/b']));
});
