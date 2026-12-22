'use strict';

// Shared fixture for test/camp-batch-gate.test.cjs and its -b/-c parts.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('./load-ts.cjs');
const rmTree = require('./rm-tree.cjs');
const { spawnSync } = require('node:child_process');

require('./fixture-identity.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');

const { CAMP_BATCH_RUNS_MAX, CAMP_BATCH_SIZE_MAX, CAMP_BATCH_SIZE_MIN, GATE_CONFLICT_STACKS_MAX } = loadTs('src/main/hiveTypes.ts');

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
  const sharedOf = (branch) => opts.conflictFile?.(branch) ?? 'shared.txt';
  for (const branch of [...branches, ...(opts.later ?? [])]) {
    git(repo, 'checkout', '-q', '-b', branch, 'master');
    commit(`${branch.replace('/', '-')}.txt`);
    if (opts.conflicting?.includes(branch)) { fs.writeFileSync(path.join(repo, sharedOf(branch)), `${branch}\n`); git(repo, 'add', sharedOf(branch)); git(repo, 'commit', '-qm', 'shared'); }
  }
  git(repo, 'checkout', '-q', 'master');
  if (opts.conflicting?.length) {
    for (const file of new Set(opts.conflicting.map(sharedOf))) { fs.writeFileSync(path.join(repo, file), 'master\n'); git(repo, 'add', file); }
    git(repo, 'commit', '-qm', 'shared');
  }
  const hive = new HiveManager(() => home);
  hive.setFfMergeDeps({ repos: { Camp: repo, GT: home } });
  const gates = [];
  const f = {};
  hive.campSuiteRunner = async (plan) => {
    if (gates.length === 0 && f.duringFirstGate) f.duringFirstGate();
    const files = git(repo, 'ls-tree', '--name-only', plan.candidate).split('\n');
    gates.push(files.filter((f) => f !== 'base.txt' && f !== 'shared.txt').sort());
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
      hive.holdSuiteLaneFor(false, new Promise((resolve) => setImmediate(() => setImmediate(() => { git(repo, 'update-ref', 'refs/heads/master', evidence.candidate); resolve(); }))));
    });
  };
  for (const branch of branches) queue(branch);
  return Object.assign(f, { hive, home, repo, gates, results, queue });
}

async function drained(hive) {
  for (;;) {
    const q = hive.campSuiteQueue;
    await q;
    if (q === hive.campSuiteQueue) return;
  }
}

// Also waits for the detached early-conflict chain. Not for camp-batch-gate-c (card 853), which parks that chain on purpose.
async function drainedAll(hive) {
  for (;;) {
    const q = hive.campSuiteQueue; const e = hive.earlyConflictChain;
    await q; await e;
    if (q === hive.campSuiteQueue && e === hive.earlyConflictChain) return;
  }
}

// Card 798: review-bound dones no longer gate one by one. A review-bound head gates with the other review-bound dones
// queued (a "screen" batch); each accepted member's verdict is kept at its own tree on the base (it opens a review
// card instead of landing, so no prefix applies) and flagged screen. A screen verdict is used only while the done is
// still review-bound.
function reviewFloor(t, branches, reviewBound, redFile, opts = {}) {
  const cards = branches.map((b) => ({ id: `card-${b.slice(2)}`, title: b, status: 'doing', branch: b, ...(opts.cardExtra?.(b) ?? {}) }));
  const f = batchFloor(t, branches, redFile, { cards, unmerged: reviewBound, ...opts });
  f.passed = new Set();
  f.hive.reviewWaitingOnMerge = (id) => reviewBound.some((b) => id === `card-${b.slice(2)}`);
  f.hive.reviewerPassedAtTip = (id) => f.passed.has(id);
  f.logs = [];
  const log = f.hive.appendLog.bind(f.hive);
  f.hive.appendLog = (e) => { f.logs.push(e); return log(e); };
  f.card = (id) => JSON.parse(fs.readFileSync(path.join(f.home, 'hive', 'tasks.json'), 'utf8')).tasks.find((c) => c.id === id);
  return f;
}

module.exports = { HiveManager, CAMP_BATCH_RUNS_MAX, CAMP_BATCH_SIZE_MAX, CAMP_BATCH_SIZE_MIN, GATE_CONFLICT_STACKS_MAX, git, batchFloor, drained, drainedAll, reviewFloor };
