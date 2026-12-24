'use strict';

// Card 5370, the test-run split and later review send-backs.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  loadTs, TARGET, Q, PASS_TEST_FILE, git, commit, makeRepos, floor, MIN, hiveDir, hold, failRows, dropRows, tipOf, seedHold, reopen, scan
} = require('../test-support/merge-infra-hold-fixture.cjs');

test("fresh Hive retries a merge stranded in a held test run: fails if no merge", async (t) => {
  const repos = makeRepos(t);
  commit(repos.wt, 'test/pass.test.cjs', PASS_TEST_FILE);
  commit(repos.repo, 'other.txt', 'moved\n');
  const f0 = await floor(t, repos);
  seedHold(f0, repos, { kind: 'tests-pending', cause: 'test-run' });
  const f = await reopen(t, f0, repos);
  await scan(f);
  assert.equal(git('-C', repos.repo, 'diff', '--quiet', tipOf(repos), 'HEAD', '--', 'src/feature.txt') , '', 'feature landed');
  assert.equal(f.get().status, 'done');
});

// ── Test-run split ──────────────────────────────────────────────────────────

const { EventEmitter } = require('node:events');
const fakeSpawn = (act) => () => { const c = new EventEmitter(); c.stdout = new EventEmitter(); c.stderr = new EventEmitter(); c.kill = () => c.emit('close', null); setImmediate(() => act(c)); return c; };
const runTests = (deps) => loadTs('src/main/approvedMerge.ts').runApprovedTests(os.tmpdir(), ['x.test.cjs'], deps);

test("EMFILE test spawn holds, worker not mailed: fails if needs-rebase", async () => {
  const r = await runTests({ spawn: fakeSpawn((c) => c.emit('error', Object.assign(new Error('spawn node EMFILE'), { code: 'EMFILE' }))) });
  assert.equal(r.ok, false);
  assert.equal(r.infra, 'host-limit');
});

test("spawn error holds as test-run: fails if needs-rebase or worker mailed", async () => {
  const r = await runTests({ spawn: fakeSpawn((c) => c.emit('error', Object.assign(new Error('spawn node ENOENT'), { code: 'ENOENT' }))) });
  assert.equal(r.infra, 'test-run');
});

test("suiteNode throw holds as test-run: same", async () => {
  const r = await runTests({ suiteNode: () => { throw new Error('no node'); } });
  assert.equal(r.infra, 'test-run');
});

test("red tests stay the worker's: fails if infraHold set", async () => {
  const r = await runTests({ spawn: fakeSpawn((c) => c.emit('close', 1)) });
  assert.equal(r.ok, false);
  assert.equal(r.infra, undefined);
});

test("test timeout stays the worker's: fails if infraHold set", async () => {
  const r = await runTests({ timeoutMs: 10, spawn: fakeSpawn(() => {}) });
  assert.equal(r.ok, false);
  assert.equal(r.infra, undefined);
  assert.match(r.detail, /timed out/);
});

// Review send-back 1 (rowlet, d4aa31a).

test("retry into a test run that ends in an infra exception counts one attempt: fails if attempts !== 2 or two failure rows", async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  seedHold(f, repos, { attempts: 1, kind: 'exception', cause: 'test-run' });
  const rows = failRows(f).length;
  const card = f.get();
  f.hive.holdApprovedRun(card, card.approveAction, 'good', Promise.resolve({ kind: 'exception', reason: 'spawn node EMFILE', infra: 'test-run' }));
  assert.equal(hold(f).kind, 'tests-pending');
  assert.equal(hold(f).attempts, 2, 'the retry counts once');
  await f.idle();
  const h = hold(f);
  assert.ok(h, 'approval kept after the infra exception');
  assert.equal(h.kind, 'exception');
  assert.equal(h.attempts, 2, 'the settle replaces the tests-pending hold');
  assert.equal(failRows(f).length - rows, 1, 'one failure row for one retry');
  assert.ok(Date.parse(h.nextAt) >= Date.now() + 14 * MIN, 'backoff for attempt 2 (15 min)');
});

test("a 'no' to an unrelated later ask keeps the hold: fails if dropped as declined or not merged", async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  const tip = seedHold(f, repos);
  f.hive.writeTasks(f.hive.tasks().tasks.map((x) => x.id !== 'c' ? x : {
    ...x, humanQA: [...x.humanQA, { q: 'Is the colour on the header right?', askedAt: new Date(Date.now() - 5 * MIN).toISOString(), a: 'no, the colour is fine', answeredAt: new Date(Date.now() - 4 * MIN).toISOString() }]
  }));
  await scan(f);
  assert.equal(dropRows(f).filter((r) => r.why === 'declined').length, 0, 'not dropped as declined');
  assert.equal(f.head(), tip, 'the held merge landed');
});

test("missing branch is not infra: fails if infra is set or the fetch row holds it", (t) => {
  const { attemptApprovedMerge } = loadTs('src/main/approvedMerge.ts');
  const repos = makeRepos(t);
  const r = attemptApprovedMerge({ type: 'merge', repo: repos.repo, worktree: repos.wt, branch: 'w1/gone', target: TARGET, head: tipOf(repos), q: Q });
  assert.equal(r.kind, 'exception');
  assert.match(r.reason, /w1\/gone/);
  assert.equal(r.infra, undefined, r.reason);
});

test("a hold whose cause changes counts toward the new cause's recurrence: fails if host-limit has no row for the card or a same-cause retry adds one", async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  seedHold(f, repos, { attempts: 1, kind: 'exception', cause: 'fetch' });
  const causes = () => { try { return JSON.parse(fs.readFileSync(path.join(hiveDir(f), 'merge-infra-causes.json'), 'utf8')); } catch { return {}; } };
  const before = (causes().fetch?.holds ?? []).length;
  let card = f.get();
  f.hive.holdInfraMerge(card, card.approveAction, 'good', 'host-limit', 'exception', 'spawn git EMFILE');
  assert.equal(hold(f).cause, 'host-limit');
  assert.equal((causes()['host-limit']?.holds ?? []).filter((x) => x.id === 'c').length, 1, 'the cause change is recorded');
  card = f.get();
  f.hive.holdInfraMerge(card, card.approveAction, 'good', 'host-limit', 'exception', 'spawn git EMFILE');
  assert.equal((causes()['host-limit']?.holds ?? []).filter((x) => x.id === 'c').length, 1, 'a same-cause retry is not a new hold');
  assert.equal((causes().fetch?.holds ?? []).length, before, 'the old cause is untouched');
});

test("a 'no' to a later 'landing page' ask keeps the hold: fails if dropped as declined", async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  const tip = seedHold(f, repos);
  f.hive.writeTasks(f.hive.tasks().tasks.map((x) => x.id !== 'c' ? x : {
    ...x, humanQA: [...x.humanQA, { q: 'Is the landing page shipping copy right?', askedAt: new Date(Date.now() - 5 * MIN).toISOString(), a: 'no, rewrite it', answeredAt: new Date(Date.now() - 4 * MIN).toISOString() }]
  }));
  await scan(f);
  assert.equal(dropRows(f).filter((r) => r.why === 'declined').length, 0, 'not dropped as declined');
  assert.equal(f.head(), tip, 'the held merge landed');
});
