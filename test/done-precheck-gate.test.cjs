'use strict';

require('../test-support/fixture-identity.cjs');

// refuseDoneOnPrecheck on the real done path, with the background precheck stubbed so each run settles when the test
// says: a red verdict refuses the done back to its sender; a run that settles after the card was closed, reassigned,
// or its done replaced by a newer head acts on nothing stale; precheckWaits never keeps an entry for a gone file.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { until } = require('../test-support/wait.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { DonePrechecks } = loadTs('src/main/donePrecheck.ts');

const TARGET = 'lime/local';
const BRANCH = 'w1/feature';
const TOKEN_REVIEW = 'Tokens: no change to turns, wakes, mails, nudges or prompt text per merge, net: same because only feature code changed.';
const GREEN_TEST = 'node --test test/ok.test.cjs: 1 passed, 0 failed';
const GREEN = { ok: true, line: 'node --test test/*.test.cjs: 1 tests, 0 failed' };
const RED = { refusal: 'branch w1/feature rebased onto lime/local fails its own changed tests (test/ok.test.cjs). Verbatim output:\nnot ok 1', evidence: null };
const PASS = { refusal: null, evidence: 'rebased clean; changed tests green' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const git = (...args) => {
  const r = spawnSync('git', args, { encoding: 'utf8' });
  if (r.status !== 0) throw new Error('git ' + args.join(' ') + ' failed: ' + (r.stderr || r.stdout));
  return r.stdout.trim();
};
const commit = (dir, rel, text) => {
  const full = path.join(dir, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, text);
  git('-C', dir, 'add', rel);
  git('-C', dir, 'commit', '-qm', rel);
};

/** A Camp repo whose worker branch rebases cleanly; the precheck runner is a stub whose runs settle on release(head, verdict). */
async function floor(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-done-precheck-gate-'));
  t.after(() => rmTree(tmp));
  const repo = path.join(tmp, 'main-repo');
  const remote = path.join(tmp, 'remote.git');
  const scratch = path.join(tmp, 'scratch');
  const wt = path.join(scratch, 'w1', 'MD-worker');
  git('init', '-q', '-b', TARGET, repo);
  commit(repo, 'base.txt', 'base\n');
  commit(repo, 'test/ok.test.cjs', "require('node:test')('ok', () => {});\n");
  git('init', '-q', '--bare', remote);
  git('-C', repo, 'remote', 'add', 'origin', remote);
  git('-C', repo, 'push', '-q', '-u', 'origin', TARGET);
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  git('-C', repo, 'worktree', 'add', '-q', '-b', BRANCH, wt, TARGET);
  commit(wt, 'src/feature.txt', 'feature work\n');
  commit(repo, 'other.txt', 'target moved\n');
  git('-C', repo, 'push', '-q', 'origin', TARGET);
  const home = path.join(tmp, 'home');
  fs.mkdirSync(home);
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  await hive.ensureAgent({ id: 'w2', name: 'Other', provider: 'claude', cwd: home });
  hive.setFfMergeDeps({ repos: { Camp: repo, GT: path.join(home, 'no-gt'), HoHo: path.join(home, 'no-hoho') }, scratchRoot: scratch });
  hive.gateConflictAgent = async () => ({ ok: true, text: 'VERDICT: {"ok": true, "why": "fixture"}' });
  hive.campSuiteRunner = async () => GREEN;
  const runs = [];
  const pending = new Map();
  hive.donePrechecks = new DonePrechecks((job) => new Promise((resolve) => {
    runs.push({ head: job.head, targetHead: job.targetHead });
    pending.set(job.head + '@' + job.targetHead, resolve);
  }), 2, () => hive.routeOnce());
  /** Routes until the router's git reads are idle; routeSettled would also wait on stub runs the test has not released. */
  const routeQuiet = async () => {
    for (let i = 0; i < 300; i++) {
      await sleep(10);
      hive.routeOnce();
      const reads = hive.gitReads.inFlight();
      if (!reads.length && i >= 5) return;
      await Promise.all(reads);
    }
  };
  const release = async (head, verdict, targetHead = git('-C', repo, 'rev-parse', TARGET)) => {
    for (let i = 0; i < 200 && !pending.has(head + '@' + targetHead); i++) await sleep(10);
    const settle = pending.get(head + '@' + targetHead);
    assert.ok(settle, 'a precheck run started for ' + head.slice(0, 8) + '@' + targetHead.slice(0, 8));
    pending.delete(head + '@' + targetHead);
    settle(verdict);
    await routeQuiet();
  };
  const writeTask = (patch = {}) => hive.writeTasks([{
    id: 'c', title: 'Card', assignee: 'w1', status: 'doing', project: 'PokeCamp', branch: BRANCH, steps: [{ title: 'work', kind: 'code' }],
    tokens: { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'boss', reason: 'fixture' }, dependsOn: [],
    createdAt: '2026-12-05T09:00:00Z', brief: 'x', notes: '', result: '', ...patch
  }]);
  writeTask();
  const outbox = path.join(home, 'hive', 'agents', 'w1', 'outbox');
  /** Writes the done and routes until its precheck is pending (the router's git reads settle first). */
  const workerDone = async (name) => {
    fs.mkdirSync(outbox, { recursive: true });
    const file = path.join(outbox, name);
    fs.writeFileSync(file,
      JSON.stringify({ to: 'boss', act: 'done', subject: 'c done', body: 'Branch: ' + BRANCH + '\n' + GREEN_TEST + '\n' + TOKEN_REVIEW, cardId: 'c' }));
    for (let i = 0; i < 500 && !hive.precheckWaits.has(file); i++) { hive.routeOnce(); await sleep(20); }
    assert.ok(hive.precheckWaits.has(file), name + ' reached the precheck: ' + JSON.stringify(hive.logTail(10)));
  };
  const logRows = (kind) => hive.logTail(1000).filter((r) => r.kind === kind);
  const mail = (agent) => {
    const dir = path.join(home, 'hive', 'agents', agent, 'inbox');
    if (!fs.existsSync(dir)) return '';
    return fs.readdirSync(dir, { recursive: true }).map((f) => {
      const p = path.join(dir, String(f));
      return fs.statSync(p).isFile() ? fs.readFileSync(p, 'utf8') : '';
    }).join('\n');
  };
  const head = () => git('-C', wt, 'rev-parse', 'HEAD');
  /** A passed done goes on to the Camp suite queue, which settles in the background: route until the file leaves (30 s cap). */
  const leftOutbox = async (name) => {
    const file = path.join(outbox, name);
    for (let i = 0; i < 1500 && fs.existsSync(file); i++) { hive.routeOnce(); await sleep(20); }
    return !fs.existsSync(file);
  };
  return { home, routeQuiet, hive, repo, wt, outbox, runs, release, writeTask, workerDone, logRows, mail, head, leftOutbox };
}

// The accept replays the done after it released a pool card; a small batch keeps its worker but still waits on review.
// A red precheck on the moved target then asks for a new done, which only the card's holder can send.
for (const [name, batch] of [['a released pool card', false], ['a small batch card', true]]) {
  test(`an accepted done refused by the precheck gives ${name} back to its sender`, async (t) => {
    const f = await floor(t);
    await f.hive.ensureAgent({ id: 'sprig', name: 'Sprigatito', provider: 'claude', cwd: f.home, role: 'Code Reviewer' });
    f.hive.setMergeReviewer({ reviewBranch: async () => ({ ok: true, skipped: false, blocking: [], nonBlocking: [], findings: [] }) });
    f.writeTask({ assignment: 'pool', ...(batch ? { claimId: 'batch-1' } : {}) });
    if (batch) f.hive.writeTasks([...f.hive.readLedger(), { id: 'next-card', title: 'Next', status: 'doing', assignee: 'w1', assignment: 'pool', claimId: 'batch-1', project: 'PokeCamp' }]);
    const card = () => f.hive.readLedger().find((c) => c.id === 'c');
    const review = () => f.hive.readLedger().find((c) => c.kind === 'review' && c.reviewOf && c.reviewOf.card === 'c');
    await f.workerDone('done-first.json');
    await f.release(f.head(), PASS);
    await until(() => { f.hive.routeOnce(); return review(); });
    assert.equal(card().assignee, batch ? 'w1' : '', batch ? 'the batch kept its worker' : 'the done released the card');

    commit(f.repo, 'other.txt', 'the target moved during review\n');
    git('-C', f.repo, 'push', '-q', 'origin', TARGET);
    const outbox = path.join(f.home, 'hive', 'agents', 'sprig', 'outbox');
    fs.mkdirSync(outbox, { recursive: true });
    const verdict = { card: 'c', head: f.head(), verdict: 'accept', fixes: [], escalate: false, coverage: [{ step: 1, evidence: 'ok' }], tokens: { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'boss', reason: 'fixture' }, leftovers: [] };
    fs.writeFileSync(path.join(outbox, 'verdict.json'), JSON.stringify({ to: 'boss', act: 'done', cardId: review().id, subject: 'review c: accept', body: 'typed review attached', review: verdict }));
    await until(() => { f.hive.routeOnce(); return f.hive.precheckWaits.size; });
    await f.release(f.head(), RED);

    assert.equal(f.logRows('done-refused-precheck').length, 1, JSON.stringify(f.hive.logTail(20)));
    const { assignee, status, review: wait, notes } = card();
    assert.deepEqual({ assignee, status, wait }, { assignee: 'w1', status: 'todo', wait: undefined });
    assert.match(notes, /precheck against lime\/local fails/);
    commit(f.wt, 'src/fix.txt', 'fixed\n');
    await f.workerDone('done-second.json');
  });
}

test('a red precheck refuses the done back to its sender and archives the outbox file', async (t) => {
  const f = await floor(t);
  await f.workerDone('done-red.json');
  assert.ok(fs.existsSync(path.join(f.outbox, 'done-red.json')), 'the done waits in the outbox while the precheck runs');
  assert.equal(f.hive.precheckWaits.size, 1);
  await f.release(f.head(), RED);
  assert.equal(f.logRows('done-refused-precheck').length, 1, JSON.stringify(f.hive.logTail(20)));
  assert.match(f.mail('w1'), /Done refused on c: precheck/);
  assert.ok(!fs.existsSync(path.join(f.outbox, 'done-red.json')));
  assert.equal(f.hive.precheckWaits.size, 0);
});

test('a second done refused by the precheck while the review is open leaves that review running', async (t) => {
  const f = await floor(t);
  await f.hive.ensureAgent({ id: 'sprig', name: 'Sprigatito', provider: 'claude', cwd: f.home, role: 'Code Reviewer' });
  f.hive.setMergeReviewer({ reviewBranch: async () => ({ ok: true, skipped: false, blocking: [], nonBlocking: [], findings: [] }) });
  f.writeTask({ assignment: 'pool' });
  const card = () => f.hive.readLedger().find((c) => c.id === 'c');
  await f.workerDone('done-first.json');
  await f.release(f.head(), PASS);
  await until(() => { f.hive.routeOnce(); return f.hive.openReviewCardsOf('c').length; });
  assert.equal(card().assignee, '', 'the done released the card');

  commit(f.repo, 'other.txt', 'the target moved during review\n');
  git('-C', f.repo, 'push', '-q', 'origin', TARGET);
  await f.workerDone('done-again.json');
  await f.release(f.head(), RED);
  assert.match(f.mail('w1'), /Done refused on c: precheck/);
  assert.equal(f.hive.openReviewCardsOf('c').length, 1, 'the accept or the send-back hands the card back, not this refusal');
  assert.equal(card().assignee, '');
});

test('gate unit (stubbed doneprecheck): pending, card set done/reassigned, settle -> no inform, no archive by the precheck, waits empty (card set done)', async (t) => {
  const f = await floor(t);
  await f.workerDone('done-closed.json');
  assert.equal(f.hive.precheckWaits.size, 1);
  f.writeTask({ status: 'done' });
  await f.release(f.head(), RED);
  assert.deepEqual(f.logRows('done-refused-precheck'), []);
  assert.doesNotMatch(f.mail('w1'), /Done refused on c: precheck/);
  assert.equal(f.hive.precheckWaits.size, 0, 'no wait is left for a done the precheck no longer owns');
});

test('gate unit (stubbed doneprecheck): pending, card set done/reassigned, settle -> no inform, no archive by the precheck, waits empty (card reassigned; inform target covered by the closed/reassigned row)', async (t) => {
  const f = await floor(t);
  await f.workerDone('done-moved.json');
  f.writeTask({ assignee: 'w2' });
  await f.release(f.head(), RED);
  assert.deepEqual(f.logRows('done-refused-precheck'), []);
  assert.doesNotMatch(f.mail('w1') + f.mail('w2'), /Done refused on c: precheck/);
  assert.equal(f.hive.precheckWaits.size, 0);
});

test('gate unit: pending at h1, file removed and new done at h2 written, settle h1 -> no action on h1, h2 pending then routed; waits holds only h2', async (t) => {
  const f = await floor(t);
  await f.workerDone('done-h1.json');
  const h1 = f.head();
  fs.unlinkSync(path.join(f.outbox, 'done-h1.json'));
  commit(f.wt, 'src/feature2.txt', 'more\n');
  const h2 = f.head();
  await f.workerDone('done-h2.json');
  await f.release(h1, RED);
  assert.deepEqual(f.logRows('done-refused-precheck'), [], 'nothing acts on the H1 verdict');
  assert.deepEqual([...f.hive.precheckWaits.keys()].map((k) => path.basename(k)), ['done-h2.json']);
  await f.release(h2, PASS);
  assert.ok(await f.leftOutbox('done-h2.json'), 'the H2 done was routed on');
  assert.equal(f.hive.precheckWaits.size, 0);
  assert.deepEqual(f.logRows('done-refused-precheck'), []);
});

test('target moves while the done waits: the next pass checks against the new target head', async (t) => {
  const f = await floor(t);
  await f.workerDone('done-t.json');
  const t1 = git('-C', f.repo, 'rev-parse', TARGET);
  commit(f.repo, 'other2.txt', 'target moved again\n');
  const t2 = git('-C', f.repo, 'rev-parse', TARGET);
  await f.release(f.head(), PASS, t1);
  assert.ok(f.runs.some((r) => r.targetHead === t2), 'a fresh run started for the new target head: ' + JSON.stringify(f.runs));
  await f.release(f.head(), RED, t2);
  assert.equal(f.logRows('done-refused-precheck').length, 1, 'the T2 verdict decides, not the cached T1 pass');
});

test('a branch that conflicts with its target is not held by the precheck: its done reaches the merge gate', async (t) => {
  const f = await floor(t);
  commit(f.wt, 'base.txt', 'branch\n');
  commit(f.repo, 'base.txt', 'target\n');
  f.hive.donePrechecks = new DonePrechecks(undefined, 2, () => f.hive.routeOnce());
  await f.workerDone('done-conflict.json');
  await f.hive.routeSettled();
  assert.ok(await f.leftOutbox('done-conflict.json'), 'the done left the outbox');
  assert.deepEqual(f.logRows('done-refused-precheck'), []);
});
