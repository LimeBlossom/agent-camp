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
const { approvalAskBody } = loadTs('src/main/bossHoldRouting.ts');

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
  return { hive, card, open, bossAsk, route };
}

test('the review-wait ask opens with a bold question naming the work, never the card id', async (t) => {
  const { card, open, route } = await floor(t);
  assert.equal(route(), 'lime');
  const q = open()[0].q;
  assert.ok(q.startsWith('**'), q);
  assert.ok(q.includes(TITLE), 'names the work');
  assert.ok(!q.startsWith(ID), 'never starts with the card id');
  assert.match(q, /one extra wake per ask \+120/, 'states the cost from card.tokens');
  assert.match(q, /\byes\b[^\n]*\b(send|route|review)/i, 'states what yes does');
  assert.equal(card().review.by, 'lime');
});

test('the approval ask carries the same cost line', () => {
  const body = approvalAskBody({ id: ID, title: TITLE, tokens: TOKENS }, { reason: 'net-higher tokens', netHigher: true });
  assert.ok(body.humanQAAppend.q.startsWith('**'));
  assert.match(body.humanQAAppend.q, /one extra wake per ask \+120/);
});

test('a cost change rewrites the open harness ask; an unchanged cost keeps one ask', async (t) => {
  const { hive, card, open, route } = await floor(t);
  route();
  route();
  assert.equal(open().length, 1, 'unchanged cost: still one open ask');
  hive.patchTask(ID, { tokens: GROWN });
  route();
  assert.equal(open().length, 1);
  assert.match(open()[0].q, /two extra wakes per ask \+900/);
  assert.ok(!/\+120/.test(open()[0].q));
  const old = card().humanQA.find((e) => /\+120/.test(e.q));
  assert.ok(old.dismissedAt, 'the old ask is dismissed');
});

test('a Boss ask over the harness ask lands; a later router pass leaves it untouched', async (t) => {
  const { hive, card, open, bossAsk, route } = await floor(t);
  route();
  bossAsk('**Ship the wake trim anyway?**');
  assert.equal(open().length, 1);
  assert.equal(open()[0].q, '**Ship the wake trim anyway?**');
  assert.ok(card().humanQA.find((e) => /review wait|costKey/.test(e.q)).dismissedAt, 'the harness ask is dismissed');
  hive.patchTask(ID, { tokens: GROWN });
  route();
  assert.equal(open().length, 1, 'no harness ask is written over the Boss ask');
  assert.equal(open()[0].q, '**Ship the wake trim anyway?**');
});

test('withdraw dismisses the new-format ask and a legacy id-prefixed ask', async (t) => {
  const a = await floor(t);
  a.route();
  a.hive.clearReviewWait(ID);
  assert.equal(a.open().length, 0, 'new-format ask withdrawn');
  const b = await floor(t, { humanQA: [{ q: `${ID} review wait: old reason\n\nAnswer yes to send it to a reviewer`, answers: ['Yes', 'No'], askedAt: NOW }], review: { by: 'lime', requestedAt: NOW, asks: 1 } });
  b.hive.clearReviewWait(ID);
  assert.equal(b.open().length, 0, 'legacy ask withdrawn');
});

test('a Yes on an ask whose cost changed is not routed as yes; the ask is refreshed', async (t) => {
  const { hive, card, open, route } = await floor(t);
  route();
  hive.patchTask(ID, { tokens: GROWN, humanQA: card().humanQA.map((e) => ({ ...e, a: 'Yes', answeredAt: '2026-12-21T15:30:00.000Z' })) });
  hive.revalidateReviewWait(ID, 'lime-answered');
  assert.notEqual(card().review?.cause, 'lime-answered');
  assert.equal(open().length, 1, 'a fresh ask with the new cost is open');
  assert.match(open()[0].q, /\+900/);
});

test('Yes/No labels stay so a plain yes still routes (card 656)', async (t) => {
  const { hive, card, route } = await floor(t);
  route();
  assert.deepEqual(card().humanQA[0].answers, ['Yes', 'No']);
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
  const { hive, card, open, route } = await floor(t);
  route();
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

test('first-time creation: no open ask yet, the helper writes one with a costKey marker', async (t) => {
  const { open, route } = await floor(t);
  route();
  assert.match(open()[0].q, /costKey:/);
});

test('refresh skips when the human answered before it ran', async (t) => {
  const a = await floor(t);
  a.route();
  a.hive.patchTask(ID, { humanQA: a.card().humanQA.map((e) => ({ ...e, a: 'No', answeredAt: NOW })), tokens: GROWN });
  assert.equal(a.hive.refreshReviewWaitAsk(ID).wrote, false);
  assert.equal(a.open().length, 0);
});

test('refresh skips when the ask was withdrawn on a closed card', async (t) => {
  const b = await floor(t);
  b.route();
  b.hive.patchTask(ID, { status: 'done', tokens: GROWN });
  b.hive.clearReviewWait(ID);
  assert.equal(b.hive.refreshReviewWaitAsk(ID).wrote, false);
  assert.equal(b.open().length, 0);
});

test('refresh skips when the card is no longer waiting on lime', async (t) => {
  const c = await floor(t);
  c.route();
  c.hive.patchTask(ID, { review: undefined, tokens: GROWN });
  assert.equal(c.hive.refreshReviewWaitAsk(ID).wrote, false);
  assert.equal(c.open().length, 1, 'the old ask is not rewritten');
});

test('refresh leaves a Boss ask appended after the snapshot', async (t) => {
  const d = await floor(t);
  d.route();
  d.bossAsk('**Ship the wake trim anyway?**');
  d.hive.patchTask(ID, { tokens: GROWN });
  assert.equal(d.hive.refreshReviewWaitAsk(ID).wrote, false);
  assert.equal(d.open().length, 1);
  assert.equal(d.open()[0].q, '**Ship the wake trim anyway?**');
});

test('refresh with an unchanged costKey writes nothing', async (t) => {
  const e = await floor(t);
  e.route();
  assert.equal(e.hive.refreshReviewWaitAsk(ID).wrote, false, 'unchanged costKey: no write');
  assert.equal(e.open().length, 1);
});

test('a card tokens adds holding $$ and $& stays literal in the ask text and costKey', async (t) => {
  const { askCostKey, costKey } = loadTs('src/main/askCost.ts');
  const tokens = { ...TOKENS, adds: 'saves $$5 $&' };
  const d = await floor(t, { tokens });
  d.route();
  const q = d.open()[0].q;
  assert.ok(q.includes('saves $$5 $&'), q);
  assert.equal(askCostKey(q), costKey(tokens));
  d.hive.patchTask(ID, { tokens: { ...tokens, adds: 'saves $$6 $&' } });
  assert.equal(d.hive.refreshReviewWaitAsk(ID).wrote, true);
  assert.ok(d.open()[0].q.includes('saves $$6 $&'), d.open()[0].q);
});
