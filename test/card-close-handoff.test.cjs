'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const loadTs = require('../test-support/load-ts.cjs');
const { indexSource } = require('../test-support/main-source.cjs');
const { holdsDormantWake, restartPendingRefusal } = loadTs('src/main/restartPending.ts');
const restartPendingOff = { state: () => null, isOn: () => false };

function mainHandler({ cards = [], hasMail = false, idle = true, boundary = true, eligible = true, canClose = true } = {}) {
  const source = indexSource();
  const start = source.indexOf("ipcMain.handle('hive:cardClose',");
  const snippet = source.slice(start, source.indexOf('\n});', start) + 4);
  let handler;
  const kills = [];
  const forgets = [];
  const ctx = {
    ipcMain: { handle: (_name, fn) => { handler = fn; } },
    isDesktopSender: () => false, ptyForAgent: () => 'pty',
    pendingCardCloses: new Set(['worker']),
    refuseCardClose: (_id, error) => ({ ok: false, error }),
    todoNudgeFacts: () => ({ eligible, canClose, cards, hasMail }),
    todoNudger: { closeStands: () => idle, shouldClose: () => boundary, finished: () => true },
    ptyManager: { kill: id => kills.push(id) }, teardownPty: () => {},
    hive: { appendLog: () => {} }, console: { log: () => {} },
    agentPicker: { forget: (id) => forgets.push(id) },
    holdsDormantWake, restartPending: restartPendingOff
  };
  vm.createContext(ctx);
  vm.runInContext(ts.transpileModule(snippet, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, ctx);
  return { result: handler({ sender: {} }, 'worker'), kills, forgets };
}

test('accepted last-card close parks; open work or unread mail requests a fresh wake', () => {
  for (const [state, wake] of [[{}, false], [{ cards: [{ id: 'next', status: 'todo' }] }, true], [{ hasMail: true }, true]]) {
    const h = mainHandler(state);
    assert.equal(h.result.ok, true);
    assert.equal(h.result.wake, wake);
    assert.deepEqual(h.kills, ['pty']);
  }
});

test('a close with no next card forgets the session pick; a card hop keeps it', () => {
  assert.deepEqual(mainHandler({}).forgets, ['worker']);
  assert.deepEqual(mainHandler({ hasMail: true }).forgets, ['worker'], 'mail alone is no card to keep the pick for');
  assert.deepEqual(mainHandler({ cards: [{ id: 'next', status: 'todo' }] }).forgets, []);
});

test('main revalidates idle, handoff, eligibility and closeability before killing', () => {
  for (const state of [{ idle: false }, { boundary: false }, { eligible: false }, { canClose: false }]) {
    const h = mainHandler(state);
    assert.equal(h.result.ok, false);
    assert.deepEqual(h.kills, []);
  }
});

test('renderer honors parked result and preserves queued-message/draft guards', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/renderer/src/hooks/useHive.ts'), 'utf8');
  const start = source.indexOf('const offCardClose =');
  const snippet = source.slice(start, source.indexOf('\n    const offIdlePark', start));
  for (const [wake, draft, queue] of [[false, '', []], [true, '', []], [true, 'unfinished message', []], [true, '', ['pending']]]) {
    let callback;
    const calls = [];
    const agent = { id: 'worker', ptyId: 'pty', cwd: '/project' };
    const state = { agents: [agent], messageQueues: { worker: queue }, drafts: { worker: draft }, sleepAgent: (_id, opts) => calls.push(['sleep', opts.rewaking]) };
    const ctx = {
      window: { cth: {
        onHiveCardCloseDue: fn => { callback = fn; },
        hiveCardCloseRefuse: (_id, reason) => { calls.push(['refuse', reason]); return Promise.resolve(); },
        hiveCardClose: () => { calls.push(['close']); return Promise.resolve({ ok: true, wake }); }
      } },
      closing: false, config: {}, useStore: { getState: () => state },
      disposeTerminal: () => {}, wakeDormantAgent: () => calls.push(['wake']), console: { log: () => {} }
    };
    vm.createContext(ctx);
    vm.runInContext(ts.transpileModule(snippet, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, ctx);
    await callback({ agentId: 'worker' });
    if (draft || queue.length) assert.deepEqual(calls, [['refuse', draft ? 'draft' : 'queued-message']]);
    else assert.deepEqual(calls, [['close'], ['sleep', wake], ...(wake ? [['wake']] : [])]);
  }
});

test('setCardPatchGate card-start-refused guarantees fresh-session close on idle even after prior close refusals', () => {
  const { TodoNudger, openCards, cardStartRefusal } = loadTs('src/main/todoNudge.ts');
  const { campToolEngine } = loadTs('src/shared/campToolCall.ts');
  const source = indexSource();
  const start = source.indexOf('hive.setCardPatchGate(');
  const snippet = source.slice(start, source.indexOf('\n});', start) + 4);
  let seq = 0;
  const pending = new Map();
  const scheduler = {
    set: (fn) => { const h = ++seq; pending.set(h, fn); return h; },
    clear: (h) => { pending.delete(h); }
  };
  const flush = () => { for (const [h, fn] of [...pending]) { pending.delete(h); fn(); } };
  const ledger = [
    { id: 'old-card', assignee: 'worker', status: 'done', notes: 'awaiting boss merge', brief: 'merged' },
    { id: 'next-card', assignee: 'worker', status: 'todo' }
  ];
  const closes = [];
  const nudges = [];
  const logs = [];
  const facts = (id) => ({
    eligible: true,
    hasMail: false,
    canClose: true,
    cards: openCards(id, ledger),
    finishedCards: ledger.filter((c) => c.assignee === id && (c.status === 'done' || c.status === 'blocked')),
    memoryUpdated: true
  });
  const todoNudger = new TodoNudger({
    facts,
    nudge: (_id, cards) => { nudges.push(cards.map((c) => c.id)); return true; },
    ignored: () => {},
    close: (_id, cards) => { closes.push(cards.map((c) => c.id)); return true; },
    scheduler
  });
  let gate;
  const ctx = {
    hive: {
      setCardPatchGate: (fn) => { gate = fn; },
      offerCards: (_id, cards) => ({ cards }),
      heldOff: () => false,
      appendLog: (entry) => logs.push(entry),
      agentProvider: () => 'claude'
    },
    todoNudgeFacts: facts,
    todoNudger,
    openCards,
    cardStartRefusal,
    campToolEngine,
    tasksOf: (l) => l,
    restartPendingRefusal, restartPending: restartPendingOff,
    mergeOnlyOn: () => false
  };
  vm.createContext(ctx);
  vm.runInContext(ts.transpileModule(snippet, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, ctx);

  todoNudger.begin('worker', ['old-card', 'next-card'], ['old-card']);
  todoNudger.noteHook('worker', 'Stop');
  flush();
  todoNudger.closeRefused('worker', 'queued-message');
  flush();
  todoNudger.closeRefused('worker', 'queued-message');
  assert.equal(closes.length, 2);

  todoNudger.noteHook('worker', 'PreToolUse');
  const refusal = gate('worker', 'next-card', { status: 'doing' }, ledger);
  assert.match(String(refusal), /starts in a fresh session/);
  assert.equal(logs.some((e) => e.kind === 'card-start-refused' && e.card === 'next-card'), true);

  todoNudger.noteHook('worker', 'Stop');
  flush();
  assert.equal(closes.length, 3, 'session must propose close after card-start-refused and Stop');
  assert.deepEqual(closes.at(-1), ['next-card']);
  assert.deepEqual(nudges, [], 'must never nudge old session onto next-card');
});
