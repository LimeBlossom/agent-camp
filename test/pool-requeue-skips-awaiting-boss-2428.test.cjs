'use strict';

/**
 * Card task-20261208183126-2428:
 * A card whose latest done was merged, or whose done awaits the Boss, is never re-queued to the pool.
 *
 * 12-08 12:18-12:22 CST: card 2396's done was auto-merged (9bf95ba76) and waited only on the Boss's close
 * (review verdicts owed). Wrap-up parked it ("no live process"); the unpark put it back to todo, and the pool
 * pass then re-queued it ("re-queued to pool: bulbasaur-muek49ok not free"), so any idle pool worker could have
 * started a card whose work was already merged.
 *
 * Contract:
 *   - "Merged or awaiting the Boss" means the card's done waits on the Boss or Lime: a typed Boss review wait
 *     (card.review, which an auto-merged done keeps until the Boss closes the card, as 2396's did); a done held at
 *     the Camp merge gate (card.verifying); a merge ask waiting on Lime (card.approveAction).
 *   - merges[] alone is history (merge review 9e6a592e6#1): it keeps every earlier round's merge, so a card sent
 *     back after a merge (a rework or a Boss todo/doing patch clears review) or a later step of a multi-step card
 *     is ordinary pool work again, on every path (tests 9-11).
 *   - A card whose done awaits the Boss stays on its assignee (claim kept) and keeps its waiting-on reason on every
 *     automatic pool path: the wrap-up unpark (taskPatch.unparkPlan), the pool pass
 *     (hive.reclaimUnavailablePoolCards: todo-unavailable, held-answer and owner-unavailable), a todo patch
 *     (startOrRequeueTodoCard), a Lime answer (routeHumanAnswer) and a refused wake's claim release
 *     (poolWakeRetry.releasablePoolClaim).
 *   - A rework (applyRework) and a Boss todo/doing patch end the done's review and gate waits, so a not-free
 *     worker's card goes back to the pool like any other (merge review 9e6a592e6#2, tests 5 and 6); a merge ask
 *     still waiting on Lime survives a Boss todo patch and keeps the card (test 5). Same-worker returns of review
 *     findings are card 2409's.
 *   - Not guarded, by design: hive.returnDeclinedToPool (the Camp gate declined the done and clears review and
 *     verifying, so the done neither merged nor waits on the Boss); singleCardChangeRequestRelease (Lime's change
 *     request ends the wait, card 2009); small-batch unstarted cards (no done); an explicit pool release edit.
 *   - Ordinary cards keep today's behaviour (card 2177): each test has a control card that is still re-queued.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { unparkPlan } = loadTs('src/main/taskPatch.ts');
const { queuedPoolCard } = loadTs('src/shared/poolCard.ts');
const { computeWaitingOn } = loadTs('src/shared/waitingOn.ts');
const { releasablePoolClaim } = loadTs('src/main/poolWakeRetry.ts');

const NOW = '2026-12-08T18:16:53Z';
const PARKED_AT = '2026-12-08T18:18:01Z';
const PROJECT = 'PokeCamp';
const TARGET = 'lime/local';
const SHA = '9bf95ba76db6f1f795e164778cffb0a443ff0f46';
const REPO = '/nonexistent/md-2428-repo';
const TOKENS = { net: 'same', adds: 'none', removes: 'none', payer: 'worker', reason: 'no extra turns' };
const FINDING = { id: '9bf95ba76#1', text: 'src/main/standupGate.ts:285 the test only uses the literal Boss id' };
const WRAP_UP_NOTE = 'wrap-up parked: no live process';

/** A done that was auto-merged and waits only on the Boss's close, with a merge-review verdict owed (card 2396). */
function mergedDone(extra = {}) {
  return {
    brief: 'r1 done at 9bf95ba7: digest taken only after delivery',
    tokens: TOKENS,
    review: { head: SHA, requestedAt: NOW },
    merges: [{ sha: SHA, repo: REPO, target: TARGET }],
    mergeReview: { findings: [FINDING] },
    notes: 'r1 done at 9bf95ba7\nmerged 9bf95ba7 into lime/local',
    ...extra
  };
}

const MERGE_ASK = 'Merge w1/c into lime/local?';

/** Each way a done waits on the Boss (or Lime) rather than on a worker. */
const AWAITING = {
  'merged, review verdicts owed': mergedDone(),
  'done awaiting Boss review, not merged yet': { brief: 'done', tokens: TOKENS, review: { requestedAt: NOW }, notes: 'awaiting boss merge (auto: done message)' },
  'done held at the Camp merge gate': { brief: 'done', tokens: TOKENS, verifying: { branch: 'w1/c', since: NOW } },
  "done awaiting Lime's merge approval": {
    brief: 'done',
    tokens: TOKENS,
    approveAction: { type: 'merge', repo: REPO, worktree: '/nonexistent/wt', branch: 'w1/c', target: TARGET, head: SHA, q: MERGE_ASK, askedAt: NOW },
    humanQA: [{ q: MERGE_ASK, askedAt: NOW }]
  }
};

const slug = (label) => 'c-' + label.replace(/[^a-z]+/gi, '-').replace(/^-|-$/g, '').toLowerCase();

function poolCard(id, extra = {}) {
  return {
    id,
    title: 'Card ' + id,
    status: 'doing',
    dependsOn: [],
    priority: 'high',
    createdAt: NOW,
    project: PROJECT,
    kind: 'code',
    assignment: 'pool',
    assignee: 'w1',
    claimId: 'claim-' + id,
    claimedAt: NOW,
    claimStartedAt: NOW,
    startedAt: NOW,
    ...extra
  };
}

/** w1's other card: while w1 is live this makes it busy, so it is not free for any of the cards above. */
function otherDoing(assignee = 'w1') {
  return poolCard('other', { title: 'Other active card', assignee, priority: 'medium', tokens: TOKENS, merge: false, claimId: undefined, claimedAt: undefined, claimStartedAt: undefined });
}

async function setupFloor(t, { live = ['w1'], unavailable = [], tasks = [] } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-pool-requeue-2428-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker1', provider: 'claude', cwd: home, role: 'Developer' });
  await hive.ensureAgent({ id: 'w2', name: 'Worker2', provider: 'claude', cwd: home, role: 'Developer' });
  const state = { live: [...live], unavailable: new Set(unavailable) };
  hive.setLiveAgentSource(() => state.live);
  hive.setPoolWorkerUnavailableSource((id) => state.unavailable.has(id));
  const fresh = [];
  hive.setFreshStartHook((agentId, cardId, repick) => { fresh.push({ agentId, cardId, repick }); });
  hive.writeTasks(tasks);
  const card = (id) => hive.tasks().tasks.find((x) => x.id === id);
  const send = (agent, msg) => {
    const outDir = path.join(home, 'hive', 'agents', agent, 'outbox');
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, Date.now() + '-' + Math.random().toString(36).slice(2) + '.json'), JSON.stringify(msg), 'utf8');
    return hive.routeOnce();
  };
  return { home, hive, state, fresh, card, send };
}

async function poolRequeues(hive) {
  await hive.flushWrites();
  const file = path.join(hive.root(), 'log.jsonl');
  const log = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  return log.filter((e) => e.kind === 'pool-requeue').map((e) => e.id);
}

/** The card is still its worker's: same assignee and claim, not a queued pool card. */
function assertKeptByWorker(c, label, worker = 'w1') {
  assert.ok(c, label + ': card missing');
  // Card 3523: a hand-off releases the assignee and the claim in the same write; handedOff.by keeps its author, and
  // the pool does not hand the card out while it waits on the Boss.
  if (c.handedOff) {
    assert.ok(!c.assignee, label + ': a hand-off releases its assignee, got ' + JSON.stringify(c.assignee));
    assert.equal(c.handedOff.by, worker, label + ': the hand-off keeps its author');
    assert.equal(c.claimId, undefined, label + ': a hand-off releases its claim');
  } else {
    assert.equal(c.assignee, worker, label + ': must stay on ' + worker + ', got ' + JSON.stringify(c.assignee) + ' (status ' + c.status + ')');
    assert.equal(c.claimId, 'claim-' + c.id, label + ': its claim must be kept');
  }
  assert.equal(queuedPoolCard(c), false, label + ': must not be a queued pool card');
}

test('1: unpark leaves a parked card whose done is merged or awaits the Boss in its status; an ordinary parked card still goes back to todo', () => {
  const parked = (id, extra) => poolCard(id, { ...extra, parkedFrom: 'doing', parkedAt: PARKED_AT, notes: (extra.notes ? extra.notes + '\n' : '') + '12:18 ' + WRAP_UP_NOTE });
  const cards = [
    ...Object.entries(AWAITING).map(([label, extra]) => parked(slug(label), extra)),
    parked('c-plain', {})
  ];
  const plan = unparkPlan(cards);
  for (const label of Object.keys(AWAITING)) {
    const p = plan.find((x) => x.id === slug(label));
    assert.ok(p, label + ': the unpark plan must still clear the park');
    assert.equal(p.restored, false, label + ': must not be restored to todo');
    assert.equal(p.patch.status, undefined, label + ': the unpark must not change its status');
    assert.ok('parkedAt' in p.patch && p.patch.parkedAt === undefined, label + ': the closing-time wait ends');
  }
  const plain = plan.find((x) => x.id === 'c-plain');
  assert.equal(plain.restored, true, 'control: an ordinary parked doing card is restored');
  assert.equal(plain.patch.status, 'todo');
});

test('2: wrap-up park, unpark and the next pool pass leave card 2396 (auto-merged, verdicts owed) on its worker, waiting on the Boss', async (t) => {
  // bulbasaur had no live process (so wrap-up parked it) and was not free when the pool pass ran.
  const { hive, card } = await setupFloor(t, {
    live: [],
    unavailable: ['w1'],
    tasks: [
      poolCard('c-2396', mergedDone()),
      poolCard('c-plain', { assignee: 'w2' })
    ]
  });

  // Card 3523: the hand-off already released c-2396 when it was written, so w1 holds nothing to park.
  assert.deepEqual(hive.parkAgentCards('w1', WRAP_UP_NOTE), []);
  assert.deepEqual(hive.parkAgentCards('w2', WRAP_UP_NOTE), ['c-plain']);
  hive.unparkClosingTimeCards();
  hive.reclaimUnavailablePoolCards();

  const c = card('c-2396');
  assertKeptByWorker(c, 'c-2396 after wrap-up');
  // Card 3390: a card whose done waits on the Boss is stored todo with handedOff, never doing; its wait says why.
  assert.equal(c.status, 'todo', 'c-2396 is handed off: stored todo, not doing');
  assert.ok(c.handedOff, 'c-2396 carries its hand-off stamp');
  assert.equal(c.parkedFrom, undefined, 'the park is over');
  assert.equal(c.parkedAt, undefined, 'the park is over');
  assert.deepEqual(c.review, { head: SHA, requestedAt: NOW }, 'the Boss review wait is kept');
  assert.deepEqual(c.merges, [{ sha: SHA, repo: REPO, target: TARGET }]);
  const waits = computeWaitingOn(c, hive.tasks().tasks).map((w) => w.kind);
  assert.deepEqual(waits, ['review'], 'the card waits on its review and nothing else (card 858: no boss-review kind)');
  assert.ok(!(await poolRequeues(hive)).includes('c-2396'), 'no pool-requeue for c-2396');

  const plain = card('c-plain');
  assert.equal(plain.status, 'todo', 'control: an ordinary parked card is back to todo');
  assert.equal(plain.assignee, 'w2', 'control: w2 is free, so it keeps its card');
});

test('3: the not-free requeue skips cards with a merged or awaiting-Boss done; an ordinary todo card of the busy worker is still re-queued', async (t) => {
  const guarded = Object.entries(AWAITING).map(([label, extra]) => [label, poolCard(slug(label), { ...extra, status: 'todo' })]);
  guarded.push(['merged, with a Lime answer held for the busy worker', poolCard('c-held-answer', mergedDone({
    status: 'blocked',
    heldAnswer: { for: 'w1', since: NOW },
    humanQA: [{ q: 'Keep the literal Boss id?', a: 'No, use godId', askedAt: NOW, answeredAt: NOW }]
  }))]);
  const { hive, card } = await setupFloor(t, {
    tasks: [...guarded.map(([, c]) => c), poolCard('c-plain', { status: 'todo' }), otherDoing('w1')]
  });

  const released = hive.reclaimUnavailablePoolCards();

  assert.deepEqual(released, ['c-plain'], 'only the ordinary card goes back to the pool');
  for (const [label, before] of guarded) {
    const c = card(before.id);
    assertKeptByWorker(c, label);
    assert.equal(c.status, before.status, label + ': status unchanged');
    for (const field of ['review', 'verifying', 'approveAction', 'merges', 'heldAnswer']) {
      assert.deepEqual(c[field], before[field], label + ': ' + field + ' kept');
    }
  }
  const requeued = await poolRequeues(hive);
  assert.deepEqual(requeued, ['c-plain']);
});

test('4: a worker put on hold keeps its doing cards whose done is merged or awaits the Boss; an ordinary doing card is still released', async (t) => {
  const labels = ['merged, review verdicts owed', 'done awaiting Boss review, not merged yet', 'done held at the Camp merge gate'];
  const guarded = labels.map((label) => [label, poolCard(slug(label), AWAITING[label])]);
  const { hive, card } = await setupFloor(t, {
    live: [],
    tasks: [...guarded.map(([, c]) => c), poolCard('c-plain')]
  });

  assert.equal(hive.setAgentHold('w1', true).ok, true);

  for (const [label, before] of guarded) {
    const c = card(before.id);
    assertKeptByWorker(c, label + ' (owner on hold)');
    assert.equal(c.status, 'todo', label + ': handed off, so stored todo (card 3390); the hold leaves it');
  }
  const plain = card('c-plain');
  assert.equal(plain.status, 'todo', 'control: the ordinary doing card is released');
  assert.ok(!plain.assignee, 'control: the ordinary doing card leaves w1');
});

/** The card went back to the pool: no assignee or claim, status todo. */
function assertRequeued(c, label) {
  assert.ok(c, label + ': card missing');
  assert.ok(!c.assignee, label + ': must go back to the pool, still on ' + JSON.stringify(c.assignee));
  assert.equal(c.claimId, undefined, label + ': its claim must be released');
  assert.equal(c.assignment, 'pool', label + ': still a pool card');
}

test('5: a Boss todo patch ends every Boss wait (review, gate, merge ask: card 3390), so a busy worker\'s card goes back to the pool', async (t) => {
  const cards = Object.entries(AWAITING).map(([label, extra]) => [label, poolCard(slug(label), extra)]);
  const { hive, card, send } = await setupFloor(t, {
    tasks: [...cards.map(([, c]) => c), poolCard('c-plain', { status: 'blocked' }), otherDoing('w1')]
  });

  for (const id of [...cards.map(([, c]) => c.id), 'c-plain']) {
    send('god-1', { to: 'harness', act: 'task-patch', body: { id, status: 'todo', notesAppend: 'Boss: round 2 for 9bf95ba76#1' } });
  }
  hive.reclaimUnavailablePoolCards();

  const requeued = await poolRequeues(hive);
  for (const [label, before] of cards) {
    const c = card(before.id);
    assert.match(String(c.notes), /round 2 for 9bf95ba76#1/, label + ': the Boss note is kept');
    {
      assertRequeued(c, label + ' (Boss todo)');
      assert.equal(c.approveAction, undefined, label + ': the Boss todo patch ends the merge ask (card 3390)');
      assert.equal(c.handedOff, undefined, label + ': no longer handed off');
      assert.equal(c.review, undefined, label + ': the Boss todo patch ends the review wait');
      assert.equal(c.verifying, undefined, label + ': the Boss todo patch ends the gate wait');
      // Card 3523: the hand-off released it when written; ending the wait puts it in the pool queue.
      assert.equal(queuedPoolCard(c), true, label + ': back in the pool queue');
    }
  }
  assert.deepEqual(card('c-merged-review-verdicts-owed').merges, [{ sha: SHA, repo: REPO, target: TARGET }], 'the merge record is kept');
  assert.ok(requeued.includes('c-plain'), 'control: an ordinary card returned to todo is still re-queued (card 2177)');
});

test('6: a rework ends the done\'s round: a busy worker\'s card goes back to the pool whatever its done waited on, merged too', async (t) => {
  const cards = Object.entries(AWAITING).map(([label, extra]) => [label, poolCard(slug(label), extra)]);
  const { card, send } = await setupFloor(t, {
    tasks: [...cards.map(([, c]) => c), poolCard('c-plain'), otherDoing('w1')]
  });

  for (const id of [...cards.map(([, c]) => c.id), 'c-plain']) {
    send('god-1', { to: 'w1', act: 'request', subject: 'Round 2: 9bf95ba76#1 is real', body: 'Test a non-god Boss id in standupGate.', rework: id, escalate: false });
  }

  for (const [label, before] of cards) {
    const c = card(before.id);
    assertRequeued(c, label + ' (rework)');
    assert.match(String(c.notes), /Round 2: 9bf95ba76#1 is real/, label + ': the rework is on the card');
    assert.equal(c.review, undefined, label + ': the rework ends the review wait');
    assert.equal(c.verifying, undefined, label + ': the rework ends the gate wait');
  }
  // Card 3991: a plain card its live worker is still mid-fix on keeps that worker (the done cards above had ended a round).
  assert.equal(card('c-plain').assignee, 'w1', 'control: a card reworked while its worker is mid-fix keeps the worker');
});

test('7: a Lime answer leaves a busy worker\'s card whose done still awaits the Boss on that worker; a change request on the merge ask ends that wait', async (t) => {
  const q = 'Keep the literal Boss id?';
  const a = 'No, use godId';
  const change = 'Rename the flag to quietStamp first';
  const answered = (extra) => ({ ...extra, humanQA: [...(extra.humanQA ?? []), { q, a, askedAt: NOW, answeredAt: NOW }] });
  const cards = Object.entries(AWAITING).map(([label, extra]) => [label, poolCard(slug(label), answered(extra))]);
  const asked = AWAITING["done awaiting Lime's merge approval"];
  const changed = poolCard('c-merge-ask-changed', { ...asked, humanQA: [{ q: MERGE_ASK, a: change, askedAt: NOW, answeredAt: NOW }] });
  const { hive, card } = await setupFloor(t, {
    tasks: [...cards.map(([, c]) => c), changed, poolCard('c-plain', answered({})), otherDoing('w1')]
  });

  for (const [, c] of cards) hive.routeHumanAnswer(c.id, q, a);
  hive.routeHumanAnswer('c-merge-ask-changed', MERGE_ASK, change);
  hive.routeHumanAnswer('c-plain', q, a);

  const requeued = await poolRequeues(hive);
  for (const [label, before] of cards) {
    assertKeptByWorker(card(before.id), label + ' (Lime answer)');
    assert.ok(!requeued.includes(before.id), label + ': no pool-requeue');
  }
  const c = card('c-merge-ask-changed');
  assertRequeued(c, 'a change request on the merge ask');
  assert.equal(c.approveAction, undefined, 'the answered merge ask is spent');
  assertRequeued(card('c-plain'), 'control: an ordinary card answered while its worker is busy');
});

test('8: a refused wake does not release the claim of a card whose done is merged or awaits the Boss', () => {
  for (const [label, extra] of Object.entries(AWAITING)) {
    const c = poolCard(slug(label), { ...extra, status: 'todo' });
    assert.equal(releasablePoolClaim(c, 'w1', c.claimId), false, label);
  }
  const plain = poolCard('c-plain', { status: 'todo' });
  assert.equal(releasablePoolClaim(plain, 'w1', plain.claimId), true, 'control: an ordinary claimed todo card is released');
});

/** Cards with a merge on record whose current round is ordinary work again (merge review 9e6a592e6#1). */
const REOPENED = {
  'merged, then sent back for round 2': {
    tokens: TOKENS,
    merges: [{ sha: SHA, repo: REPO, target: TARGET }],
    mergeReview: { findings: [FINDING] },
    sendBacks: 1,
    sendBackHistory: [{ answer: 'Round 2: 9bf95ba76#1 is real', when: NOW }],
    notes: 'merged 9bf95ba7 into lime/local\nrework from god-1: Round 2: 9bf95ba76#1 is real'
  },
  'earlier step merged, later step open': {
    tokens: TOKENS,
    merges: [{ sha: SHA, repo: REPO, target: TARGET }],
    notes: 'merged 9bf95ba7 into lime/local\nBoss: unblocked for step 3'
  }
};

test('9: unpark and a refused wake treat a card merged in an earlier round as ordinary work', () => {
  const parked = Object.entries(REOPENED).map(([label, extra]) => [label, poolCard(slug(label), { ...extra, parkedFrom: 'doing', parkedAt: PARKED_AT, notes: extra.notes + '\n12:18 ' + WRAP_UP_NOTE })]);
  const plan = unparkPlan(parked.map(([, c]) => c));
  for (const [label, c] of parked) {
    const p = plan.find((x) => x.id === c.id);
    assert.equal(p.restored, true, label + ': restored to todo like an ordinary parked card');
    assert.equal(p.patch.status, 'todo', label);
  }
  for (const [label, extra] of Object.entries(REOPENED)) {
    const c = poolCard(slug(label), { ...extra, status: 'todo' });
    assert.equal(releasablePoolClaim(c, 'w1', c.claimId), true, label + ': a refused claim is released');
  }
});

test('10: the pool pass reclaims a card merged in an earlier round from an on-hold or busy worker', async (t) => {
  const onHold = await setupFloor(t, {
    live: [],
    tasks: Object.entries(REOPENED).map(([label, extra]) => poolCard(slug(label), extra))
  });
  assert.equal(onHold.hive.setAgentHold('w1', true).ok, true);
  for (const label of Object.keys(REOPENED)) {
    const c = onHold.card(slug(label));
    assertRequeued(c, label + ' (owner on hold)');
    assert.equal(c.status, 'todo', label + ': released to todo');
  }

  const busy = await setupFloor(t, {
    tasks: [...Object.entries(REOPENED).map(([label, extra]) => poolCard(slug(label), { ...extra, status: 'todo' })), otherDoing('w1')]
  });
  const released = busy.hive.reclaimUnavailablePoolCards();
  assert.deepEqual(released.sort(), Object.keys(REOPENED).map(slug).sort(), 'both go back to the pool from the busy worker');
  for (const label of Object.keys(REOPENED)) assertRequeued(busy.card(slug(label)), label + ' (worker busy)');
});

test('11: a Boss todo patch or a Lime answer re-queues a card merged in an earlier round while its worker is busy', async (t) => {
  const q = 'Keep the literal Boss id?';
  const a = 'No, use godId';
  const todo = Object.entries(REOPENED).map(([label, extra]) => poolCard('todo-' + slug(label), { ...extra, status: 'blocked' }));
  const answer = Object.entries(REOPENED).map(([label, extra]) => poolCard('answer-' + slug(label), { ...extra, humanQA: [{ q, a, askedAt: NOW, answeredAt: NOW }] }));
  const { hive, card, send } = await setupFloor(t, { tasks: [...todo, ...answer, otherDoing('w1')] });

  for (const c of todo) send('god-1', { to: 'harness', act: 'task-patch', body: { id: c.id, status: 'todo', notesAppend: 'Boss: retry' } });
  for (const c of answer) hive.routeHumanAnswer(c.id, q, a);

  const requeued = await poolRequeues(hive);
  for (const c of [...todo, ...answer]) {
    assertRequeued(card(c.id), c.id);
    assert.ok(requeued.includes(c.id), c.id + ': pool-requeue logged');
  }
});
