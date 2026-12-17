'use strict';

// Card 2441 reviewer close-out: reports in the body, real archived verdicts. Floor and design notes: test-support/reviewer-closeout-2441-fixture.cjs.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { HiveManager, ID, REVIEWER, quiet, git, commit, floor } = require('../test-support/reviewer-closeout-2441-fixture.cjs');

// ---- card 3393: reports carried only in the body (no top-level cardId or review) ------------------

const BODY_FORMS = {
  'REVIEW_JSON line inside prose': (rc, r) => 'Verdict: ' + r.verdict + '. Reviewed by diff.\nREVIEW_JSON: ' + JSON.stringify(r),
  'body JSON {review}': (rc, r) => JSON.stringify({ review: r }),
  'body JSON {cardId, review}': (rc, r) => JSON.stringify({ cardId: rc.id, review: r })
};
for (const [name, make] of Object.entries(BODY_FORMS)) {
  test('T3393: ' + name + ' accept merges and closes with no Boss mail; coverage steps may be labelled', async (t) => {
    const f = await floor(t);
    f.done();
    await f.waitReview();
    const rc = f.openReview();
    const r = f.accept({ coverage: [{ step: '1 work: add feature', evidence: 'feature.txt added' }] });
    const dir = path.join(f.home, 'hive', 'agents', REVIEWER, 'outbox');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'm-body.json'), JSON.stringify({ to: 'boss', act: 'done', subject: 'review ' + ID + ': ACCEPT', body: make(rc, r) }));
    f.hive.routeOnce();
    await f.settled(() => f.card().status === 'done', 'the accept to close the card');
    assert.notEqual(f.tip(), f.base, 'the branch merged');
    assert.equal(f.reviewCards().every((c) => c.status === 'done'), true);
    assert.deepEqual(f.bossMail(), []);
  });
}

test('T3393b: a send_back carried in the body reworks the worker with no Boss mail', async (t) => {
  const f = await floor(t);
  f.done();
  await f.waitReview();
  const rc = f.openReview();
  const dir = path.join(f.home, 'hive', 'agents', REVIEWER, 'outbox');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'm-body.json'), JSON.stringify({ to: 'boss', act: 'done', subject: 'review ' + ID + ': SEND BACK', body: JSON.stringify({ cardId: rc.id, review: f.sendBack() }) }));
  f.hive.routeOnce();
  await f.settled(() => (f.card().sendBacks || 0) === 1, 'the send-back');
  assert.deepEqual(f.bossMail(), []);
});

// ---- card 4166: the real archived reviewer verdicts, replayed through the closeout path ------------------
// Each fixture is a reviewer done as the Boss once received it as plain mail (no typed review, body only). Real card
// ids and heads are rewritten to the floor's card and branch tip; the coverage steps are kept verbatim, so the floor
// card gets one step per coverage entry.

// Inline, not a fixtures dir: the red-on-base check runs the test file alone against the base.
// Source: hive/agents/god/inbox/.done/send-{c9bd74a4,140fe704,4844c5bd,fa26736f}*.json (reviewer dones sent to the Boss 12-09/12-10).
const REAL_MSGS = {
  "2491-json-body-review.json": {
    "subject": "review task-20261208234002-2491 @61964fd: ACCEPT (round 2, tests step)",
    "body": "{\"review\":{\"card\":\"task-20261208234002-2491\",\"head\":\"61964fdf2a76c77049fddfb1bfc2ddd31be1a448\",\"verdict\":\"accept\",\"fixes\":[],\"escalate\":false,\"coverage\":[{\"step\":\"1 code: tests\",\"evidence\":\"61964fdf2 adds KillScrapTests.Total_BossNode_PaysNothing_IncludingAddsSpawnedInTheFight: FuzzClaw+Bull+boss Bull with bossNode:true must be 0 (non-vacuous: current rule would give 9). Red is CS1739, an expected compile red for the new param; diff is 14 lines in Core.Tests only.\"},{\"step\":\"2 code: implement\",\"evidence\":\"Not yet done; worker brief lists the plan (Total bossNode param, RunController.EmitBattleEnded passes it, doc edits at KillScrap.cs:12/21/35). Wiring has no test; worker flagged it in uncovered.\"}],\"tokens\":{\"net\":\"same\",\"adds\":\"none\",\"removes\":\"none\",\"payer\":\"worker\",\"reason\":\"Core scoring rule only, no Camp turns/mails/prompts\"},\"leftovers\":[{\"title\":\"Decide whether ShownFor corpse popup hides adds on a boss node\",\"scenario\":\"archived finding: a real input gives the wrong result today\"},{\"title\":\"Decide whether BattleSimulator BattleResult.KillScrap should thread bossNode\",\"scenario\":\"archived finding: a real input gives the wrong result today\"}],\"reviewVerdicts\":{\"53a14085c#5\":\"real\"},\"note\":\"The round-1 helper brief claimed the branch and sha were absent; they exist (commit verified). That send_back was invalid and is superseded.\"}}"
  },
  "3861-json-body-cardid-review.json": {
    "subject": "review 3861 @51abed3: ACCEPT",
    "body": "{\"cardId\":\"task-20261210061807-rvrw9r\",\"review\":{\"card\":\"task-20261210120505-3861\",\"head\":\"51abed3bcb9b5fb6d0e8f857934d39090190900f\",\"verdict\":\"accept\",\"fixes\":[],\"escalate\":false,\"coverage\":[{\"step\":1,\"evidence\":\"test/worker-tools-2480.test.cjs: new test 'finish_card for card B from a worktree on card A branch refuses...' asserts isError, message, no commit, no outbox files, nothing sent\"},{\"step\":2,\"evidence\":\"workerTools.ts finishCard: branchCarries/typed branch/resolvedBranch check placed before dirty check, commit and patch queue; refusal ends 'Nothing was committed or sent.'; worker-tools-2480 14/14 re-run by me at 51abed3\"}],\"tokens\":{\"net\":\"same\",\"adds\":\"none\",\"removes\":\"none\",\"payer\":\"none\",\"reason\":\"one local branch check in a tool; no turns, wakes or mails added\"},\"leftovers\":[],\"reviewVerdicts\":{}}}"
  },
  "lo3dkx-json-body-cardid-review.json": {
    "subject": "Review accept: task-20261209233324-lo3dkx @ 4368831",
    "body": "{\"cardId\":\"task-20261210060540-rvxrd7\",\"review\":{\"card\":\"task-20261209233324-lo3dkx\",\"head\":\"436883173d29af46b1e8260c71c2e3e9fae5def6\",\"verdict\":\"accept\",\"fixes\":[],\"escalate\":false,\"coverage\":[{\"step\":1,\"evidence\":\"test/design-review-real-hive.test.cjs: 4 tests on a real HiveManager (sendDesignBack->applyRework reopen/notes/sendBacks, blocking review through createDesignReview, refusals no such card/not recipient/card is done, refused send-back notifies Boss). I ran it at 4368831: 4 pass, 0 fail.\"},{\"step\":2,\"evidence\":\"Test-only change by design (pin lane, green on base); one file, 97 insertions, no src change. Card title names followUpFromDesignReview which does not exist; the real symbols sendDesignBack/createDesignReview are what is covered.\"}],\"tokens\":{\"net\":\"same\",\"adds\":\"none\",\"removes\":\"none\",\"payer\":\"none\",\"reason\":\"test-only, no model turns, wakes or mails\"},\"leftovers\":[{\"title\":\"Test createDesignReview clean/passed path (advance) against a real HiveManager\",\"scenario\":\"archived finding: a real input gives the wrong result today\"}],\"reviewVerdicts\":{}}}"
  },
  "lomfki-review-json-line.json": {
    "subject": "review lomfki @f9ed8bd: ACCEPT",
    "body": "Verdict: ACCEPT. Reviewed by diff only (git show -w); not compiled or run (Unity not launched). Iterator try/finally with yield and no catch is valid C#; an exception in the body runs the finally inline, so the reset holds. ReplayRenderer uses OnDestroy rather than finally (only reachable on object destroy), acceptable. Compile via broker still owed.\nREVIEW_JSON: {\"card\":\"task-20261208202209-lomfki\",\"head\":\"f9ed8bdb305d8919933e2573f91f97a0503a06b7\",\"verdict\":\"accept\",\"fixes\":[],\"escalate\":false,\"coverage\":[{\"step\":\"FireBoltCapture: reset in finally\",\"evidence\":\"f9ed8bdb: Start body wrapped in try/finally; contact hoisted above try so the Exit after finally still sees it\"},{\"step\":\"TrashHeapCinematicCapture: reset in finally\",\"evidence\":\"f9ed8bdb: HEAP_CINE_VIDEO branch in try/finally; yield inside try/finally is legal C# (no catch), Exit stays after finally\"},{\"step\":\"UnitFullResCapture: reset in finally\",\"evidence\":\"f9ed8bdb: try opens after Time.captureFramerate set, covers the Fail yield-break and Exit paths; braces balance (extra close ends Start)\"},{\"step\":\"ReplayRenderer: reset\",\"evidence\":\"f9ed8bdb: new OnDestroy (no duplicate in file) unsubscribes and resets; Quit already reset. Covers play-mode exit after an exception, not a literal finally\"}],\"tokens\":{\"net\":\"same\",\"adds\":\"none\",\"removes\":\"none\",\"payer\":\"worker\",\"reason\":\"editor capture harness code only, no Camp flow change\"},\"leftovers\":[{\"title\":\"Compile check of the four capture files via the Poke Camp broker (owed by worker, not run in this review)\",\"scenario\":\"archived finding: a real input gives the wrong result today\"},{\"title\":\"BattleUiCapture captureFramerate sites outside this card: confirm all reset in finally\",\"scenario\":\"archived finding: a real input gives the wrong result today\"}],\"reviewVerdicts\":{}}"
  }
};
const REAL = Object.keys(REAL_MSGS);

function replayReal(file, rc, head) {
  const raw = REAL_MSGS[file];
  const realCard = /task-\d{14}-[a-z0-9]+/.exec(raw.body.match(/"card"\s*:\s*"([^"]+)"/)[1])[0];
  const realHead = raw.body.match(/"head"\s*:\s*"([0-9a-f]{40})"/)[1];
  const reviewCardId = (raw.body.match(/"cardId"\s*:\s*"([^"]+)"/) || [])[1];
  let body = raw.body.split(realHead).join(head).split(realCard).join(ID);
  if (reviewCardId) body = body.split(reviewCardId).join(rc.id);
  const subject = raw.subject.replace(realCard, ID).replace(/@[0-9a-f]{7}/, '@' + head.slice(0, 7));
  return { subject, body };
}

for (const file of REAL) {
  test('T4166: real archived verdict ' + file + ' is handled by the harness closeout with no Boss mail', async (t) => {
    const raw = REAL_MSGS[file];
    const n = (raw.body.match(/"evidence"/g) || []).length;
    // The merge review's findings named by the verdict exist on the floor, as they did when the reviewer judged them.
    const findings = Object.keys(JSON.parse(raw.body.slice(raw.body.indexOf('{'), raw.body.lastIndexOf('}') + 1)).review?.reviewVerdicts || {}).map((id) => ({ id, text: 'finding ' + id }));
    const rev = { ok: true, skipped: false, blocking: [], nonBlocking: findings, findings };
    const f = await floor(t, { rev, card: { steps: Array.from({ length: n }, (_, i) => ({ title: 'step ' + (i + 1), kind: 'code' })) } });
    f.done();
    await f.waitReview();
    const rc = f.openReview();
    const m = replayReal(file, rc, f.head());
    const dir = path.join(f.home, 'hive', 'agents', REVIEWER, 'outbox');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'm-real.json'), JSON.stringify({ to: 'boss', act: 'done', subject: m.subject, body: m.body }));
    f.hive.routeOnce();
    if (findings.length) {
      // 2491's accept judges a finding "real" with no missed flag or follow-up card; the live rule refuses that,
      // so the harness answers the reviewer (no Boss mail) and the review card stays open.
      await f.settled(() => f.inbox(REVIEWER).some((x) => /a real finding needs missed:true, or its follow-up card with an outOfScope reason/.test(x.body || '')), 'the refusal to the reviewer');
      assert.equal(f.tip(), f.base);
      assert.deepEqual(f.bossMail(), []);
      return;
    }
    await f.settled(() => f.card().status === 'done', 'the real accept to close the card');
    assert.notEqual(f.tip(), f.base, 'the branch merged');
    assert.equal(f.reviewCards().every((c) => c.status === 'done'), true);
    assert.deepEqual(f.bossMail(), []);
  });
}

// An unnumbered coverage label that names no step title is credited by list position.
test('T4166: typed accept with unnumbered labels that name no step is credited by position', async (t) => {
  const f = await floor(t, { card: { steps: [{ title: 'step 1', kind: 'code' }, { title: 'step 2', kind: 'code' }] } });
  f.done();
  await f.waitReview();
  f.report(f.accept({ coverage: [{ step: 'implement: wiring', evidence: 'feature.txt added' }, { step: 'tests: unit', evidence: 'ok.test.cjs ran' }] }));
  await f.settled(() => f.card().status === 'done', 'the position-credited accept to close the card');
  assert.notEqual(f.tip(), f.base);
  assert.deepEqual(f.bossMail(), []);
});

// lo39wz: a label that names another step's title sits in the wrong slot, so position must not credit it.
test('lo39wz: typed accept whose unnumbered labels name the wrong steps is refused to the reviewer and nothing merges', async (t) => {
  const f = await floor(t, { card: { steps: [{ title: 'Write failing tests', kind: 'code' }, { title: 'Wire the feature', kind: 'code' }] } });
  f.done();
  await f.waitReview();
  f.report(f.accept({ coverage: [{ step: 'Wire the feature: done', evidence: 'feature.txt added' }, { step: 'write failing tests', evidence: 'ok.test.cjs ran' }] }));
  await f.settled(() => f.inbox(REVIEWER).some((x) => /names step 2/.test(x.body || '')), 'the refusal naming the swapped step');
  assert.equal(f.tip(), f.base);
  assert.notEqual(f.card().status, 'done');
});

test('T4166: typed accept missing a step is refused to the reviewer and nothing merges', async (t) => {
  const f = await floor(t, { card: { steps: [{ title: 'step 1', kind: 'code' }, { title: 'step 2', kind: 'code' }] } });
  f.done();
  await f.waitReview();
  f.report(f.accept({ coverage: [{ step: '1 tests', evidence: 'ok.test.cjs ran' }] }));
  await f.settled(() => f.inbox(REVIEWER).some((x) => /coverage|step/i.test(x.body || '')), 'the refusal naming the missing step');
  await quiet(f);
  assert.equal(f.tip(), f.base);
  assert.notEqual(f.card().status, 'done');
});
