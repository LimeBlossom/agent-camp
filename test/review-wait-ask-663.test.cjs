'use strict';

// Card 663: a harness review-wait ask to Lime is built from the card (bold question naming the work, cost, what yes
// does), refreshes when the cost changes, never displaces a Boss ask, and a Boss append that cannot land says so.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { planTaskMessage } = loadTs('src/main/taskPatch.ts');
const { askLime } = loadTs('src/main/campTools.ts');
const { costMarker } = loadTs('src/main/askCost.ts');

const ID = 'task-20261221132824-648';
const TITLE = 'Grookey trims the wake prompt';
const TOKENS = { net: 'higher', adds: 'one extra wake per ask +120', removes: 'nothing', payer: 'boss', reason: 'fixture' };
const GROWN = { ...TOKENS, adds: 'two extra wakes per ask +900' };
const NOW = '2026-12-21T15:00:00.000Z';

async function floor(t, extra = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'review-ask-663-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'bulbasaur', name: 'Bulbasaur', provider: 'claude', cwd: home });
  hive.stopRouter?.();
  hive.writeTasks([{ id: ID, title: TITLE, status: 'doing', assignee: 'bulbasaur', project: 'PokeCamp', tokens: TOKENS, dependsOn: [], createdAt: '2026-12-10T10:00:00.000Z', brief: 'b', review: { requestedAt: '2026-12-21T14:00:00.000Z' }, ...extra }]);
  const card = () => hive.tasks().tasks.find((x) => x.id === ID);
  const open = () => (card().humanQA ?? []).filter((e) => !e.answeredAt && !e.dismissedAt);
  const bossAsk = (q) => {
    const p = planTaskMessage({ act: 'task-patch', sender: 'god', isBoss: true, tasks: hive.reviewLedger(), now: NOW, body: { id: ID, humanQAAppend: { q, answers: ['Yes', 'No'] } } });
    assert.ok(p.ok, p.reason);
    assert.ok(hive.patchTask(ID, p.patch));
  };
  const route = () => hive.routeReviewWait(ID, { cause: 'net-higher-hold', reason: 'net-higher tokens or measured prompt growth' });
  const mails = () => hive.inbox('god').filter((m) => m.bossKind === 'approval-hold');
  return { hive, card, open, bossAsk, route, mails };
}

/** A harness ask as Camp posted it before the hand-off: it is still open on live ledgers. */
const oldAsk = (tokens = TOKENS) => ({ q: `**${TITLE}: send it to a reviewer?**\n\nWhy it needs you: held.\n\nAnswer yes to send it to a reviewer.\n\n${costMarker(tokens)}`, answers: ['Yes', 'No'], askedAt: NOW, askedBy: 'harness' });
const waiting = { humanQA: [oldAsk()], review: { by: 'lime', requestedAt: NOW, asks: 1 } };


test('a review wait held for Lime goes to the Boss with the cost, and writes him no ask', async (t) => {
  const { card, open, route, mails } = await floor(t);
  assert.equal(route(), 'boss');
  assert.equal(open().length, 0);
  assert.equal(card().bossTriage?.waitingOn, 'boss');
  assert.equal(mails().length, 1);
  assert.match(mails()[0].body, /one extra wake per ask \+120/, 'states the cost from card.tokens');
});

test('a cost change mails the Boss again; an unchanged cost mails once', async (t) => {
  const { hive, open, route, mails } = await floor(t);
  route();
  route();
  assert.equal(mails().length, 1, 'unchanged cost: one mail');
  hive.patchTask(ID, { tokens: GROWN });
  route();
  assert.equal(mails().length, 2);
  assert.ok(mails().some((m) => /two extra wakes per ask \+900/.test(m.body)));
  assert.equal(open().length, 0);
});

test('a Boss ask after the hand-off is left untouched by a later router pass', async (t) => {
  const { open, bossAsk, route } = await floor(t);
  route();
  bossAsk('**Ship the wake trim anyway?**');
  route();
  assert.deepEqual(open().map((e) => e.q), ['**Ship the wake trim anyway?**']);
});

test('withdraw dismisses an old cost-marked ask and a legacy id-prefixed ask', async (t) => {
  const a = await floor(t, waiting);
  a.hive.clearReviewWait(ID);
  assert.equal(a.open().length, 0, 'cost-marked ask withdrawn');
  const b = await floor(t, { humanQA: [{ q: `${ID} review wait: old reason\n\nAnswer yes to send it to a reviewer`, answers: ['Yes', 'No'], askedAt: NOW }], review: { by: 'lime', requestedAt: NOW, asks: 1 } });
  b.hive.clearReviewWait(ID);
  assert.equal(b.open().length, 0, 'legacy ask withdrawn');
});

test('a Yes on an old ask whose cost changed is not routed as yes; the Boss gets the card', async (t) => {
  const { hive, card, open, mails } = await floor(t, waiting);
  hive.patchTask(ID, { tokens: GROWN, humanQA: card().humanQA.map((e) => ({ ...e, a: 'Yes', answeredAt: '2026-12-21T15:30:00.000Z' })) });
  hive.revalidateReviewWait(ID, 'lime-answered');
  assert.notEqual(card().review?.cause, 'lime-answered');
  assert.equal(open().length, 0, 'no fresh ask from Camp');
  assert.ok(mails().some((m) => /\+900/.test(m.body)));
});

test('a plain yes on an old Yes/No ask still routes (card 656)', async (t) => {
  const { hive, card } = await floor(t, waiting);
  hive.patchTask(ID, { humanQA: card().humanQA.map((e) => ({ ...e, a: 'Yes', answeredAt: '2026-12-21T15:30:00.000Z' })) });
  assert.notEqual(hive.revalidateReviewWait(ID, 'lime-answered'), 'kept');
});

test('a Boss append on a superseded card is refused with a reason (plan and ask tool)', async (t) => {
  const { hive } = await floor(t, { supersededBy: 'task-other', status: 'done' });
  const p = planTaskMessage({ act: 'task-patch', sender: 'god', isBoss: true, tasks: hive.reviewLedger(), now: NOW, body: { id: ID, humanQAAppend: { q: '**Q?**', answers: ['Yes', 'No'] } } });
  assert.equal(p.ok, false);
  assert.match(p.reason, /superseded/);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'review-ask-663-tool-'));
  t.after(() => rmTree(root));
  fs.writeFileSync(path.join(root, 'tasks.json'), JSON.stringify({ tasks: [{ id: ID, title: TITLE, status: 'done', supersededBy: 'task-other', assignee: 'bulbasaur', project: 'PokeCamp', dependsOn: [], createdAt: NOW }] }));
  const out = path.join(root, 'out');
  fs.mkdirSync(out);
  const r = askLime({ hiveRoot: root, agentId: 'god', cardId: ID, kind: 'decision', questionMd: '**Ship the title screen anyway?**', answers: 'yes_no', outboxDir: out });
  assert.equal(r.ok, false, 'the ask tool says the append cannot land');
  assert.match(r.error, /superseded/);
});

test('a Boss append over an open harness ask lands through the task-patch path and dismisses it', async (t) => {
  const { hive, card, open } = await floor(t, waiting);
  const r = hive.applyTaskMessage('god', 'task-patch', { id: ID, humanQAAppend: { q: '**Ship the title screen anyway?**', answers: ['Yes', 'No'] } });
  assert.equal(r.ok, true, r.reason);
  assert.equal(open().length, 1);
  assert.equal(open()[0].q, '**Ship the title screen anyway?**');
  assert.ok(card().humanQA.find((e) => /costKey/.test(e.q)).dismissedAt);
});

test('a task-patch whose ask the ledger did not keep is ok:false, never ok:true', async (t) => {
  const { hive, card } = await floor(t);
  const real = hive.patchTask.bind(hive);
  hive.patchTask = (id, patch, opts) => { const { humanQA: _drop, ...rest } = patch; return real(id, rest, opts); };
  const before = (card().humanQA ?? []).length;
  const r = hive.applyTaskMessage('god', 'task-patch', { id: ID, humanQAAppend: { q: '**Q?**', answers: ['Yes', 'No'] } });
  assert.equal(r.ok, false);
  assert.match(r.reason, /did not keep the new ask/);
  assert.equal((card().humanQA ?? []).length, before);
});

test('a task-patch sent as a JSON string whose ask the ledger did not keep is ok:false', async (t) => {
  const { hive, card } = await floor(t);
  const real = hive.patchTask.bind(hive);
  hive.patchTask = (id, patch, opts) => { const { humanQA: _drop, ...rest } = patch; return real(id, rest, opts); };
  const before = (card().humanQA ?? []).length;
  const r = hive.applyTaskMessage('god', 'task-patch', JSON.stringify({ id: ID, humanQAAppend: { q: '**Q?**', answers: ['Yes', 'No'] } }));
  assert.equal(r.ok, false);
  assert.match(r.reason, /did not keep the new ask/);
  assert.equal((card().humanQA ?? []).length, before);
});

test('first-time hand-off writes no ask and no costKey marker', async (t) => {
  const { card, route } = await floor(t);
  route();
  assert.doesNotMatch(JSON.stringify(card().humanQA ?? []), /costKey:/);
});

for (const [name, patch] of [
  ['the human answered', { humanQA: [{ ...oldAsk(), a: 'No', answeredAt: NOW }] }],
  ['the card closed', { status: 'done' }],
  ['the card is no longer waiting on lime', { review: undefined }]
]) {
  test('a cost change writes no ask after ' + name, async (t) => {
    const { hive, card, open, route } = await floor(t, waiting);
    hive.patchTask(ID, { ...patch, tokens: GROWN });
    const before = (card().humanQA ?? []).length;
    route();
    assert.equal((card().humanQA ?? []).length, before);
    assert.ok(open().length <= 1, 'the old ask is not rewritten');
  });
}

test('a card tokens adds holding $$ and $& stays literal in the Boss mail', async (t) => {
  const d = await floor(t, { tokens: { ...TOKENS, adds: 'saves $$5 $&' } });
  d.route();
  assert.ok(d.mails()[0].body.includes('saves $$5 $&'), d.mails()[0].body);
});
