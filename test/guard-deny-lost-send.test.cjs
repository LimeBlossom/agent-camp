'use strict';

// Card 2297: a guard-denied command that wrote outbox files lost those messages; the worker is told so, at the deny and again at its Stop.
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { denyReasonFor, LostSendWatch } = loadTs('src/main/lostSend.ts');
const { TodoNudger, todoNudgeText } = loadTs('src/main/todoNudge.ts');
const { stoppedWhy } = loadTs('src/shared/agentCurrentCard.ts');

const OUTBOX_CMD = "cat > $AGENT_DIR/outbox/a.json <<'EOF'\n{}\nEOF\ncat > $AGENT_DIR/outbox/b.json <<'EOF'\n{\"act\":\"done\"}\nEOF\nsed -i '1i x' memory.md";

test('a deny of a command that writes outbox files says those messages were NOT sent', () => {
  const out = denyReasonFor('memory edits go through apply_patch', OUTBOX_CMD);
  assert.ok(out.startsWith('memory edits go through apply_patch'));
  assert.match(out, /NOT sent/);
  assert.match(out, /outbox/);
});

test('a deny of a command that touches no outbox file is unchanged', () => {
  assert.equal(denyReasonFor('nope', 'git push origin main'), 'nope');
});

const doing = (extra = {}) => ({ id: 'task-1-2256', status: 'doing', ...extra });

test('after a denied outbox command, a doing card with no done gets a specific lost-send note', () => {
  const w = new LostSendWatch();
  w.note('a1', OUTBOX_CMD, 1000);
  const note = w.lostFor('a1', [doing()]);
  assert.match(note, /denied/);
  assert.match(note, /NOT sent/);
  assert.match(note, /2256/);
});

test('no note once the card has a done or testsReady, for another agent, or without a deny', () => {
  const w = new LostSendWatch();
  assert.equal(w.lostFor('a1', [doing()]), undefined);
  w.note('a1', OUTBOX_CMD, 1000);
  assert.equal(w.lostFor('a1', [doing({ doneAt: '2026-12-07T20:00:00Z' })]), undefined);
  assert.equal(w.lostFor('a1', [doing({ testsReady: { head: 'x' } })]), undefined);
  assert.equal(w.lostFor('a2', [doing()]), undefined);
  assert.equal(w.lostFor('a1', [{ id: 'c', status: 'todo' }]), undefined);
});

test('a denied command that writes no outbox file records nothing; forget drops the record', () => {
  const w = new LostSendWatch();
  w.note('a1', 'git push', 1000);
  assert.equal(w.lostFor('a1', [doing()]), undefined);
  w.note('a1', OUTBOX_CMD, 1000);
  w.forget('a1');
  assert.equal(w.lostFor('a1', [doing()]), undefined);
});

test('the nudge text names the lost send when given one', () => {
  const text = todoNudgeText([doing()], '/o', { lostSend: 'LOST-SEND-LINE' });
  assert.match(text, /LOST-SEND-LINE/);
  assert.doesNotMatch(todoNudgeText([doing()], '/o'), /LOST-SEND-LINE/);
});

test('a lost send re-nudges an agent whose card set was already nudged', () => {
  const queue = [];
  const scheduler = { set: (fn) => { queue.push(fn); return fn; }, clear: (h) => { const i = queue.indexOf(h); if (i >= 0) queue.splice(i, 1); } };
  const facts = { eligible: true, hasMail: false, cards: [doing()] };
  let nudges = 0;
  const nudger = new TodoNudger({ facts: () => facts, nudge: () => { nudges++; return true; }, ignored: () => {}, scheduler, delayMs: 1 });
  const stop = () => { nudger.noteHook('a1', 'Stop'); while (queue.length) queue.shift()(); };
  stop();
  assert.equal(nudges, 1);
  stop();
  assert.equal(nudges, 1, 'same cards stay latched');
  facts.lostSend = 'LOST';
  stop();
  assert.equal(nudges, 2, 'a lost send is news');
});

test('a stopped agent holding a doing card with no done says why', () => {
  const tasks = [{ id: 'task-1-2256', assignee: 'a1', status: 'doing' }];
  assert.equal(stoppedWhy({ status: 'idle', tasks, agentId: 'a1' }), 'stopped: card 2256 doing, no done received');
});

test('no stopped reason while working, with a done recorded, or with no doing card', () => {
  const doingCard = { id: 'task-1-2256', assignee: 'a1', status: 'doing' };
  assert.equal(stoppedWhy({ status: 'working', tasks: [doingCard], agentId: 'a1' }), null);
  assert.equal(stoppedWhy({ status: 'idle', tasks: [{ ...doingCard, doneAt: 'x' }], agentId: 'a1' }), null);
  assert.equal(stoppedWhy({ status: 'idle', tasks: [{ ...doingCard, testsReady: {} }], agentId: 'a1' }), null);
  assert.equal(stoppedWhy({ status: 'idle', tasks: [{ ...doingCard, assignee: 'a2' }], agentId: 'a1' }), null);
  assert.equal(stoppedWhy({ status: 'idle', tasks: [{ ...doingCard, status: 'todo' }], agentId: 'a1' }), null);
});
