'use strict';

// Card 5370, retry outcomes, the attempt cap and recurrence mail.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { until } = require('../test-support/wait.cjs');
const {
  loadTs, rmTree, RED_TEST, git, commit, makeRepos, floor, fakeReviewer, mailText, MIN, HOUR, mih, hiveDir, hold, failRows, breakTarget, seedHold, reopen, settlingReviewer, scan
} = require('../test-support/merge-infra-hold-fixture.cjs');

test("every failure logs a typed row; retries do not count for recurrence: fails if rows !== attempts or recurrence holds the retry", async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  breakTarget(repos);
  f.answer('good');
  await f.idle();
  const first = hold(f);
  await scan(f, Date.parse(first.nextAt) + 1000);
  const h = hold(f);
  assert.equal(h.attempts, 2);
  assert.equal(failRows(f).length, h.attempts, 'one row per failure');
  assert.equal(Date.parse(h.nextAt) - Date.parse(h.lastAt), 15 * MIN, 'second backoff step is 15 min');
  const file = JSON.parse(fs.readFileSync(path.join(hiveDir(f), 'merge-infra-causes.json'), 'utf8'));
  assert.equal(file['target-repo'].holds.filter((x) => x.id === 'c').length, 1, 'a retry is not a new hold');
});

test("red retry goes to the worker, hold cleared: fails if infraHold present or worker not mailed", async (t) => {
  const repos = makeRepos(t);
  commit(repos.wt, 'test/red.test.cjs', RED_TEST);
  commit(repos.repo, 'other.txt', 'moved\n');
  const f = await floor(t, repos);
  seedHold(f, repos);
  await scan(f);
  assert.equal(f.get().approveAction?.infraHold, undefined, 'infraHold cleared');
  // The rebase request is a card move (card 2478): the card goes back to the worker as todo with the rebase held.
  assert.ok(f.get().approveAction?.pendingRebase, 'rebase held for the worker');
  assert.equal(f.get().status, 'todo');
  assert.match(String(f.get().notes), /rebase/i, 'worker asked to rebase');
});

test("review-blocked retry clears the hold: fails if infraHold present", async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  const tip = seedHold(f, repos);
  f.hive.setMergeReviewer(fakeReviewer({ [tip]: { state: 'blocking', blocking: ['null deref'] } }));
  await scan(f);
  assert.equal(f.get().approveAction?.infraHold, undefined);
  assert.equal(f.get().status, 'todo');
});

// ── Cap ─────────────────────────────────────────────────────────────────────

test("attempt cap alone ends in one Boss exception: fails if infraHold present or mails !== 1", async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  seedHold(f, repos, { attempts: 47 });
  breakTarget(repos);
  await scan(f);
  assert.equal(f.get().approveAction?.infraHold, undefined);
  assert.equal(f.bossMail().length, 1);
  assert.match(mailText(f), /48/);
});

test("cap mail exactly once across scans and restart: fails if mails !== 1 or any new failure row (no 49th hold)", async (t) => {
  const repos = makeRepos(t);
  const f0 = await floor(t, repos);
  seedHold(f0, repos, { attempts: 47 });
  breakTarget(repos);
  await scan(f0);
  for (let i = 0; i < 3; i++) await scan(f0, Date.now() + (i + 1) * HOUR);
  const f = await reopen(t, f0, repos);
  await scan(f, Date.now() + 5 * HOUR);
  assert.equal(f.bossMail().length, 1);
  assert.equal(failRows(f).length, 1, 'no 49th hold');
});

test("cap reached from a review-wait retry: fails if infraHold present", async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  seedHold(f, repos, { attempts: 47, kind: 'review-wait', cause: 'review-service' });
  f.hive.setMergeReviewer(settlingReviewer('failed'));
  await scan(f);
  await until(() => f.bossMail().length === 1);
  await f.idle();
  assert.equal(f.get().approveAction?.infraHold, undefined);
  assert.equal(f.bossMail().length, 1);
});

test('capReached: 48 attempts or 48 h from firstAt', () => {
  const { capReached } = mih();
  const now = Date.now();
  const at = (ms) => new Date(now - ms).toISOString();
  assert.equal(capReached({ attempts: 47, firstAt: at(HOUR) }, now), false);
  assert.equal(capReached({ attempts: 48, firstAt: at(HOUR) }, now), true);
  assert.equal(capReached({ attempts: 1, firstAt: at(48 * HOUR + MIN) }, now), true);
});

// ── Recurrence ──────────────────────────────────────────────────────────────

const causesDir = (t) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'md-infra-causes-')); t.after(() => rmTree(d)); return d; };

test("two cards mail the Boss once with both ids: fails if mails !== 1 or an id missing", (t) => {
  const { recordHold } = mih();
  const d = causesDir(t);
  const now = Date.now();
  assert.equal(recordHold(d, 'fetch', 'a', now).mail, null);
  const m = recordHold(d, 'fetch', 'b', now + MIN).mail;
  assert.ok(m);
  assert.deepEqual([...m.ids].sort(), ['a', 'b']);
});

test("third hold does not mail: fails if mails !== 1 total", (t) => {
  const { recordHold } = mih();
  const d = causesDir(t);
  const now = Date.now();
  const mails = ['a', 'b', 'c'].map((id, i) => recordHold(d, 'fetch', id, now + i * MIN).mail).filter(Boolean);
  assert.equal(mails.length, 1);
});

test("same card twice is not recurrence: fails if any mail", (t) => {
  const { recordHold } = mih();
  const d = causesDir(t);
  const now = Date.now();
  assert.equal(recordHold(d, 'fetch', 'a', now).mail, null);
  assert.equal(recordHold(d, 'fetch', 'a', now + HOUR).mail, null);
});

test("holds outside 24 h do not mail: fails if any mail", (t) => {
  const { recordHold } = mih();
  const d = causesDir(t);
  const now = Date.now();
  recordHold(d, 'fetch', 'a', now);
  assert.equal(recordHold(d, 'fetch', 'b', now + 25 * HOUR).mail, null);
});

test("mails again after 24 h: fails if mails !== 2", (t) => {
  const { recordHold } = mih();
  const d = causesDir(t);
  const now = Date.now();
  const at = [[ 'a', 0 ], [ 'b', MIN ], [ 'c', 25 * HOUR ], [ 'd', 25 * HOUR + MIN ]];
  assert.equal(at.map(([id, dt]) => recordHold(d, 'fetch', id, now + dt).mail).filter(Boolean).length, 2);
});

test("mailedAt survives restart: fails if mails !== 1 total", (t) => {
  const d = causesDir(t);
  const now = Date.now();
  const first = mih();
  first.recordHold(d, 'git-race', 'a', now);
  assert.ok(first.recordHold(d, 'git-race', 'b', now + MIN).mail);
  assert.ok(first.readCauses(d)['git-race'].mailedAt, 'mailedAt written to the file');
  const again = loadTs('src/main/mergeInfraHold.ts');
  assert.equal(again.recordHold(d, 'git-race', 'c', now + 2 * MIN).mail, null);
});

test("old holds pruned on write: fails if file still holds them", (t) => {
  const { recordHold, readCauses } = mih();
  const d = causesDir(t);
  const now = Date.now();
  recordHold(d, 'fetch', 'old', now - 25 * HOUR);
  recordHold(d, 'fetch', 'new', now);
  assert.deepEqual(readCauses(d).fetch.holds.map((h) => h.id), ['new']);
});

test("missing or corrupt cause file: fails if throws, mails, or hold not kept", async (t) => {
  const { recordHold } = mih();
  const d = causesDir(t);
  assert.doesNotThrow(() => recordHold(path.join(d, 'missing'), 'fetch', 'a', Date.now()));
  fs.writeFileSync(path.join(d, 'merge-infra-causes.json'), '{not json');
  assert.equal(recordHold(d, 'fetch', 'a', Date.now()).mail, null);
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  fs.mkdirSync(hiveDir(f), { recursive: true });
  fs.writeFileSync(path.join(hiveDir(f), 'merge-infra-causes.json'), '{not json');
  breakTarget(repos);
  f.answer('good');
  await f.idle();
  assert.ok(hold(f), 'hold kept');
  assert.equal(f.bossMail().length, 0);
});
