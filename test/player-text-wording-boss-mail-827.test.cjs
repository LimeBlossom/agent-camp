'use strict';

// Card camp-merge-approvals-through-boss, review of b61408d21: the wording hold's Boss mail asks keep or cut and nothing
// contradicts it, and on a merge Lime already approved it is the only mail: no review opens and Lime is not asked again.

require('../test-support/fixture-identity.cjs');

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { planTaskMessage } = loadTs('src/main/taskPatch.ts');
const { HiveManager, makeRepos, test } = require('../test-support/approved-merge-fixture.cjs');
const { tipOf, rows, reviewerOf, restart, approvedAndWaiting } = require('../test-support/approved-merge-resume-fixture.cjs');

const WORDING = 'A thawing puzzle';
const NEVER_SAID = /nothing is needed|hand merge|merge it by hand/i;
const text = (m) => `${m.subject}\n${m.body}`;

test('wording hold with a live reviewer: the Boss mail asks keep or cut and offers nothing else', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wording-mail-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'W1', provider: 'claude', cwd: home });
  await hive.ensureAgent({ id: 'sprig', name: 'Sprig', provider: 'claude', cwd: home, role: 'Code Reviewer' });
  hive.stopRouter?.();
  hive.writeTasks([{ id: 'c1', title: 'menu visuals', description: 'Make the title screen look good.', status: 'doing', assignee: 'w1', dependsOn: [], createdAt: '2026-12-10T10:00:00.000Z' }]);
  const initial = { repo: '/r', worktree: '/r/w', branch: 'feat', head: 'h1', target: 'main', testLine: '', cardId: 'c1' };
  assert.equal(hive.holdPlayerText('w1', 'god', { id: 'm1' }, initial, 'h1', { blocking: [], textAsk: [WORDING] }), true);
  await hive.flushWrites();
  const mails = hive.inbox('god').filter((m) => text(m).includes(WORDING));
  assert.equal(mails.length, 1);
  assert.match(text(mails[0]), /playerTextAnswer "keep".*"cut"/);
  assert.doesNotMatch(text(mails[0]), NEVER_SAID);
});

// b61408d21#3: keep must not leave the boss-held review without its bossTriage, or the route pass mails the worker while
// the redrive's merge review runs. The Boss's keep may carry a note, which clears the hold at the patch itself.
for (const [name, extra] of [['keep alone', {}], ['keep with a note', { notesAppend: 'Boss: the wording is fine' }]]) {
  test(`wording hold on a passed card with no reviewer, ${name}: a route pass during the redrive leaves it alone`, async (t) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wording-keep-'));
    t.after(() => rmTree(home));
    const hive = new HiveManager(() => home);
    await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
    await hive.ensureAgent({ id: 'w1', name: 'W1', provider: 'claude', cwd: home });
    hive.stopRouter?.();
    const passed = { repo: '/r', worktree: '/r/w', branch: 'feat', target: 'main', head: 'h1', step: 1 };
    hive.writeTasks([{ id: 'c1', title: 'menu visuals', description: 'Make the title screen look good.', status: 'doing', assignee: 'w1', dependsOn: [], createdAt: '2026-12-10T10:00:00.000Z', reviewPassed: passed }]);
    const get = () => hive.tasks().tasks.find((x) => x.id === 'c1');
    const done = { id: 'm1', from: 'w1', subject: 'done: menu', body: 'Done.' };
    hive.holdPlayerText('w1', 'god', done, { ...passed, testLine: '', cardId: 'c1' }, 'h1', { blocking: [], textAsk: [WORDING] });
    assert.equal(get().review?.stage, 'boss-held');
    const redrives = [];
    hive.runPreMergeReviewAndFinish = (...a) => { redrives.push(a); return new Promise(() => {}); };
    const plan = planTaskMessage({ act: 'task-patch', sender: 'god', isBoss: true, tasks: hive.tasks().tasks, now: new Date().toISOString(), body: { id: 'c1', playerTextAnswer: 'keep', ...extra } });
    assert.equal(plan.ok, true, plan.reason);
    assert.ok(hive.patchTask('c1', plan.patch));
    const workerMail = hive.inbox('w1').length;
    // A route pass may land before the sweep acts on the keep, and again while the redrive's review is pending.
    hive.routeOnce();
    void hive.sweepPlayerTextHolds(0);
    hive.routeOnce();
    await hive.flushWrites();
    assert.equal(redrives.length, 1);
    assert.deepEqual(hive.logTail(200).filter((e) => e.kind === 'bare-review-rerouted'), []);
    assert.equal(hive.inbox('w1').length, workerMail);
  });
}

test('wording hold on an approved merge: one keep-or-cut mail, no review, no new ask, and a keep lands it', async (t) => {
  const repos = makeRepos(t);
  const waiting = await approvedAndWaiting(t, repos);
  const tip = tipOf(repos);
  // A restart, so the resume is what meets the held head. No reviewer agent is live.
  const f = await restart(waiting, repos, reviewerOf({ [tip]: { state: 'writing-hold', textAsk: [WORDING] } }));
  const before = f.head();
  const asks = f.get().humanQA.length;
  const reviews = () => f.hive.tasks().tasks.filter((x) => x.kind === 'review').length;
  const bossMails = () => f.hive.inbox('god-1').filter((m) => m.from !== 'w1');
  const mailsBefore = bossMails().length;
  const openReviews = reviews();
  f.hive.resumeApprovedMerges();
  await f.idle();

  assert.equal(f.head(), before, 'held, not merged');
  const fresh = bossMails().slice(mailsBefore);
  assert.equal(fresh.length, 1, fresh.map(text).join('\n---\n'));
  assert.match(text(fresh[0]), /Lime approved/);
  assert.match(text(fresh[0]), /playerTextAnswer "keep".*"cut"/);
  assert.doesNotMatch(text(fresh[0]), NEVER_SAID);
  assert.ok(f.get().limeApproval && f.get().approveAction, 'the approval stays on the card');
  assert.equal(f.get().humanQA.length, asks, 'no new ask to Lime');
  assert.equal(reviews(), openReviews, 'no review opened');
  assert.equal(rows(f, 'approved-merge-resumed').length, 1);

  f.hive.setMergeReviewer(reviewerOf({ [tip]: { state: 'clean' } }));
  f.hive.patchTask('c', { playerTextHold: { ...f.get().playerTextHold, answer: 'keep' } });
  await f.hive.sweepPlayerTextHolds(0);
  f.hive.resumeApprovedMerges();
  await f.idle();
  assert.notEqual(f.head(), before, 'the keep landed the merge');
  assert.equal(f.get().status, 'done');
});
