'use strict';

// Card 658, after the restart: the startup sweeps leave an approved merge to the harness, which lands it.
// The state table is docs/design/658-approved-merge-survives-restart.md.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { test, BRANCH, Q, TARGET, TOKENS_FIELD, commit, floor, git, makeRepos, until } = require('../test-support/approved-merge-fixture.cjs');
const { HIGHER, acceptTip, answeredReviewAsk, tipOf, rows, passedAt, reviewerOf, restart, startupSweeps, approvedAndWaiting } = require('../test-support/approved-merge-resume-fixture.cjs');
const { ROUTE_PENDING } = loadTs('src/shared/reviewWait.ts');

test('the migration leaves an approved merge alone... no route, no pool release, no worker mail', async (t) => {
  const repos = makeRepos(t);
  const f = await approvedAndWaiting(t, repos);
  const g = await restart(f, repos, reviewerOf());
  const mail = g.hive.inbox('w1').length;
  const { status, assignee } = g.get();
  assert.deepEqual(await startupSweeps(g), []);
  assert.equal(g.get().status, status);
  assert.equal(g.get().assignee, assignee);
  assert.equal(g.get().review, undefined);
  assert.ok(g.get().approveAction);
  assert.equal(g.hive.inbox('w1').length, mail);
  assert.equal(rows(g, 'review-wait-routed').length, 0);
});

test('an approved merge whose notes mention an ask... gets no boss triage', async (t) => {
  const repos = makeRepos(t);
  const f = await approvedAndWaiting(t, repos, { card: { notes: 'blocked on Lime, see the ask' } });
  const g = await restart(f, repos, reviewerOf());
  await startupSweeps(g);
  assert.equal(g.get().bossTriage, undefined);
  assert.ok(g.get().approveAction);
});

test('a card an older build already marked legacy-review... is not sent to its worker', async (t) => {
  const repos = makeRepos(t);
  const f = await approvedAndWaiting(t, repos);
  f.hive.patchTask('c', { status: 'todo', review: { by: ROUTE_PENDING, cause: 'legacy-review', testsReadyOnly: true, requestedAt: '2026-11-12T00:00:00Z' } });
  const g = await restart(f, repos, reviewerOf());
  const mail = g.hive.inbox('w1').length;
  g.hive.rerouteBareReviews();
  assert.equal(g.hive.inbox('w1').length, mail);
  assert.ok(!String(g.get().notes).includes('back to you'));
});

test('an approved, accepted pool card... with no assignee is not requeued as stranded', async (t) => {
  const repos = makeRepos(t);
  const f = await approvedAndWaiting(t, repos);
  f.hive.writeTasks(f.hive.tasks().tasks.map((x) => (x.id !== 'c' ? x : { ...x, assignee: undefined, assignment: 'pool', releasedBy: 'w1', handedOff: { by: 'w1', at: '2026-11-12T00:00:00Z' }, reviewPassed: passedAt(repos, tipOf(repos)) })));
  const g = await restart(f, repos, reviewerOf());
  await startupSweeps(g);
  assert.equal(rows(g, 'review-passed-stranded-requeued').length, 0);
  assert.ok(g.get().reviewPassed);
  g.hive.resumeApprovedMerges();
  await g.idle();
  assert.equal(g.head(), tipOf(repos));
});

// ---- Resume ----

test('a merge waiting at quit lands after the restart... when its review settled clean', async (t) => {
  const repos = makeRepos(t);
  const tip = tipOf(repos);
  const f = await approvedAndWaiting(t, repos);
  const asks = f.get().humanQA.length;
  const g = await restart(f, repos, reviewerOf({ [tip]: { state: 'clean' } }));
  const mail = g.bossMail().length;
  await startupSweeps(g);
  g.hive.resumeApprovedMerges();
  await g.idle();
  assert.equal(g.head(), tip);
  assert.equal(g.get().status, 'done');
  assert.equal(g.get().humanQA.length, asks, 'Lime is not asked again');
  assert.equal(g.bossMail().length, mail, 'the Boss has nothing to do');
});

test('a review that died with the old process... runs again, once, and the merge lands on it', async (t) => {
  const repos = makeRepos(t);
  const tip = tipOf(repos);
  const f = await approvedAndWaiting(t, repos);
  const reviewer = reviewerOf({}, { settles: 'clean' });
  const g = await restart(f, repos, reviewer);
  await startupSweeps(g);
  g.hive.resumeApprovedMerges();
  g.hive.resumeApprovedMerges();
  await until(() => g.get().status === 'done');
  await g.idle();
  assert.equal(g.head(), tip);
  assert.deepEqual(reviewer.calls, [tip]);
});

test('a merge that could not close its card... is attempted once per process', async (t) => {
  const repos = makeRepos(t);
  const f = await approvedAndWaiting(t, repos);
  const g = await restart(f, repos, reviewerOf({ [tipOf(repos)]: { state: 'clean' } }));
  let settled = 0;
  g.hive.settleApprovedMerge = () => { settled += 1; return { assignee: null, boss: true }; };
  g.hive.resumeApprovedMerges();
  g.hive.resumeApprovedMerges();
  assert.equal(settled, 1);
});

test('resume re-pins a rebase... that carries the approved patches and lands it', async (t) => {
  const repos = makeRepos(t);
  const f = await approvedAndWaiting(t, repos);
  git('-C', repos.wt, 'commit', '--amend', '-qm', 'same patch, new message');
  const tip = tipOf(repos);
  const g = await restart(f, repos, reviewerOf({ [tip]: { state: 'clean' } }));
  await startupSweeps(g);
  g.hive.resumeApprovedMerges();
  await g.idle();
  assert.equal(g.head(), tip);
});

test('resume does not merge a commit added after the approval (asserts the action is gone and the second pass does nothing)', async (t) => {
  const repos = makeRepos(t);
  const f = await approvedAndWaiting(t, repos);
  commit(repos.wt, 'src/later.txt', 'not approved\n');
  const g = await restart(f, repos, reviewerOf({ [tipOf(repos)]: { state: 'clean' } }));
  const before = g.head();
  await startupSweeps(g);
  g.hive.resumeApprovedMerges();
  await g.idle();
  assert.equal(g.head(), before);
  assert.equal(g.get().approveAction, undefined, 'the moved head is refused as it is without a restart');
  const [mail, refusals] = [g.bossMail().length, rows(g, 'approved-merge-exception').length];
  g.hive.resumeApprovedMerges();
  await g.idle();
  assert.deepEqual([g.bossMail().length, rows(g, 'approved-merge-exception').length], [mail, refusals], 'the refusal ends the approval');
});

test('resume does not merge past a red preflight', async (t) => {
  const repos = makeRepos(t);
  const f = await approvedAndWaiting(t, repos);
  git('-C', repos.repo, 'checkout', '-q', '-b', 'side');
  const g = await restart(f, repos, reviewerOf({ [tipOf(repos)]: { state: 'clean' } }));
  const before = git('-C', repos.repo, 'rev-parse', TARGET);
  g.hive.resumeApprovedMerges();
  await g.idle();
  assert.equal(git('-C', repos.repo, 'rev-parse', TARGET), before);
  assert.equal(g.get().approveAction?.infraHold?.cause, 'target-repo', 'the infra scan takes it from here');
});

// ---- What counts as a live approval ----

test('only an approval that still stands is live', () => {
  const { liveMergeApproval } = loadTs('src/shared/liveApproval.ts');
  const card = (over = {}) => ({
    id: 'c', status: 'blocked', tokens: TOKENS_FIELD, limeApproval: { head: 'a', answeredAt: '2026-11-12T02:00:00Z' },
    approveAction: { type: 'merge', q: Q, branch: BRANCH, tokensAtAsk: TOKENS_FIELD },
    humanQA: [{ q: Q, a: 'good', answeredAt: '2026-11-12T02:00:00Z' }], ...over
  });
  assert.equal(liveMergeApproval(card()), 'good');
  const dead = {
    'closed card': { status: 'done' },
    'no recorded approval': { limeApproval: undefined },
    'no merge action': { approveAction: undefined },
    'rebase owed by the worker': { approveAction: { q: Q, branch: BRANCH, pendingRebase: { attempts: 1 } } },
    'reassigned away from its branch': { approveAction: { type: 'merge', q: Q, tokensAtAsk: TOKENS_FIELD } },
    'newer ask unanswered': { approveAction: { q: 'newer?', branch: BRANCH }, humanQA: [{ q: Q, a: 'good' }, { q: 'newer?' }] },
    'answer was not a yes': { humanQA: [{ q: Q, a: 'no, redo it' }] },
    'ask withdrawn': { humanQA: [{ q: Q, a: 'good', dismissedAt: '2026-11-12T03:00:00Z' }] },
    'held by the Boss since': { approvalRequired: true, approvalHeldAt: '2026-11-12T03:00:00Z' },
    'token net now higher': { tokens: { ...TOKENS_FIELD, net: 'higher' } }
  };
  for (const [why, over] of Object.entries(dead)) assert.equal(liveMergeApproval(card(over)), undefined, why);
});

// ---- An accept that arrives after the restart ----


test('an accept after the restart merges... on the approval recorded before it', async (t) => {
  const repos = makeRepos(t, { campSuite: true });
  const f = await approvedAndWaiting(t, repos, { card: { approvalRequired: true } });
  const tip = tipOf(repos);
  const g = await restart(f, repos, reviewerOf({ [tip]: { state: 'clean' } }));
  await startupSweeps(g);
  const asks = g.get().humanQA.length;
  await acceptTip(g, repos);
  await until(() => g.get().status === 'done');
  await g.idle();
  assert.equal(g.head(), tip);
  assert.equal(g.get().humanQA.length, asks);
  assert.equal(rows(g, 'review-accept-replayed').length, 1);
});

test('a yes to "an accept merges" on a card with a video step records no approval... and the unjudged head does not land', async (t) => {
  const repos = makeRepos(t, { campSuite: true });
  const g = await answeredReviewAsk(t, repos, 'Yes', { steps: [{ title: 'video', kind: 'video' }] });
  const before = git('-C', repos.repo, 'rev-parse', TARGET);
  await acceptTip(g, repos, HIGHER);
  await g.idle();
  assert.equal(g.get().limeApproval, undefined);
  assert.equal(git('-C', repos.repo, 'rev-parse', TARGET), before);
  assert.match(JSON.stringify(g.get()), /no valid Snivy visual PASS/);
});

test('a yes to "an accept merges"... merges on the accept, with no second ask', async (t) => {
  const repos = makeRepos(t, { campSuite: true });
  const g = await answeredReviewAsk(t, repos, 'Yes');
  const tip = tipOf(repos);
  await acceptTip(g, repos, HIGHER);
  await until(() => g.get().status === 'done');
  await g.idle();
  assert.equal(g.head(), tip);
  assert.equal(g.get().humanQA.length, 1, 'no second ask');
  assert.equal(g.get().limeApproval?.head, tip);
  assert.equal(rows(g, 'review-accept-replayed').length, 1);
});

test('the accept still asks when the cost moved... since that yes, or the answer was no', async (t) => {
  const moved = makeRepos(t);
  const g = await answeredReviewAsk(t, moved, 'Yes');
  const movedBase = g.head();
  await acceptTip(g, moved, { ...HIGHER, adds: 'a prompt line' });
  assert.equal(g.head(), movedBase);
  assert.equal(rows(g, 'review-accept-replayed').length, 0);
  assert.equal(g.get().limeApproval, undefined);
  assert.equal(g.get().humanQA.length, 1, 'Camp writes Lime no second ask');
  await until(() => g.bossMail().some((m) => m.bossKind === 'approval-hold'));

  const refused = makeRepos(t);
  const h = await answeredReviewAsk(t, refused, 'No');
  const refusedBase = h.head();
  await acceptTip(h, refused, HIGHER);
  assert.equal(h.head(), refusedBase);
  assert.equal(rows(h, 'review-accept-replayed').length, 0);
  assert.equal(h.get().limeApproval, undefined);
});

// mainServices needs Electron, so the wiring and its order are read from the source.
test('startup runs the resume after the replays, and the credits timer repeats it', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'mainServices.ts'), 'utf8');
  const start = src.indexOf('function startCreditsJobBroker');
  const fn = src.slice(start, src.indexOf('\n}', start));
  assert.match(fn, /'creditsJobTimer'.*hive\.resumeApprovedMerges\(\)/);
  assert.ok(fn.lastIndexOf('hive.resumeApprovedMerges()') > fn.indexOf('hive.resumeReviewWaits()'), 'after the replays');
});
