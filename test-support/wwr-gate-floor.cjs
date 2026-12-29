'use strict';

// A WWR repo with one worker branch on it, and Camp processes over one hive folder whose gate runner only counts runs.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('./load-ts.cjs');
const rmTree = require('./rm-tree.cjs');
const { logText } = require('./hive-log.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const TARGET = 'master';
const BRANCH = 'w1/feature';
const GREEN = 'WWR gate: Core fast 1 passed';
/** Core/Shared.cs on the target: long enough that an edit to its first line and one to its last merge cleanly. */
const SHARED_LINES = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'];
const git = (...args) => {
  const r = spawnSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr || r.stdout}`);
  return r.stdout.trim();
};
const plainGit = (cwd, args) => {
  const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
  return { status: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
};
const commit = (dir, rel, text, mode) => {
  const full = path.join(dir, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, text);
  if (mode) fs.chmodSync(full, mode);
  git('-C', dir, 'add', rel);
  git('-C', dir, 'commit', '-qm', rel);
};

function floor(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-wwr-gate-'));
  t.after(() => rmTree(tmp));
  const repo = path.join(tmp, 'wwr');
  const scratch = path.join(tmp, 'scratch');
  const wt = path.join(scratch, 'w1', 'wwr-worker');
  git('init', '-q', '-b', TARGET, repo);
  commit(repo, 'Core/Rules.cs', 'rules\n');
  commit(repo, 'Core/Shared.cs', SHARED_LINES.join('\n') + '\n');
  commit(repo, 'Assets/_Project/Scripts/View.cs', 'view\n');
  commit(repo, 'Tools/VfxBench/bench.py', 'bench\n');
  commit(repo, '.claude/rules/notes.md', 'notes\n');
  commit(repo, '.claude/hooks/guard.sh', '#!/bin/bash\n', 0o755);
  git('-C', repo, 'branch', BRANCH);
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  git('-C', repo, 'worktree', 'add', '-q', wt, BRANCH);
  commit(wt, 'Core/Feature.cs', 'feature\n');
  const home = path.join(tmp, 'home');
  fs.mkdirSync(home);
  return { repo, scratch, wt, home };
}

/** One Camp process on the same hive folder, counting its own WWR gate runs. `inert` holds the gtSuiteInertPaths
 *  setting in `value`; `opts.seed(hive)` writes hive state both processes start
 *  from, `opts.deps` are further merge deps and `opts.line` the green line its gate reports. The Core check
 *  of a carried green passes and is recorded in `coreChecks`, unless `opts.coreCheck(repo, commit, signal)` answers. */
async function camp(f, inert, opts = {}) {
  const hive = new HiveManager(() => f.home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: f.home, isGod: true });
  opts.seed?.(hive);
  hive.setFfMergeDeps({ repos: { Camp: path.join(f.home, 'no-camp'), GT: f.repo, HoHo: path.join(f.home, 'no-hoho') }, scratchRoot: f.scratch, ...(inert ? { gtSuiteInertPaths: () => inert.value } : {}), ...(opts.deps ?? {}) });
  const runs = [];
  hive.gtSuiteRunner = async (plan) => { runs.push(plan); return { ok: true, line: opts.line ?? GREEN }; };
  const coreChecks = [];
  hive.gtCoreCheckRunner = async (repo, commit, signal) => {
    coreChecks.push(commit);
    return opts.coreCheck ? opts.coreCheck(repo, commit, signal) : [];
  };
  hive.campSuiteRunner = async () => { throw new Error('the Camp suite must not run for a WWR plan'); };
  const suite = async (meta) => {
    const evidence = await new Promise((resolve) => {
      const head = git('-C', f.repo, 'rev-parse', BRANCH);
      const base = git('-C', f.repo, 'rev-parse', TARGET);
      hive.queueCampSuite({ repo: f.repo, kind: 'GT', target: TARGET, branch: BRANCH, worktree: f.wt, candidate: head, base }, () => true, resolve, undefined, meta);
    });
    // The job logs its suite-finished row after it hands the evidence over.
    await hive.campSuiteQueue;
    await hive.flushWrites();
    return evidence;
  };
  const rows = (kind) => logText(hive).split('\n').filter(Boolean)
    .map((l) => JSON.parse(l)).filter((e) => e.kind === kind);
  return { hive, runs, coreChecks, suite, rows };
}

/** A green run, then the target moves: what the same branch's next job does in a new Camp process. `opts.before`
 *  changes the floor ahead of the green run, `opts.arm` the second process ahead of its job, and `opts.meta` is
 *  that job's queue meta; the rest of `opts` goes to both processes. */
async function runsAfterMove(t, move, inert, opts = {}) {
  const f = floor(t);
  opts.before?.(f);
  const first = await camp(f, inert, opts);
  const a = await first.suite();
  assert.equal(a.result.ok, true);
  assert.equal(first.runs.length, 1, 'the first job ran the gate');
  move(f);
  const next = await camp(f, inert, opts);
  opts.arm?.(next, f);
  const b = await next.suite(opts.meta);
  return { f, first: a, next, evidence: b };
}

module.exports = { TARGET, BRANCH, GREEN, SHARED_LINES, git, plainGit, commit, floor, camp, runsAfterMove };
