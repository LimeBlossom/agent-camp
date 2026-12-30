'use strict';

// Card camp-approval-kept-while-master-busy: what cancels an approval waiting on a busy repo is what cancels one that
// merges at once.

const assert = require('node:assert/strict');
const { test, Q, commit, makeRepos, floor } = require('../test-support/approved-merge-fixture.cjs');
const { approvedWhileBusy, busyMail, holdRepo } = require('../test-support/approved-merge-busy-fixture.cjs');
const { rework } = require('../test-support/approved-merge-commits-fixture.cjs');
const { seedHold } = require('../test-support/merge-infra-hold-fixture.cjs');

const asks = (f) => f.get().humanQA;
const now = () => new Date().toISOString();

async function cancelledBy(t, change) {
  const { repos, f, run, start } = await approvedWhileBusy(t);
  change(f, repos);
  run.pass();
  await f.idle();
  assert.equal(f.head(), start);
}
const ask = (extra) => (f) => f.hive.patchTask('c', { humanQA: [...asks(f), { q: Q, askedAt: now(), ...extra }] });

test('an approval behind a busy repo, its card reworked meanwhile', (t) => cancelledBy(t, rework));
test('an approval behind a busy repo, its card held meanwhile', (t) => cancelledBy(t, (f) =>
  f.hive.patchTask('c', { bossTriage: { at: now(), reason: 'the Boss rules on the scope' } })));
test('an approval behind a busy repo, its card closed meanwhile', (t) => cancelledBy(t, (f) => f.hive.patchTask('c', { status: 'done' })));
test('an ask withdrawn while waiting does not merge', (t) => cancelledBy(t, (f) => f.hive.patchTask('c', { humanQA: [{ ...asks(f)[0], dismissedAt: now() }] })));
test('a newer ask while waiting does not merge on the old yes', (t) => cancelledBy(t, ask({})));
test('a decline while waiting does not merge', (t) => cancelledBy(t, (f) => ask({ a: 'no', answeredAt: now() })(f)));
test('a send-back while waiting cancels the merge', (t) => cancelledBy(t, (f) =>
  f.hive.patchTask('c', { sentBackHead: { head: f.get().approveAction.head, at: now(), by: 'god-1' } })));
test('a head moved while waiting does not merge', (t) => cancelledBy(t, (_f, repos) => commit(repos.wt, 'src/later.txt', 'not seen\n')));

test('an infra-held retry behind a busy repo mails nobody', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  seedHold(f, repos);
  const run = holdRepo(f, repos);
  await f.hive.retryInfraHolds(Date.now() + 3600e3);
  assert.deepEqual(busyMail(f), []);
  run.pass();
  await f.idle();
});
