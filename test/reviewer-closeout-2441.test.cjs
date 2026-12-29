'use strict';

// Card 2441 reviewer close-out: routing and accept. Floor and design notes: test-support/reviewer-closeout-2441-fixture.cjs.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { computeWaitingOn, judgedFindingIds, owedVerdictFindings, TARGET, BRANCH, ID, REVIEWER, TOKENS, sleep, quiet, git, commit, CARD, floor } = require('../test-support/reviewer-closeout-2441-fixture.cjs');

// ---- step 1: routing -------------------------------------------------------

test('T3: a worker done opens a review card for the reviewer with card, repo, branch, head, worktree and target filled in; the Boss gets nothing', async (t) => {
  const f = await floor(t);
  const head = f.head();
  f.done();
  await f.waitReview();
  const rc = f.openReview();
  assert.equal(rc.assignee, REVIEWER);
  assert.ok((rc.related || []).includes(ID), 'the review card is related to the source card');
  assert.equal(rc.reviewOf.card, ID);
  assert.equal(fs.realpathSync(rc.reviewOf.repo), fs.realpathSync(f.repo));
  assert.equal(rc.reviewOf.branch, BRANCH);
  assert.equal(rc.reviewOf.head, head);
  assert.equal(fs.realpathSync(rc.reviewOf.worktree), fs.realpathSync(f.wt));
  assert.equal(rc.reviewOf.target, TARGET);
  assert.match(rc.description, /"review" field[\s\S]*"verdict"[\s\S]*"coverage"/, 'the review card tells the reviewer the report shape');
  const src = f.card();
  assert.equal(src.review.by, REVIEWER);
  assert.equal(src.review.head, head);
  assert.ok(computeWaitingOn(src, f.ledger()).some((w) => w.kind === 'review'), 'the source card shows a typed review wait');
  assert.equal(f.tip(), f.base, 'nothing merges before the reviewer accepts');
  assert.deepEqual(f.bossMail(), [], 'the worker done is never routed to the Boss');
});

test('T4: a tests-first done at its testsReady head goes to the reviewer, not to the Boss', async (t) => {
  const f = await floor(t);
  const head = f.head();
  const steps = [{ title: 'tests', kind: 'code' }, { title: 'implement', kind: 'code' }];
  f.hive.writeTasks([{ ...CARD, steps, testsReady: { branch: BRANCH, worktree: f.wt, head, uncovered: [] } }]);
  f.done();
  await f.waitReview();
  assert.equal(f.openReview().reviewOf.head, head);
  assert.deepEqual(f.bossMail(), [], 'the awaits-review hold no longer goes to the Boss');
});

test('T2: blocking merge-review findings send the card back to its worker with no review card and no Boss wake', async (t) => {
  const f = await floor(t, { rev: { ok: true, skipped: false, blocking: [{ text: 'missing null check in feature.txt' }], nonBlocking: [], findings: [] } });
  f.done();
  await f.settled(() => (f.card().sendBacks || 0) === 1, 'the merge-review send-back');
  await quiet(f);
  // Card 3523: the send-back is a pool card; its author is the hint.
  assert.ok(!f.card().assignee);
  assert.equal(f.card().preferredAssignee, 'w1');
  assert.equal(f.reviewCards().length, 0, 'the reviewer is not spent on a head merge review already refused');
  assert.deepEqual(f.bossMail(), []);
});

test('T3b: a merge review that fails still opens the review card; the Boss is not mailed', async (t) => {
  const f = await floor(t, { rev: { ok: false, skipped: false, blocking: [], nonBlocking: [], findings: [], error: 'timed out' } });
  f.done();
  await f.waitReview();
  assert.deepEqual(f.bossMail(), []);
});

test('T23: a done with nothing to merge is reviewed and an accept closes it with no merge', async (t) => {
  const f = await floor(t, { noBranch: true, card: { kind: 'research', steps: [{ title: 'write up', kind: 'research' }] } });
  f.done();
  await f.waitReview();
  f.report(f.accept());
  await f.settled(() => f.card().status === 'done', 'the close');
  assert.equal(f.tip(), f.base);
  assert.deepEqual(f.bossMail(), []);
});

test('T23b: a done that names an unmerged branch is never closed as nothing to merge on an accept', async (t) => {
  const f = await floor(t, { card: { branch: undefined } });
  const head = f.head();
  f.done();
  await f.waitReview();
  f.report(f.accept());
  await f.settled(() => f.card().status === 'done' || f.tip() !== f.base, 'the close or the merge');
  await quiet(f);
  assert.notEqual(f.card().result, 'The reviewer (' + REVIEWER + ') accepted; nothing to merge.', 'not closed over the unmerged branch');
  assert.equal(git('-C', f.repo, 'merge-base', '--is-ancestor', head, TARGET) === '', true, 'the accepted branch landed on the target');
});

// ---- step 2: accept --------------------------------------------------------

test('T5: a reviewer accept merges and closes the card with no Boss message, recording the reviewer\'s Coverage and Tokens', async (t) => {
  const f = await floor(t);
  const head = f.head();
  f.done();
  await f.waitReview();
  f.report(f.accept());
  await f.settled(() => f.card().status === 'done', 'the close after merge');
  await quiet(f);
  const c = f.card();
  assert.equal(git('-C', f.repo, 'merge-base', '--is-ancestor', head, TARGET) === '', true, 'the reviewed head is on the target');
  assert.equal(c.reviewReport.head, head, 'the accepted report names the merged head');
  assert.deepEqual(c.coverage, [{ step: 1, evidence: 'feature.txt added' }]);
  assert.equal(c.tokens.net, 'same');
  assert.equal(c.reviewReport.by, REVIEWER);
  assert.ok(f.reviewCards().every((rc) => rc.status === 'done'), 'the review card is closed');
  assert.deepEqual(f.bossMail(), [], 'no Boss wake for an accepted, merged card');
  assert.ok(f.bossDigest().length <= 1, 'at most one digest line');
});

test('T5b: merge-review findings reach the review card and the reviewer\'s verdicts are recorded as the reviewer\'s', async (t) => {
  const finding = { id: 'aaaaaaaaa#1', text: 'feature.txt has no newline guard' };
  const f = await floor(t, { rev: { ok: true, skipped: false, blocking: [], nonBlocking: [finding], findings: [finding] } });
  f.done();
  await f.waitReview();
  assert.ok(JSON.stringify(f.openReview().reviewOf.findings || []).includes(finding.id), 'the review card lists the finding');
  f.report(f.accept({ reviewVerdicts: { [finding.id]: 'false' } }));
  await f.settled(() => f.card().status === 'done', 'the close');
  assert.equal(f.card().reviewVerdicts[finding.id], 'false');
  assert.equal(f.card().reviewVerdictsBy, REVIEWER);
});

test('T5c: the reviewer\'s accept writes its verdicts to merge-review-verdicts.json, so no finding stays owed after the merge', async (t) => {
  const finding = { id: 'bbbbbbbbb#1', text: 'feature.txt is never read back' };
  const f = await floor(t, { rev: { ok: true, skipped: false, blocking: [], nonBlocking: [finding], findings: [finding] } });
  const root = path.join(f.home, 'hive');
  fs.writeFileSync(path.join(root, 'merge-review-scorecard.json'), JSON.stringify([{ ...finding, head: f.head() }]));
  f.done();
  await f.waitReview();
  assert.equal(owedVerdictFindings(f.card(), judgedFindingIds(root)).length, 1, 'the finding is owed before the review');
  f.report(f.accept({ reviewVerdicts: { [finding.id]: 'false' } }));
  await f.settled(() => f.card().status === 'done', 'the close');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, 'merge-review-verdicts.json'), 'utf8')), { [finding.id]: { verdict: 'false' } });
  assert.deepEqual(owedVerdictFindings(f.card(), judgedFindingIds(root)), [], 'no verdict is owed once the reviewer judged it');
  assert.deepEqual(f.bossMail(), []);
});

test('T6: an accept for a head the branch has moved past merges nothing and asks the worker for a done at the tip', async (t) => {
  const f = await floor(t);
  f.done();
  await f.waitReview();
  const reviewed = f.head();
  commit(f.wt, 'later.txt', 'later\n');
  f.report(f.accept({ head: reviewed }));
  await f.settled(() => f.reviewCards().length > 0 && f.reviewCards().every((rc) => rc.status === 'done') && f.card().status === 'todo', 'the stale review card to close');
  await quiet(f);
  assert.equal(f.tip(), f.base, 'nothing merged');
  assert.notEqual(f.card().status, 'done');
  // Card 2478: the instruction is on the card (todo, fresh session), not in the worker's inbox.
  assert.ok(/send a done/i.test(String(f.card().notes)) && String(f.card().notes).includes(f.head().slice(0, 7)), 'the card tells the worker to send a done at the tip');
  assert.equal(f.card().status, 'todo');
  assert.deepEqual(f.bossMail(), []);
});

test('T7a: an accept on a card whose close needs Lime holds the merge and hands the approval to the Boss in one mail, with no Lime ask', async (t) => {
  const f = await floor(t, { card: { approvalRequired: true } });
  f.done();
  await f.waitReview();
  assert.deepEqual(f.bossMail(), [], 'the reviewer sees it before the Boss hears of it');
  f.report(f.accept());
  await f.settled(() => !!f.card().approvalHandoff?.to, 'the approval mail');
  await quiet(f);
  assert.equal(f.bossMail().length, 1);
  assert.ok(!f.card().humanQA?.length, 'Camp writes no ask');
  assert.equal(f.tip(), f.base);
  const kinds = computeWaitingOn(f.card(), f.ledger()).map((w) => w.kind);
  assert.ok(kinds.includes('boss-triage') && !kinds.includes('lime'), 'the card waits on the Boss: ' + kinds.join());
});

test('T7b: an accept whose Tokens net is higher goes to the Boss for Lime\'s approval in one mail, with no Lime ask', async (t) => {
  const f = await floor(t);
  f.done();
  await f.waitReview();
  f.report(f.accept({ tokens: { net: 'higher', adds: 'a reviewer session per review', removes: 'nothing', payer: 'worker', reason: 'fixture' } }));
  await f.settled(() => !!f.card().approvalHandoff?.to, 'the approval mail');
  await quiet(f);
  assert.equal(f.bossMail().length, 1);
  assert.match(JSON.stringify(f.bossMail()[0]), /a reviewer session per review/, 'the mail states the token cost');
  assert.equal(f.card().approvalRequired, true);
  assert.ok(!f.card().humanQA?.length, 'Camp writes no ask');
  assert.equal(f.tip(), f.base);
});

test('T7c: a card Lime already approved still waits for the reviewer\'s accept before it merges', async (t) => {
  const f = await floor(t, { card: { tokens: { ...TOKENS, net: 'higher', adds: 'a reviewer session per review', limeApproval: 'yes, 12-08 17:00 CST' } } });
  const head = f.head();
  f.done();
  await f.waitReview();
  await quiet(f);
  assert.equal(f.tip(), f.base, 'Lime\'s approval does not stand in for the review');
  f.report(f.accept({ tokens: { ...TOKENS, net: 'higher', adds: 'a reviewer session per review' } }));
  await f.settled(() => f.card().status === 'done', 'the close after the accept');
  assert.equal(git('-C', f.repo, 'merge-base', '--is-ancestor', head, TARGET), '');
  assert.deepEqual(f.bossMail(), []);
});

test('T8a: a merge failure the worker cannot fix after an accept mails the Boss once', async (t) => {
  const f = await floor(t);
  f.done();
  await f.waitReview();
  const report = f.accept();
  fs.renameSync(f.repo, f.repo + '-moved');
  f.report(report);
  await f.settled(() => f.bossMail().length > 0, 'the merge-failure mail');
  await quiet(f);
  assert.equal(f.bossMail().length, 1);
  assert.notEqual(f.card().status, 'done');
});

test('T8b: a Camp suite that is red only on the base is no regression: the merge lands, the card closes, the Boss is never woken', async (t) => {
  const f = await floor(t, { failing: true });
  f.done();
  await f.waitReview();
  f.report(f.accept());
  // The earlier wait matched the "queued for the Camp suite" note on the card (status todo, /suite/) and asserted the tip
  // before the run ended, so it passed or failed on how fast the merge landed. The run's end is the only fixed point.
  await f.settled(() => f.card().status === 'done', 'the close after the suite run');
  await quiet(f);
  assert.notEqual(f.tip(), f.base, 'the branch merged: bad.test.cjs is red on the base too');
  assert.deepEqual(f.bossMail(), []);
});
