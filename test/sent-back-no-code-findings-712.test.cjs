'use strict';
// Card task-20261222155619-712: a merge review's findings that need no commit send the card back, and the review of the
// same head judges them. The held or approved merge then goes on instead of being dropped or sent back again.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { test, floor, makeRepos, BRANCH, TARGET } = require('../test-support/approved-merge-fixture.cjs');
const { heldFloor, mergeAsks, SAME } = require('../test-support/held-ask-fixture.cjs');

const { MergeReviewer } = loadTs('src/main/mergeReview.ts');

const FINDING = 'the card has no proof of the run';
const REVIEWER = 'rev-1';

/** A merge review with one blocking finding at `head` that needs no commit, judged from the hive's verdicts file. */
async function blockingReview(f, repo, head) {
  await f.hive.ensureAgent({ id: REVIEWER, name: 'Reviewer', provider: 'claude', cwd: f.home, role: 'Code Reviewer' });
  // The card's project resolves to Camp, so its done finds the branch head.
  f.hive.setFfMergeDeps({ repos: { Camp: repo } });
  f.hive.campSuiteRunner = async () => ({ ok: true, line: '# tests 1\n# pass 1\n# fail 0' });
  const id = `${head.slice(0, 9)}#1`;
  const state = { reviews: [{ repo, head, at: 0, ok: true, findings: 1, costUsd: 0, turns: 1 }], findingList: [{ id, repo, head, text: FINDING, severity: 'blocking', noCodeChange: true }] };
  const verdicts = () => {
    try { return JSON.parse(fs.readFileSync(path.join(f.hive.root(), 'merge-review-verdicts.json'), 'utf8')); } catch { return {}; }
  };
  f.hive.setMergeReviewer(new MergeReviewer({ loadState: () => state, verdicts, enabled: () => false, repos: () => [], log: () => {} }));
  return id;
}

/** The worker's done at the sent-back head, and the review card it opens. */
async function doneAtSameHead(f) {
  f.hive.patchTask('c', { status: 'doing', assignee: 'w1', branch: BRANCH });
  await f.workerDone(`${BRANCH}: the proof is on the card`, 'c done');
  const rc = f.hive.readLedger().find((c) => c.reviewOf?.card === 'c' && c.status !== 'done');
  assert.ok(rc, `no review opened: ${JSON.stringify(f.hive.logTail(12))}`);
  return rc;
}

async function accept(f, rc, head, reviewVerdicts) {
  const outbox = path.join(f.home, 'hive', 'agents', REVIEWER, 'outbox');
  fs.mkdirSync(outbox, { recursive: true });
  const file = path.join(outbox, `report-${reviewVerdicts ? 'judged' : 'bare'}.json`);
  fs.writeFileSync(file, JSON.stringify({ to: 'boss', act: 'done', cardId: rc.id, subject: 'review', body: 'accept', review: {
    card: 'c', head, verdict: 'accept', fixes: [], escalate: false, findings: [], leftovers: [], coverage: [{ step: 1, evidence: 'read the card' }], ...(reviewVerdicts ? { reviewVerdicts } : {}), tokens: SAME
  } }));
  const old = new Date(Date.now() - 60000);
  fs.utimesSync(file, old, old);
  // The accept replays the worker's done through the outbox; the second pass lands it.
  for (let pass = 0; pass < 5; pass++) {
    await f.hive.routeSettled();
    await f.hive.campSuiteQueue;
    await f.idle();
  }
}

test('a held ask sent back for no-code findings: the same head is reviewed with them and the ask reaches Lime', async (t) => {
  const f = await heldFloor(t, { tokens: SAME, card: { assignee: 'w1', status: 'doing', humanQA: [], approvalRequired: true } });
  const id = await blockingReview(f, f.repos.repo, f.tip);
  // As settleHeldAsk stamps it: queued before any send-back.
  f.hive.patchTask('c', { heldAsk: { ...f.get().heldAsk, sentBackMark: '0:' } });
  await f.drive();
  assert.equal(f.get().sentBackHead?.noCodeChange, true, JSON.stringify(f.hive.logTail(12)));
  assert.equal(mergeAsks(f).length, 0, 'nothing reaches Lime while the findings are open');

  const rc = await doneAtSameHead(f);
  assert.deepEqual(rc.reviewOf.findings, [{ id, text: FINDING }]);
  await accept(f, rc, f.tip);
  assert.equal(f.get().reviewPassed ?? undefined, undefined, 'an accept that leaves a blocking finding unjudged is refused');

  await accept(f, rc, f.tip, { [id]: 'fixed' });
  assert.equal(f.get().reviewPassed?.head, f.tip, JSON.stringify(f.hive.logTail(12)));
  await f.drive();
  assert.equal(mergeAsks(f).length, 1, JSON.stringify(f.hive.logTail(12)));
  assert.equal(f.get().heldAsk ?? undefined, undefined);
  assert.equal(f.get().sendBacks, 1);
});

test('an approved merge blocked only by no-code findings takes a done at the same head and is not sent back again', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos, { card: { tokens: SAME } });
  const tip = f.hive.readLedger()[0].approveAction.head;
  const id = await blockingReview(f, repos.repo, tip);
  await f.answer('good');
  await f.idle();
  assert.equal(f.get().sentBackHead?.head, tip, JSON.stringify(f.hive.logTail(12)));
  assert.equal(f.get().sentBackHead?.noCodeChange, true);

  const rc = await doneAtSameHead(f);
  await accept(f, rc, tip, { [id]: 'fixed' });
  assert.equal(f.get().sendBacks, 1, JSON.stringify(f.hive.logTail(12)));
  assert.equal(f.head(), tip, `${TARGET} holds the approved head: ${JSON.stringify(f.hive.logTail(12))}`);
  assert.equal(f.get().status, 'done', f.get().notes);
});

test('an open finding that an earlier round also called real is listed once and still has to be settled', async (t) => {
  const f = await heldFloor(t, { tokens: SAME, card: { assignee: 'w1', status: 'doing', humanQA: [], approvalRequired: true } });
  const id = await blockingReview(f, f.repos.repo, f.tip);
  f.hive.patchTask('c', { heldAsk: { ...f.get().heldAsk, sentBackMark: '0:' } });
  await f.drive();
  f.hive.patchTask('c', { reviewVerdicts: { [id]: 'real' } });

  const rc = await doneAtSameHead(f);
  assert.deepEqual(rc.reviewOf.findings.map((x) => x.id), [id]);
  assert.equal(rc.description.split(`- ${id}: `).length, 2, rc.description);
  assert.match(rc.description, /Earlier rounds called these real/);
  assert.match(rc.description, /sent back with no code change/);
  await accept(f, rc, f.tip);
  assert.equal(f.get().reviewPassed ?? undefined, undefined, 'the unsettled finding refuses the accept');

  await accept(f, rc, f.tip, { [id]: 'fixed' });
  assert.equal(f.get().reviewPassed?.head, f.tip, JSON.stringify(f.hive.logTail(12)));
});
