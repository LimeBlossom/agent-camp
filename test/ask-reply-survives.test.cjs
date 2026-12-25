'use strict';

/**
 * A long ASK ME reply was lost without a trace (task-20261220160721-413, 2026-12-21). Once Lime types a reply it
 * stays recoverable until it is on the card: across a restart, a failed send, a send cut off by a shutdown, and its
 * ask being replaced. Every send leaves log rows with the card id and length, never the text, and a key ask leaves nothing.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');
const {
  makeStore, memoryStorage, fakeHive, cthOver, mount, mountUnsent, flush
} = require('../test-support/open-ask-answer-harness.cjs');

const { askDraftKey, parseAskDraftKey, askReplyFailureRow } = loadTs('src/shared/askDrafts.ts');
const { settleAskSends, settleSendsAtStart } = loadTs('src/renderer/src/store/answerDrafts.ts');
const { answerAskFromUi } = loadTs('src/main/answerAskIpc.ts');
const { page, tick } = require('../test-support/phone-page-dom.cjs');
const { phoneAnswer } = require('../test-support/phone-answer.cjs');

const ASKED = '2026-12-21T06:52:00.000Z';
const LATER = '2026-12-21T20:00:00.000Z';
const open = { q: 'How do the three ladders end?', askedAt: ASKED };
const newer = { q: 'Reworded: pick an ending for the ladders.', askedAt: LATER };
const REPLY = 'The long reworded answer, several paragraphs of it.';
const card = (humanQA, extra = {}) => ({ id: 'card-413', title: 'Ladders', status: 'blocked', assignee: 'w1', humanQA, ...extra });
const task = card([open]);
const KEY = askDraftKey(task.id, open);

const typed = (storage) => {
  const store = makeStore(storage);
  store.getState().setAnswerDraft(KEY, REPLY);
  return store;
};
const restart = async (storage, hive) => {
  const store = makeStore(storage);
  await settleAskSends(store.getState, store.getState().askSends, hive.tasks(), cthOver(hive).hiveAskReplyFailed);
  return store;
};
const press = async (store, cth, props = { task, open }) => {
  const ui = mount(store, cth);
  ui.boxOf(await ui.settle(props)).props.onSend();
  await flush();
  return { ui, tree: await ui.settle(props) };
};
const noText = (hive) => assert.ok(!JSON.stringify(hive.rows).includes(REPLY.slice(0, 20)), 'the reply text is in no log row');

test('a draft is still in its box after a restart, and a cleared one stays cleared', async () => {
  const storage = memoryStorage();
  typed(storage);
  const again = makeStore(storage);
  const ui = mount(again, cthOver(fakeHive([task])));
  assert.equal(ui.boxOf(await ui.settle({ task, open })).props.value, REPLY);

  again.getState().setAnswerDraft(KEY, '');
  assert.equal(makeStore(storage).getState().answerDrafts[KEY], undefined);
});

// The desktop ASK ME window does not share this storage: see desktop-ask-drafts.test.cjs.
test('two stores on one storage do not wipe each other\'s drafts', () => {
  const storage = memoryStorage();
  const first = makeStore(storage), second = makeStore(storage);
  first.getState().setAnswerDraft('ask:a', 'from the first');
  second.getState().setAnswerDraft('ask:b', 'from the second');
  assert.deepEqual(makeStore(storage).getState().answerDrafts, { 'ask:a': 'from the first', 'ask:b': 'from the second' });
});

test('a send the ledger refuses keeps the text, tells Lime, and logs the attempt and the failure', async () => {
  const storage = memoryStorage();
  const hive = fakeHive([task], { patchTask: () => false });
  const { ui, tree } = await press(typed(storage), cthOver(hive));
  assert.equal(ui.boxOf(tree).props.value, REPLY);
  assert.equal(ui.boxOf(tree).props.busy, false);
  assert.equal(ui.alertOf(tree), 'askMe.replyNotSent');
  assert.deepEqual(hive.rows, [
    { kind: 'ask-reply', stage: 'sent', cardId: 'card-413', length: REPLY.length, surface: 'desktop' },
    { kind: 'ask-reply', stage: 'failed', cardId: 'card-413', length: REPLY.length, surface: 'desktop', reason: 'not-saved' }
  ]);
  noText(hive);
});

test('a send that never reaches main keeps the text, tells Lime, and is logged', async () => {
  const hive = fakeHive([task]);
  const { ui, tree } = await press(typed(), cthOver(hive, async () => { throw new Error('hive host is down'); }));
  assert.equal(ui.boxOf(tree).props.value, REPLY);
  assert.equal(ui.alertOf(tree), 'askMe.replyNotSent');
  assert.deepEqual(hive.rows.map((r) => [r.stage, r.reason, r.length]), [['failed', 'no-reply', REPLY.length]]);

  ui.boxOf(tree).props.onChange('');
  assert.equal(ui.alertOf(await ui.settle({ task, open })), undefined, 'emptying the box dismisses the notice');
});

test('a failure that could not be logged with the host down is logged at the next start', async () => {
  const storage = memoryStorage();
  const down = async () => { throw new Error('hive host is down'); };
  await press(typed(storage), { hiveAnswerAsk: down, hiveAskReplyFailed: down });
  const hive = fakeHive([task]);
  const store = await restart(storage, hive);
  assert.deepEqual(hive.rows.map((r) => [r.stage, r.reason]), [['failed', 'no-reply']]);
  assert.equal(store.getState().answerDrafts[KEY], REPLY);
  await restart(storage, hive);
  assert.equal(hive.rows.length, 1, 'one failure, one row');
});

test('a send cut off by a shutdown before it was recorded comes back as a draft with a notice', async () => {
  const storage = memoryStorage();
  const before = typed(storage);
  before.getState().beginAskSend(KEY, REPLY);
  // Edited during the send: the sent text is what was lost.
  before.getState().setAnswerDraft(KEY, '');
  const hive = fakeHive([task]);
  const store = await restart(storage, hive);
  const ui = mount(store, cthOver(hive));
  const tree = await ui.settle({ task, open });
  assert.equal(ui.boxOf(tree).props.value, REPLY);
  assert.equal(ui.alertOf(tree), 'askMe.replyInterrupted');
  assert.deepEqual(hive.rows.map((r) => [r.cardId, r.stage, r.reason, r.length]), [['card-413', 'failed', 'interrupted', REPLY.length]]);
  noText(hive);
});

test('a send recorded just before the shutdown is finished at the next start, not offered again', async () => {
  const question = 'Which ladder do you mean?';
  for (const [text, recorded] of [
    [REPLY, card([{ ...open, a: REPLY, answeredAt: LATER }])],
    [question, card([open], { notes: `Lime asked on the ask "${open.q}": ${question}` })]
  ]) {
    const storage = memoryStorage();
    const before = makeStore(storage);
    before.getState().setAnswerDraft(KEY, text);
    before.getState().beginAskSend(KEY, text);
    const hive = fakeHive([recorded]);
    const store = await restart(storage, hive);
    assert.ok(!store.getState().answerDrafts[KEY]);
    assert.deepEqual(store.getState().askSends, {});
    assert.deepEqual(hive.rows, []);
  }
});

test('a draft whose ask was replaced stays with its own question, is listed, and moves only when Lime says so', async () => {
  const store = typed();
  const replaced = card([{ ...open, dismissedAt: LATER, supersededBy: LATER }, newer]);
  const box = mount(store, cthOver(fakeHive([replaced])));
  const shown = async () => box.boxOf(await box.settle({ task: replaced, open: newer })).props.value;
  assert.equal(await shown(), '', 'the old reply is not offered as an answer to the new question');

  const list = mountUnsent(store);
  assert.equal(list.render([]).text, '', 'nothing is called orphaned before the board has loaded');
  assert.equal(list.render([task]).text, '', 'an open ask shows its draft in its own box');
  const view = list.render([replaced]);
  for (const part of [REPLY, open.q, 'Ladders']) assert.ok(view.text.includes(part), part);
  view.button('askMe.unsentMove').props.onClick();
  assert.equal(await shown(), REPLY);
  assert.equal(list.render([replaced]).text, '');
});

test('an unsent reply is still listed when its card is done or gone, and Discard asks first', () => {
  const store = typed();
  const other = { ...card([]), id: 'other' };
  for (const cards of [[card([open], { status: 'done' })], [other]]) {
    const view = mountUnsent(store).render(cards);
    assert.ok(view.text.includes(REPLY));
    assert.equal(view.button('askMe.unsentMove'), undefined, 'no current question to move it to');
  }
  mountUnsent(store, { confirm: () => false }).render([other]).button('askMe.unsentDiscard').props.onClick();
  assert.equal(store.getState().answerDrafts[KEY], REPLY);
  mountUnsent(store).render([other]).button('askMe.unsentDiscard').props.onClick();
  assert.equal(store.getState().answerDrafts[KEY], '');
});

test('a key ask has no reply box, is never offered an old draft, and leaves no draft, send or log row', async () => {
  const storage = memoryStorage();
  const secret = { ...newer, secret: 'apikey:anthropic' };
  const keyCard = card([{ ...open, dismissedAt: LATER }, secret]);
  const store = typed(storage);
  const ui = mount(store, cthOver(fakeHive([keyCard])));
  assert.equal(ui.boxOf(await ui.settle({ task: keyCard, open: secret })), undefined);
  assert.equal(mountUnsent(store).render([keyCard]).button('askMe.unsentMove'), undefined);

  const hive = fakeHive([keyCard]);
  const VALUE = 'sk-ant-FAKE-value';
  assert.deepEqual(await answerAskFromUi(hive, keyCard.id, secret.q, VALUE, secret.askedAt), { ok: false, reason: 'secret' });
  assert.deepEqual([hive.rows, hive.patches, hive.routed], [[], [], []]);
  assert.ok(!storage.dump().includes(VALUE));
});

test('the card detail keeps the secret mark on an ask, so it never draws a reply box for a key', () => {
  globalThis.window = { location: { search: '' }, localStorage: { getItem: () => null } };
  let parseTasks;
  try { ({ parseTasks } = loadTs('src/renderer/src/components/TasksKanban.tsx')); } finally { delete globalThis.window; }
  const [parsed] = parseTasks({ tasks: [card([{ ...open, secret: 'apikey:anthropic' }, newer])] });
  assert.equal(parsed.humanQA[0].secret, 'apikey:anthropic');
  assert.equal('secret' in parsed.humanQA[1], false);
});

test('main records then routes, logs both ends, and answers only the ask that was named', async () => {
  const calls = [];
  const hive = fakeHive([card([open, newer])]);
  const { patchTask, routeHumanAnswer } = hive;
  hive.patchTask = (...a) => { calls.push('patch'); return patchTask(...a); };
  hive.routeHumanAnswer = (...a) => { calls.push('route'); return routeHumanAnswer(...a); };
  const r = await answerAskFromUi(hive, 'card-413', open.q, `  ${REPLY}\n`, ASKED);
  assert.equal(r.ok, true);
  assert.deepEqual(calls, ['patch', 'route']);
  assert.equal(hive.card('card-413').humanQA[0].a, REPLY);
  assert.deepEqual(hive.card('card-413').humanQA[1], newer, 'an ask added after the window last polled is untouched');
  assert.deepEqual(hive.rows.map((x) => [x.stage, x.length]), [['sent', REPLY.length], ['recorded', REPLY.length]]);

  const retry = await answerAskFromUi(hive, 'card-413', open.q, REPLY, ASKED);
  assert.equal(retry.ok, true, 'a retry of a recorded reply is not refused');
  assert.equal(hive.routed.length, 1, 'and is not mailed twice');
});

test('main refuses a reply to a replaced or re-asked question, and survives a throwing ledger or log', async (t) => {
  t.mock.method(console, 'error', () => {});
  const reasked = fakeHive([card([{ ...open, dismissedAt: LATER }, { ...open, askedAt: LATER }])]);
  assert.deepEqual(await answerAskFromUi(reasked, 'card-413', open.q, REPLY, ASKED), { ok: false, reason: 'ask-closed' });
  assert.equal(reasked.patches.length, 0);

  const broken = fakeHive([task], { patchTask: () => { throw new Error('disk full'); } });
  assert.deepEqual(await answerAskFromUi(broken, 'card-413', open.q, REPLY, ASKED), { ok: false, reason: 'error' });
  assert.equal(broken.rows.at(-1).reason, 'error');

  const mute = fakeHive([task], { appendLog: () => { throw new Error('log locked'); } });
  assert.equal((await answerAskFromUi(mute, 'card-413', open.q, REPLY, ASKED)).ok, true, 'a log failure never fails a reply');

  const off = fakeHive([task], { enabled: () => false });
  assert.deepEqual(await answerAskFromUi(off, 'card-413', open.q, REPLY, ASKED), { ok: false, reason: 'hive-off' });
});

test('draft keys round-trip, and a renderer failure report cannot carry text into the log', () => {
  assert.deepEqual(parseAskDraftKey(KEY), { cardId: 'card-413', ask: open });
  assert.equal(parseAskDraftKey('result:card-413'), null);
  assert.deepEqual(askReplyFailureRow({ cardId: 'c', length: 4, reason: 'interrupted', text: REPLY }),
    { kind: 'ask-reply', stage: 'failed', cardId: 'c', length: 4, surface: 'desktop', reason: 'interrupted' });
  for (const junk of [null, {}, { cardId: 'c', length: REPLY, reason: 'no-reply' }, { cardId: 'c', length: 4, reason: REPLY }]) {
    assert.equal(askReplyFailureRow(junk), null);
  }
});

// ─── Send-back 1 ────────────────────────────────────────────────────────────

const overPhone = (hive, body) => phoneAnswer(hive, body, { logAskReply: (row) => hive.appendLog(row) });
const stages = (hive) => hive.rows.map((r) => [r.stage, r.reason]);

test('a phone retry is confirmed only against the asking it was answering, not an older one in the same words', async () => {
  const q = 'Ship it?';
  const answered = { q, askedAt: ASKED, a: 'yes', answeredAt: ASKED };
  const dismissed = { q, askedAt: LATER, dismissedAt: LATER };
  for (const humanQA of [[answered, dismissed], [answered, dismissed, newer]]) {
    const hive = fakeHive([card(humanQA)]);
    assert.deepEqual(await overPhone(hive, { taskId: 'card-413', q, text: 'yes' }), { ok: false, error: 'question changed; refresh' });
    assert.deepEqual(stages(hive), [['sent', undefined], ['failed', 'ask-closed']]);
    assert.equal(hive.patches.length, 0);
  }
  const landed = fakeHive([card([answered, newer])]);
  assert.deepEqual(await overPhone(landed, { taskId: 'card-413', q, text: 'yes' }), { ok: true });
});

test('a reply saved on the card but not routed counts as sent, and its row says not-routed', async (t) => {
  t.mock.method(console, 'error', () => {});
  const boom = () => { throw new Error('mail down'); };
  for (const send of [
    (hive) => answerAskFromUi(hive, 'card-413', open.q, REPLY, ASKED),
    (hive) => overPhone(hive, { taskId: 'card-413', q: open.q, text: REPLY })
  ]) {
    const hive = fakeHive([task], { routeHumanAnswer: boom });
    const r = await send(hive);
    assert.equal(r.ok, true);
    if (r.humanQA) assert.deepEqual(r.humanQA, hive.card('card-413').humanQA);
    assert.equal(hive.card('card-413').humanQA[0].a, REPLY);
    assert.deepEqual(stages(hive).at(-1), ['failed', 'not-routed']);
  }
});

test('a failed Merge press says the merge was not recorded, without pointing at a saved reply', async () => {
  const storage = memoryStorage();
  const props = { task, open, merge: true };
  const store = makeStore(storage);
  const ui = mount(store, cthOver(fakeHive([task], { patchTask: () => false })));
  ui.mergeOf(await ui.settle(props)).props.onClick();
  await flush();
  const tree = await ui.settle(props);
  assert.equal(ui.alertOf(tree), 'askMe.mergeNotRecorded');
  assert.equal(ui.boxOf(tree).props.value, '');

  // The same after a shutdown cut the press off.
  const closed = memoryStorage();
  makeStore(closed).getState().beginAskSend(KEY, 'good', true);
  const next = await restart(closed, fakeHive([task]));
  const again = mount(next, cthOver(fakeHive([task])));
  assert.equal(again.alertOf(await again.settle(props)), 'askMe.mergeNotRecorded');
});

test('"good" typed into the box is a reply like any other: a failed send keeps it', async () => {
  const store = makeStore();
  store.getState().setAnswerDraft(KEY, 'good');
  const { ui, tree } = await press(store, cthOver(fakeHive([task], { patchTask: () => false })));
  assert.equal(ui.boxOf(tree).props.value, 'good');
  assert.equal(ui.alertOf(tree), 'askMe.replyNotSent');
});

test('the call App makes at start waits for the hive, then hands a cut-off send back as a draft', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const storage = memoryStorage();
  makeStore(storage).getState().beginAskSend(KEY, REPLY);
  const hive = fakeHive([task]);
  let calls = 0;
  const link = { ...cthOver(hive), hiveTasks: async () => { if (!calls++) throw new Error('host down'); return hive.tasks(); } };
  const host = { status: async () => ({ state: 'ready' }), onStatus: () => () => {}, pause: async () => {} };
  const store = makeStore(storage);
  await settleSendsAtStart(store.getState, link, host, () => false);
  assert.equal(calls, 2);
  assert.equal(store.getState().answerDrafts[KEY], REPLY);
  assert.equal(store.getState().askSends[KEY].failed, 'interrupted');
  assert.deepEqual(stages(hive), [['failed', 'interrupted']]);
});

// ─── The phone page ─────────────────────────────────────────────────────────

const phoneAsk = (e, extra = {}) => ({ id: 'card-413', title: 'Ladders', assignee: '', project: 'WWR', q: e.q, askedAt: e.askedAt, ...extra });
const phoneState = (asks) => ({ live: true, agents: [], asks, board: [] });
async function phone(storage, asks, answer) {
  const p = page([phoneState(asks)], { storage, answer });
  await tick(); await tick();
  p.tab('ask');
  return { p, box: () => p.main.all((n) => n.tagName === 'TEXTAREA')[0], button: (label) => p.main.all((n) => n.tagName === 'BUTTON' && n.textContent === label)[0] };
}

test('a phone draft survives a reload and a failed send, and is cleared once sent', async () => {
  const storage = memoryStorage();
  let first = await phone(storage, [phoneAsk(open)]);
  first.box().value = REPLY;
  first.box().oninput();

  const failing = await phone(storage, [phoneAsk(open)], { ok: false, error: 'task changed; refresh' });
  assert.equal(failing.box().value, REPLY);
  failing.button('Send').onclick();
  await tick(); await tick();
  assert.equal(failing.box().value, REPLY);
  assert.match(failing.p.text(), /task changed; refresh/);

  const working = await phone(storage, [phoneAsk(open)], { ok: true });
  working.button('Send').onclick();
  await tick(); await tick();
  first = await phone(storage, [phoneAsk(open)]);
  assert.equal(first.box().value, '');
});

test('a phone draft whose question was replaced is listed, even with nothing else waiting, and can be moved', async () => {
  const storage = memoryStorage();
  const typing = await phone(storage, [phoneAsk(open)]);
  typing.box().value = REPLY;
  typing.box().oninput();

  assert.ok((await phone(storage, [])).p.text().includes(REPLY));
  const secret = await phone(storage, [phoneAsk(newer, { secret: 'apikey:anthropic' })]);
  assert.ok(secret.p.text().includes(REPLY));
  assert.equal(secret.button('Move to the current question'), undefined, 'never into a key ask');

  const moved = await phone(storage, [phoneAsk(newer)]);
  assert.equal(moved.box().value, '');
  moved.button('Move to the current question').onclick();
  assert.equal(moved.box().value, REPLY);
});

test('on a card with two open asks a replaced phone draft moves to the newer one, the only one the phone answers', async () => {
  const replaced = { q: 'An ask since withdrawn.', askedAt: ASKED };
  const storage = memoryStorage();
  const typing = await phone(storage, [phoneAsk(replaced)]);
  typing.box().value = REPLY;
  typing.box().oninput();

  const secretNewest = await phone(storage, [phoneAsk(open), phoneAsk(newer, { secret: 'apikey:anthropic' })]);
  assert.ok(secretNewest.p.text().includes(REPLY));
  assert.equal(secretNewest.button('Move to the current question'), undefined, 'the phone refuses the older ask too');
  assert.ok(secretNewest.p.text().includes('Ladders'));

  const moved = await phone(storage, [phoneAsk(open), phoneAsk(newer)]);
  moved.button('Move to the current question').onclick();
  assert.deepEqual(JSON.parse(storage.getItem('md-phone-askDrafts')), { [`ans:card-413:${newer.q}`]: REPLY });
});

test('a key typed on the phone is never saved in the page storage', async () => {
  const storage = memoryStorage();
  const { p, button } = await phone(storage, [phoneAsk(open, { secret: 'apikey:anthropic' })], { ok: false, error: 'could not save the key' });
  p.main.all((n) => n.tagName === 'INPUT')[0].value = 'sk-ant-FAKE-value';
  button('Save').onclick();
  await tick(); await tick();
  assert.ok(!storage.dump().includes('sk-ant'));
});
