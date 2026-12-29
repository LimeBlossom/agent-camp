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

test('a complaint only about missing evidence returns at the same head once a newer Snivy PASS exists', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  f.answer(NO_PICTURE);
  const back = f.get().sentBackHead;
  assert.ok(back, 'the failed head is marked');
  pass(f, back.head, new Date(Date.parse(back.at) - 1000).toISOString());
  await done(f);
  assert.equal((await rows(f, 'done-refused-sent-back')).length, 1, 'a PASS older than the answer changes nothing');
  pass(f, back.head, new Date(Date.parse(back.at) + 1000).toISOString());
  await done(f);
  assert.equal((await rows(f, 'done-refused-sent-back')).length, 1, 'the newer PASS lets the same head back');
});

// ---- Fix 2: the next session is never on a lower tier than the one Lime failed

/** Every tier the card's next session may start on, best first. */
function nextTiers(card) {
  const w = cardWalkFields(card);
  return tierWalk('strong', w.difficulty, w.escalation, w.step?.kind);
}

for (const [name, a, want] of [['keeps at least the failed tier', BAD, 'strong'], ['goes one tier up when he asks for a stronger agent', 'The fire is not visible. Give this to a stronger agent.', 'top']]) {
  test('the session after a failed ask ' + name, async (t) => {
    const repos = makeRepos(t);
    const f = await floor(t, repos, { card: { difficulty: 'easy', models: [run('m-light'), run('m-strong')] } });
    f.hive.setModelTiersSource(() => MODELS);
    // The worker's seat has since moved to a light model: the tier comes from the card's last run, not the seat.
    f.hive.setCurrentEntrySource(() => ({ model: 'm-light' }));
    f.answer(a);
    const walk = nextTiers(f.get());
    assert.equal(walk[0], want, walk.join(' '));
    assert.ok(walk.every((x) => TIERS.indexOf(x) <= TIERS.indexOf('strong')), 'no lower tier is a fallback: ' + walk.join(' '));
  });
}

// ---- Fix 3: open harness merge asks are rechecked at Camp start

const artAsk = (extra = {}) => ({ kind: 'splat', steps: [{ title: 'work', kind: 'splat' }], humanQA: [{ q: OLD_HARNESS_Q, askedAt: ASKED, askedBy: 'harness', ...extra }] });

test('Camp start retires a harness merge ask left open on a card already back with its worker', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos, { action: null, card: { status: 'todo', sentBackHead: { head: headOf(repos), at: '2026-12-22T10:00:00.000Z', by: 'god-1' }, humanQA: [{ q: OLD_HARNESS_Q, askedAt: ASKED, askedBy: 'harness' }] } });
  f.hive.recheckOpenMergeAsks();
  assert.deepEqual(open(f.get()), []);
  assert.equal(f.get().status, 'todo');
});

for (const [name, card] of [
  ['an ask Lime has answered', artAsk({ a: 'make it red', answeredAt: ASKED })],
  ['an ask the Boss wrote', artAsk({ askedBy: 'god-1' })],
]) {
  test('Camp start leaves alone ' + name, async (t) => {
    const repos = makeRepos(t);
    const f = await floor(t, repos, { action: { q: OLD_HARNESS_Q }, card });
    const before = f.get();
    f.hive.recheckOpenMergeAsks();
    assert.deepEqual(f.get(), before);
    assert.deepEqual(await rows(f, 'merge-ask-withdrawn'), []);
  });
}

test('Camp start hands a plain code card\'s harness ask to the Boss once, not to Lime', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos, { action: { q: OLD_HARNESS_Q }, card: { humanQA: [{ q: OLD_HARNESS_Q, askedAt: ASKED, askedBy: 'harness' }] } });
  f.hive.recheckOpenMergeAsks();
  f.hive.recheckOpenMergeAsks();
  assert.deepEqual(open(f.get()), []);
  assert.equal(f.get().bossTriage?.waitingOn, 'boss');
  assert.equal(holdMails(f).length, 1);
});

test('Camp runs the recheck at start', () => {
  assert.match(fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'mainServices.ts'), 'utf8'), /hive\.recheckOpenMergeAsks\(\)/);
});

test('a rework on a pool card with a merge action and a passed review is not refused', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos, { card: { assignment: 'pool', reviewPassed: { ...mergeSource(repos), by: 'reviewer', at: ASKED } } });
  const r = rework(f);
  assert.equal(r.ok, true, r.reason);
  const c = f.get();
  assert.equal(c.approveAction, undefined);
  assert.equal(c.reviewPassed, undefined);
  assert.equal(c.status, 'todo');
});

// A yes/no harness ask written before the hand-off: it names no branch, so it has no approveAction, and the card stayed doing.
const YES_NO_Q = '**Goblins fall: approve the merge?**\n\nThe harness held it: approval required.\n\nAnswer yes to approve.';
async function liveYesNoAsk(t, card = {}) {
  const repos = makeRepos(t);
  const f = await floor(t, repos, { action: null, card: { status: 'doing', approvalRequired: true, humanQA: [{ q: YES_NO_Q, askedAt: '2026-12-22T11:00:00.000Z', askedBy: 'harness', answers: 'yes_no' }], models: [run('m-strong')], ...card } });
  f.hive.setModelTiersSource(() => MODELS);
  return { f, repos, q: YES_NO_Q };
}

for (const [name, card] of [['never sent back', {}], ['sent back only before the ask', { sendBacks: 1, sendBackHistory: [{ answer: 'Rework c: earlier round', when: SENT_BACK }], sentBackHead: { head: 'a'.repeat(40), at: SENT_BACK, by: 'god-1' } }]]) {
  test('Camp start hands a live yes/no harness ask on a doing card to the Boss, ' + name, async (t) => {
    const { f } = await liveYesNoAsk(t, card);
    f.hive.recheckOpenMergeAsks();
    assert.deepEqual(open(f.get()), []);
    assert.equal(f.get().bossTriage?.waitingOn, 'boss');
    assert.equal(holdMails(f).length, 1);
  });
}

test('"?" on a live yes/no merge ask of a doing card leaves it open for the Boss to answer', async (t) => {
  const { f, q } = await liveYesNoAsk(t);
  f.hive.routeHumanAnswer('c', q, '?');
  assert.deepEqual(open(f.get()).map((e) => e.q), [q]);
  assert.equal(f.bossMail().length, 1);
});

test('a question on a worker question of a doing card leaves it open', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos, { action: null, card: { status: 'doing', humanQA: [{ q: DECISION_Q, askedAt: ASKED, askedBy: 'w1' }] } });
  f.hive.routeHumanAnswer('c', DECISION_Q, 'What is B?');
  assert.equal(open(f.get()).length, 1);
});

test('"Junk ask me?" on a live merge ask fails it', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos);
  f.hive.routeHumanAnswer('c', Q, 'Junk ask me?');
  assert.deepEqual(open(f.get()), []);
  assert.equal(f.get().sentBackHead?.head, headOf(repos));
});

// ---- Fix 6: a hold for Lime's look posts the merge ask with its real reason

test('a card held only by approvalRequired is mailed to the Boss with the true reason, never "send it to a reviewer?"', async (t) => {
  const repos = makeRepos(t);
  const f = await floor(t, repos, { action: null, camp: true, card: { branch: BRANCH, humanQA: [], approvalRequired: true } });
  await done(f);
  assert.deepEqual(open(f.get()), [], 'Camp writes no ask');
  const mails = holdMails(f);
  assert.equal(mails.length, 1, JSON.stringify(f.hive.logTail(12)));
  assert.doesNotMatch(mails[0].body, REVIEWER_ASK);
  assert.match(mails[0].body, /on_approve merge/);
  assert.doesNotMatch(mails[0].body, /net-higher|prompt growth/i, 'the card is net same');
});
