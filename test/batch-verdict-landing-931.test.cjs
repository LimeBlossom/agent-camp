'use strict';

// Card task-20261214013047-931: a done a batch gate accepted merges on that verdict instead of running a second full
// suite from the back of the queue. Real git, real HiveManager, no routing child. Each test title carries the Test text
// of one design row (design rev 9).
//
// Contract these tests pin (the implement step adds it):
// - queueCampSuite(plan, isCurrent, onResult, workerIdle, meta, onGateFailure): meta may carry {cardId, full,
//   replay}. onResult may return a promise; run() holds its lane on it (as holdSuiteLaneFor does) so the next job does
//   not read the target until it settles.
// - suiteLandingWait(full, ctx) -> Promise, ctx {gtLane, repo, target, branch, cardId, head}; suiteLandingWaits: Map.
//   settleSuiteLanding(full, outcome), outcome one of merged | declined | failed | held-for-boss | reviewer |
//   review-deferred | requeued | gate-held | gate-dropped | infra-unknown | file-gone. Bound: campSuiteJobBoundMs,
//   logs suite-lane-hold-expired {full}. A new wait for the same full settles the old one.
// - reviewer | review-deferred while batchLandingOrder.get(gtLane) is non-empty moves the hold to batchReviewHolds
//   (key `${cardId}\0${branch}`), logs suite-lane-review-hold {id, branch, head}; every release logs
//   suite-lane-review-hold-released {id, reason}; bound batchReviewHoldMs (BATCH_REVIEW_HOLD_MS) logs
//   suite-lane-review-hold-expired. A later queueCampSuite for the same card and branch releases it.
// - clearBranchQueueState(branch, cardId, reason) logs suite-queue-state-dropped {branch, card, reason}. The end of
//   routeOnce sweeps: vanished outbox files (file-gone), closed / reassigned / escalated cards, closed review cards with
//   no review-accepted replay file, moved review-hold heads.
// - campSuiteSeqByBranch: Map `${repo}\0${target}\0${branch}` -> {seq, cardId, head}; suite-queued `position` is the seq.
// - gtBatchExpect: Map `${lane}\0${repo}\0${branch}` (lane 'camp' or 'gt') -> {tip, base, priorTips, batch, accepted}. A covered done
//   that misses its verdict logs camp-batch-verdict-missed / gt-batch-verdict-missed {branch, reason}.
// - saveGreenSuite also writes suite-green.json row `${repo}\0${base}\0${head}` -> {line, candidate, branch, cardId,
//   assignee, tier}. A done whose branch tip and target tip match a row merges with no suite job (suite-lane-held
//   {id, branch, via: 'saved-green'}); a failed check logs suite-green-head-skipped {branch, reason}.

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
const { BATCH_REVIEW_HOLD_MS } = loadTs('src/main/hiveTypes.ts');

const git = (cwd, ...args) => {
  const r = spawnSync('git', ['-C', cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr || r.stdout}`);
  return r.stdout.trim();
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(cond, ms = 10_000) {
  const end = Date.now() + ms;
  while (Date.now() < end && !cond()) await sleep(10);
  assert.ok(cond(), 'until timed out');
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
  const logs = [];
  const log = hive.appendLog.bind(hive);
  hive.appendLog = (e) => { logs.push(e); return log(e); };
  const gates = [];
  const runner = (name) => async (plan) => {
    const files = git(repo, 'ls-tree', '--name-only', plan.candidate).split('\n').filter((x) => x !== 'base.txt').sort();
    gates.push(files);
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

// ---------------------------------------------------------------- suiteLandingWaits

test('next job waits for the previous merge to land', async (t) => {
  const f = await batchOfThree(t);
  await sleep(80);
  assert.equal(f.started('w/b'), 0, 'w/b must not read the target while w/a merges');
  f.merge('w/a');
  await until(() => f.results['w/b']);
  f.merge('w/b');
  await until(() => f.results['w/c']);
  assert.equal(f.gates.length, 1, JSON.stringify(f.gates));
  assert.deepEqual(f.kinds('camp-batch-verdict-used').map((e) => e.branch), ['w/b', 'w/c']);
});

const case1 = (outcome) => async (t) => {
  const f = await batchOfThree(t);
  await sleep(50);
  assert.equal(f.started('w/b'), 0);
  f.settle('w/a', outcome);
  await until(() => f.started('w/b') === 1);
};
test('declined done releases the suite lane', case1('declined'));
test('failed suite releases the suite lane', case1('failed'));
test('held-for-Boss done releases the suite lane', case1('held-for-boss'));
test('requeued done releases the suite lane', case1('requeued'));
test('failed merge child releases the suite lane', case1('infra-unknown'));

test('reviewer-routed done releases the suite lane', async (t) => {
  const f = floor(t, ['w/a', 'w/b']);
  f.queue('w/a');
  await until(() => f.results['w/a']);
  f.queue('w/b'); // queued after w/a's gate: no batch order covers it
  await sleep(50);
  assert.equal(f.started('w/b'), 0);
  f.settle('w/a', 'reviewer');
  await until(() => f.started('w/b') === 1);
  assert.equal(f.kinds('suite-lane-review-hold').length, 0, 'no batch order: no review hold');
});

test('gate-held done releases the suite lane (gate-held and gate-dropped)', async (t) => {
  for (const outcome of ['gate-held', 'gate-dropped']) {
    const f = await batchOfThree(t);
    f.settle('w/a', outcome);
    await until(() => f.started('w/b') === 1);
  }
});

test('vanished done releases the suite lane', async (t) => {
  const f = await batchOfThree(t);
  fs.rmSync(f.fulls['w/a']);
  f.sweep();
  await until(() => f.started('w/b') === 1);
  assert.ok(f.kinds('suite-queue-state-dropped').some((e) => e.branch === 'w/a' && e.reason === 'file-gone'));
});

test('card change during merge eval releases the suite lane', async (t) => {
  const f = await batchOfThree(t);
  f.patchCard(cardOf('w/a'), { assignee: 'w2' });
  f.sweep();
  await sleep(50);
  assert.equal(f.started('w/b'), 0, 'the merge child is still running: the sweep does not release its lane');
  f.settle('w/a', 'declined'); // the child answers; the routing finally settles
  await until(() => f.started('w/b') === 1);
});

test('lane hold expires after the job bound', async (t) => {
  const f = floor(t, ['w/a', 'w/b']);
  f.hive.campSuiteJobBoundMs = 150;
  f.queue('w/a'); f.queue('w/b');
  await until(() => f.results['w/a']);
  await until(() => f.started('w/b') === 1, 3000);
  assert.equal(f.kinds('suite-lane-hold-expired').length, 1);
});

test('settled lane hold logs no expiry', async (t) => {
  const f = floor(t, ['w/a']);
  f.hive.campSuiteJobBoundMs = 100;
  f.queue('w/a');
  await until(() => f.results['w/a']);
  f.merge('w/a');
  await sleep(250);
  assert.equal(f.kinds('suite-lane-hold-expired').length, 0);
});

test('stale lane hold timer leaves a later wait held', async (t) => {
  const f = floor(t, ['w/a', 'w/b']);
  f.hive.campSuiteJobBoundMs = 200;
  const full = f.queue('w/a');
  f.queue('w/b');
  await until(() => f.results['w/a']);
  await sleep(100);
  // The retry re-queue installs a later wait for the same outbox file while the first one's timer is still armed.
  f.settle('w/a', 'requeued');
  f.hive.holdSuiteLaneFor(false, f.hive.suiteLandingWait(full, { gtLane: false, repo: f.repo, target: 'master', branch: 'w/a', cardId: cardOf('w/a'), head: f.tip('w/a') }));
  await sleep(150); // past the first timer, before the second
  assert.equal(f.kinds('suite-lane-hold-expired').length, 0);
  assert.equal(f.hive.suiteLandingWaits.has(full), true, 'the later wait is still held');
});

test('second wait for the same done settles the first', async (t) => {
  const f = floor(t, []);
  const ctx = { gtLane: false, repo: f.repo, target: 'master', branch: 'w/x', cardId: 'card-x', head: 'h' };
  const first = f.hive.suiteLandingWait('/o/done.json', ctx);
  const second = f.hive.suiteLandingWait('/o/done.json', ctx);
  const race = (p) => Promise.race([p.then(() => 'settled'), sleep(50).then(() => 'pending')]);
  assert.equal(await race(first), 'settled');
  assert.equal(await race(second), 'pending');
  f.hive.settleSuiteLanding('/o/done.json', 'merged');
});

test('merge child settling after the expiry released the lane is a no-op', async (t) => {
  const f = floor(t, []);
  f.hive.campSuiteJobBoundMs = 60;
  const mk = (b) => ({ gtLane: false, repo: f.repo, target: 'master', branch: b, cardId: 'card-' + b, head: 'h' });
  const race = (p) => Promise.race([p.then(() => 'settled'), sleep(300).then(() => 'pending')]);
  const first = f.hive.suiteLandingWait('/o/first.json', mk('w/x'));
  assert.equal(await race(first), 'settled');
  assert.equal(f.kinds('suite-lane-hold-expired').length, 1);
  // A newer wait for another done opens after the expiry; the late settle of the first must not touch it.
  f.hive.campSuiteJobBoundMs = 600000;
  const newer = f.hive.suiteLandingWait('/o/newer.json', mk('w/y'));
  f.hive.settleSuiteLanding('/o/first.json', 'reviewer');
  f.hive.settleSuiteLanding('/o/first.json', 'merged');
  assert.equal(f.hive.suiteLandingWaits.has('/o/newer.json'), true, 'newer wait stays held');
  assert.equal(f.kinds('suite-lane-hold-expired').length, 1, 'no second expiry log');
  assert.equal(f.kinds('suite-lane-review-hold').length, 0, 'no review hold from a late settle');
  assert.equal(f.hive.suiteLandingWaits.has('/o/first.json'), false);
  f.hive.settleSuiteLanding('/o/newer.json', 'merged');
  assert.equal(await race(newer), 'settled');
});

test('restarted Camp starts with no lane hold', async (t) => {
  const f = await batchOfThree(t);
  const g = f.restart();
  assert.equal(g.hive.suiteLandingWaits.size, 0);
  g.queue('w/b', { wait: false });
  await until(() => g.results['w/b']);
});

test('gt lane holds until its merge lands', async (t) => {
  const f = floor(t, ['w/a', 'w/b']);
  f.queue('w/a', { gt: true }); f.queue('w/b', { gt: true });
  await until(() => f.results['w/a']);
  await sleep(80);
  assert.equal(f.started('w/b'), 0);
  f.merge('w/a');
  await until(() => f.results['w/b']);
  assert.equal(f.kinds('gt-batch-verdict-used').length, 1);
});

// The saved-green (queue-free) route: w/a ran green, went to review, and its accept replays at the same head.
async function savedGreenReplay(t, opts = {}) {
  const f = await greenInReview(t, ['w/a', 'w/b'], opts);
  const gatesBefore = f.gates.length;
  f.queue('w/a', { replay: true, full: f.fulls['w/a'] + '.replay' });
  f.queue('w/b');
  await until(() => f.kinds('suite-lane-held').length === 1);
  return Object.assign(f, { gatesBefore });
}

test('saved green merge holds the suite lane until it lands', async (t) => {
  const f = await savedGreenReplay(t);
  await sleep(80);
  assert.equal(f.gates.length, f.gatesBefore, 'no second suite for the replay');
  assert.equal(f.started('w/b'), 0, 'w/b waits for the replay to land');
  f.merge('w/a');
  await until(() => f.started('w/b') === 1);
});

test('review replay merge holds the next job', async (t) => {
  const f = await savedGreenReplay(t);
  await sleep(80);
  assert.equal(f.started('w/b'), 0);
  f.merge('w/a');
  await until(() => f.results['w/b']);
  assert.ok(f.gates.at(-1).includes('w-a.txt'), 'w/b ran on the target with w/a landed');
});

test('saved green route logs its lane hold', async (t) => {
  const f = await savedGreenReplay(t);
  assert.deepEqual(f.kinds('suite-lane-held').map((e) => [e.branch, e.via]), [['w/a', 'saved-green']]);
});

const case2 = (outcome) => async (t) => {
  const f = await savedGreenReplay(t);
  f.hive.campSuiteJobBoundMs = 60_000;
  f.settle('w/a', outcome);
  await until(() => f.started('w/b') === 1, 2000);
};
test('saved green decline releases the suite lane', case2('declined'));
test('saved green infra-unknown releases the suite lane', case2('infra-unknown'));
test('saved green held-for-Boss releases the suite lane', case2('held-for-boss'));
test('saved green gate-held releases the suite lane', case2('gate-held'));
test('saved green gate-dropped releases the suite lane', case2('gate-dropped'));

test('saved green vanished done releases the suite lane', async (t) => {
  const f = await savedGreenReplay(t);
  fs.rmSync(f.fulls['w/a']);
  f.sweep();
  await until(() => f.started('w/b') === 1, 2000);
});

test('restarted Camp holds no saved green lane', async (t) => {
  const f = await savedGreenReplay(t);
  const g = f.restart();
  assert.equal(g.hive.suiteLandingWaits.size, 0);
  g.queue('w/b', { wait: false });
  await until(() => g.results['w/b']);
});

test('saved green card change releases the suite lane', async (t) => {
  const f = await savedGreenReplay(t);
  f.patchCard(cardOf('w/a'), { escalation: { reason: 'r', by: 'boss', at: new Date().toISOString(), tier: 'top' } });
  f.sweep();
  f.settle('w/a', 'declined');
  await until(() => f.started('w/b') === 1, 2000);
});

test('saved green reviewer-routed releases the suite lane', async (t) => {
  const f = await savedGreenReplay(t);
  f.settle('w/a', 'reviewer'); // no batch order is open on this lane
  await until(() => f.started('w/b') === 1, 2000);
  assert.equal(f.kinds('suite-lane-review-hold').length, 0);
});

test('saved green reviewer-routed moves to a review hold', async (t) => {
  const f = await savedGreenReplay(t);
  f.hive.batchLandingOrder.set(false, ['w/b']);
  f.settle('w/a', 'reviewer');
  await until(() => f.kinds('suite-lane-review-hold').length === 1);
  await sleep(50);
  assert.equal(f.started('w/b'), 0, 'the lane is now held by the review hold');
  f.queue('w/a', { replay: true }); // the accept replays: same card and branch settles the review hold
  await until(() => f.kinds('suite-lane-review-hold-released').length === 1);
});

// ---------------------------------------------------------------- batchReviewHolds

test('head review round keeps the batch verdicts', async (t) => {
  const f = await reviewHeld(t);
  await sleep(50);
  assert.equal(f.started('w/b'), 0, 'covered dones wait for the head review');
  f.queue('w/a', { replay: true, full: f.fulls['w/a'] + '.replay' });
  await until(() => f.results['w/a'] && f.kinds('suite-lane-held').length === 1);
  f.merge('w/a');
  await until(() => f.results['w/b']);
  f.merge('w/b');
  await until(() => f.results['w/c']);
  assert.equal(f.gates.length, 1, 'one suite for all three: ' + JSON.stringify(f.gates));
  assert.deepEqual(f.kinds('camp-batch-verdict-used').map((e) => e.branch), ['w/b', 'w/c']);
});

test('accept at a new tip releases the review hold', async (t) => {
  const f = await reviewHeld(t);
  f.commitOn('w/a', 'fix.txt');
  f.queue('w/a', { replay: true });
  await until(() => f.kinds('suite-lane-review-hold-released').length === 1 && f.queuedAt('w/a').length === 2);
  assert.deepEqual(f.queuedAt('w/a'), [1, 1], 'the replay keeps its earlier place');
});

test('reworked head releases the review hold', async (t) => {
  const f = await reviewHeld(t, { cards: [{ id: 'rv-a', title: 'review a', status: 'doing', reviewOf: { card: cardOf('w/a') } }] });
  f.commitOn('w/a', 'rework.txt');
  f.patchCard('rv-a', { status: 'done' });
  f.sweep();
  await until(() => f.kinds('suite-lane-review-hold-released').length === 1);
  await until(() => f.results['w/b']);
  assert.deepEqual(f.missed(), ['w/b:head-not-merged']);
});

test('closed review releases the review hold', async (t) => {
  const f = await reviewHeld(t, { cards: [{ id: 'rv-a', title: 'review a', status: 'doing', reviewOf: { card: cardOf('w/a') } }] });
  f.sweep();
  await sleep(50);
  assert.equal(f.kinds('suite-lane-review-hold-released').length, 0, 'open review: the hold stays');
  f.patchCard('rv-a', { status: 'done' });
  f.sweep();
  await until(() => f.kinds('suite-lane-review-hold-released').length === 1);
  await until(() => f.started('w/b') === 1);
});

test('moved head releases the review hold', async (t) => {
  const f = await reviewHeld(t, { cards: [{ id: 'rv-a', title: 'review a', status: 'doing', reviewOf: { card: cardOf('w/a') } }] });
  f.commitOn('w/a', 'moved.txt');
  f.sweep();
  await until(() => f.kinds('suite-lane-review-hold-released').length === 1);
});

test('review hold expires after its bound', async (t) => {
  assert.equal(BATCH_REVIEW_HOLD_MS, 20 * 60_000);
  const f = await batchOfThree(t, { cards: [{ id: 'rv-a', title: 'review a', status: 'doing', reviewOf: { card: cardOf('w/a') } }] });
  f.hive.batchReviewHoldMs = 120;
  f.settle('w/a', 'reviewer');
  await until(() => f.kinds('suite-lane-review-hold-expired').length === 1, 3000);
  await until(() => f.started('w/b') === 1);
});

test('review hold ignores other dones', async (t) => {
  const f = await reviewHeld(t, { cards: [{ id: 'rv-a', title: 'review a', status: 'doing', reviewOf: { card: cardOf('w/a') } }] });
  f.queue('w/b', { card: 'card-other', wait: false }); // another card
  f.queue('w/c', { card: cardOf('w/a'), wait: false }); // same card, another branch
  await sleep(80);
  assert.equal(f.kinds('suite-lane-review-hold-released').length, 0);
});

test('review hold settles on same card new head', async (t) => {
  const f = await reviewHeld(t);
  f.commitOn('w/a', 'new-head.txt');
  f.queue('w/a'); // not a replay: a fresh done for the same card and branch
  await until(() => f.kinds('suite-lane-review-hold-released').length === 1);
});

test('settled review hold logs no expiry', async (t) => {
  const f = await batchOfThree(t, { cards: [{ id: 'rv-a', title: 'review a', status: 'doing', reviewOf: { card: cardOf('w/a') } }] });
  f.hive.batchReviewHoldMs = 150;
  f.settle('w/a', 'reviewer');
  await until(() => f.kinds('suite-lane-review-hold').length === 1);
  f.patchCard('rv-a', { status: 'done' });
  f.sweep();
  await until(() => f.kinds('suite-lane-review-hold-released').length === 1);
  await sleep(300);
  assert.equal(f.kinds('suite-lane-review-hold-expired').length, 0);
});

test('stale review hold timer leaves a later hold alone', async (t) => {
  const f = await batchOfThree(t, { cards: [{ id: 'rv-a', title: 'review a', status: 'doing', reviewOf: { card: cardOf('w/a') } }] });
  f.hive.batchReviewHoldMs = 250;
  f.settle('w/a', 'reviewer');
  await until(() => f.kinds('suite-lane-review-hold').length === 1);
  await sleep(100);
  f.queue('w/a', { replay: true, wait: false, full: f.fulls['w/a'] + '.2' }); // settles hold 1
  f.fulls['w/a'] += '.2';
  f.hive.batchLandingOrder.set(false, ['w/b', 'w/c']);
  f.hive.suiteLandingWait(f.fulls['w/a'], { gtLane: false, repo: f.repo, target: 'master', branch: 'w/a', cardId: cardOf('w/a'), head: f.tip('w/a') });
  f.settle('w/a', 'reviewer'); // hold 2 for the same card and branch
  await until(() => f.kinds('suite-lane-review-hold').length === 2);
  await sleep(200); // hold 1's timer would have fired here
  assert.equal(f.kinds('suite-lane-review-hold-expired').length, 0);
  assert.equal(f.kinds('suite-lane-review-hold-released').length, 1, 'hold 2 is still held');
});

test('second review hold supersedes the first', async (t) => {
  const f = await reviewHeld(t);
  const ctx = { gtLane: false, repo: f.repo, target: 'master', branch: 'w/a', cardId: cardOf('w/a'), head: f.tip('w/a') };
  f.hive.batchLandingOrder.set(false, ['w/b', 'w/c']);
  f.hive.suiteLandingWait('/o/second.json', ctx);
  f.hive.settleSuiteLanding('/o/second.json', 'review-deferred');
  await until(() => f.kinds('suite-lane-review-hold-released').some((e) => e.reason === 'superseded'));
  assert.equal(f.hive.batchReviewHolds.size, 1);
});

test('review hold logs hold and release', async (t) => {
  const f = await reviewHeld(t, { cards: [{ id: 'rv-a', title: 'review a', status: 'doing', reviewOf: { card: cardOf('w/a') } }] });
  const [hold] = f.kinds('suite-lane-review-hold');
  assert.deepEqual([hold.id, hold.branch, hold.head], [cardOf('w/a'), 'w/a', f.tip('w/a')]);
  f.patchCard('rv-a', { status: 'done' });
  f.sweep();
  await until(() => f.kinds('suite-lane-review-hold-released').length === 1);
  const [rel] = f.kinds('suite-lane-review-hold-released');
  assert.equal(rel.id, cardOf('w/a'));
  assert.equal(typeof rel.reason, 'string');
});

test('restart replay runs without a review hold', async (t) => {
  const f = await reviewHeld(t);
  const g = f.restart();
  assert.equal(g.hive.batchReviewHolds.size, 0);
  g.queue('w/a', { replay: true, wait: false });
  g.queue('w/b', { wait: false });
  await until(() => g.started('w/b') === 1 || g.results['w/b']);
});

// ---------------------------------------------------------------- saved green by head

test('replayed done merges on saved green', async (t) => {
  const f = await savedGreenReplay(t);
  await until(() => f.results['w/a']);
  assert.equal(f.gates.length, f.gatesBefore);
  assert.equal(f.results['w/a'].result?.ok, true);
  assert.equal(f.headRows('w/a').length, 1);
});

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
test('moved target queues a normal suite job', case3('target-moved', (f) => { f.commitOn('master', 'other.txt'); }));
test('moved head queues a normal suite job', case3('head-moved', (f) => { f.commitOn('w/a', 'more.txt'); }));
test('missing candidate queues a normal suite job', case3('candidate-missing', (f) => { f.rewriteHeadRow('w/a', { candidate: 'f'.repeat(40) }); }));
test('changed candidate tree queues a normal suite job', case3('tree-mismatch', (f) => { f.rewriteHeadRow('w/a', { candidate: f.tip('master') }); }));

const case4 = (outcome, kept) => async (t) => {
  const f = floor(t, ['w/a']);
  f.queue('w/a');
  await until(() => f.results['w/a']);
  assert.equal(f.headRows('w/a').length, 1, 'a green suite saves the head row');
  if (outcome === 'merged') f.merge('w/a'); else f.settle('w/a', outcome);
  await sleep(20);
  assert.equal(f.headRows('w/a').length, kept ? 1 : 0);
  if (!kept) assert.ok(f.kinds('suite-queue-state-dropped').some((e) => e.branch === 'w/a'));
};
test('settled branch drops its head rows', case4('merged', false));
test('held done drops its head rows', case4('held-for-boss', false));
test('gate-dropped done drops its head rows', case4('gate-dropped', false));
test('infra-unknown retry keeps its head rows', case4('infra-unknown', true));
test('gate-held done keeps its head rows', case4('gate-held', true));
test('reviewer-routed done keeps its head rows', case4('reviewer', true));
test('review-deferred done keeps its head rows', case4('review-deferred', true));

test('settled branch drops its head rows on decline too', async (t) => {
  const f = floor(t, ['w/a']);
  f.queue('w/a');
  await until(() => f.results['w/a']);
  f.settle('w/a', 'declined');
  assert.equal(f.headRows('w/a').length, 0);
});

test('head rows persist and evict with the green file', async (t) => {
  const f = floor(t, ['w/a']);
  const file = path.join(f.home, 'hive', 'suite-green.json');
  const filler = Object.fromEntries(Array.from({ length: 499 }, (_, i) => [`old-${i}`, { line: 'x', at: '2026-01-01T00:00:00.000Z' }]));
  fs.writeFileSync(file, JSON.stringify(filler));
  f.queue('w/a');
  await until(() => f.results['w/a']);
  f.settle('w/a', 'reviewer');
  const rows = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(Object.keys(rows).length, 500);
  assert.equal('old-0' in rows, false, 'the oldest row fell off');
  const g = f.restart();
  g.queue('w/a', { replay: true, wait: false });
  await until(() => g.kinds('suite-lane-held').length === 1 || g.kinds('suite-green-head-skipped').length > 0);
  assert.equal(g.kinds('suite-lane-held').length, 1, 'the row survived the restart');
});

const case5 = (patch, reason) => async (t) => {
  const f = await greenInReview(t);
  f.patchCard(cardOf('w/a'), patch);
  f.sweep();
  assert.equal(f.headRows('w/a').length, 0);
  assert.ok(f.kinds('suite-queue-state-dropped').some((e) => e.branch === 'w/a' && e.reason === reason), JSON.stringify(f.kinds('suite-queue-state-dropped')));
};
test('closed card drops its head rows', case5({ status: 'done' }, 'closed'));
test('reassigned card drops its head rows', case5({ assignee: 'w2' }, 'reassigned'));
test('escalated card drops its head rows', case5({ escalation: { reason: 'r', by: 'boss', at: '2026-12-14T00:00:00.000Z', tier: 'top' } }, 'escalated'));

test('rejected review drops its head rows', async (t) => {
  const f = await greenInReview(t, ['w/a', 'w/b'], { cards: [{ id: 'rv-a', title: 'review a', status: 'doing', reviewOf: { card: cardOf('w/a') } }] });
  f.sweep();
  assert.equal(f.headRows('w/a').length, 1, 'open review keeps the rows');
  f.patchCard('rv-a', { status: 'done' });
  f.sweep();
  assert.equal(f.headRows('w/a').length, 0);
});

test('restart sweep drops stale head rows', async (t) => {
  const f = await greenInReview(t);
  f.patchCard(cardOf('w/a'), { assignee: 'w9' }); // while Camp was down
  const g = f.restart();
  g.sweep();
  assert.equal(g.headRows('w/a').length, 0);
});

test('merged head replay reuses no head row', async (t) => {
  const f = await greenInReview(t);
  f.queue('w/a', { replay: true, full: f.fulls['w/a'] + '.r' });
  await until(() => f.kinds('suite-lane-held').length === 1);
  f.merge('w/a');
  f.queue('w/a', { replay: true, full: f.fulls['w/a'] + '.again' });
  await sleep(100);
  assert.equal(f.kinds('suite-lane-held').length, 1, 'no second saved-green merge');
});

test('review-deferred done on a moved target queues a normal job', async (t) => {
  const f = floor(t, ['w/a', 'w/b']);
  f.queue('w/a');
  await until(() => f.results['w/a']);
  f.settle('w/a', 'review-deferred');
  f.commitOn('master', 'moved.txt');
  const before = f.gates.length;
  f.queue('w/a', { replay: true, full: f.fulls['w/a'] + '.r' });
  await until(() => f.gates.length === before + 1);
  assert.deepEqual(f.kinds('suite-green-head-skipped').map((e) => e.reason), ['target-moved']);
});

// ---------------------------------------------------------------- campSuiteSeqByBranch

/** w/a ran alone and its wait is open; w/d queued after it, outside any batch. */
async function aThenD(t) {
  const f = floor(t, ['w/a', 'w/d']);
  f.queue('w/a');
  await until(() => f.results['w/a']);
  f.queue('w/d');
  return f;
}
const startOrder = (f) => f.kinds('suite-started').map((e) => e.branch);

test('requeued done keeps its earlier place', async (t) => {
  const f = await aThenD(t);
  f.settle('w/a', 'requeued');
  f.queue('w/a', { wait: false });
  await until(() => startOrder(f).length === 3);
  assert.deepEqual(f.queuedAt('w/a'), [1, 1]);
  assert.deepEqual(startOrder(f), ['w/a', 'w/a', 'w/d']);
});

test('review replay keeps its earlier place', async (t) => {
  const f = await aThenD(t);
  f.settle('w/a', 'reviewer');
  f.commitOn('w/a', 'review-fix.txt');
  f.queue('w/a', { replay: true });
  // The saved-green check runs after the routing pass (card 3045): the replay queues once it answers.
  await until(() => f.queuedAt('w/a').length === 2);
  assert.deepEqual(f.queuedAt('w/a'), [1, 1]);
});

test('new work on a branch queues at the back', async (t) => {
  const f = await aThenD(t);
  f.settle('w/a', 'requeued');
  f.commitOn('w/a', 'new-work.txt');
  f.queue('w/a');
  assert.ok(f.queuedAt('w/a')[1] > f.queuedAt('w/d')[0], JSON.stringify(f.kinds('suite-queued')));
});

test('reused branch name queues at the back', async (t) => {
  const f = await aThenD(t);
  f.settle('w/a', 'requeued');
  f.queue('w/a', { card: 'card-new-owner' });
  assert.ok(f.queuedAt('w/a')[1] > f.queuedAt('w/d')[0]);
});

test('settled branch forgets its queue place', async (t) => {
  const f = await aThenD(t);
  assert.ok(f.seq('w/a'));
  f.merge('w/a');
  assert.equal(f.seq('w/a'), undefined);
});

test('queue place map evicts the oldest past 500', async (t) => {
  const f = floor(t, ['w/a']);
  for (let i = 0; i < 500; i++) f.hive.campSuiteSeqByBranch.set(`old-${i}`, { seq: i, cardId: 'c', head: 'h' });
  f.queue('w/a', { wait: false });
  assert.equal(f.hive.campSuiteSeqByBranch.size, 500);
  assert.equal(f.hive.campSuiteSeqByBranch.has('old-0'), false);
  assert.ok(f.seq('w/a'));
});

test('restarted Camp requeues at the back', async (t) => {
  const f = await aThenD(t);
  const g = f.restart();
  assert.equal(g.hive.campSuiteSeqByBranch.size, 0);
});

const case6 = (patch, reason) => async (t) => {
  const f = await aThenD(t);
  f.settle('w/a', 'reviewer');
  f.patchCard(cardOf('w/a'), patch);
  f.sweep();
  assert.equal(f.seq('w/a'), undefined);
  assert.ok(f.kinds('suite-queue-state-dropped').some((e) => e.reason === reason));
};
test('closed card forgets its queue place', case6({ status: 'done' }, 'closed'));
test('reassigned card forgets its queue place', case6({ assignee: 'w2' }, 'reassigned'));
test('escalated card forgets its queue place', case6({ escalation: { reason: 'r', by: 'boss', at: '2026-12-14T00:00:00.000Z', tier: 'top' } }, 'escalated'));

test('rejected review forgets its queue place', async (t) => {
  const f = floor(t, ['w/a'], { cards: [{ id: 'rv-a', title: 'review a', status: 'doing', reviewOf: { card: cardOf('w/a') } }] });
  f.queue('w/a');
  await until(() => f.results['w/a']);
  f.settle('w/a', 'reviewer');
  f.sweep();
  assert.ok(f.seq('w/a'), 'kept while in review');
  f.patchCard('rv-a', { status: 'done' });
  f.sweep();
  assert.equal(f.seq('w/a'), undefined);
});

const case7 = (outcome, kept) => async (t) => {
  const f = await aThenD(t);
  f.settle('w/a', outcome);
  assert.equal(!!f.seq('w/a'), kept);
};
test('infra-unknown retry keeps its queue place', case7('infra-unknown', true));
test('gate-held done keeps its queue place', case7('gate-held', true));
test('gate-dropped done forgets its queue place', case7('gate-dropped', false));

test('dropped queue state logs its reason', async (t) => {
  const f = await aThenD(t);
  f.merge('w/a');
  const dropped = f.kinds('suite-queue-state-dropped').find((e) => e.branch === 'w/a');
  assert.deepEqual([dropped.card, dropped.reason], [cardOf('w/a'), 'merged']);
});

test('infra-unknown retry drops its queue place on settle', async (t) => {
  const f = await aThenD(t);
  f.settle('w/a', 'infra-unknown');
  f.queue('w/a', { full: f.fulls['w/a'] }); // the same done retries
  assert.deepEqual(f.queuedAt('w/a'), [1, 1]);
  await until(() => f.kinds('suite-started').filter((e) => e.branch === 'w/a').length === 2 || f.kinds('suite-lane-held').length === 1);
  f.settle('w/a', 'declined');
  assert.equal(f.seq('w/a'), undefined);
});

// ---------------------------------------------------------------- gtBatchExpect

test('verdict miss logs head-moved', async (t) => {
  const f = await batchOfThree(t);
  f.commitOn('w/b', 'late.txt');
  f.merge('w/a');
  await until(() => f.results['w/b']);
  assert.deepEqual(f.missed(), ['w/b:head-moved']);
});

test('verdict miss logs head-not-merged', async (t) => {
  const f = await batchOfThree(t);
  f.settle('w/a', 'declined');
  await until(() => f.results['w/b']);
  assert.deepEqual(f.missed().slice(0, 1), ['w/b:head-not-merged']);
});

test('verdict miss logs base-moved', async (t) => {
  const f = await batchOfThree(t);
  f.merge('w/a');
  f.commitOn('master', 'someone-else.txt');
  await until(() => f.results['w/b']);
  assert.deepEqual(f.missed().slice(0, 1), ['w/b:base-moved']);
});

test('verdict miss logs tree-mismatch', async (t) => {
  const f = await batchOfThree(t);
  f.hive.gtBatchVerdicts.clear(); // every check passes, but no verdict is cached for the tree
  f.merge('w/a');
  await until(() => f.results['w/b']);
  assert.deepEqual(f.missed().slice(0, 1), ['w/b:tree-mismatch']);
});

test('verdict miss reason order', async (t) => {
  const f = await batchOfThree(t);
  f.commitOn('w/b', 'late.txt'); // head moved
  f.commitOn('master', 'someone-else.txt'); // and the base moved, and w/a is not merged
  f.settle('w/a', 'declined');
  await until(() => f.results['w/b']);
  assert.deepEqual(f.missed().slice(0, 1), ['w/b:head-moved']);
});

test('verdict miss logs with no cached verdicts', async (t) => {
  const f = await batchOfThree(t);
  f.hive.gtBatchVerdicts.clear();
  f.settle('w/a', 'declined');
  await until(() => f.results['w/b']);
  assert.deepEqual(f.missed().slice(0, 1), ['w/b:head-not-merged']);
});

test('stale batch expectation logs nothing', async (t) => {
  const f = await batchOfThree(t);
  f.merge('w/a');
  await until(() => f.results['w/b']);
  f.merge('w/b');
  assert.equal(f.expect('w/b'), undefined, 'cleared on settle');
  f.commitOn('w/b', 'follow-up.txt');
  f.queue('w/b', { wait: false });
  await until(() => f.results['w/c']);
  f.merge('w/c');
  await until(() => f.kinds('suite-started').filter((e) => e.branch === 'w/b').length === 2);
  await until(() => f.kinds('suite-finished').filter((e) => e.branch === 'w/b').length === 2);
  assert.deepEqual(f.missed(), []);
});

test('infra-unknown retry logs its verdict miss again', async (t) => {
  const f = await batchOfThree(t);
  f.settle('w/a', 'declined');
  await until(() => f.results['w/b']);
  f.settle('w/b', 'infra-unknown');
  f.queue('w/b', { full: f.fulls['w/b'] });
  await until(() => f.missed().filter((m) => m.startsWith('w/b:')).length === 2);
});

test('camp lane reads only its own expectation', async (t) => {
  const f = await batchOfThree(t);
  f.hive.gtBatchExpect.set(`gt\0${f.repo}\0w/b`, { tip: 'f'.repeat(40), base: 'f'.repeat(40), priorTips: [] });
  f.merge('w/a');
  await until(() => f.results['w/b']);
  assert.deepEqual(f.missed(), [], 'the camp entry matches; the gt entry is not read');
  assert.equal(f.kinds('camp-batch-verdict-used').some((e) => e.branch === 'w/b'), true);
  assert.deepEqual(f.missed('gt-batch-verdict-missed'), []);
});

test('gt lane reads only its own expectation', async (t) => {
  const f = floor(t, ['w/a', 'w/b']);
  f.queue('w/a', { gt: true }); f.queue('w/b', { gt: true });
  await until(() => f.results['w/a']);
  f.hive.gtBatchExpect.set(`camp\0${f.repo}\0w/b`, { tip: 'f'.repeat(40), base: 'f'.repeat(40), priorTips: [] });
  f.settle('w/a', 'declined');
  await until(() => f.results['w/b']);
  assert.deepEqual(f.missed('gt-batch-verdict-missed'), ['w/b:head-not-merged']);
  assert.deepEqual(f.missed(), []);
});

test('camp settle leaves the gt expectation', async (t) => {
  const f = await batchOfThree(t);
  const gtEntry = { tip: 'f'.repeat(40), base: 'f'.repeat(40), priorTips: [] };
  f.hive.gtBatchExpect.set(`gt\0${f.repo}\0w/b`, gtEntry);
  f.merge('w/a');
  await until(() => f.results['w/b']);
  f.merge('w/b');
  assert.equal(f.expect('w/b'), undefined);
  assert.deepEqual(f.expect('w/b', 'gt'), gtEntry);
});

test('gt lane logs gt-batch-verdict-missed', async (t) => {
  const f = floor(t, ['w/a', 'w/b']);
  f.queue('w/a', { gt: true }); f.queue('w/b', { gt: true });
  await until(() => f.results['w/a']);
  f.settle('w/a', 'declined');
  await until(() => f.results['w/b']);
  assert.equal(f.kinds('gt-batch-verdict-missed').length, 1);
  assert.equal(f.kinds('camp-batch-verdict-missed').length, 0);
});

test('restarted Camp logs no verdict miss', async (t) => {
  const f = await batchOfThree(t);
  const g = f.restart();
  assert.equal(g.hive.gtBatchExpect.size, 0);
  g.queue('w/b', { wait: false });
  await until(() => g.results['w/b']);
  assert.deepEqual(g.missed(), []);
  assert.equal(g.gates.length, 1, 'a normal suite ran');
});

test('later batch replaces the expectation', async (t) => {
  const f = await batchOfThree(t);
  const first = f.expect('w/c');
  assert.ok(first);
  f.settle('w/a', 'declined');
  await until(() => f.results['w/b']);
  const second = f.expect('w/c');
  assert.notDeepEqual(second, first, 'w/b ran its own batch over w/b and w/c');
  f.settle('w/b', 'declined');
  await until(() => f.results['w/c']);
  assert.deepEqual(f.missed().filter((m) => m.startsWith('w/c:')), ['w/c:head-not-merged']);
});

for (const outcome of ['merged', 'declined', 'failed', 'held-for-boss', 'file-gone']) {
  test(`settled done clears its expectation (${outcome})`, async (t) => {
    const f = await batchOfThree(t);
    f.merge('w/a');
    await until(() => f.results['w/b']);
    assert.ok(f.expect('w/b'));
    if (outcome === 'merged') f.merge('w/b');
    else if (outcome === 'file-gone') { fs.rmSync(f.fulls['w/b']); f.sweep(); } else f.settle('w/b', outcome);
    assert.equal(f.expect('w/b'), undefined);
  });
}

for (const [label, change] of [
  ['closed', (f) => f.patchCard(cardOf('w/c'), { status: 'done' })],
  ['reassigned', (f) => f.patchCard(cardOf('w/c'), { assignee: 'w2' })],
  ['escalated', (f) => f.patchCard(cardOf('w/c'), { escalation: { reason: 'r', by: 'boss', at: '2026-12-14T00:00:00.000Z', tier: 'top' } })]
]) {
  test(`changed card clears its expectation (${label})`, async (t) => {
    const f = await batchOfThree(t);
    assert.ok(f.expect('w/c'));
    change(f);
    f.sweep();
    assert.equal(f.expect('w/c'), undefined);
  });
}

const case8 = (outcome, kept) => async (t) => {
  const f = await batchOfThree(t);
  f.merge('w/a');
  await until(() => f.results['w/b']);
  f.settle('w/b', outcome);
  assert.equal(!!f.expect('w/b'), kept);
};
test('infra-unknown retry keeps its expectation', case8('infra-unknown', true));
test('gate-held done keeps its expectation', case8('gate-held', true));
test('gate-dropped done clears its expectation', case8('gate-dropped', false));
test('review-deferred done keeps its expectation', case8('review-deferred', true));

test('re-queued done logs base-moved from its kept expectation', async (t) => {
  const f = await batchOfThree(t);
  f.merge('w/a');
  await until(() => f.results['w/b']);
  f.commitOn('master', 'raced-in.txt'); // the target moved at merge time
  f.settle('w/b', 'requeued');
  assert.ok(f.expect('w/b'), 'kept across the re-queue');
  f.queue('w/b', { full: f.fulls['w/b'] });
  await until(() => f.missed().length === 1);
  assert.deepEqual(f.missed(), ['w/b:base-moved']);
});

test('re-queued done uses the newer batch expectation', async (t) => {
  const f = await batchOfThree(t);
  f.merge('w/a');
  await until(() => f.results['w/b']);
  f.commitOn('master', 'raced-in.txt');
  f.settle('w/b', 'requeued');
  const newer = { tip: f.tip('w/b'), base: f.tip('master'), priorTips: [] };
  f.hive.gtBatchExpect.set(`camp\0${f.repo}\0w/b`, newer); // a newer batch overwrote it
  f.hive.gtBatchVerdicts.clear();
  f.queue('w/b', { full: f.fulls['w/b'] });
  await until(() => f.missed().length === 1);
  assert.deepEqual(f.missed(), ['w/b:tree-mismatch'], 'reason computed against the newer entry, not base-moved');
});

test('replayed done reads its kept expectation', async (t) => {
  const f = await batchOfThree(t);
  f.merge('w/a');
  await until(() => f.results['w/b']);
  f.settle('w/b', 'reviewer');
  assert.ok(f.expect('w/b'));
  f.commitOn('w/b', 'review-fix.txt');
  f.queue('w/b', { replay: true, full: f.fulls['w/b'] + '.r' });
  await until(() => f.missed().length === 1);
  assert.deepEqual(f.missed(), ['w/b:head-moved']);
});

test('closed review clears its expectation', async (t) => {
  const f = await batchOfThree(t, { cards: [{ id: 'rv-b', title: 'review b', status: 'doing', reviewOf: { card: cardOf('w/b') } }] });
  f.merge('w/a');
  await until(() => f.results['w/b']);
  f.settle('w/b', 'reviewer');
  f.sweep();
  assert.ok(f.expect('w/b'), 'open review keeps it');
  f.patchCard('rv-b', { status: 'done' });
  f.sweep();
  assert.equal(f.expect('w/b'), undefined);
});

// ---------------------------------------------------------------- gtBatchVerdicts

test('gt batch lane still uses its verdicts', async (t) => {
  const f = floor(t, ['w/a', 'w/b', 'w/c']);
  for (const b of ['w/a', 'w/b', 'w/c']) f.queue(b, { gt: true });
  await until(() => f.results['w/a']);
  f.merge('w/a');
  await until(() => f.results['w/b']);
  f.merge('w/b');
  await until(() => f.results['w/c']);
  assert.equal(f.gates.length, 1);
  assert.deepEqual(f.kinds('gt-batch-verdict-used').map((e) => e.branch), ['w/b', 'w/c']);
  assert.deepEqual(f.missed('gt-batch-verdict-missed'), []);
});

// ---------------------------------------------------------------- re-gate after a broken chain (11:58 pm 2026-12-13 live sequence)

test('verdict miss re-gates only the batch siblings still queued', async (t) => {
  const f = floor(t, ['w/a', 'w/b', 'w/c', 'w/d', 'w/y', 'w/z'], { red: ['w-z.txt'] });
  for (const b of ['w/a', 'w/b', 'w/c', 'w/d']) f.queue(b);
  await until(() => f.results['w/a']);
  assert.equal(f.gates.length, 1, JSON.stringify(f.gates));
  // Dones that arrive after the batch ran, one of them red.
  f.queue('w/y');
  f.queue('w/z');
  f.merge('w/a');
  await until(() => f.results['w/b']);
  f.settle('w/b', 'declined'); // stopped at its merge review after the batch accepted it
  await until(() => f.results['w/c']);
  assert.deepEqual(f.missed(), ['w/c:head-not-merged']);
  assert.equal(f.gates.length, 2, JSON.stringify(f.gates));
  assert.deepEqual(f.gates[1], ['w-a.txt', 'w-c.txt', 'w-d.txt']);
  assert.equal(f.results['w/c'].result.ok, true);
  f.merge('w/c');
  await until(() => f.results['w/d']);
  assert.equal(f.gates.length, 2, 'w/d lands on the re-gate verdict: ' + JSON.stringify(f.gates));
  assert.ok(f.kinds('camp-batch-verdict-used').some((e) => e.branch === 'w/d' && e.ok));
});

test('verdict miss with no siblings left runs the done alone', async (t) => {
  const f = floor(t, ['w/a', 'w/b', 'w/c', 'w/y'], {});
  for (const b of ['w/a', 'w/b', 'w/c']) f.queue(b);
  await until(() => f.results['w/a']);
  f.queue('w/y');
  f.settle('w/a', 'declined');
  await until(() => f.results['w/b']);
  f.settle('w/b', 'declined');
  await until(() => f.results['w/c']);
  assert.deepEqual(f.gates.slice(1), [['w-b.txt', 'w-c.txt'], ['w-c.txt']]);
});

test('a done no batch covered still batches the whole queue', async (t) => {
  const f = floor(t, ['w/a', 'w/b', 'w/c'], {});
  for (const b of ['w/a', 'w/b', 'w/c']) f.queue(b);
  await until(() => f.results['w/a']);
  assert.deepEqual(f.gates, [['w-a.txt', 'w-b.txt', 'w-c.txt']]);
});
