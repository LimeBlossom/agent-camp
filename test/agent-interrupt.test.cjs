'use strict';

// Boss interrupt (card task-20261207-boss-interrupt): stop an agent mid-turn and put a
// message in front of it now. Pure module src/main/agentInterrupt.ts; main wires the deps.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const {
  INTERRUPT_AGENT_ACT, validateInterruptRequest, interruptPromptText, commandPids, freezeOrder, createAgentInterrupter, parseProcStat
} = loadTs('src/main/agentInterrupt.ts');

const ESC = '\x1b';
const roster = {
  godId: 'chief',
  known: (id) => ['chief', 'worker', 'other'].includes(id),
  isGod: (id) => id === 'chief'
};

test('the harness act is interrupt-agent', () => {
  assert.equal(INTERRUPT_AGENT_ACT, 'interrupt-agent');
});

test('validate: Boss only, never itself, known agent, a message, killRunning boolean', () => {
  assert.deepEqual(validateInterruptRequest('chief', { agentId: 'worker', message: ' Stop the render ' }, roster),
    { ok: true, request: { agentId: 'worker', message: 'Stop the render', killRunning: false } });
  assert.deepEqual(validateInterruptRequest('chief', { agentId: 'worker', message: 'x', killRunning: true }, roster).request.killRunning, true);
  for (const [sender, body, why] of [
    ['worker', { agentId: 'other', message: 'stop' }, /boss|forbidden/i],
    ['chief', { agentId: 'chief', message: 'stop' }, /itself/i],
    ['chief', { agentId: 'ghost', message: 'stop' }, /unknown/i],
    ['chief', { agentId: '../x', message: 'stop' }, /invalid agentId/i],
    ['chief', { agentId: 'worker', message: '   ' }, /message/i],
    ['chief', { agentId: 'worker', message: 'stop', killRunning: 'yes' }, /killRunning/]
  ]) {
    const r = validateInterruptRequest(sender, body, roster);
    assert.equal(r.ok, false, JSON.stringify(body));
    assert.match(r.error, why);
  }
});

test('prompt text: one line, no control characters, names the sender, the message and killed pids', () => {
  const text = interruptPromptText({ by: 'chief', message: 'line1\r\nline2\x1b[A\ttail', killedPids: [210, 211] });
  assert.doesNotMatch(text, /[\x00-\x1f\x7f]/, 'typed raw into a TUI: a newline submits early and ESC cancels');
  assert.match(text, /interrupt/i);
  assert.match(text, /chief/);
  assert.match(text, /line1/);
  assert.match(text, /line2/);
  assert.match(text, /210/);
  assert.match(text, /211/);
  assert.doesNotMatch(interruptPromptText({ by: 'chief', message: 'go', killedPids: [] }), /killed/i);
});

// Host view of /proc: Camp 100 owns two agent PTYs. Agent A's PTY root 200 (bwrap) runs
// claude 201, which runs an MCP server 202 in the session's own process group, a Bash tool
// command 210 in its own group (Claude Code spawns them detached), whose render 211 started
// a worker 212 in yet another group. Agent B's PTY root 300 has its own command 310.
const PROCS = [
  { pid: 1, ppid: 0, pgid: 1 },
  { pid: 100, ppid: 1, pgid: 100 },
  { pid: 200, ppid: 100, pgid: 200 },
  { pid: 201, ppid: 200, pgid: 200 },
  { pid: 202, ppid: 201, pgid: 200 },
  { pid: 210, ppid: 201, pgid: 210 },
  { pid: 211, ppid: 210, pgid: 210 },
  { pid: 212, ppid: 211, pgid: 212 },
  { pid: 300, ppid: 100, pgid: 300 },
  { pid: 301, ppid: 300, pgid: 300 },
  { pid: 310, ppid: 301, pgid: 310 }
];

test('command pids: only subtrees that left the agent session group, never the agent, its MCP servers, Camp or another agent', () => {
  assert.deepEqual(commandPids(PROCS, 200), [210, 211, 212]);
  assert.deepEqual(commandPids(PROCS, 300), [310]);
  assert.deepEqual(commandPids(PROCS, 999), [], 'unknown root: nothing');
  assert.deepEqual(commandPids(PROCS.filter((p) => p.pid < 210 || p.pid >= 300), 200), [], 'an agent with no command running');
});

test('proc stat: ppid and pgrp read after the last paren, so a command name with spaces and parens parses', () => {
  assert.deepEqual(parseProcStat(211, '211 (render (x) 2) S 210 210 210 0 -1 4194304'), { pid: 211, ppid: 210, pgid: 210 });
  assert.equal(parseProcStat(5, 'garbage'), null);
});

function rig(over = {}) {
  const events = [];
  const alive = new Set(over.alive ?? []);
  const deps = {
    now: () => 1_000_000,
    bossId: () => 'chief',
    agent: (id) => (roster.known(id) ? { id, isGod: id === 'chief', provider: 'claude' } : null),
    session: (id) => (over.sessions ?? { worker: { ptyId: 'pty-w', pid: 200, midTurn: true } })[id] ?? null,
    sdk: over.sdk,
    writePty: (ptyId, data) => { events.push(['write', ptyId, data]); return true; },
    submitPrompt: async (agentId, ptyId, text) => { events.push(['submit', agentId, ptyId, text]); return over.submitted ?? true; },
    procs: () => PROCS,
    kill: (pid, signal) => { events.push(['kill', pid, signal]); },
    isAlive: (pid) => alive.has(pid),
    sleep: async () => {},
    holdDelivery: (agentId, on) => events.push(['hold', agentId, on]),
    deliverMail: (agentId, subject, body) => events.push(['mail', agentId, subject, body]),
    appendLog: (e) => events.push(['log', e]),
    notify: (agentId, info) => events.push(['notify', agentId, info])
  };
  return { events, interrupter: createAgentInterrupter(deps) };
}
const kinds = (events) => events.map((e) => e[0]);

test('mid-turn agent: hold queued mail, Esc, then the message as its next prompt, then release', async () => {
  const { events, interrupter } = rig();
  const r = await interrupter.interrupt('chief', { agentId: 'worker', message: 'Stop the render' });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.outcome, 'interrupted');
  assert.equal(r.delivered, 'prompt');
  assert.deepEqual(r.killedPids, []);
  assert.deepEqual(kinds(events).filter((k) => k !== 'log' && k !== 'notify'), ['hold', 'write', 'submit', 'hold']);
  assert.deepEqual(events.find((e) => e[0] === 'write'), ['write', 'pty-w', ESC]);
  const submit = events.find((e) => e[0] === 'submit');
  assert.equal(submit[1], 'worker');
  assert.match(submit[3], /Stop the render/);
  assert.deepEqual(events.filter((e) => e[0] === 'hold').map((e) => e[2]), [true, false]);
  assert.ok(!events.some((e) => e[0] === 'kill'), 'killRunning false kills nothing');
  assert.ok(!events.some((e) => e[0] === 'mail'), 'a typed prompt is not also mailed');
});

test('killRunning: TERM the command pids after Esc and before the prompt, KILL survivors, report them', async () => {
  const { events, interrupter } = rig({ alive: [211] });
  const r = await interrupter.interrupt('chief', { agentId: 'worker', message: 'Stop', killRunning: true });
  assert.equal(r.outcome, 'interrupted');
  assert.deepEqual(r.killedPids, [210, 211, 212]);
  const kills = events.filter((e) => e[0] === 'kill').map((e) => [e[1], e[2]]);
  assert.deepEqual(kills, [[210, 'SIGTERM'], [211, 'SIGTERM'], [212, 'SIGTERM'], [211, 'SIGKILL']]);
  for (const [pid] of kills) assert.ok(![1, 100, 200, 201, 202, 300, 301, 310].includes(pid), 'never the agent, its MCP server, Camp or another agent');
  const order = kinds(events);
  assert.ok(order.indexOf('write') < order.indexOf('kill'), 'Esc first');
  assert.ok(order.lastIndexOf('kill') < order.indexOf('submit'), 'commands are gone before the prompt is typed');
  assert.match(events.find((e) => e[0] === 'submit')[3], /210/);
});

test('idle agent: no Esc (a second Esc opens the rewind menu), the message is typed, outcome nothing running', async () => {
  const { events, interrupter } = rig({ sessions: { worker: { ptyId: 'pty-w', pid: 200, midTurn: false } } });
  const r = await interrupter.interrupt('chief', { agentId: 'worker', message: 'Read this first' });
  assert.equal(r.outcome, 'nothing running');
  assert.equal(r.delivered, 'prompt');
  assert.ok(!events.some((e) => e[0] === 'write' && e[2] === ESC));
  assert.ok(events.some((e) => e[0] === 'submit'));
});

test('dormant agent: nothing to interrupt, the message goes to its inbox, the result says so', async () => {
  const { events, interrupter } = rig({ sessions: {} });
  const r = await interrupter.interrupt('chief', { agentId: 'worker', message: 'Freeze' });
  assert.equal(r.ok, true);
  assert.equal(r.outcome, 'dormant');
  assert.equal(r.delivered, 'mail');
  assert.match(r.detail, /dormant|no live session/i);
  assert.ok(!events.some((e) => e[0] === 'write' || e[0] === 'submit' || e[0] === 'kill'));
  const mail = events.find((e) => e[0] === 'mail');
  assert.equal(mail[1], 'worker');
  assert.match(mail[3], /Freeze/);
});

test('Agent SDK wake: stop the wake, mail the message for the next one', async () => {
  const stopped = [];
  const { events, interrupter } = rig({ sessions: {}, sdk: { isRunning: (id) => id === 'worker', stop: (id) => { stopped.push(id); } } });
  const r = await interrupter.interrupt('chief', { agentId: 'worker', message: 'Halt' });
  assert.deepEqual(stopped, ['worker']);
  assert.equal(r.outcome, 'interrupted');
  assert.equal(r.delivered, 'mail');
  assert.ok(events.some((e) => e[0] === 'mail'));
});

test('a prompt that never submits falls back to mail and says so', async () => {
  const { events, interrupter } = rig({ submitted: false });
  const r = await interrupter.interrupt('chief', { agentId: 'worker', message: 'Stop' });
  assert.equal(r.outcome, 'interrupted');
  assert.equal(r.delivered, 'mail');
  assert.match(r.detail, /not confirmed|mail/i);
  assert.ok(events.some((e) => e[0] === 'mail'));
  assert.equal(events.filter((e) => e[0] === 'hold').at(-1)[2], false, 'the mail hold is always released');
});

test('each interrupt is logged (who, agent, outcome, killed pids) and shown on the tile', async () => {
  const { events, interrupter } = rig({ alive: [] });
  await interrupter.interrupt('chief', { agentId: 'worker', message: 'Stop', killRunning: true });
  const logs = events.filter((e) => e[0] === 'log').map((e) => e[1]);
  assert.equal(logs.length, 1);
  assert.equal(logs[0].kind, 'agent-interrupt');
  assert.equal(logs[0].who, 'chief');
  assert.equal(logs[0].agentId, 'worker');
  assert.equal(logs[0].outcome, 'interrupted');
  assert.deepEqual(logs[0].killedPids, [210, 211, 212]);
  const notes = events.filter((e) => e[0] === 'notify');
  assert.equal(notes.length, 1);
  assert.equal(notes[0][1], 'worker');
  assert.deepEqual({ by: notes[0][2].by, outcome: notes[0][2].outcome, killedPids: notes[0][2].killedPids }, { by: 'chief', outcome: 'interrupted', killedPids: [210, 211, 212] });
});

test('refused requests touch nothing and log the refusal', async () => {
  const { events, interrupter } = rig();
  const r = await interrupter.interrupt('worker', { agentId: 'other', message: 'stop' });
  assert.equal(r.ok, false);
  assert.ok(!events.some((e) => ['write', 'submit', 'kill', 'mail', 'hold'].includes(e[0])));
});

test('a second interrupt of the same agent while one is in flight is refused', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const slow = createAgentInterrupter({
    now: () => 0, bossId: () => 'chief',
    agent: (id) => ({ id, isGod: id === 'chief', provider: 'claude' }),
    session: () => ({ ptyId: 'p', pid: 200, midTurn: true }),
    writePty: () => true, submitPrompt: async () => { await gate; return true; },
    procs: () => PROCS, kill: () => {}, isAlive: () => false, sleep: async () => {},
    holdDelivery: () => {}, deliverMail: () => {}, appendLog: () => {}, notify: () => {}
  });
  const first = slow.interrupt('chief', { agentId: 'worker', message: 'one' });
  const second = await slow.interrupt('chief', { agentId: 'worker', message: 'two' });
  assert.equal(second.ok, false);
  assert.match(second.error, /in progress|already/i);
  release();
  assert.equal((await first).ok, true);
});

// Freeze orders: Camp interrupts the agent itself when its doing card is frozen.
const card = (over = {}) => ({ id: 'c', status: 'doing', assignee: 'worker', dependsOn: [], ...over });
const gate = { id: 'gate', status: 'todo', dependsOn: [] };

test('freeze order: a doing card that gains an unfinished dependsOn', () => {
  const after = card({ dependsOn: ['gate'] });
  const order = freezeOrder(card(), after, [after, gate], { actor: 'chief', note: 'FREEZE: waits on the restart gate' });
  assert.equal(order.agentId, 'worker');
  assert.equal(order.cardId, 'c');
  assert.match(order.reason, /gate/);
  assert.match(order.reason, /FREEZE: waits on the restart gate/);
});

test('freeze order: a doing card moved off doing (not to done)', () => {
  for (const status of ['todo', 'blocked']) {
    const after = card({ status });
    const order = freezeOrder(card(), after, [after], { actor: 'chief' });
    assert.ok(order, status);
    assert.match(order.reason, new RegExp(status));
  }
});

test('freeze order: none for done, the agent itself, a card not doing, a met or already-present dependsOn', () => {
  const done = card({ status: 'done' });
  assert.equal(freezeOrder(card(), done, [done], { actor: 'chief' }), null, 'finished, not frozen');
  const self = card({ status: 'todo' });
  assert.equal(freezeOrder(card(), self, [self], { actor: 'worker' }), null, 'its own move');
  const todo = card({ status: 'todo' });
  const todoAfter = card({ status: 'todo', dependsOn: ['gate'] });
  assert.equal(freezeOrder(todo, todoAfter, [todoAfter, gate], { actor: 'chief' }), null, 'not mid-work');
  const metAfter = card({ dependsOn: ['gate'] });
  assert.equal(freezeOrder(card(), metAfter, [metAfter, { ...gate, status: 'done' }], { actor: 'chief' }), null, 'dependency already done');
  const held = card({ dependsOn: ['gate'] });
  assert.equal(freezeOrder(held, { ...held, notes: 'x' }, [held, gate], { actor: 'chief' }), null, 'no new hold');
  const unassigned = card({ assignee: undefined });
  assert.equal(freezeOrder(unassigned, { ...unassigned, status: 'todo' }, [], { actor: 'chief' }), null);
});

test('freeze: a mid-turn agent is interrupted with the reason, no commands killed, logged as Camp', async () => {
  const { events, interrupter } = rig({ alive: [] });
  const r = await interrupter.freeze({ agentId: 'worker', cardId: 'c', reason: 'card c now waits on gate (todo). FREEZE: restart gate' });
  assert.equal(r.outcome, 'interrupted');
  assert.ok(events.some((e) => e[0] === 'write' && e[2] === ESC));
  assert.ok(!events.some((e) => e[0] === 'kill'));
  const text = events.find((e) => e[0] === 'submit')[3];
  assert.match(text, /FREEZE: restart gate/);
  assert.match(text, /\bc\b/);
  const log = events.find((e) => e[0] === 'log')[1];
  assert.equal(log.kind, 'agent-interrupt');
  assert.equal(log.who, 'camp');
  assert.equal(log.cardId, 'c');
});

test('freeze: an idle or dormant agent is left alone (its card mail reaches it the normal way)', async () => {
  for (const sessions of [{ worker: { ptyId: 'pty-w', pid: 200, midTurn: false } }, {}]) {
    const { events, interrupter } = rig({ sessions });
    const r = await interrupter.freeze({ agentId: 'worker', cardId: 'c', reason: 'moved to todo' });
    assert.equal(r.ok, true);
    assert.notEqual(r.outcome, 'interrupted');
    assert.deepEqual(events, [], JSON.stringify(events));
  }
});
