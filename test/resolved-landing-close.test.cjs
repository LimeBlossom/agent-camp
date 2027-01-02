'use strict';

// Card 905: the gate resolved a rebase conflict and landed the accepted head A as B, recorded as {sha: B, source: A}. The close
// read only sha, refused the card as unlanded, and the Boss's close queued the suite again (card 592, 8f5afdcb9 -> 1f3d9f47).

require('../test-support/fixture-identity.cjs');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { CARD, TOKENS, git, floor, addCommit } = require('../test-support/accepted-review-5582-fixture.cjs');
const { logText } = require('../test-support/hive-log.cjs');
const loadTs = require('../test-support/load-ts.cjs');

const { verdictsLanded } = loadTs('src/main/verdictsReady.ts');
const { defaultGit } = loadTs('src/main/harnessFfMergeRepo.ts');

const BRANCH = `tepig/${CARD}`;
const TARGET = 'lime/local';

/** A is accepted on the branch; B, its conflict-resolved landing with other content, is on the target. */
async function resolved(t, { record = true } = {}) {
  const f = await floor(t);
  const a = addCommit(f.repo, BRANCH, 'hazard.txt');
  fs.writeFileSync(path.join(f.repo, 'hazard.txt'), 'resolved\n');
  git(f.repo, 'add', 'hazard.txt');
  git(f.repo, 'commit', '-qm', 'hazard.txt, resolved onto the target');
  const b = git(f.repo, 'rev-parse', 'HEAD');
  const link = { sha: b, repo: f.repo, target: TARGET, source: a };
  const card = (over = {}) => ({
    ...f.card(), assignee: 'tepig', branch: BRANCH, steps: [{ title: 'implement', kind: 'code' }], stepsDone: [], coverage: [{ step: 1, evidence: 'the diff' }],
    reviewHistory: [{ round: 1, verdict: 'accept', head: a, repo: f.repo, branch: BRANCH, target: TARGET, by: 'sprig' }],
    reviewPassed: { repo: f.repo, worktree: '', branch: BRANCH, target: TARGET, head: a }, replayedHead: a,
    merges: record ? [link] : [], ...over
  });
  f.hive.writeTasks([card()]);
  return { ...f, a, b, link, put: (over) => f.hive.writeTasks([card(over)]) };
}

const rows = (f, kind) => { f.hive.flushWritesSync(); return logText(f.hive).split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r.kind === kind); };

test('a merge record whose source is the accepted head closes the card as landed', async (t) => {
  const f = await resolved(t);
  assert.equal(f.hive.closeReplayedReviewDone(CARD, f.b, TARGET, true), 'closed', JSON.stringify(rows(f, 'accept-not-landed')));
  assert.equal(f.card().status, 'done');
});

test('a merge record with another source does not', async (t) => {
  const f = await resolved(t);
  f.put({ merges: [{ ...f.link, source: f.tip }] });
  assert.equal(f.hive.closeReplayedReviewDone(CARD, f.b, TARGET, true), 'refused');
  assert.equal(f.card().status, 'blocked');
});

test('an accepted commit added after the merged head still holds the close', async (t) => {
  const f = await resolved(t);
  const c = addCommit(f.repo, BRANCH, 'later.txt');
  f.put({ reviewHistory: [{ round: 2, verdict: 'accept', head: c, repo: f.repo, branch: BRANCH, target: TARGET, by: 'sprig' }], reviewPassed: { repo: f.repo, worktree: '', branch: BRANCH, target: TARGET, head: c }, replayedHead: c });
  assert.equal(f.hive.closeReplayedReviewDone(CARD, f.b, TARGET, true), 'refused');
  assert.equal(f.card().status, 'blocked');
});

/** The Boss closes the card from his outbox, the way the harness receives it. */
function bossCloses(f) {
  const outbox = path.join(f.hive.root(), 'agents', 'god', 'outbox');
  fs.mkdirSync(path.join(outbox, '.receipts'), { recursive: true });
  fs.writeFileSync(path.join(outbox, 'edit-close.json'), JSON.stringify({ to: 'harness', act: 'task-patch', receiptId: 'edit-close', body: { id: CARD, status: 'done', tokens: TOKENS, result: 'ok' } }));
  f.hive.routeOnce();
}

function countQueued(f) {
  const queued = [];
  f.hive.queueCampSuite = (plan) => { queued.push(plan); };
  return queued;
}

test('a Boss close of a card whose accepted head landed that way queues no second suite run', async (t) => {
  const f = await resolved(t);
  const queued = countQueued(f);
  bossCloses(f);
  assert.equal(queued.length, 0, 'the suite was queued again');
  assert.equal(f.card().status, 'done', JSON.stringify(f.card()));
  assert.equal(git(f.repo, 'rev-parse', TARGET), f.b, 'nothing re-merged');
});

test('a Boss close with a commit added after the merged head still queues its suite run', async (t) => {
  const f = await resolved(t);
  addCommit(f.repo, BRANCH, 'later.txt');
  const queued = countQueued(f);
  bossCloses(f);
  assert.equal(queued.length, 1);
});

test('a second run already queued is dropped once the merge of its head is recorded', async (t) => {
  const f = await resolved(t, { record: false });
  let runs = 0;
  f.hive.campSuiteRunner = async () => { runs += 1; return { ok: true, line: '# tests 1\n# pass 1\n# fail 0' }; };
  bossCloses(f);
  assert.equal(rows(f, 'suite-queued').length, 1, 'the close queued one run');
  // The first run lands while the second waits its turn.
  f.hive.recordCardMerge(CARD, f.link);
  await f.hive.campSuiteQueue;
  assert.equal(runs, 0);
  assert.equal(rows(f, 'suite-started').length, 0, 'the queued run still started');
  assert.deepEqual(rows(f, 'suite-queue-state-dropped').map((r) => r.landed), [f.b]);
  assert.equal(git(f.repo, 'rev-parse', TARGET), f.b, 'nothing re-merged');
  assert.equal(f.card().status, 'done', JSON.stringify(f.card()));
  assert.equal(f.card().closeMerge?.state, 'merged', JSON.stringify(f.card().closeMerge));
});

test("a worker done's queued run is dropped the same way and the done is not held", async (t) => {
  const f = await resolved(t, { record: false });
  f.put({ status: 'doing' });
  let runs = 0;
  f.hive.campSuiteRunner = async () => { runs += 1; return { ok: true, line: '# tests 1\n# pass 1\n# fail 0' }; };
  const outbox = path.join(f.hive.root(), 'agents', 'tepig', 'outbox');
  fs.mkdirSync(outbox, { recursive: true });
  const file = path.join(outbox, 'done.json');
  fs.writeFileSync(file, JSON.stringify({ to: 'boss', act: 'done', cardId: CARD, subject: `${CARD} done`, body: `Branch: ${BRANCH}\nTokens: net: same because only feature code changed.` }));
  // The merge is recorded as the done's run queues, before that run's turn.
  const queue = f.hive.queueCampSuite.bind(f.hive);
  f.hive.queueCampSuite = (...args) => { queue(...args); f.hive.recordCardMerge(CARD, f.link); };
  f.hive.routeOnce();
  await f.hive.routeSettled();
  await f.hive.campSuiteQueue;
  await f.hive.routeSettled();
  assert.equal(rows(f, 'suite-queued').length, 1, 'the done queued once');
  assert.equal(runs, 0);
  assert.deepEqual(rows(f, 'suite-queue-state-dropped').filter((r) => r.landed).map((r) => r.landed), [f.b]);
  assert.equal(fs.existsSync(file), false, 'the done is still waiting in the outbox');
  assert.equal(git(f.repo, 'rev-parse', TARGET), f.b, 'nothing re-merged');
});

test("a queued run for a separate clone's newer commit is not dropped", async (t) => {
  const f = await resolved(t, { record: false });
  f.put({ status: 'doing' });
  const clone = path.join(path.dirname(f.repo), 'clone');
  git(f.repo, 'clone', '-q', f.repo, clone);
  git(clone, 'checkout', '-q', BRANCH);
  fs.writeFileSync(path.join(clone, 'later.txt'), 'later\n');
  git(clone, 'add', 'later.txt');
  git(clone, 'commit', '-qm', 'later.txt');
  f.hive.campSuiteRunner = async () => ({ ok: true, line: '# tests 1\n# pass 1\n# fail 0' });
  const outbox = path.join(f.hive.root(), 'agents', 'tepig', 'outbox');
  fs.mkdirSync(outbox, { recursive: true });
  fs.writeFileSync(path.join(outbox, 'done.json'), JSON.stringify({ to: 'boss', act: 'done', cardId: CARD, subject: `${CARD} done`, body: `Branch: ${BRANCH}\nWorktree: ${clone}\nTokens: net: same because only feature code changed.` }));
  const queue = f.hive.queueCampSuite.bind(f.hive);
  const queued = [];
  f.hive.queueCampSuite = (plan, ...rest) => { queued.push(plan); queue(plan, ...rest); f.hive.recordCardMerge(CARD, f.link); };
  f.hive.routeOnce();
  await f.hive.routeSettled();
  await f.hive.campSuiteQueue;
  await f.hive.routeSettled();
  assert.equal(queued[0]?.candidate, git(clone, 'rev-parse', 'HEAD'), 'the queued run is for the clone commit');
  assert.deepEqual(rows(f, 'suite-queue-state-dropped').filter((r) => r.landed), []);
  assert.ok(rows(f, 'suite-started').length, 'the clone commit was never taken up');
});

test('the verdicts-recorded mail names a missing accepted head, and only then', async (t) => {
  const f = await resolved(t, { record: false });
  for (const [source, missing] of [[f.tip, true], [f.a, false]]) {
    const card = {
      ...f.card(), replayedHead: undefined, merges: [{ ...f.link, source }], mergeReview: { findings: [{ id: 'f1', text: 'one' }] },
      reviewVerdictsBy: 'rowlet', reviewVerdicts: { f1: { verdict: 'fixed' } }
    };
    const sent = [];
    verdictsLanded.call({
      ffMergeDeps: { git: defaultGit },
      registry: () => ({ agents: { rowlet: { id: 'rowlet', role: 'Code Reviewer' } }, godId: 'god' }),
      tasks: () => ({ tasks: [card] }),
      cardRecord: () => card,
      reviewFindingIdsOf: () => ['f1'],
      closeAfterMerge: () => 'boss',
      appendLog() {},
      patchTask: () => true,
      send: (m) => sent.push(m)
    }, CARD);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].body.includes(`did not find accepted head ${f.a.slice(0, 9)} on ${TARGET}`), missing, sent[0].body);
  }
});

test('a refused close names the accepted head the target lacks', async (t) => {
  const f = await resolved(t, { record: false });
  const mails = [];
  const send = f.hive.send.bind(f.hive);
  f.hive.send = (m, ...rest) => { mails.push(m); return send(m, ...rest); };
  f.hive.recordAutoMergeSuccess('tepig', 'god', { repo: f.repo, branch: BRANCH, head: f.b, target: TARGET, testLine: '# pass 1', cardId: CARD });
  const notice = mails.find((m) => String(m.subject).includes('auto-merged'));
  assert.ok(notice, JSON.stringify(mails.map((m) => m.subject)));
  assert.ok(notice.body.includes(`did not find accepted head ${f.a.slice(0, 9)} on ${TARGET}`), notice.body);
});
