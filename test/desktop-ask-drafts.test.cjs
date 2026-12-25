'use strict';

/**
 * The desktop-mode ASK ME pop-up runs on an in-memory session, so its localStorage is not the primary's and ends with
 * Camp. Replies typed or sent there must reach the primary, which saves them. Runs the real main-side relay
 * (src/main/desktop.ts) between two real stores, each on its own storage.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const loadTs = require('../test-support/load-ts.cjs');
const { makeStore, memoryStorage, fakeHive, cthOver, mount, mountUnsent } = require('../test-support/open-ask-answer-harness.cjs');

const defaultSession = {};
const handlers = { on: new Map(), handle: new Map() };
const made = [];
function contents(session) {
  const wc = { session, listeners: [], isDestroyed: () => false, setWindowOpenHandler() {} };
  wc.send = (ch, payload) => { if (ch === 'desktop:answerChange') for (const cb of wc.listeners) cb(structuredClone(payload)); };
  return wc;
}
class FakeWindow {
  constructor() { this.webContents = contents({}); made.push(this); }
  static fromWebContents(wc) { return Object.assign(Object.create(FakeWindow.prototype), { webContents: wc }); }
  isDestroyed() { return false; }
  getBounds() { return { x: 0, y: 0, width: 800, height: 600 }; }
  setAlwaysOnTop() {} once() {} on() {} show() {} showInactive() {} hide() {} focus() {} destroy() {}
  loadURL() { return Promise.resolve(); }
}
const fakeElectron = {
  app: { commandLine: { appendSwitch() {} } }, BrowserWindow: FakeWindow, session: { defaultSession },
  screen: { getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }) },
  ipcMain: { on: (ch, fn) => handlers.on.set(ch, fn), handle: (ch, fn) => handlers.handle.set(ch, fn) }
};
const realLoad = Module._load;
Module._load = function (req, ...rest) { return req === 'electron' ? fakeElectron : realLoad.call(this, req, ...rest); };
const desktop = loadTs('src/main/desktop.ts');
const { askDraftKey } = loadTs('src/shared/askDrafts.ts');
const { followAnswers, settleAskSends } = loadTs('src/renderer/src/store/answerDrafts.ts');

const open = { q: 'How do the three ladders end?', askedAt: '2026-12-21T06:52:00.000Z' };
const task = { id: 'card-413', title: 'Ladders', status: 'blocked', assignee: 'w1', humanQA: [open] };
const KEY = askDraftKey(task.id, open);
const REPLY = 'The long reworded answer, several paragraphs of it.';

/** One window's store, joined to main as its page joins it. */
async function join(wc, storage) {
  const store = makeStore(storage, (change) => handlers.on.get('desktop:answerChange')({ sender: wc }, structuredClone(change)));
  await followAnswers(store.getState, {
    desktopAnswers: async (saved) => structuredClone(handlers.handle.get('desktop:answers')({ sender: wc }, structuredClone(saved))),
    onDesktopAnswerChange: (cb) => { wc.listeners.push(cb); return () => {}; }
  }).ready;
  return store;
}
async function openPrimary(storage) {
  const wc = contents(defaultSession);
  handlers.on.get('desktop:publish')({ sender: wc }, { agents: [] });
  return { wc, store: await join(wc, storage) };
}

desktop.registerDesktopMode({ rendererUrl: 'http://localhost/' });
const saved = memoryStorage();
let primary, popup;

test('the pop-up opens with the replies the primary saved', async () => {
  makeStore(saved).getState().setAnswerDraft('ask:older', 'typed in the last run');
  primary = await openPrimary(saved);
  handlers.handle.get('desktop:enter')({ sender: primary.wc });
  handlers.handle.get('desktop:askMe')({ sender: made[0].webContents }, true);
  assert.equal(made.length, 2, 'the strip and the ASK ME pop-up');
  popup = await join(made[1].webContents, memoryStorage());
  assert.equal(popup.getState().answerDrafts['ask:older'], 'typed in the last run');
});

test('a reply typed in the pop-up is in its box after a restart, and shows in the main window at once', () => {
  popup.getState().setAnswerDraft(KEY, REPLY);
  assert.equal(primary.store.getState().answerDrafts[KEY], REPLY);
  assert.equal(makeStore(saved).getState().answerDrafts[KEY], REPLY);
  assert.ok(!JSON.stringify(desktop.publishedState()).includes(REPLY), 'the slice the phone reads has no reply text');
});

test('a change in the main window reaches the open pop-up', () => {
  primary.store.getState().setAnswerDraft('ask:older', '');
  assert.ok(!popup.getState().answerDrafts['ask:older']);
});

test('a pop-up send cut off by a shutdown is restored and logged at the next start', async () => {
  popup.getState().beginAskSend(KEY, REPLY);
  popup.getState().setAnswerDraft(KEY, '');

  const hive = fakeHive([task]);
  const next = makeStore(saved);
  await settleAskSends(next.getState, next.getState().askSends, hive.tasks(), cthOver(hive).hiveAskReplyFailed);
  const ui = mount(next, cthOver(hive));
  const tree = await ui.settle({ task, open });
  assert.equal(ui.boxOf(tree).props.value, REPLY);
  assert.equal(ui.alertOf(tree), 'askMe.replyInterrupted');
  assert.deepEqual(hive.rows.map((r) => [r.cardId, r.reason, r.length]), [['card-413', 'interrupted', REPLY.length]]);
});

test('a failed pop-up send shows in the main window, and a recorded one leaves nothing there', () => {
  popup.getState().beginAskSend(KEY, REPLY);
  popup.getState().failAskSend(KEY, 'not-saved', true);
  assert.equal(primary.store.getState().askSends[KEY].failed, 'not-saved');
  assert.equal(primary.store.getState().answerDrafts[KEY], REPLY);

  popup.getState().beginAskSend(KEY, REPLY);
  popup.getState().setAnswerDraft(KEY, '');
  popup.getState().endAskSend(KEY);
  const after = makeStore(saved).getState();
  assert.equal(after.answerDrafts[KEY], undefined);
  assert.equal(after.askSends[KEY], undefined);
});

test('a reply typed in the pop-up while the primary reloads is saved once it is back', async () => {
  primary.wc.isDestroyed = () => true;
  popup.getState().setAnswerDraft(KEY, REPLY);
  assert.equal(makeStore(saved).getState().answerDrafts[KEY], undefined, 'the primary missed it');
  primary = await openPrimary(saved);
  assert.equal(primary.store.getState().answerDrafts[KEY], REPLY);
  assert.equal(makeStore(saved).getState().answerDrafts[KEY], REPLY);
});

test('a floor window, on its own session, neither reads nor changes the replies', () => {
  const floor = contents({});
  assert.equal(handlers.handle.get('desktop:answers')({ sender: floor }, { drafts: {}, sends: {} }), null);
  handlers.on.get('desktop:answerChange')({ sender: floor }, { key: KEY, draft: 'from a floor' });
  handlers.on.get('desktop:answerChange')({ sender: made[1].webContents }, { key: KEY, draft: 7 });
  assert.equal(primary.store.getState().answerDrafts[KEY], REPLY);
});

test('with two asks open, a reply to the older one stays its own: not listed as unsent, not movable to the newer', async () => {
  const newer = { q: 'Which ladder first?', askedAt: '2026-12-21T20:00:00.000Z' };
  const both = { ...task, humanQA: [open, newer] };
  const store = makeStore();
  store.getState().setAnswerDraft(KEY, REPLY);
  assert.equal(mountUnsent(store).render([both]).text, '');

  // ASK ME draws one box, for the newest ask; the older one gets its own while it holds a reply.
  const shown = await mount(store, cthOver(fakeHive([both]))).older({ task: both, open });
  assert.deepEqual([shown.type.name, shown.props.open.q], ['OpenAskAnswer', open.q]);
  assert.equal(await mount(makeStore(), cthOver(fakeHive([both]))).older({ task: both, open }), null);
});
