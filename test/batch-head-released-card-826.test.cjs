'use strict';

// Card task-20261214175101-826: the head of a Camp batch gate whose card was released by a hand-off (assignee "",
// handedOff.by the author, reviewPassed at the tip) lands on the green verdict instead of re-queueing itself with no
// log row, and the other done the batch accepted merges on its cached verdict. Real git, real HiveManager, real routing.

require('../test-support/fixture-identity.cjs');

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
const TARGET = 'lime/local';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond, ms = 30_000) {
  const end = Date.now() + ms;
  while (Date.now() < end && !cond()) await sleep(50);
  return cond();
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
const TOKENS = 'Tokens: no change to turns, wakes, mails, nudges or prompt text per merge, net: same because only feature code changed.';
const card = (id, branch, extra) => ({
  id, title: id, status: 'doing', project: 'PokeCamp', ...(branch ? { branch } : {}), steps: [{ title: 'work', kind: 'code' }],
  tokens: { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'boss', reason: 'fixture' }, dependsOn: [],
  createdAt: '2026-12-14T09:00:00Z', brief: 'x', notes: '', result: '', ...extra
});

async function floor(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-826-'));
  t.after(() => rmTree(tmp));
  const repo = path.join(tmp, 'main-repo');
  const scratch = path.join(tmp, 'scratch');
  git('init', '-q', '-b', TARGET, repo);
  commit(repo, 'base.txt', 'base\n');
  commit(repo, 'test/ok.test.cjs', "require('node:test')('ok', () => {});\n");
  const tips = {};
  for (const [w, branch, file] of [['w1', 'w1/head', 'head.txt'], ['w2', 'w2/side', 'side.txt']]) {
    git('-C', repo, 'branch', branch);
    const wt = path.join(scratch, w, 'MD-worker');
    fs.mkdirSync(path.dirname(wt), { recursive: true });
    git('-C', repo, 'worktree', 'add', '-q', wt, branch);
    commit(wt, file, file + '\n');
    tips[branch] = git('-C', wt, 'rev-parse', 'HEAD');
  }
  const home = path.join(tmp, 'home');
  fs.mkdirSync(home);
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker1', provider: 'claude', cwd: home });
  await hive.ensureAgent({ id: 'w2', name: 'Worker2', provider: 'claude', cwd: home });
  hive.setFfMergeDeps({ repos: { Camp: repo, GT: path.join(home, 'no-gt'), HoHo: path.join(home, 'no-hoho') }, scratchRoot: scratch });
  const runs = [];
  const f = {};
  hive.campSuiteRunner = async (plan) => {
    if (runs.length === 0 && f.duringGate) f.duringGate(repo);
    runs.push(git('-C', repo, 'ls-tree', '--name-only', plan.candidate).split('\n').filter((f) => f === 'head.txt' || f === 'side.txt').sort());
    await sleep(200);
    return { ok: true, line: 'node --test test/*.test.cjs: 1 tests, 0 failed' };
  };
  const now = new Date().toISOString();
  hive.writeTasks([
    // Released by the hand-off: no assignee, the author on handedOff.by, the Boss's accept at the tip.
    card('c-head', null, {
      status: 'todo', assignee: '', requeuedFrom: 'w1', handedOff: { at: now, by: 'w1' }, review: { requestedAt: now },
      reviewPassed: { repo, worktree: path.join(scratch, 'w1', 'MD-worker'), branch: 'w1/head', target: TARGET, head: tips['w1/head'].slice(0, 9), step: 1 }
    }),
    card('c-side', 'w2/side', { assignee: 'w2' })
  ]);
  const done = (w, id, branch) => fs.writeFileSync(path.join(home, 'hive', 'agents', w, 'outbox', `done-${id}-${Date.now()}.json`), JSON.stringify({
    to: 'boss', act: 'done', subject: `${id} done`, card: id, cardId: id,
    body: `Card: ${id}\nBranch: ${branch}\nnode --test test/ok.test.cjs: 1 passed, 0 failed\n${TOKENS}`
  }));
  done('w1', 'c-head', 'w1/head');
  done('w2', 'c-side', 'w2/side');
  // Both Camp slots sit behind a gate until both dones are queued, so the first job always sees its sibling when it
  // picks its batch; otherwise the batch depends on which async eval finishes first.
  let open; const gate = new Promise((r) => { open = r; });
  hive.campSuiteQueue = gate;
  f.release = async () => {
    for (let i = 0; i < 200 && hive.campSuiteJobs.length < 2; i++) await hive.routeSettled();
    assert.equal(hive.campSuiteJobs.length, 2, 'both dones queued behind the gate');
    open();
  };
  const logText = () => { try { return hiveLogText(hive); } catch { return ''; } };
  const rows = () => logText().split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return {}; } });
  const onTarget = (file) => spawnSync('git', ['-C', repo, 'cat-file', '-e', `${TARGET}:${file}`]).status === 0;
  return Object.assign(f, { hive, runs, rows, logText, onTarget, repo });
}

async function drain(f, until, ms = 30_000) {
  const end = Date.now() + ms;
  await f.release();
  while (Date.now() < end && !until()) {
    // Settle the async routing work (ff evals, git reads, typechecks) and the suite queue each pass, so both dones
    // reach one batch regardless of load; a bare routeOnce plus a queue snapshot left that to timing.
    let last;
    do {
      last = f.hive.campSuiteQueue;
      await last;
      await f.hive.routeSettled();
    } while (last !== f.hive.campSuiteQueue);
    if (!until()) await sleep(50); // a poll interval between passes, not a wait for a race
  }
  if (until()) return true;
  // Say what the harness did instead of leaving a bare false assertion.
  const trail = f.hive.logTail(120).filter((e) => /suite|merge|decline|rebase|requeue|card-move|held|refused|batch/.test(e.kind)).map((e) => e.kind);
  assert.fail(`the suite did not reach the expected outcome in time; harness trail: ${JSON.stringify(trail)}`);
}

test('a released head of a green batch lands, and the other accepted done uses its cached verdict', async (t) => {
  const f = await floor(t);
  const landed = await drain(f, () => f.onTarget('head.txt') && f.onTarget('side.txt'));
  const kinds = f.rows().filter((r) => /suite|merge|batch|declin|skip|refus/.test(String(r.kind))).map((r) => `${r.kind} ${r.branch ?? ''}`);
  assert.ok(landed, 'both dones landed: ' + JSON.stringify({ runs: f.runs, kinds }));
  assert.equal(f.runs.length, 1, 'one suite run for the batch: ' + JSON.stringify(f.runs));
  // Whichever done queues first runs the suite and the other uses its cached verdict; which one that is depends on
  // which async eval finishes first, so assert the verdict was used once, not by whom.
  assert.deepEqual(f.runs, [['head.txt', 'side.txt']], 'the one run covered the head and the side: ' + JSON.stringify(kinds));
  assert.equal(f.rows().filter((r) => r.kind === 'camp-batch-verdict-used').length, 1, 'the sibling done used the cached verdict: ' + JSON.stringify(kinds));
  assert.ok(!f.rows().some((r) => r.kind === 'camp-batch-verdict-missed'), 'no verdict missed: ' + JSON.stringify(kinds));
});

test('a target that moves under a green batch gate never re-queues the head without a log row', async (t) => {
  const f = await floor(t);
  f.duringGate = (repo) => commit(repo, 'other/unrelated.txt', 'moved\n');
  await drain(f, () => f.onTarget('head.txt') && f.onTarget('side.txt'));
  const rows = f.rows();
  const kinds = rows.filter((r) => /suite|merge|batch|declin|skip|refus/.test(String(r.kind))).map((r) => `${r.kind} ${r.branch ?? ''} ${r.reason ?? r.outcome ?? ''}`);
  const firstFinish = rows.findIndex((r) => r.kind === 'suite-finished' && r.branch === 'w1/head');
  const requeue = rows.findIndex((r, i) => i > firstFinish && r.kind === 'suite-queued' && r.branch === 'w1/head');
  if (requeue > 0) {
    const between = rows.slice(firstFinish, requeue);
    assert.ok(between.some((r) => r.kind === 'suite-requeued' && r.branch === 'w1/head' && /target moved/.test(r.reason ?? '')), 'the re-queue is logged with its reason: ' + JSON.stringify(kinds));
  }
  assert.ok(f.onTarget('head.txt') && f.onTarget('side.txt'), 'both dones landed: ' + JSON.stringify({ runs: f.runs, kinds }));
  assert.ok(f.runs.length <= 2, 'the disjoint move costs at most one more run: ' + JSON.stringify({ runs: f.runs, kinds }));
});
