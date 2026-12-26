'use strict';

// A done's typecheck that is killed or never starts is no verdict: the done is held, the worker is told of no type
// errors, and the harness runs the check again on the same head until it passes (the done lands) or fails (it is refused).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  NO_VERDICT, SHORT_TIMEOUT_MS, DEFAULT_TRIES, git, floor, heldOn, endWait, routeUntil, assertHeldWithNoBlame, HiveManager, setTimingsConfigReader, rmTree
} = require('../test-support/typecheck-no-verdict-fixture.cjs');

test('a typecheck killed by a signal holds the done with no refusal; killed by a signal ... wait keeps it from running', async (t) => {
  const f = await floor(t, 'kill');
  await f.send('a-done.json');
  assertHeldWithNoBlame(f);
  assert.equal(f.rows(NO_VERDICT).length, 1);
  assert.equal(f.rows(NO_VERDICT)[0].cause, 'signal');
  await f.hive.routeSettled();
  assert.equal(f.runs(), 1, 'nothing runs before the wait is over');
});

test('a typecheck killed at its timeout is held the same way: killed at its timeout ... re-run lands the done', async (t) => {
  const f = await floor(t, 'hang');
  setTimingsConfigReader(() => ({ timings: { typecheckTimeoutMs: SHORT_TIMEOUT_MS } }));
  await f.send('a-done.json');
  assertHeldWithNoBlame(f);
  const [row] = f.rows(NO_VERDICT);
  assert.equal(row.cause, 'timeout');
  assert.ok(row.durationMs >= SHORT_TIMEOUT_MS);
  assert.equal(typeof row.load1, 'number');

  setTimingsConfigReader(null);
  f.setMode('pass');
  endWait(f.hive);
  await routeUntil(f.hive, () => !heldOn(f.hive) && f.outboxEmpty());
  assert.equal(git(f.wt, 'rev-parse', 'HEAD'), f.head, 'the branch never moved');
  assert.equal(f.rows('held-done-piece-replayed').length, 1);
  assert.deepEqual(f.rows('done-refused-typecheck'), []);
  assert.deepEqual(f.hive.inbox('w1').filter((m) => /typecheck/i.test(m.subject)), []);
});

test('real compiler errors refuse the done after one run', async (t) => {
  const f = await floor(t, 'error');
  await f.send('a-done.json');
  assert.equal(f.rows('done-refused-typecheck').length, 1);
  assert.match(f.hive.inbox('w1')[0].body, /TS2322 stand-in/);
  assert.equal(heldOn(f.hive).piece, 'typecheck');
  assert.equal(f.runs(), 1);
  assert.deepEqual(f.rows(NO_VERDICT), []);
});

test('a re-run that finds compiler errors refuses the held done, once', async (t) => {
  const f = await floor(t, 'kill');
  await f.send('a-done.json');
  assertHeldWithNoBlame(f);
  f.setMode('error');
  endWait(f.hive);
  await routeUntil(f.hive, () => heldOn(f.hive)?.piece === 'typecheck');
  await f.hive.routeSettled();
  assert.equal(f.rows('done-refused-typecheck').length, 1);
  assert.equal(f.hive.inbox('w1').length, 1);
  assert.match(f.hive.inbox('w1')[0].body, /TS2322 stand-in/);
});

test('a Camp restart while the done is held still re-runs the check on the same head', async (t) => {
  const f = await floor(t, 'kill');
  await f.send('a-done.json');
  assertHeldWithNoBlame(f);
  f.setMode('pass');
  endWait(f.hive);
  const restarted = new HiveManager(() => f.home);
  assert.equal(heldOn(restarted)?.piece, 'typecheckRun', 'the hold is on disk');
  await routeUntil(restarted, () => !heldOn(restarted) && f.outboxEmpty());
  assert.equal(f.runs(), 2);
  assert.deepEqual(f.rows('done-refused-typecheck'), []);
});

test('a done resent on the same head joins the hold: no extra run and no extra try counted', async (t) => {
  const f = await floor(t, 'kill');
  await f.send('a-done.json');
  assertHeldWithNoBlame(f);
  const { nextAt } = heldOn(f.hive);
  await f.send('b-done.json');
  assertHeldWithNoBlame(f);
  assert.equal(heldOn(f.hive).typecheckRuns.length, 1);
  assert.equal(heldOn(f.hive).nextAt, nextAt, 'the wait is not restarted');
  assert.equal(f.runs(), 1);
});

test('a done from a worktree git cannot read is retried, mails the Boss once, and lands when the worktree is repaired', async (t) => {
  const f = await floor(t, 'pass');
  const gitFile = path.join(f.wt, '.git');
  const pointer = fs.readFileSync(gitFile, 'utf8');
  fs.writeFileSync(gitFile, `gitdir: ${path.join(f.home, 'no-such-gitdir')}\n`);
  await f.send('a-done.json');
  assertHeldWithNoBlame(f);
  assert.equal(f.rows(NO_VERDICT)[0].cause, 'not-started');
  await f.hive.routeSettled();
  assert.equal(f.rows(NO_VERDICT).length, 1, 'no second try before the wait is over');
  for (let n = 2; n <= DEFAULT_TRIES + 1; n++) {
    assert.equal(f.bossMail().length, n > DEFAULT_TRIES ? 1 : 0, `Boss mails after ${n - 1} tries`);
    endWait(f.hive);
    await routeUntil(f.hive, () => f.rows(NO_VERDICT).length === n);
  }
  assert.equal(f.bossMail().length, 1);
  assert.match(f.bossMail()[0].body, /an unreadable head[^]*Repair or recreate the worktree/);
  const { nextAt } = heldOn(f.hive);
  await f.send('b-done.json');
  assert.equal(f.rows(NO_VERDICT).length, DEFAULT_TRIES + 1, 'a resent done is not another try');
  assert.equal(heldOn(f.hive).nextAt, nextAt);
  assertHeldWithNoBlame(f);

  fs.writeFileSync(gitFile, pointer);
  await routeUntil(f.hive, () => !heldOn(f.hive) && f.outboxEmpty());
  assert.equal(f.runs(), 1, 'the check ran on the repaired worktree before the done landed');
  assert.equal(f.rows('held-done-piece-replayed').length, 1);
});

test('a done resent after its worktree was removed joins the hold: not routed, no extra try', async (t) => {
  const f = await floor(t, 'kill');
  await f.send('a-done.json');
  assertHeldWithNoBlame(f);
  const { nextAt, head } = heldOn(f.hive);
  rmTree(f.wt);
  await f.send('b-done.json');
  assertHeldWithNoBlame(f);
  assert.deepEqual(f.hive.logTail(500).filter((r) => r.kind === 'done-handled-by-harness'), [], 'the done is not handled as a passed one');
  assert.equal(heldOn(f.hive).head, head);
  assert.equal(heldOn(f.hive).typecheckRuns.length, 1);
  assert.equal(heldOn(f.hive).nextAt, nextAt, 'the wait is not restarted');
  assert.equal(f.rows(NO_VERDICT).length, 1);
});

test('a checker that never starts mails the Boss to fix what the run names, not to lower the load', async (t) => {
  const f = await floor(t, 'missing');
  await f.send('a-done.json');
  assertHeldWithNoBlame(f);
  assert.equal(f.rows(NO_VERDICT)[0].cause, 'not-started');
  for (let n = 2; n <= DEFAULT_TRIES; n++) {
    endWait(f.hive);
    await routeUntil(f.hive, () => f.rows(NO_VERDICT).length === n);
  }
  const [mail] = f.bossMail();
  assert.match(mail.body, /Fix what the last run names/);
  assert.doesNotMatch(mail.body, /load stays high|typecheckTimeoutMs/);
});

test('a worktree removed while its done is held never replays the done as a pass, and the Boss is mailed', async (t) => {
  const f = await floor(t, 'kill');
  await f.send('a-done.json');
  assertHeldWithNoBlame(f);
  rmTree(f.wt);
  for (let n = 2; n <= DEFAULT_TRIES + 1; n++) {
    endWait(f.hive);
    await routeUntil(f.hive, () => f.rows(NO_VERDICT).length === n);
  }
  assertHeldWithNoBlame(f);
  assert.deepEqual(f.rows('held-done-piece-replayed'), []);
  assert.equal(f.bossMail().length, 1);
});

test('repeated runs with no verdict on one head mail the Boss once, with the durations and load, and keep re-running', async (t) => {
  const f = await floor(t, 'kill');
  await f.send('a-done.json');
  assertHeldWithNoBlame(f);
  for (let n = 2; n <= DEFAULT_TRIES + 1; n++) {
    assert.equal(f.bossMail().length, n > DEFAULT_TRIES ? 1 : 0, `Boss mails after ${n - 1} runs`);
    endWait(f.hive);
    await routeUntil(f.hive, () => f.rows(NO_VERDICT).length === n);
  }
  assert.equal(f.bossMail().length, 1, 'a run past the limit does not mail again');
  assert.equal(f.bossMail()[0].body.match(/^- signal after \d+ s, load average \d+\.\d$/gm)?.length, DEFAULT_TRIES);
  assertHeldWithNoBlame(f);
  f.setMode('pass');
  endWait(f.hive);
  await routeUntil(f.hive, () => !heldOn(f.hive) && f.outboxEmpty());
  assert.equal(f.rows('held-done-piece-replayed').length, 1, 'the done still lands after the mail');
});
