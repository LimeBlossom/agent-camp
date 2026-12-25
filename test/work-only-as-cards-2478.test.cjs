'use strict';

/**
 * Card 2478: work reaches a worker only as a card. Messages to a worker carry information
 * (inform, agree, refuse, done); a request, query or propose to a worker is refused with the card
 * instruction. The harness's own work mail (rework, merge-review send-back, rebase, declines) is a
 * card move: the card goes to todo with the instructions in its notes and a fresh session starts
 * from it. A session works only the card it was started for, while that card stays doing.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { logText } = require('../test-support/hive-log.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { TodoNudger, openCards } = loadTs('src/main/todoNudge.ts');
const { sendMsg, patchCard, CAMP_MCP_TOOLS } = loadTs('src/main/campTools.ts');
const { startPromptText } = loadTs('src/shared/dormantWake.ts');
const { planPoolClaim } = loadTs('src/main/poolAssignment.ts');
const { createModelSwitcher } = loadTs('src/main/modelSwitch.ts');
const { breakerMail } = loadTs('src/main/breaker.ts');

const BASE = { dependsOn: [], createdAt: '2026-12-08T00:00:00Z' };
const CARD_RULE = /create_card|patch_card/;

async function floor(t, { live = ['w1'], cards } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-cards-only-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  await hive.ensureAgent({ id: 'w2', name: 'Other', provider: 'claude', cwd: home });
  const state = { live };
  hive.setLiveAgentSource(() => state.live);
  const fresh = [];
  hive.setFreshStartHook((agentId, cardId, repick) => { fresh.push([agentId, cardId, ...(repick === undefined ? [] : [repick])]); });
  hive.writeTasks(cards ?? [{ id: 'c', title: 'Card', assignee: 'w1', status: 'doing', project: 'PokeCamp', ...BASE }]);
  const card = (id) => hive.tasks().tasks.find((x) => x.id === id);
  let n = 0;
  const send = (agent, msg) => {
    fs.writeFileSync(path.join(home, 'hive', 'agents', agent, 'outbox', 'm' + (n++) + '.json'), JSON.stringify(msg), 'utf8');
    return hive.routeOnce();
  };
  const fromHarness = (agent) => hive.inbox(agent).filter((m) => m.from === 'harness');
  const log = async () => {
    await hive.flushWrites();
    return logText(hive).split('\n').filter(Boolean).map((l) => JSON.parse(l));
  };
  return { hive, home, state, fresh, card, send, fromHarness, log };
}

// --- Work 1: a message that asks a worker for work is refused ---

for (const act of ['request', 'query', 'propose']) {
  test('W1: a Boss ' + act + ' to a worker is refused with the card instruction and never reaches the worker', async (t) => {
    const f = await floor(t);
    f.send('god-1', { to: 'w1', act, subject: 'Please rebase c', body: 'Rebase onto lime/local.' });
    assert.equal(f.hive.inbox('w1').length, 0, 'nothing delivered to the worker');
    const told = f.fromHarness('god-1');
    assert.equal(told.length, 1, 'the Boss is told why');
    assert.match(told[0].subject + ' ' + told[0].body, CARD_RULE);
  });
}

test('W2: a worker request to another worker is refused the same way', async (t) => {
  const f = await floor(t, { live: ['w1', 'w2'] });
  f.send('w2', { to: 'w1', act: 'request', subject: 'Review my branch', body: 'w2/feature please' });
  assert.equal(f.hive.inbox('w1').length, 0);
  const told = f.fromHarness('w2');
  assert.equal(told.length, 1);
  assert.match(told[0].subject + ' ' + told[0].body, CARD_RULE);
});

test('W3: informs, agrees and dones still reach a live worker; a request to the Boss still reaches the Boss', async (t) => {
  const f = await floor(t);
  f.send('god-1', { to: 'w1', act: 'inform', subject: 'c merged', body: 'Merged at abc123.' });
  f.send('god-1', { to: 'w1', act: 'agree', subject: 'Plan ok', body: 'Go with plan B.' });
  f.send('god-1', { to: 'w1', act: 'done', subject: 'c closed', body: 'Closed.' });
  f.hive.send({ to: 'w1', act: 'inform', subject: 'Unity run r1 finished', body: 'ok' }, 'unity-broker');
  assert.deepEqual(f.hive.inbox('w1').map((m) => m.act).sort(), ['agree', 'done', 'inform', 'inform']);
  f.send('w1', { to: 'boss', act: 'request', subject: 'Need a decision', body: 'Which palette?' });
  assert.ok(f.hive.inbox('god-1').some((m) => m.from === 'w1' && m.act === 'request'));
});

test('W4: the harness cannot mail a worker work either: a request from Camp code is logged and not delivered', async (t) => {
  const f = await floor(t);
  f.hive.send({ to: 'w1', act: 'request', subject: 'Rebase w1/x onto lime/local for c', body: 'Rebase it.' }, 'harness');
  f.hive.send({ to: 'w1', act: 'request', subject: 'Circuit breaker: steer', body: 'Stop.' }, 'breaker');
  assert.equal(f.hive.inbox('w1').length, 0);
  f.hive.send({ to: 'w1', act: 'request', subject: 'Review please', body: 'x' }, 'w2');
  const bounced = f.fromHarness('w2');
  assert.equal(bounced.length, 1, 'a sender with an inbox is told');
  assert.match(bounced[0].subject + ' ' + bounced[0].body, CARD_RULE);
  const rows = (await f.log()).filter((r) => r.kind === 'work-mail-refused' && r.from !== 'w2');
  assert.deepEqual(rows.map((r) => [r.from, r.to, r.act]), [['harness', 'w1', 'request'], ['breaker', 'w1', 'request']]);
});

test('W5: a spawn-request worker still gets its objective as the seed of its one session', async (t) => {
  const f = await floor(t);
  await f.hive.ensureAgent({ id: 'worker-r1', name: 'Temp', provider: 'claude', cwd: f.home });
  f.hive.send({ to: 'worker-r1', conversation: 'worker-r1', act: 'request', subject: 'Temp', body: 'The task starts now: do X.' }, 'god', { seed: true });
  assert.equal(f.hive.inbox('worker-r1').length, 1);
});

// --- Work 2: send-backs are card moves, never mail ---

test('W6: a rework message from the Boss moves the card to todo with the fix list in its notes, mails nothing, and starts fresh', async (t) => {
  const f = await floor(t);
  f.send('god-1', { to: 'w1', act: 'request', subject: 'Rework c: jaw roots', body: 'Roots sit at the snout tip; move them under the jaw.', rework: 'c', escalate: false });
  assert.equal(f.card('c').status, 'todo');
  assert.match(f.card('c').notes, /move them under the jaw/, 'the whole fix list is on the card');
  assert.equal(f.card('c').sendBacks, 1);
  assert.equal(f.hive.inbox('w1').length, 0, 'no mail into the live session');
  assert.deepEqual(f.fresh, [['w1', 'c', false]]);
});

test('W7: patch_card rework is the Boss send-back: todo, fix list on the card, escalation kept, fresh start, no mail', async (t) => {
  const f = await floor(t);
  const outboxDir = path.join(f.home, 'hive', 'agents', 'god-1', 'outbox');
  const r = patchCard({ hiveRoot: path.join(f.home, 'hive'), agentId: 'god-1', outboxDir, id: 'c', rework: { fixes: 'Roots under the jaw; keep the tusk length.', escalate: { reason: 'same failure twice' } } });
  assert.equal(r.ok, true, r.error);
  f.hive.routeOnce();
  assert.equal(f.card('c').status, 'todo');
  assert.match(f.card('c').notes, /keep the tusk length/);
  assert.equal(f.card('c').sendBacks, 1);
  assert.ok(f.card('c').escalation, 'the escalation is recorded on the card');
  assert.equal(f.hive.inbox('w1').length, 0);
  assert.deepEqual(f.fresh, [['w1', 'c', true]]);
});

test('W8: a rework of the busy worker\'s other card waits as todo on the card; nothing is mailed', async (t) => {
  const f = await floor(t, { cards: [
    { id: 'c', title: 'Card', assignee: 'w1', status: 'blocked', project: 'PokeCamp', ...BASE },
    { id: 'other', title: 'Other', assignee: 'w1', status: 'doing', project: 'PokeCamp', ...BASE }
  ] });
  f.send('god-1', { to: 'w1', act: 'inform', subject: 'Rework c', body: 'Fix the jaw.', rework: 'c', escalate: false });
  assert.equal(f.card('c').status, 'todo');
  assert.match(f.card('c').notes, /Fix the jaw/);
  assert.equal(f.hive.inbox('w1').length, 0);
  assert.deepEqual(f.fresh, [], 'busy on other: its next fresh session picks c up');
});

// --- Work 5: the camp tools ---

test('W9: the send tool refuses work to a worker and points at the card tools; informs and Boss requests pass', () => {
  const written = [];
  const base = { subject: 's', body: 'b', outboxDir: '/tmp/no-hive/outbox', writeFileFn: (p, c) => written.push([p, c]) };
  for (const act of ['request', 'query', 'propose']) {
    const r = sendMsg({ ...base, to: 'w1', act });
    assert.equal(r.ok, false, act);
    assert.match(r.error, CARD_RULE);
  }
  assert.equal(sendMsg({ ...base, to: 'w1', act: 'inform' }).ok, true);
  assert.equal(sendMsg({ ...base, to: 'boss', act: 'request' }).ok, true);
  const rework = sendMsg({ ...base, to: 'w1', act: 'inform', rework: 'c', escalate: false });
  assert.equal(rework.ok, false, 'a send-back is a card patch now');
  assert.match(rework.error, /patch_card/);
  assert.equal(written.length, 2);
});

test('W10: send describes itself as inform-only for workers; rework lives on patch_card', () => {
  const tool = (name) => CAMP_MCP_TOOLS.find((x) => x.name === name);
  assert.equal(tool('send').inputSchema.properties.rework, undefined);
  assert.equal(tool('send').inputSchema.properties.escalate, undefined);
  assert.match(tool('send').description, /inform/);
  assert.match(tool('send').description, CARD_RULE);
  assert.ok(tool('patch_card').inputSchema.properties.rework, 'patch_card takes rework');
});

// --- Work 4: one card per session ---

function fakeScheduler() {
  let seq = 0;
  const pending = new Map();
  return {
    scheduler: { set: (fn) => { const h = ++seq; pending.set(h, fn); return h; }, clear: (h) => { pending.delete(h); } },
    flush() { for (const [h, fn] of [...pending]) { pending.delete(h); fn(); } }
  };
}

const card = (id, status = 'todo', extra = {}) => ({ id, title: 'Title ' + id, assignee: 'bulba', status, ...extra });

function session(ledger) {
  const clock = fakeScheduler();
  const state = { ledger };
  const nudges = [];
  const closes = [];
  const nudger = new TodoNudger({
    facts: (id) => ({ eligible: true, hasMail: false, canClose: true, cards: openCards(id, state.ledger), finishedCards: state.ledger.filter((c) => c.assignee === id && (c.status === 'blocked' || c.status === 'done')) }),
    nudge: (id, cards) => { nudges.push(cards.map((c) => c.id)); return true; },
    ignored: () => {},
    close: (id, cards) => { closes.push(cards.map((c) => c.id)); return true; },
    scheduler: clock.scheduler
  });
  const stop = () => { nudger.noteHook('bulba', 'Stop'); clock.flush(); };
  return { state, nudges, closes, nudger, stop };
}

test('W11: a session works only the card it was started for, not the other open cards', () => {
  const s = session([card('a'), card('b')]);
  s.nudger.begin('bulba', ['a', 'b']);
  assert.equal(s.nudger.mayWork('bulba', 'b', s.state.ledger), false, 'b was open at start but the session is a\'s');
  assert.equal(s.nudger.mayWork('bulba', 'a', s.state.ledger), true);
});

test('W12: a returning card starts a fresh session: refused in the old one, which closes at its Stop', () => {
  const s = session([card('a', 'doing')]);
  s.nudger.begin('bulba', ['a'], ['a']);
  assert.equal(s.nudger.mayWork('bulba', 'a', s.state.ledger), true, 'still doing: a re-patch is fine');
  s.state.ledger = [card('a', 'todo', { notes: 'rework from god-1: fix the jaw' })];
  assert.equal(s.nudger.mayWork('bulba', 'a', s.state.ledger), false, 'it left doing and came back');
  s.stop();
  assert.deepEqual(s.closes, [['a']], 'closed so a fresh session takes the returned card');
  assert.deepEqual(s.nudges, []);
  const next = session([card('a', 'todo')]);
  next.nudger.begin('bulba', ['a']);
  assert.equal(next.nudger.mayWork('bulba', 'a', next.state.ledger), true, 'the fresh session may work it');
});

test('W13: no NEXT CARD nudge into a session that holds its own card in doing', () => {
  const s = session([card('a', 'doing'), card('b')]);
  s.nudger.begin('bulba', ['a', 'b'], ['a']);
  s.stop();
  s.stop();
  assert.deepEqual(s.nudges, []);
  assert.deepEqual(s.closes, []);
});

test('W14: a fresh session that ended its first turn without starting is nudged with its own card only (2392)', () => {
  const s = session([card('a'), card('b')]);
  s.nudger.begin('bulba', ['a', 'b']);
  s.stop();
  assert.deepEqual(s.nudges, [['a']]);
  assert.deepEqual(s.nudger.nudgeCards('bulba', [card('b'), card('a')]).map((c) => c.id), ['a'], 'stall-ladder and tile nudges name only the session card');
  assert.deepEqual(s.nudger.nudgeCards('bulba', [card('b')]), [], 'never a card the gate refuses');
});

test('W15: snip and small-lane cards do not chain: the next one needs a fresh session', () => {
  const small = (id, status = 'todo') => card(id, status, { lane: 'small' });
  const s = session([small('snip-1'), small('snip-2')]);
  s.nudger.begin('bulba', ['snip-1', 'snip-2']);
  assert.equal(s.nudger.mayWork('bulba', 'snip-1', s.state.ledger), true);
  s.state.ledger = [small('snip-1', 'doing'), small('snip-2')];
  assert.equal(s.nudger.mayWork('bulba', 'snip-2', s.state.ledger), false);
  s.state.ledger = [small('snip-1', 'done'), small('snip-2')];
  s.stop();
  assert.deepEqual(s.closes, [['snip-2']]);
  assert.deepEqual(s.nudges, []);
});

test('W16: the start prompt names only the session card', () => {
  const base = { isGod: false, memoryPath: '/h/a/memory.md', archivePath: '/h/a/memory-archive.md', memoryChars: 10,
    myTasksPath: '/h/a/my-tasks.md', tasksPath: '/h/tasks.json', inboxDir: '/h/a/inbox', messages: [] };
  const text = startPromptText({ ...base, tasks: [{ id: 'card-a', title: 'A', status: 'todo' }, { id: 'card-b', title: 'B', status: 'todo' }] });
  assert.match(text, /card-a/);
  assert.doesNotMatch(text, /card-b/);
});

test('W17: the pool claims one small card at a time and holds none back for a batch', () => {
  const NOW = Date.parse('2026-12-08T08:00:00Z');
  const small = (id, extra = {}) => ({ id, title: id, status: 'todo', dependsOn: [], priority: 'medium', createdAt: new Date(NOW - 60_000).toISOString(), project: 'PokeCamp', assignment: 'pool', kind: 'code', lane: 'small', ...extra });
  const worker = (id) => ({ id, dormant: true, restorable: true, role: 'Developer', kinds: ['code'], projects: ['PokeCamp'] });
  const three = planPoolClaim([small('a'), small('b'), small('c')], { workers: [worker('ada')], nowMs: NOW });
  assert.ok(three);
  assert.deepEqual(three.batch.map((c) => c.id), [three.cardId], 'one card per claim');
  const lone = planPoolClaim([small('x')], { workers: [worker('ada')], nowMs: NOW });
  assert.ok(lone, 'a lone small card starts without waiting for a batch');
  assert.equal(lone.cardId, 'x');
});

// --- Never kill mid-turn ---

test('W18: a fresh card restart waits for the turn to end, not just a quiet terminal; model switches are unchanged', async () => {
  const SONNET = { provider: 'claude', model: 'claude-sonnet-4-6' };
  const OPUS = { provider: 'claude', model: 'claude-opus-4-8' };
  const s = { quiet: true, atRest: false, restarts: [] };
  const sw = createModelSwitcher({
    now: () => 1_000_000,
    agent: (id) => (id === 'w' ? { id: 'w', name: 'W', isGod: false, current: SONNET, walk: [SONNET, OPUS], live: true } : null),
    quiet: () => s.quiet,
    atRest: () => s.atRest,
    closing: () => false,
    choices: () => [SONNET, OPUS],
    persistPin: () => {}, persistEngine: () => {}, storedPin: () => null,
    restart: async (id) => { s.restarts.push(id); return true; },
    ledger: () => {}
  });
  const r = await sw.freshRestart('w', 'checkpoint');
  assert.equal(r.state, 'pending', 'quiet for 12 s is not the end of a turn');
  await sw.tick();
  assert.deepEqual(s.restarts, []);
  s.atRest = true;
  await sw.tick();
  assert.deepEqual(s.restarts, ['w'], 'restarted once the turn ended');
  s.atRest = false;
  const swap = await sw.switchAgentModel('w', OPUS, 'phone');
  assert.equal(swap.state, 'switching', 'a model switch keeps the quiet-terminal rule');
});

test('W19: the circuit breaker steers the current card with an inform, not a request', () => {
  for (const action of ['steer', 'constrain']) {
    const m = breakerMail(action, 'looping on the same edit');
    assert.equal(m.act, 'inform');
    assert.match(m.subject, new RegExp('Circuit breaker: ' + action));
    assert.match(m.body, /looping on the same edit/);
  }
});

test('NEXT_CARD_CLAIM and CARD_START_CLAIM: a finished card closes the session for the next; starting that one here is refused', () => {
  const { NEXT_CARD_CLAIM, CARD_START_CLAIM } = loadTs('src/main/todoNudge.ts');
  assert.match(NEXT_CARD_CLAIM, /finish or park a card, end your turn: each card starts in its own fresh session, and the harness restarts you on the next one/);
  assert.match(CARD_START_CLAIM, /next card to "doing" yourself is refused/);
  const s = session([card('a', 'doing'), card('b')]);
  s.nudger.begin('bulba', ['a', 'b'], ['a']);
  s.state.ledger = [card('a', 'done'), card('b')];
  assert.equal(s.nudger.mayWork('bulba', 'b', s.state.ledger), false);
  s.stop();
  assert.equal(s.closes.length, 1);
  assert.ok(s.closes[0].includes('b'));
});

test('WORK_AS_CARD_CLAIM: request, query and propose to a worker are refused; to boss they arrive', async (t) => {
  assert.match(loadTs('src/shared/workMail.ts').WORK_AS_CARD_CLAIM, /only as a card, so request, query and propose go to boss/);
  const f = await floor(t);
  for (const act of ['request', 'query', 'propose']) {
    f.send('w1', { to: 'w2', act, subject: act, body: 'b' });
    f.send('w1', { to: 'boss', act, subject: act, body: 'b' });
  }
  assert.equal(f.hive.inbox('w2').length, 0);
  assert.deepEqual(f.hive.inbox('god-1').filter((m) => m.from === 'w1').map((m) => m.act).sort(), ['propose', 'query', 'request']);
});

test('REWORK_CLAIM: a send-back moves the card to todo and hands its worker a fresh start', async (t) => {
  assert.match(loadTs('src/main/hiveTypes.ts').REWORK_CLAIM, /moves the card to todo and starts the recipient fresh on it/);
  const f = await floor(t);
  f.send('god-1', { to: 'w1', act: 'request', subject: 'fix', body: 'fix it', rework: 'c', escalate: false });
  assert.equal(f.card('c').status, 'todo');
  assert.deepEqual(f.fresh.map((x) => x.slice(0, 2)), [['w1', 'c']]);
});

test('SEND_ACTS_CLAIM names exactly the acts that reach a worker, and the refusal states it', () => {
  const { SEND_ACTS_CLAIM, asksForWork, workMailRefusal } = loadTs('src/shared/workMail.ts');
  for (const act of ['inform', 'agree', 'refuse', 'done']) {
    assert.match(SEND_ACTS_CLAIM, new RegExp('\\b' + act + '\\b'));
    assert.equal(asksForWork(act), false, act);
  }
  for (const act of ['request', 'query', 'propose']) assert.equal(asksForWork(act), true, act);
  assert.ok(workMailRefusal('w1').includes(SEND_ACTS_CLAIM));
});
