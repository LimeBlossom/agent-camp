'use strict';

/**
 * OpenAskAnswer (the reply box shared by ASK ME and the card's Human Q&A) against the store it
 * writes to. A reply typed while a send is in flight must survive the send settling, and the
 * Merge press must not wipe a reply being typed. Component code runs with stubbed hooks and no
 * DOM (the same harness as desktop-backlog-interactions.test.cjs); the store is a zustand store
 * with the same answerDrafts slice as src/renderer/src/store/store.ts.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');
const { makeStore, mount, flush } = require('../test-support/open-ask-answer-harness.cjs');

const ASKED = '2026-12-05T01:00:00Z';
const Q = 'Which colour for the header?';
const open = { q: Q, askedAt: ASKED };
const task = { id: 'card-1', title: 'Card', status: 'blocked', assignee: 'w1', humanQA: [open] };

const { MERGE_ANSWER } = loadTs('src/shared/mergeAsk.ts');


test('a reply typed while the send is in flight survives the send settling', async () => {
  const store = makeStore();
  store.getState().setAnswerDraft(task.id, 'Use the blue header');
  let land;
  const inFlight = new Promise((resolve) => { land = resolve; });
  const cth = {
    hivePatchTask: () => inFlight.then(() => ({ ok: true })),
    hiveHumanAnswer: async () => ({ ok: true })
  };
  const ui = mount(store, cth);
  const props = { task, open, onAnswered() {} };

  let tree = await ui.settle(props);
  ui.boxOf(tree).props.onSend();
  tree = await ui.settle(props);
  assert.equal(ui.boxOf(tree).props.busy, true, 'the send is in flight');

  ui.boxOf(tree).props.onChange('Use the blue header, and the border too');
  land();
  await flush();
  tree = await ui.settle(props);

  assert.equal(store.getState().answerDrafts[task.id], 'Use the blue header, and the border too',
    'the reply typed during the send is kept');
  assert.equal(ui.boxOf(tree).props.value, 'Use the blue header, and the border too');
});

test('a sent reply with nothing typed after it is cleared from the store', async () => {
  const store = makeStore();
  store.getState().setAnswerDraft(task.id, 'Use the blue header');
  const cth = { hivePatchTask: async () => ({ ok: true }), hiveHumanAnswer: async () => ({ ok: true }) };
  const ui = mount(store, cth);
  const props = { task, open, onAnswered() {} };

  const tree = await ui.settle(props);
  ui.boxOf(tree).props.onSend();
  await flush();
  await ui.settle(props);

  assert.equal(store.getState().answerDrafts[task.id], '');
});

test('a Merge press leaves a reply typed in the box alone', async () => {
  const store = makeStore();
  store.getState().setAnswerDraft(task.id, 'half a sentence');
  const cth = { hivePatchTask: async () => ({ ok: true }), hiveHumanAnswer: async () => ({ ok: true }) };
  const ui = mount(store, cth);
  const props = { task, open, merge: true, onAnswered() {} };

  const tree = await ui.settle(props);
  const merge = ui.mergeOf(tree);
  assert.equal(merge.props.children, 'askMe.merge', 'the Merge button is drawn for a merge ask');
  merge.props.onClick();
  await flush();
  await ui.settle(props);

  assert.equal(store.getState().answerDrafts[task.id], 'half a sentence');
});

test('a throw from onAnswered after the send landed leaves the sent draft cleared, and the box idle', async () => {
  const store = makeStore();
  store.getState().setAnswerDraft(task.id, 'Use the blue header');
  const cth = { hivePatchTask: async () => ({ ok: true }), hiveHumanAnswer: async () => ({ ok: true }) };
  const ui = mount(store, cth);
  const props = { task, open, onAnswered() { throw new Error('boom'); } };

  let tree = await ui.settle(props);
  ui.boxOf(tree).props.onSend();
  await flush();
  tree = await ui.settle(props);

  assert.equal(store.getState().answerDrafts[task.id], '', 'the answer was saved, so the draft is not kept for a retry');
  assert.equal(ui.boxOf(tree).props.busy, false);
});
