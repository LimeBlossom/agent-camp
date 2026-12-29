'use strict';

// Card 596: once Lime fails a merge ask it cannot reach him again without new work, and no harness merge ask stays
// open that today's posting rules would refuse. Rows follow cards 1952 and wwr-lose-cinematic-goblins-fall-build.

require('../test-support/fixture-identity.cjs');

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const loadTs = require('../test-support/load-ts.cjs');
const { test, makeRepos, floor, git, commit, Q, BRANCH, TARGET } = require('../test-support/approved-merge-fixture.cjs');

const { TIERS, tierWalk, cardWalkFields } = loadTs('src/shared/modelTiers.ts');

const ASKED = '2026-12-22T09:00:00.000Z';
const SENT_BACK = '2026-12-22T10:00:00.000Z';
const BAD = "That was bad, and this card doesn't say which model worked on it";
const NO_PICTURE = 'There is no picture on this ask.';
const REVIEWER_ASK = /send it to a reviewer\?/;
// The harness ask as it was posted on 12-15: askedBy names the harness, and no cost marker is in the text.
const OLD_HARNESS_Q = '**Goblins fall: approve the merge?**\n\nThe harness held it: approval required.\n\nAnswer yes to approve.';
const BOSS_Q = '**Merge the goblin fall?**\n\nReply **good** to merge the branch.';
const DECISION_Q = 'Which design do you prefer, A or B?';
const MODELS = { top: [{ model: 'm-top' }], strong: [{ model: 'm-strong' }], medium: [{ model: 'm-medium' }], light: [{ model: 'm-light' }] };

const open = (c) => (c.humanQA ?? []).filter((e) => !e.a && !e.dismissedAt);
const headOf = (repos) => git('-C', repos.wt, 'rev-parse', 'HEAD');
const run = (model) => ({ agent: 'w1', provider: 'claude', model, effort: 'high', step: 1, session: 's-' + model, start: ASKED, end: '2026-12-22T09:30:00.000Z' });
const rows = async (f, kind) => { await f.hive.flushWrites(); return f.hive.logTail(200).filter((r) => r.kind === kind); };
const mergeSource = (repos) => ({ repo: repos.repo, worktree: repos.wt, branch: BRANCH, target: TARGET, head: headOf(repos) });
const rework = (f) => f.hive.applyTaskMessage('god-1', 'task-patch', { id: 'c', rework: { fixes: 'Fix the fall.', escalate: false } });

const holdMails = (f) => f.hive.inbox('god-1').filter((m) => m.bossKind === 'approval-hold');

let sent = 0;
async function done(f) {
  fs.writeFileSync(path.join(f.home, 'hive', 'agents', 'w1', 'outbox', 'done-596-' + (++sent) + '.json'),
    JSON.stringify({ to: 'boss', act: 'done', subject: 'c done', body: 'c done. Branch ' + BRANCH, cardId: 'c' }));
  await f.hive.routeSettled();
}

function pass(f, head, at) {
  const img = path.join(f.home, 'hive', 'research', 'c', 'review.png');
  fs.mkdirSync(path.dirname(img), { recursive: true });
  fs.writeFileSync(img, 'png');
  const sha = crypto.createHash('sha256').update(fs.readFileSync(img)).digest('hex');
  f.hive.patchTask('c', { visualVerdict: { verdict: 'PASS', by: 'snivy', head, imagePath: img, imageSha256: sha, at, question: 'Does it read?' } });
}

// ---- Fix 1: Lime's non-approval marks the head as sent back

for (const a of [BAD, 'No']) {
  test('"' + a.slice(0, 13) + '" on a merge ask marks the head sent back, and a done at that head is refused', async (t) => {
    const repos = makeRepos(t);
    const f = await floor(t, repos);
    f.answer(a);
    assert.equal(f.get().sentBackHead?.head, headOf(repos));
    await done(f);
    assert.equal((await rows(f, 'done-refused-sent-back')).length, 1);
    assert.deepEqual(open(f.get()), [], 'no ask reaches Lime');
  });
}

test('Lime failing an ask on a pool card whose worker is busy marks the head too', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos, { card: { assignment: 'pool' } });
  f.hive.writeTasks([...f.hive.tasks().tasks, { id: 'other', title: 'Other', assignee: 'w1', status: 'doing', project: 'PokeCamp', dependsOn: [], createdAt: ASKED }]);
  f.answer(BAD);
  assert.equal(f.get().sentBackHead?.head, headOf(repos));
});

test('a done with a new commit after the failed ask is not refused', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  f.answer(BAD);
  assert.ok(f.get().sentBackHead, 'the failed head is marked');
  commit(repos.wt, 'src/fix.txt', 'fix\n');
  await done(f);
  assert.deepEqual(await rows(f, 'done-refused-sent-back'), []);
});

test('a complaint about the work as well as the picture stays refused after a newer PASS', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  f.answer('No image, and there is no fire visible. Make the fire bigger.');
  const back = f.get().sentBackHead;
  assert.ok(back, 'the failed head is marked');
  pass(f, back.head, new Date(Date.parse(back.at) + 1000).toISOString());
  await done(f);
  assert.equal((await rows(f, 'done-refused-sent-back')).length, 1);
});

// ---- Fix 2: the next session is never on a lower tier than the one Lime failed

/** Every tier the card's next session may start on, best first. */
function nextTiers(card) {
  const w = cardWalkFields(card);
  return tierWalk('strong', w.difficulty, w.escalation, w.step?.kind);
}

// ---- Fix 3: open harness merge asks are rechecked at Camp start

const artAsk = (extra = {}) => ({ kind: 'splat', steps: [{ title: 'work', kind: 'splat' }], humanQA: [{ q: OLD_HARNESS_Q, askedAt: ASKED, askedBy: 'harness', ...extra }] });

test('Camp start withdraws a harness merge ask the posting rules now refuse and returns the card to its worker', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos, { action: { q: OLD_HARNESS_Q }, card: { ...artAsk(), review: { by: 'lime', requestedAt: ASKED } } });
  f.hive.recheckOpenMergeAsks();
  const c = f.get();
  assert.deepEqual(open(c), []);
  assert.equal(c.status, 'todo');
  assert.equal(c.assignee, 'w1');
  assert.equal(c.approveAction, undefined);
  assert.equal(c.review, undefined, 'no review wait is left to post it again');
  assert.match(String(c.notes), /visual PASS/i, 'the existing instruction is on the card');
  const log = await rows(f, 'merge-ask-withdrawn');
  assert.deepEqual(log.map((r) => r.id), ['c']);
  f.hive.recheckOpenMergeAsks();
  assert.equal((await rows(f, 'merge-ask-withdrawn')).length, 1, 'a second start finds nothing');
});

// ---- Fix 4: the hand-off mail names the model and the agent

test('the approval mail to the Boss names the agent and the model that did the work', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos, { action: null, card: { humanQA: [], approvalRequired: true, models: [run('claude-sonnet-5-6')] } });
  assert.equal(f.hive.routeBossHold('c', 'approval', { reason: 'approval required', source: mergeSource(repos) }), true);
  assert.deepEqual(open(f.get()), []);
  const [mail] = holdMails(f);
  assert.match(mail.body, /Model\(s\) that did this work: claude-sonnet-5-6/);
  assert.match(mail.body, /\bWorker\b/, 'the agent is named');
});

// ---- Fix 5: a rework withdraws the open merge ask; a question or junk reply closes a leftover one

for (const [name, askedBy, q, action] of [
  ['an old harness ask with no marker', 'harness', OLD_HARNESS_Q, null],
  ['a Boss ask with its merge action', 'god-1', BOSS_Q, { q: BOSS_Q }],
  ['a Boss ask whose merge action was cleared by hand', 'god-1', BOSS_Q, null],
]) {
  test('a rework withdraws ' + name, async (t) => {
    const repos = makeRepos(t);
    const f = await floor(t, repos, { action, card: { humanQA: [{ q, askedAt: ASKED, askedBy }] } });
    const r = rework(f);
    assert.equal(r.ok, true, r.reason);
    assert.deepEqual(open(f.get()), []);
    assert.equal(f.get().approveAction, undefined);
  });
}

test('a rework leaves a Boss question that is not a merge ask open', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos, { action: null, card: { humanQA: [{ q: DECISION_Q, askedAt: ASKED, askedBy: 'god-1' }] } });
  assert.equal(rework(f).ok, true);
  assert.deepEqual(open(f.get()).map((e) => e.q), [DECISION_Q]);
});

for (const a of ['?', 'Junk ask me?']) {
  test('"' + a + '" closes a merge ask left on a card already back with its worker', async (t) => {
    const repos = makeRepos(t);
    const f = await floor(t, repos, { action: null, card: { status: 'doing', sendBacks: 1, sendBackHistory: [{ answer: 'Rework c: fix the fall', when: SENT_BACK }], humanQA: [{ q: OLD_HARNESS_Q, askedAt: ASKED, askedBy: 'harness' }] } });
    f.hive.routeHumanAnswer('c', OLD_HARNESS_Q, a);
    assert.deepEqual(open(f.get()), []);
    assert.equal(f.get().status, 'doing', 'the worker keeps its card');
    assert.equal(f.bossMail().length, 1, 'the Boss reads the reply');
  });
}

// A yes/no harness ask written before the hand-off: it names no branch, so it has no approveAction, and the card stayed doing.
const YES_NO_Q = '**Goblins fall: approve the merge?**\n\nThe harness held it: approval required.\n\nAnswer yes to approve.';
async function liveYesNoAsk(t, card = {}) {
  const repos = makeRepos(t);
  const f = await floor(t, repos, { action: null, card: { status: 'doing', approvalRequired: true, humanQA: [{ q: YES_NO_Q, askedAt: '2026-12-22T11:00:00.000Z', askedBy: 'harness', answers: 'yes_no' }], models: [run('m-strong')], ...card } });
  f.hive.setModelTiersSource(() => MODELS);
  return { f, repos, q: YES_NO_Q };
}

test('"No" on a live yes/no merge ask of a doing card marks the head and keeps the tier', async (t) => {
  const { f, repos, q } = await liveYesNoAsk(t);
  // The done's own record names a worktree and no branch: enough for a head, not for a merge action.
  f.hive.patchTask('c', { testsReady: { worktree: repos.wt } });
  f.answer('No', q);
  const c = f.get();
  assert.equal(c.sentBackHead?.head, headOf(repos));
  assert.equal(c.sentBackHead.by, 'lime');
  assert.equal(c.escalation?.tier, 'strong');
  assert.deepEqual(open(c), []);
});

test('an art card held for Lime\'s look without a picture goes back to its worker, not to Lime', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos, { action: null, camp: true, card: { status: 'doing', kind: 'splat', steps: [{ title: 'work', kind: 'splat' }], branch: BRANCH, humanQA: [], approvalRequired: true, reviewPassed: { ...mergeSource(repos), by: 'reviewer', at: ASKED } } });
  assert.notEqual(f.hive.routeReviewWait('c', { cause: 'net-higher-hold', reason: 'held' }), 'lime');
  const c = f.get();
  assert.deepEqual(open(c), []);
  assert.equal(c.status, 'todo');
  assert.match(String(c.notes), /visual PASS/i);
});
