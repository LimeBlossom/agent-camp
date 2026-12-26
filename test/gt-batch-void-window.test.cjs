'use strict';

// A WWR batch the gate could not judge (a Unity crash, a timeout) must not keep a high-priority done past the batch
// window waiting: several old dones reach SUITE_JOB_PASSED_OVER_MAX together, so each voided batch hands over to the
// next starved head, whose first-in window leaves the same high-priority done out again. Real git for the candidates.

require('../test-support/fixture-identity.cjs');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { git, drainedAll } = require('../test-support/camp-batch-gate-fixture.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { CAMP_BATCH_SIZE_MAX, SUITE_JOB_PASSED_OVER_MAX } = loadTs('src/main/hiveTypes.ts');

const HIGH = 'w/high';
const CRASH = 'WWR gate could not verify 12345678: Unity exited 139 (SIGSEGV)';
const old = (count) => Array.from({ length: count }, (_, i) => `w/f${String(i).padStart(2, '0')}`);
const fileOf = (branch) => `${branch.replace('/', '-')}.txt`;

/** Queues `front` old dones, every one already starved, then the high-priority done. gate(run, files) answers each gate run. */
function starvedFloor(t, front, gate) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-gt-void-'));
  t.after(() => rmTree(home));
  fs.mkdirSync(path.join(home, 'hive'), { recursive: true });
  fs.writeFileSync(path.join(home, 'hive', 'tasks.json'), JSON.stringify({ tasks: [{ id: 'high', title: 'high', status: 'doing', priority: 'high', branch: HIGH }] }));
  const repo = path.join(home, 'wwr');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'master');
  const commit = (name) => { fs.writeFileSync(path.join(repo, name), name + '\n'); git(repo, 'add', name); git(repo, 'commit', '-qm', name); };
  commit('base.txt');
  const branches = [...front, HIGH];
  for (const branch of branches) {
    git(repo, 'checkout', '-q', '-b', branch, 'master');
    commit(fileOf(branch));
  }
  git(repo, 'checkout', '-q', 'master');
  const hive = new HiveManager(() => home);
  hive.setFfMergeDeps({ repos: { Camp: home, GT: repo } });
  const logs = [];
  const log = hive.appendLog.bind(hive);
  hive.appendLog = (e) => { logs.push(e); return log(e); };
  const gates = [];
  hive.gtSuiteRunner = async (plan) => {
    const files = git(repo, 'ls-tree', '--name-only', plan.candidate).split('\n').filter((f) => f !== 'base.txt');
    gates.push(files);
    return gate(gates.length, files);
  };
  const results = {};
  const base = git(repo, 'rev-parse', 'master');
  for (const branch of branches) {
    const plan = { repo, kind: 'GT', target: 'master', branch, worktree: '.', base, candidate: git(repo, 'rev-parse', branch) };
    hive.queueCampSuite(plan, () => true, (evidence) => {
      results[branch] = evidence;
      if (evidence.result?.ok) git(repo, 'update-ref', 'refs/heads/master', evidence.candidate);
    }, undefined, branch === HIGH ? { cardId: 'high' } : undefined);
  }
  for (const job of hive.campSuiteJobs) if (job.branch !== HIGH) job.passedOver = SUITE_JOB_PASSED_OVER_MAX;
  return { hive, logs, gates, results };
}

const green = { ok: true, line: 'wwr green' };
const windowRows = (f) => f.logs.filter((e) => e.kind === 'gt-batch-gate-window');

test('after a batch the gate could not judge, the next pick gives a high-priority done past the window a run', async (t) => {
  const front = old(CAMP_BATCH_SIZE_MAX);
  // Run 1 is the batch, run 2 its head judged alone: both crash with no failing test.
  const f = starvedFloor(t, front, (run) => (run <= 2 ? { ok: false, reason: CRASH, failing: [] } : green));
  await drainedAll(f.hive);
  assert.equal(f.gates[0].length, CAMP_BATCH_SIZE_MAX);
  assert.ok(!f.gates[0].includes(fileOf(HIGH)), 'the high-priority done starts past the window');
  assert.deepEqual(f.gates[1], [fileOf(front[0])]);
  assert.ok(f.gates[2].includes(fileOf(HIGH)), `the next pick's gate covers it: ${JSON.stringify(f.gates[2])}`);
  assert.ok(f.gates[2].includes(fileOf(front[1])), 'the starved head still runs');
  assert.equal(f.results[HIGH].result?.ok, true, JSON.stringify(f.results[HIGH]));

  const [row, ...more] = windowRows(f);
  assert.equal(more.length, 0, 'the batch that judged its dones ends the rank order');
  assert.equal(row.branch, front[1]);
  assert.equal(row.order, 'rank');
  assert.equal(row.reason, 'previous-batch-void');
  assert.equal(row.cause, CRASH);
  assert.equal(row.branches[0], HIGH);
  assert.deepEqual(row.pulledIn, [HIGH]);
});

test('a batch whose gate run throws (a timeout) also gives the high-priority done the next run', async (t) => {
  const front = old(CAMP_BATCH_SIZE_MAX + 1);
  const f = starvedFloor(t, front, (run) => {
    if (run === 1) throw new Error('WWR gate timed out after 90 min');
    return green;
  });
  await drainedAll(f.hive);
  assert.ok(!f.gates[0].includes(fileOf(HIGH)));
  assert.ok(f.gates[1].includes(fileOf(HIGH)), `the next pick's gate covers it: ${JSON.stringify(f.gates[1])}`);
  assert.deepEqual(windowRows(f).map((r) => [r.branch, r.cause, r.pulledIn]), [[front[1], 'WWR gate timed out after 90 min', [HIGH]]]);
});

test('after a red batch that did judge its dones, the next window stays first-in', async (t) => {
  // The halved second window ends just before the high-priority done.
  const half = CAMP_BATCH_SIZE_MAX / 2;
  const front = old(CAMP_BATCH_SIZE_MAX + half);
  const red = fileOf(front[0]);
  const f = starvedFloor(t, front, (_run, files) => (files.includes(red)
    ? { ok: false, reason: 'WWR gate found regressions', failing: ['EditMode: Broken.By.First'] }
    : green));
  await drainedAll(f.hive);
  const batches = f.logs.filter((e) => e.kind === 'gt-batch-gate');
  assert.deepEqual(batches[0].declined, [front[0]]);
  assert.deepEqual(batches[1].branches, front.slice(CAMP_BATCH_SIZE_MAX));
  assert.deepEqual(windowRows(f), []);
});
