'use strict';

/**
 * Wrap-up waits only on workers with live work (Lime snip 2026-11-30).
 * The dialog read '1 / 4 workers confirmed' with the 1 being Scorbunny, excused
 * as frozen, and waited on Grookey, Charmander and Bulbasaur, idle at their
 * prompts for 22 to 44 minutes with no doing card. The button row also ran
 * past the dialog's left edge.
 *
 * 1) a worker at its prompt with no doing card and no unsent outbox has nothing
 *    to save: it is excused at start, never steered, never waited on;
 * 2) the count is 'confirmed of those we wait on': excused workers leave both
 *    sides of the fraction;
 * 3) the buttons stay inside the dialog at max content (they wrap).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const React = require('react');
const ReactDOMServer = require('react-dom/server');
globalThis.React = React;
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { indexSource } = require('../test-support/main-source.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { ClosingTimeController, nothingToSave } = loadTs('src/main/closingTime.ts');
const { QuitWarningModal } = loadTs('src/renderer/src/components/QuitWarningModal.tsx');

const ROOT = path.join(__dirname, '..');

const WORKERS = [
  { id: 'grookey', name: 'Grookey' },
  { id: 'charmander', name: 'Charmander' },
  { id: 'bulbasaur', name: 'Bulbasaur' },
  { id: 'scorbunny', name: 'Scorbunny' }
];

async function rig(t, { tasks, status }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wrapup-live-work-'));
  t.after(() => rmTree(dir));
  const hive = new HiveManager(() => dir);
  await hive.ensureAgent({ id: 'boss', name: 'Boss', provider: 'claude', cwd: dir, isGod: true });
  for (const w of WORKERS) await hive.ensureAgent({ ...w, provider: 'claude', cwd: dir });
  hive.writeTasks(tasks);
  const events = [];
  const steered = [];
  const control = { unhalt() {}, steer: (id) => steered.push(id), clearSteers() {} };
  const ct = new ClosingTimeController(
    hive,
    () => ['boss', ...WORKERS.map((w) => w.id)],
    () => ({ send: (ch, ev) => { if (ch === 'app:closingTime') events.push(ev); } }),
    () => {},
    control,
    (id) => status[id] ?? { canAnswer: true, idle: false }
  );
  hive.setRoutedObserver((msg, targets) => ct.onRouted(msg, targets));
  t.after(() => ct.cancel());
  return { hive, ct, events, steered, last: () => events[events.length - 1] };
}

const card = (id, assignee, status) => ({ id, title: id, assignee, status, dependsOn: [] });

test('Step 1: nothing to save means idle at the prompt, no doing card, no unsent outbox', () => {
  assert.equal(nothingToSave({ idle: true, doingCards: 0, unsentOutbox: false }), true);
  assert.equal(nothingToSave({ idle: false, doingCards: 0, unsentOutbox: false }), false, 'mid-turn: it is working');
  assert.equal(nothingToSave({ idle: true, doingCards: 1, unsentOutbox: false }), false, 'a doing card holds state');
  assert.equal(nothingToSave({ idle: true, doingCards: 0, unsentOutbox: true }), false, 'an unsent outbox is in flight');
});

test('Step 1: idle workers with no doing card are excused at start and never steered', async (t) => {
  const r = await rig(t, {
    tasks: [
      card('g-doing', 'grookey', 'doing'),
      card('c-todo', 'charmander', 'todo'),
      card('b-blocked', 'bulbasaur', 'blocked')
    ],
    status: {
      grookey: { canAnswer: true, idle: true, silentSecAgo: 2640 },
      charmander: { canAnswer: true, idle: true, silentSecAgo: 1620 },
      bulbasaur: { canAnswer: true, idle: true, silentSecAgo: 1320 },
      scorbunny: { canAnswer: false, frozen: true, reason: 'frozen', silentSecAgo: 3540 }
    }
  });
  assert.equal(r.ct.start().ok, true);
  const ev = r.last();
  assert.deepEqual(ev.missing.map((w) => w.id), ['grookey'], 'only the worker with a doing card is waited on');
  assert.deepEqual(ev.excused.map((w) => w.id).sort(), ['bulbasaur', 'charmander', 'scorbunny']);
  assert.match(ev.excused.find((w) => w.id === 'charmander').reason, /idle, no doing card/);
  assert.deepEqual(r.steered.filter((id) => id !== 'boss'), ['grookey'], 'excused idle workers are not told to ACK');
  const cards = r.hive.tasks().tasks;
  assert.equal(cards.find((c) => c.id === 'c-todo').status, 'todo', 'an idle worker\'s todo card is not parked');
});

test('Step 1: a busy worker or one with an unsent outbox is still waited on', async (t) => {
  const r = await rig(t, {
    tasks: [],
    status: {
      grookey: { canAnswer: true, idle: false },
      charmander: { canAnswer: true, idle: true, unsentOutbox: true },
      bulbasaur: { canAnswer: true, idle: true },
      scorbunny: { canAnswer: true, idle: true }
    }
  });
  r.ct.start();
  assert.deepEqual(r.last().missing.map((w) => w.id).sort(), ['charmander', 'grookey']);
});

test('Step 2: the count leaves excused workers out of both sides', async (t) => {
  const r = await rig(t, {
    tasks: [card('g', 'grookey', 'doing'), card('c', 'charmander', 'doing'), card('b', 'bulbasaur', 'doing')],
    status: { scorbunny: { canAnswer: false, frozen: true, reason: 'frozen' } }
  });
  r.ct.start();
  assert.equal(r.last().acked, 0);
  assert.equal(r.last().total, 3, 'Scorbunny is excused, not waited on');
  r.ct.onRouted({ from: 'grookey', subject: 'WRAP-UP-ACK' }, ['boss']);
  assert.equal(r.last().acked, 1);
  assert.equal(r.last().total, 3);
});

function renderModal(closing) {
  return ReactDOMServer.renderToStaticMarkup(React.createElement(QuitWarningModal, {
    ptyCount: 6, closing, onCancel() {}, onConfirm() {}, onCloseWithout() {}
  }));
}

test('Step 3: at max content the button row wraps and the long button can wrap its label', () => {
  const missing = ['Grookey', 'Charmander', 'Bulbasaur', 'Squirtle', 'Pikachu'].map((name) => ({ id: name.toLowerCase(), name, silentSecAgo: 1500, reason: 'no WRAP-UP-ACK yet' }));
  const html = renderModal({ phase: 'progress', acked: 1, total: 6, missing, excused: [{ id: 's', name: 'Scorbunny', reason: 'frozen' }] });
  assert.match(html, /1 \/ 6 WORKERS CONFIRMED/);
  const row = html.match(/<div style="([^"]*)">(?:(?!<div).)*cancel/);
  assert.ok(row, 'button row found');
  assert.match(row[1], /flex-wrap:\s*wrap/, 'the button row wraps instead of running out of the dialog');
  const close = html.match(/<button[^>]*style="([^"]*)"[^>]*>close without/);
  assert.ok(close, 'close-without button found');
  assert.match(close[1], /white-space:\s*normal/, 'a long close-without label wraps inside its button');
  assert.match(close[1], /height:\s*auto/, 'and the button grows to fit it');
  assert.match(close[1], /max-width:\s*100%/, 'and never outgrows the row');
});

test('Step 1: the idle park before the brief uses the same rule', () => {
  const src = indexSource();
  assert.match(src, /function idleParkable[\s\S]{0,400}nothingToSave\(/, 'idleParkable reads the closingTime rule');
  assert.match(src, /function closingWorkerStatus[\s\S]{0,2000}idle:\s*todoNudger\.isIdle\(id\)/, 'the worker status carries session idleness');
  assert.match(src, /function closingWorkerStatus[\s\S]{0,2000}unsentOutbox/, 'and whether its outbox holds unsent mail');
});
