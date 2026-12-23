'use strict';

/** Card 3045: Camp's main thread never waits on a child process while it routes a worker done. The ff-merge
 *  evaluation and execution (promptTextDelta, evaluateAndExecuteFfMerge), the queued Camp suite's rebase
 *  (prepareQueuedCampSuite) and mergePreflightAsync (typecheck and node suite included) run their git and
 *  checks with async children; the done waits in the outbox meanwhile, as a done's typecheck already does.
 *  Each test arms a trap that records and throws on child_process.spawnSync, execFileSync and execSync for as long as
 *  any routeOnce call runs (the interval's and the ones Camp's own callbacks make). */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
// The harness rebase (in the merge child, which inherits this environment) commits as the fixture identity.
require('../test-support/fixture-identity.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { mergePreflightAsync } = loadTs('src/main/mergePreflight.ts');

// The fixture's own git runs through this captured copy, so the trap never sees it.
const realSpawnSync = cp.spawnSync;
const SYNC_CHILD_APIS = ['spawnSync', 'execFileSync', 'execSync'];
const STACK_FRAMES_KEPT = 10;
const TARGET = 'lime/local';
const BRANCH = 'w1/feature';
const PUMP_MS = 100;
// Each pass waits on real async git and a real Camp suite child, many times slower on a loaded host;
// the loop returns the moment its condition holds, so the ceiling only catches a hang.
const ROUTE_CEILING_MS = 240_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const git = (...args) => {
  const r = realSpawnSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@e.x', ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr || r.stdout}`);
  return r.stdout.trim();
};
const isAncestor = (repo, a, b) => realSpawnSync('git', ['-C', repo, 'merge-base', '--is-ancestor', a, b]).status === 0;
const put = (dir, rel, text) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), text); };
const commit = (dir, rel, text) => { put(dir, rel, text); git('-C', dir, 'add', rel); git('-C', dir, 'commit', '-qm', rel); };

/** Patches the sync child APIs. While armed, each call is recorded with its caller frames and throws.
 *  arm/disarm nest, so a routeOnce that runs another routeOnce stays armed until the outer one returns. */
function syncChildTrap(t) {
  const calls = [];
  let armed = 0;
  const saved = {};
  for (const name of SYNC_CHILD_APIS) {
    saved[name] = cp[name];
    cp[name] = function trapped(...args) {
      const stack = new Error().stack.split('\n').slice(2, 2 + STACK_FRAMES_KEPT).map((l) => l.trim().replace(/ \(.*$/, '')).join(' < ');
      if (!armed) return saved[name].apply(this, args);
      const argv = Array.isArray(args[1]) ? args[1].join(' ') : '';
      calls.push(`${name}(${args[0]} ${argv}) from ${stack}`);
      throw new Error(`card 3045: ${name} on Camp's main thread`);
    };
  }
  const restore = () => { armed = 0; for (const name of SYNC_CHILD_APIS) cp[name] = saved[name]; };
  t.after(restore);
  return { calls, arm: () => { armed++; }, disarm: () => { armed = Math.max(0, armed - 1); }, restore };
}

const listed = (calls) => `sync child calls on the main thread (${calls.length}):\n${[...new Set(calls)].slice(0, 12).join('\n')}`;

/** A Camp repo with one passing test and a typecheck script; worker w1 has a commit on BRANCH. */
function makeRepos(t, { targetMoves = false } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-3045-'));
  t.after(() => rmTree(tmp));
  const repo = path.join(tmp, 'repo');
  const remote = path.join(tmp, 'remote.git');
  const scratch = path.join(tmp, 'scratch');
  const wt = path.join(scratch, 'w1', 'MD-worker');
  git('init', '-q', '-b', TARGET, repo);
  commit(repo, '.gitignore', 'node_modules\n');
  commit(repo, 'package.json', JSON.stringify({ name: 'fixture', scripts: { typecheck: 'node -e 0' } }));
  commit(repo, 'test/ok.test.cjs', "require('node:test')('ok', () => {});\n");
  git('init', '-q', '--bare', remote);
  git('-C', repo, 'remote', 'add', 'origin', remote);
  git('-C', repo, 'push', '-q', '-u', 'origin', TARGET);
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  git('-C', repo, 'worktree', 'add', '-q', '-b', BRANCH, wt, TARGET);
  commit(wt, 'src/feature.txt', 'feature work\n');
  // A target that moved past the branch base sends the queued Camp suite through its rebase.
  if (targetMoves) commit(repo, 'other.txt', 'landed meanwhile\n');
  return { repo, scratch, wt };
}

async function setupFloor(t, repos, { card = {}, done = true } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-3045-floor-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  t.after(() => hive.flushCommits());
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  hive.setFfMergeDeps({ repos: { Camp: repos.repo, GT: path.join(home, 'no-gt'), HoHo: path.join(home, 'no-hoho') }, scratchRoot: repos.scratch });
  hive.writeTasks([{
    id: 'c', title: 'Card', assignee: 'w1', status: 'doing', project: 'PokeCamp', branch: BRANCH,
    steps: [{ title: 'work', kind: 'code' }], tokens: { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'boss', reason: 'fixture' },
    dependsOn: [], createdAt: '2026-12-09T09:00:00Z', brief: `feature on ${BRANCH}`, notes: '', result: '', ...card
  }]);
  const outbox = path.join(home, 'hive', 'agents', 'w1', 'outbox');
  if (done) fs.writeFileSync(path.join(outbox, 'done-1.json'), JSON.stringify(DONE));
  const pendingDones = () => fs.readdirSync(outbox).filter((f) => f.endsWith('.json'));
  const logged = (kind) => logRows(home).some((row) => row.kind === kind);
  const cardNow = () => JSON.parse(fs.readFileSync(path.join(home, 'hive', 'tasks.json'), 'utf8')).tasks.find((c) => c.id === 'c');
  return { hive, home, outbox, pendingDones, logged, cardNow };
}

const DONE = {
  to: 'boss', act: 'done', subject: 'c done',
  body: `Branch: ${BRANCH}\nnode --test test/ok.test.cjs: 1 passed, 0 failed\nTokens: no change to turns, wakes, mails, nudges or prompt text, net: same because only feature code changed.`
};

function logRows(home) {
  const file = path.join(home, 'hive', 'log.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
}

/** Runs router passes (as Camp's interval does) with the trap armed until `settled` holds or a sync call is caught. */
async function pumpRouter(hive, trap, settled) {
  const end = Date.now() + ROUTE_CEILING_MS;
  const route = hive.routeOnce;
  // Every routeOnce is armed, including those a merge child's answer or a held-done replay starts, and nothing else is.
  hive.routeOnce = function armedRouteOnce(...args) {
    trap.arm();
    try { return route.apply(this, args); } finally { trap.disarm(); }
  };
  try {
    while (Date.now() < end && trap.calls.length === 0 && !settled()) {
      try { hive.routeOnce(); } catch { /* Camp's interval keeps going; the trap's record is the assertion */ }
      await sleep(PUMP_MS);
    }
  } finally {
    hive.routeOnce = route;
  }
}

test('a worker done merges with no sync child process on the router path', async (t) => {
  const repos = makeRepos(t);
  const { hive, pendingDones } = await setupFloor(t, repos);
  const trap = syncChildTrap(t);

  // The merge lands in the merge child; the router takes the done out of the outbox on the pass after it answers.
  await pumpRouter(hive, trap, () => isAncestor(repos.repo, BRANCH, TARGET) && pendingDones().length === 0);

  assert.deepEqual(trap.calls, [], listed(trap.calls));
  assert.ok(isAncestor(repos.repo, BRANCH, TARGET), `${TARGET} fast-forwards to ${BRANCH}`);
  assert.deepEqual(pendingDones(), [], 'the done left the outbox once its merge settled');
});

test('the queued Camp suite rebases a branch behind its target with no sync child process', async (t) => {
  const repos = makeRepos(t, { targetMoves: true });
  const { hive } = await setupFloor(t, repos);
  const trap = syncChildTrap(t);
  const before = git('-C', repos.repo, 'rev-parse', TARGET);

  await pumpRouter(hive, trap, () => isAncestor(repos.repo, before, BRANCH) && isAncestor(repos.repo, BRANCH, TARGET));

  assert.deepEqual(trap.calls, [], listed(trap.calls));
  assert.ok(isAncestor(repos.repo, before, BRANCH), `${BRANCH} was rebased onto the moved ${TARGET}`);
  assert.ok(isAncestor(repos.repo, BRANCH, TARGET), `${TARGET} fast-forwards to the rebased ${BRANCH}`);
});

test('a held done replays when its typecheck piece lands, with no sync child process', async (t) => {
  const repos = makeRepos(t);
  const heldHead = git('-C', repos.wt, 'rev-parse', 'HEAD');
  commit(repos.wt, 'src/fix.txt', 'type fix\n');
  const { hive, home, outbox, logged } = await setupFloor(t, repos, { card: { testsReady: { worktree: repos.wt, branch: BRANCH, head: heldHead } }, done: false });
  // Held at the old head for a failing typecheck; the worker has since committed past it.
  const archived = path.join(outbox, '.sent', 'held-done-1.json');
  fs.mkdirSync(path.dirname(archived), { recursive: true });
  fs.writeFileSync(archived, JSON.stringify({ ...DONE, from: 'w1' }));
  const held = { c: { from: 'w1', full: path.join(outbox, 'done-1.json'), archived, piece: 'typecheck', head: heldHead } };
  fs.writeFileSync(path.join(home, 'hive', 'held-dones.json'), JSON.stringify(held));
  const trap = syncChildTrap(t);

  await pumpRouter(hive, trap, () => logged('held-done-piece-replayed'));

  assert.deepEqual(trap.calls, [], listed(trap.calls));
  assert.ok(logged('held-done-piece-replayed'), 'the held done was replayed once the new head typechecked');
});

const sentBackAtHead = (repos) => ({ head: git('-C', repos.wt, 'rev-parse', 'HEAD'), at: '2026-12-09T10:00:00Z', by: 'god-1' });

test('a done at a sent-back head (recorded worktree) is refused with no sync child process', async (t) => {
  const repos = makeRepos(t);
  const card = { testsReady: { worktree: repos.wt, branch: BRANCH }, sentBackHead: sentBackAtHead(repos) };
  const { hive, pendingDones, logged } = await setupFloor(t, repos, { card });
  const trap = syncChildTrap(t);

  await pumpRouter(hive, trap, () => logged('done-refused-sent-back') && pendingDones().length === 0);

  assert.deepEqual(trap.calls, [], listed(trap.calls));
  assert.ok(logged('done-refused-sent-back'), 'the done citing no commit past the send-back was refused');
  assert.ok(!isAncestor(repos.repo, BRANCH, TARGET), 'nothing merged');
});

test('a done at a sent-back head (worktree found from the branch) is refused with no sync child process', async (t) => {
  const repos = makeRepos(t);
  const { hive, pendingDones, logged } = await setupFloor(t, repos, { card: { sentBackHead: sentBackAtHead(repos) } });
  const trap = syncChildTrap(t);

  await pumpRouter(hive, trap, () => logged('done-refused-sent-back') && pendingDones().length === 0);

  assert.deepEqual(trap.calls, [], listed(trap.calls));
  assert.ok(logged('done-refused-sent-back'), 'the done citing no commit past the send-back was refused');
});

test("the Boss's send-back records the card's work head with no sync child process", async (t) => {
  const repos = makeRepos(t);
  const head = git('-C', repos.wt, 'rev-parse', 'HEAD');
  const { hive, home, cardNow } = await setupFloor(t, repos, { card: { testsReady: { worktree: repos.wt, branch: BRANCH } }, done: false });
  fs.writeFileSync(path.join(home, 'hive', 'agents', 'god-1', 'outbox', 'rework-1.json'), JSON.stringify({
    to: 'w1', act: 'inform', subject: 'fix list', body: 'rename the helper', rework: 'c', escalate: false
  }));
  const trap = syncChildTrap(t);

  await pumpRouter(hive, trap, () => !!cardNow()?.sentBackHead);

  assert.deepEqual(trap.calls, [], listed(trap.calls));
  assert.equal(cardNow()?.sentBackHead?.head, head, 'the send-back names the head it returned');
});

/** A repo whose worktree branch adds src/b.ts and a node test; the typecheck fails while b.ts holds TYPE_ERROR. */
function preflightRig(t, { typeText = 'export const b = 1;' } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-3045-pf-'));
  t.after(() => rmTree(tmp));
  const repo = path.join(tmp, 'repo'), wt = path.join(tmp, 'wt');
  git('init', '-q', '-b', 'main', repo);
  put(repo, '.gitignore', 'node_modules\n');
  put(repo, 'a.txt', 'a');
  put(repo, 'node_modules/typescript/index.js', 'module.exports = {};');
  put(repo, 'check-types.cjs', "const fs = require('node:fs'); if (fs.readFileSync('src/b.ts', 'utf8').includes('TYPE_ERROR')) { console.error('src/b.ts: TS2322'); process.exit(2); }");
  put(repo, 'package.json', JSON.stringify({ name: 'x', scripts: { typecheck: 'node check-types.cjs' } }));
  git('-C', repo, 'add', '.'); git('-C', repo, 'commit', '-qm', 'a');
  git('-C', repo, 'worktree', 'add', '-q', '-b', 'feat', wt, 'main');
  put(wt, 'src/b.ts', typeText);
  put(wt, 'test/ok.test.cjs', "require('node:test')('ok', () => {});\n");
  git('-C', wt, 'add', '.'); git('-C', wt, 'commit', '-qm', 'b');
  return { repo, wt, opts: { repo, worktree: wt, branch: 'feat', target: 'main', nodeSuite: true } };
}

const check = (r, name) => r.checks.find((c) => c.name === name);

async function trappedPreflight(t, opts) {
  const trap = syncChildTrap(t);
  trap.arm();
  let result;
  try { result = await mergePreflightAsync(opts); } finally { trap.restore(); }
  return { result, calls: trap.calls };
}

test('mergePreflightAsync runs git, the typecheck and the node suite with no sync child process', async (t) => {
  const { opts } = preflightRig(t);
  const { result, calls } = await trappedPreflight(t, opts);
  assert.deepEqual(calls, [], listed(calls));
  assert.equal(result.verdict, 'pass', JSON.stringify(result.checks));
  assert.equal(check(result, 'typecheck')?.status, 'pass');
  assert.equal(check(result, 'tests')?.status, 'pass');
});

test('mergePreflightAsync still refuses a type error, without a sync child process', async (t) => {
  const { opts } = preflightRig(t, { typeText: 'export const b: number = "TYPE_ERROR";' });
  const { result, calls } = await trappedPreflight(t, opts);
  assert.deepEqual(calls, [], listed(calls));
  assert.equal(result.verdict, 'fail');
  assert.match(check(result, 'typecheck')?.detail ?? '', /TS2322/);
});

test('mergePreflightAsync on a branch with no worktree checks a snapshot without a sync child process', async (t) => {
  const { opts } = preflightRig(t);
  const { result, calls } = await trappedPreflight(t, { ...opts, worktree: undefined });
  assert.deepEqual(calls, [], listed(calls));
  assert.equal(result.verdict, 'pass', JSON.stringify(result.checks));
});

// Card 931 send-back: the suite-landing state the router settles and sweeps reads no git in place.
/** Runs fn as one armed router step (the trap catches any sync child it starts). */
function armedStep(trap, fn) {
  trap.arm();
  try { return fn(); } catch { /* the trap's record is the assertion */ } finally { trap.disarm(); }
}

test('a re-queued Camp suite done with a kept queue place settles with no sync child process', async (t) => {
  const repos = makeRepos(t);
  const { hive } = await setupFloor(t, repos, { done: false });
  const head = git('-C', repos.repo, 'rev-parse', `refs/heads/${BRANCH}`);
  const rebased = git('-C', repos.wt, 'commit-tree', `${head}^{tree}`, '-p', head, '-m', 'rebased by the job');
  const full = path.join(hive.root(), 'agents', 'w1', 'outbox', 'done-1.json');
  const seqKey = `${repos.repo}\0${TARGET}\0${BRANCH}`;
  hive.campSuiteSeqByBranch.set(seqKey, { seq: 1, cardId: 'c', head });
  hive.suiteLandingWait(full, { gtLane: false, repo: repos.repo, target: TARGET, branch: BRANCH, cardId: 'c', evidence: { candidate: head } });
  const trap = syncChildTrap(t);

  // As hiveRouting does for a job result that re-queues the done: the instruction's candidate is the head the next job tests.
  armedStep(trap, () => hive.settleSuiteLanding(full, 'requeued', rebased));

  assert.deepEqual(trap.calls, [], listed(trap.calls));
  assert.equal(hive.campSuiteSeqByBranch.get(seqKey)?.head, rebased, 'the queue place follows the head the next job tests');
});

test('the routeOnce sweep reads a review hold head with no sync child process', async (t) => {
  const repos = makeRepos(t);
  const { hive } = await setupFloor(t, repos, { done: false });
  let released = '';
  const timer = setTimeout(() => {}, 60_000);
  t.after(() => clearTimeout(timer));
  hive.batchReviewHolds.set(`c\0${BRANCH}`, { cardId: 'c', branch: BRANCH, head: 'f'.repeat(40), repo: repos.repo, gtLane: false, resolve: () => { released = 'yes'; }, timer, token: 1 });
  const trap = syncChildTrap(t);

  // The head read runs async: a later pass sees the moved head and releases the hold.
  await pumpRouter(hive, trap, () => released === 'yes');

  assert.deepEqual(trap.calls, [], listed(trap.calls));
  assert.equal(released, 'yes', 'a hold whose branch head moved is released');
});

test('a replayed done with saved-green head rows queues with no sync child process', async (t) => {
  const repos = makeRepos(t);
  const { hive } = await setupFloor(t, repos, { done: false });
  const head = git('-C', repos.repo, 'rev-parse', `refs/heads/${BRANCH}`);
  const base = git('-C', repos.repo, 'rev-parse', `refs/heads/${TARGET}`);
  hive.loadSavedGreenSuites = () => ({ [`${repos.repo}\0${base}\0${head}`]: { line: '# pass 1', at: new Date().toISOString(), candidate: head, branch: BRANCH, cardId: 'c' } });
  const plan = { repo: repos.repo, target: TARGET, branch: BRANCH, worktree: repos.wt, base, candidate: head };
  let checked = false;
  const trap = syncChildTrap(t);

  armedStep(trap, () => hive.queueCampSuite(plan, () => true, () => { checked = true; return undefined; }, undefined, { cardId: 'c', replay: true }));
  const end = Date.now() + ROUTE_CEILING_MS;
  while (!checked && !hive.campSuiteJobs.length && Date.now() < end) await sleep(PUMP_MS);

  assert.deepEqual(trap.calls, [], listed(trap.calls));
  assert.ok(checked || hive.campSuiteJobs.length > 0, 'the saved-green check answered after the routing step');
});
