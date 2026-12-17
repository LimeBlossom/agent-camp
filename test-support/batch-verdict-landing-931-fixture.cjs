'use strict';

// Shared fixture for test/batch-verdict-landing-931.test.cjs and its -b/-c parts.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('./load-ts.cjs');
const rmTree = require('./rm-tree.cjs');

require('./fixture-identity.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');

const git = (cwd, ...args) => {
  const r = spawnSync('git', ['-C', cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr || r.stdout}`);
  return r.stdout.trim();
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));


/** A manual clock for hive.landingTimers: armed bounds fire only when advance() passes their deadline. */
function manualTimers() {
  let now = 0; let next = 1;
  const armed = new Map();
  return {
    set(fn, ms) { const id = next++; armed.set(id, { at: now + ms, fn }); return id; },
    clear(id) { armed.delete(id); },
    pending: () => armed.size,
    advance(ms) { now += ms; for (const [id, e] of [...armed]) if (e.at <= now) { armed.delete(id); e.fn(); } },
  };
}

/** Parked until() waiters; every observable change (a log row, a runner call, a result) wakes them to re-check. */
const waiters = new Set();
// Resumed on a macrotask so the hive's own continuation after the change has run before the test looks.
const wake = () => { setImmediate(() => { for (const w of [...waiters]) w(); }); };

/**
 * Waits for cond with no wall-clock deadline: it re-checks on each change the fixture sees (wake), with a slow
 * tick only as a backstop for state that emits nothing. A real hang ends at the gate's per-file timeout, not at
 * a guessed number of seconds that a loaded machine can overrun.
 */
async function until(cond) {
  while (!cond()) {
    await new Promise((resolve) => {
      const tick = setTimeout(done, 200);
      function done() { clearTimeout(tick); waiters.delete(done); resolve(); }
      waiters.add(done);
    });
  }
}

const cardOf = (branch) => `card-${branch.replace('/', '-')}`;

/** A Camp repo with one commit per branch, a HiveManager on it, and helpers to queue, land and settle dones. */
function floor(t, branches, opts = {}) {
  const home = opts.home ?? fs.mkdtempSync(path.join(os.tmpdir(), 'md-931-'));
  if (!opts.home) t.after(() => rmTree(home));
  const repo = path.join(home, 'camp');
  if (!opts.home) {
    fs.mkdirSync(path.join(home, 'hive', 'outbox'), { recursive: true });
    const cards = branches.map((b) => ({ id: cardOf(b), title: b, status: 'doing', assignee: 'w1', branch: b }));
    fs.writeFileSync(path.join(home, 'hive', 'tasks.json'), JSON.stringify({ tasks: [...cards, ...(opts.cards ?? [])] }));
    fs.mkdirSync(repo);
    git(repo, 'init', '-q', '-b', 'master');
    fs.writeFileSync(path.join(repo, 'base.txt'), 'base\n'); git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'base');
    for (const b of branches) {
      git(repo, 'checkout', '-q', '-b', b, 'master');
      fs.writeFileSync(path.join(repo, `${b.replace('/', '-')}.txt`), b + '\n'); git(repo, 'add', '.'); git(repo, 'commit', '-qm', b);
    }
    git(repo, 'checkout', '-q', 'master');
  }
  const hive = new HiveManager(() => home);
  hive.setFfMergeDeps({ repos: { Camp: repo, GT: repo } });
  // The landing bounds (job bound, review hold) are real timers by default; a stalled machine must not expire one mid-test.
  hive.landingTimers = manualTimers();
  const logs = [];
  const log = hive.appendLog.bind(hive);
  hive.appendLog = (e) => { logs.push(e); const r = log(e); wake(); return r; };
  const gates = [];
  const runner = (name) => async (plan) => {
    const files = git(repo, 'ls-tree', '--name-only', plan.candidate).split('\n').filter((x) => x !== 'base.txt').sort();
    gates.push(files);
    wake();
    const red = (opts.red ?? []).find((r) => files.includes(r));
    return red ? { ok: false, reason: `${name} found regressions:\n- EditMode: Broken.By.${red}`, failing: [`EditMode: Broken.By.${red}`] } : { ok: true, line: `${name} green` };
  };
  hive.campSuiteRunner = runner('camp');
  hive.gtSuiteRunner = runner('wwr');
  const results = {};
  const fulls = {};
  let n = 0;
  const tasksFile = path.join(home, 'hive', 'tasks.json');
  const f = {
    home, repo, hive, logs, gates, results, fulls,
    kinds: (kind) => logs.filter((e) => e.kind === kind),
    started: (b) => logs.filter((e) => e.kind === 'suite-started' && e.branch === b).length,
    queuedAt: (b) => logs.filter((e) => e.kind === 'suite-queued' && e.branch === b).map((e) => e.position),
    tip: (ref) => git(repo, 'rev-parse', ref),
    commitOn(b, name) {
      git(repo, 'checkout', '-q', b);
      fs.writeFileSync(path.join(repo, name), name + '\n'); git(repo, 'add', '.'); git(repo, 'commit', '-qm', name);
      git(repo, 'checkout', '-q', 'master');
    },
    /** Queues a done; by default onResult returns the done's landing wait, as the routing does. */
    queue(b, o = {}) {
      const full = o.full ?? path.join(home, 'hive', 'outbox', `done-${b.replace('/', '-')}-${++n}.json`);
      fs.writeFileSync(full, '{}');
      fulls[b] = full;
      const gtLane = !!o.gt;
      const plan = { repo, target: 'master', branch: b, worktree: '.', base: f.tip('master'), candidate: f.tip(b), ...(gtLane ? { kind: 'GT' } : {}) };
      const cardId = o.card ?? cardOf(b);
      hive.queueCampSuite(plan, () => true, (evidence) => {
        results[b] = evidence;
        wake();
        if (o.onResult) o.onResult(evidence);
        if (o.wait === false) return undefined;
        return hive.suiteLandingWait(full, { gtLane, repo, target: 'master', branch: b, cardId, head: plan.candidate });
      }, undefined, { cardId, full, ...(o.replay ? { replay: true } : {}) }, undefined, o.onGateFailure);
      return full;
    },
    /** The merge child answered: land the done's candidate, then settle its wait. */
    merge(b, full = fulls[b]) {
      git(repo, 'update-ref', 'refs/heads/master', results[b].candidate);
      hive.settleSuiteLanding(full, 'merged');
    },
    /** A re-queue names the head its next job tests (the router passes the instruction's candidate, card 3045). */
    settle(b, outcome, full = fulls[b]) { hive.settleSuiteLanding(full, outcome, outcome === 'requeued' ? f.tip(b) : undefined); },
    cards() { return JSON.parse(fs.readFileSync(tasksFile, 'utf8')).tasks; },
    patchCard(id, patch) {
      const tasks = f.cards().map((c) => (c.id === id ? { ...c, ...patch } : c));
      fs.writeFileSync(tasksFile, JSON.stringify({ tasks }));
    },
    addCard(card) { fs.writeFileSync(tasksFile, JSON.stringify({ tasks: [...f.cards(), card] })); },
    sweep() { hive.routeOnce(); },
    headRows(b) {
      const file = path.join(home, 'hive', 'suite-green.json');
      const rows = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
      return Object.entries(rows).filter(([, v]) => v && v.branch === b && v.candidate);
    },
    seq(b) { return hive.campSuiteSeqByBranch.get(`${repo}\0master\0${b}`); },
    expect(b, lane = 'camp') { return hive.gtBatchExpect.get(`${lane}\0${repo}\0${b}`); },
    missed(kind = 'camp-batch-verdict-missed') { return logs.filter((e) => e.kind === kind).map((e) => `${e.branch}:${e.reason}`); },
    restart() { return floor(t, branches, { ...opts, home }); }
  };
  return f;
}

/** One done ran green and went to its reviewer: its suite-green head rows exist, the lane is free. */
async function greenInReview(t, branches = ['w/a', 'w/b'], opts = {}) {
  const f = floor(t, branches, opts);
  f.queue('w/a');
  await until(() => f.results['w/a']);
  f.settle('w/a', 'reviewer');
  return f;
}

/** Three dones gated as one batch; w/a's merge child is still running (its wait is open). */
async function batchOfThree(t, opts = {}) {
  const f = floor(t, ['w/a', 'w/b', 'w/c'], opts);
  for (const b of ['w/a', 'w/b', 'w/c']) f.queue(b);
  await until(() => f.results['w/a']);
  return f;
}

/** w/a's result is in and it went to review while w/b and w/c are covered by its batch: the hold moves to review. */
async function reviewHeld(t, opts = {}) {
  const f = await batchOfThree(t, opts);
  f.settle('w/a', 'reviewer');
  await until(() => f.kinds('suite-lane-review-hold').length === 1);
  return f;
}

const case1 = (outcome) => async (t) => {
  const f = await batchOfThree(t);
  // w/a's suite-finished row is logged before its onResult registers the landing wait and the lane hold (same tick
  // as results['w/a']); until() resumes on a later macrotask, so the hold is in place when w/b is checked, and
  // nothing but the settle below can start it.
  await until(() => f.kinds('suite-finished').some((e) => e.branch === 'w/a'));
  assert.equal(f.started('w/b'), 0);
  f.settle('w/a', outcome);
  await until(() => f.started('w/b') === 1);
};

// The saved-green (queue-free) route: w/a ran green, went to review, and its accept replays at the same head.
async function savedGreenReplay(t, opts = {}) {
  const f = await greenInReview(t, ['w/a', 'w/b'], opts);
  const gatesBefore = f.gates.length;
  f.queue('w/a', { replay: true, full: f.fulls['w/a'] + '.replay' });
  f.queue('w/b');
  await until(() => f.kinds('suite-lane-held').length === 1);
  return Object.assign(f, { gatesBefore });
}

const case2 = (outcome) => async (t) => {
  const f = await savedGreenReplay(t);
  f.hive.campSuiteJobBoundMs = 60_000;
  f.settle('w/a', outcome);
  await until(() => f.started('w/b') === 1);
};

const case3 = (reason, prep) => async (t) => {
  const f = await greenInReview(t);
  f.rewriteHeadRow = (b, patch) => {
    const file = path.join(f.home, 'hive', 'suite-green.json');
    const rows = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const [k, v] of Object.entries(rows)) if (v.branch === b && v.candidate) rows[k] = { ...v, ...patch };
    fs.writeFileSync(file, JSON.stringify(rows));
    f.hive.savedGreenSuites = undefined;
  };
  prep(f);
  const before = f.gates.length;
  f.queue('w/a', { replay: true, full: f.fulls['w/a'] + '.r' });
  await until(() => f.gates.length === before + 1);
  assert.deepEqual(f.kinds('suite-green-head-skipped').map((e) => [e.branch, e.reason]), [['w/a', reason]]);
  assert.equal(f.kinds('suite-lane-held').length, 0);
};

const case4 = (outcome, kept) => async (t) => {
  const f = floor(t, ['w/a']);
  f.queue('w/a');
  await until(() => f.results['w/a']);
  assert.equal(f.headRows('w/a').length, 1, 'a green suite saves the head row');
  if (outcome === 'merged') f.merge('w/a'); else f.settle('w/a', outcome);
  // settleSuiteLanding and merge clear queue state inline, so the rows and the dropped row are final on return.
  assert.equal(f.headRows('w/a').length, kept ? 1 : 0);
  if (!kept) assert.ok(f.kinds('suite-queue-state-dropped').some((e) => e.branch === 'w/a'));
};

const case5 = (patch, reason) => async (t) => {
  const f = await greenInReview(t);
  f.patchCard(cardOf('w/a'), patch);
  f.sweep();
  assert.equal(f.headRows('w/a').length, 0);
  assert.ok(f.kinds('suite-queue-state-dropped').some((e) => e.branch === 'w/a' && e.reason === reason), JSON.stringify(f.kinds('suite-queue-state-dropped')));
};

// ---------------------------------------------------------------- campSuiteSeqByBranch

/** w/a ran alone and its wait is open; w/d queued after it, outside any batch. */
async function aThenD(t) {
  const f = floor(t, ['w/a', 'w/d']);
  f.queue('w/a');
  await until(() => f.results['w/a']);
  f.queue('w/d');
  return f;
}

const case6 = (patch, reason) => async (t) => {
  const f = await aThenD(t);
  f.settle('w/a', 'reviewer');
  f.patchCard(cardOf('w/a'), patch);
  f.sweep();
  assert.equal(f.seq('w/a'), undefined);
  assert.ok(f.kinds('suite-queue-state-dropped').some((e) => e.reason === reason));
};

const case7 = (outcome, kept) => async (t) => {
  const f = await aThenD(t);
  f.settle('w/a', outcome);
  assert.equal(!!f.seq('w/a'), kept);
};

const case8 = (outcome, kept) => async (t) => {
  const f = await batchOfThree(t);
  f.merge('w/a');
  await until(() => f.results['w/b']);
  f.settle('w/b', outcome);
  assert.equal(!!f.expect('w/b'), kept);
};

module.exports = { HiveManager, git, sleep, until, manualTimers, cardOf, floor, greenInReview, batchOfThree, reviewHeld, case1, savedGreenReplay, case2, case3, case4, case5, aThenD, case6, case7, case8 };
