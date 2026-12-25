'use strict';
const { indexSource } = require('../test-support/main-source.cjs');

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const ts = require('typescript');
const loadTs = require('../test-support/load-ts.cjs');
const { codexContextState } = loadTs('src/main/codexUsage.ts');
const { TodoNudger, isTerminalUserInput } = loadTs('src/main/todoNudge.ts');
const { createPromptSubmitWatch } = loadTs('src/shared/promptSubmit.ts');
const { hasExactBossBudget, passesContextPressure } = loadTs('src/shared/contextPressure.ts');
const { inferAgentProvider } = loadTs('src/shared/agentProvider.ts');
const { canDeliverToAgent, queueHoldReason, runExclusive } = loadTs('src/renderer/src/hooks/queueDelivery.ts');

function parse(file) {
  const source = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
  return ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
}

function compile(source) {
  return ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
}

// Execute the Electron registration and the React queue effect with a fake
// transport, while keeping their actual validation and dispatch logic.
const main = ts.createSourceFile('index.ts', indexSource(), ts.ScriptTarget.Latest, true);
const statements = main.statements.map((node) => node.getText(main));
const statement = (prefix) => {
  const match = statements.find((source) => source.startsWith(prefix));
  assert.ok(match, prefix);
  return match;
};
const compactCode = statements.slice(
  statements.indexOf(statement('const CODEX_STOP_WRITE_GRACE_MS =')),
  statements.indexOf(statement('function noteBossCodexCompact(')) + 1
);
const mainCode = compile([
  statement('function readTailSnapshot('),
  statement("ipcMain.handle('pty:write',"),
  ...compactCode,
  'return { pollCodexSession, noteBossCodexCompact };'
].join('\n'));

const renderer = parse('src/renderer/src/hooks/useHive.ts');
const hook = renderer.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === 'useHive');
const queueEffect = hook.body.statements.find((node) => node.getText(renderer).includes('onBossCodexCompactDue'));
const rendererCode = compile(queueEffect.getText(renderer));
const fixture = fs.readFileSync(path.join(__dirname, 'fixtures/codex-boss-context.jsonl'), 'utf8');
const [session, start, usage, complete] = fixture.trimEnd().split('\n');
const sessionId = JSON.parse(session).payload.id;
const command = '\x1b[200~/compact\x1b[201~\r';
const initialAt = Date.parse(JSON.parse(complete).timestamp);

function mainHarness() {
  let now = initialAt;
  let rendererUp = true;
  let offerListener;
  let rollout = fixture;
  let failedWrite = false;
  const pty = { id: 'boss-pty' };
  const session = { provider: 'codex', atMs: Date.parse(JSON.parse(start).timestamp), cwd: '/fixture', codexThread: sessionId };
  const agent = { sessionId };
  const control = {};
  const rule = { enabled: true, bossMinContextTokens: 120_000 };
  const logs = [];
  const writes = [];
  const offers = [];
  const reads = [];
  const sender = { send(channel, due) {
    assert.equal(channel, 'hive:bossCodexCompactDue');
    offers.push(due);
    offerListener?.(due);
  } };
  const handlers = new Map();
  const todoNudger = new TodoNudger({
    now: () => now,
    facts: () => ({ eligible: false, cards: [] }),
    scheduler: { set() {}, clear() {} }
  });
  const api = {
    Date: { now: () => now },
    createPromptSubmitWatch, codexContextState, todoNudger,
    liveSessions: new Map([['boss', session]]),
    ptyToAgent: { get: (id) => id === pty.id ? 'boss' : undefined },
    ptyForAgent: () => pty.id,
    hive: {
      registry: () => ({ godId: 'boss', agents: { boss: agent } }),
      isGod: (id) => id === 'boss',
      appendLog: (entry) => logs.push(entry)
    },
    agentSessionLog: () => api.rolloutPath,
    rolloutPath: `/fixture/rollout-${sessionId}.jsonl`,
    statSync: () => ({ size: Buffer.byteLength(rollout) }),
    openSync: () => 42,
    closeSync() {},
    readSync(_fd, target, _offset, size, position) {
      reads.push({ size, position });
      return Buffer.from(rollout).copy(target, 0, position, position + size);
    },
    contextRule: () => rule,
    hasExactBossBudget, passesContextPressure, isTerminalUserInput,
    control: { snapshot: () => control },
    limitHeld: () => !!control.limit,
    closingTime: { isActive: () => !!control.closing },
    turnsHeld: () => !!control.restart,
    liveWebContents: () => rendererUp ? sender : null,
    ipcMain: { handle: (channel, handle) => handlers.set(channel, handle) },
    ptyManager: { writeKeys(id, bytes) { return this.write(id, bytes); }, write: (id, bytes) => {
      if (failedWrite) return { ok: false };
      writes.push([id, bytes]);
      return { ok: true };
    } }
  };
  const { pollCodexSession, noteBossCodexCompact } = new Function(...Object.keys(api), mainCode)(...Object.values(api));
  return {
    api, pty, agent, session, control, rule, writes, logs, offers, reads,
    poll: () => pollCodexSession('boss'),
    stop: () => todoNudger.noteHook('boss', 'Stop'),
    advance: (ms) => { now += ms; },
    expire: (offer) => { now = offer.expiresAt; },
    setRollout: (text) => { rollout = text; },
    failWrite: (flag) => { failedWrite = flag; },
    setRenderer: (up) => { rendererUp = up; },
    listen: (fn) => { offerListener = fn; },
    write: (bytes) => handlers.get('pty:write')({ sender }, pty.id, bytes),
    deliver: (offer, from = sender) => handlers.get('hive:bossCodexCompact')({ sender: from }, offer.offerId),
    hook: (event, thread = sessionId) => noteBossCodexCompact('boss', event, thread)
  };
}

test('lost and refused offers can be reissued at the same boundary, at most once per lease', async () => {
  const h = mainHarness();
  h.setRenderer(false);
  h.poll();
  assert.equal(h.offers.length, 0);
  h.setRenderer(true);
  h.poll();
  const lost = h.offers[0];
  h.poll();
  assert.equal(h.offers.length, 1);
  h.expire(lost);
  h.poll();
  const refused = h.offers[1];
  await h.deliver(lost);
  await h.deliver(refused, {});
  h.control.paused = true;
  await h.deliver(refused);
  h.control.paused = false;
  await h.deliver(refused);
  h.poll();
  assert.equal(h.offers.length, 2);
  assert.deepEqual(h.writes, []);

  h.expire(refused);
  h.poll();
  const newOffer = h.offers[2];
  assert.equal(newOffer.completedAt, lost.completedAt);
  assert.notEqual(newOffer.offerId, refused.offerId);
  h.failWrite(true);
  await h.deliver(newOffer);
  h.failWrite(false);
  h.expire(newOffer);
  h.poll();
  const submitted = h.deliver(h.offers[3]);
  h.hook('PreCompact');
  await submitted;
  await h.deliver(h.offers[3]);
  h.expire(h.offers[3]);
  h.poll();
  assert.equal(h.offers.length, 4);
  assert.deepEqual(h.writes, [[h.pty.id, command]]);
  assert.deepEqual(h.logs.map(({ kind }) => kind), ['boss-codex-compact-submitted', 'boss-codex-compact-accepted']);
});

test('each main delivery revalidates the live thread, launch, rollout, boundary and exact budget', async () => {
  const cases = [
    (h) => { h.session.codexThread = 'different'; },
    (h) => { h.agent.sessionId = 'different'; },
    (h) => { h.session.atMs += 1; },
    (h) => { h.pty.id = 'new-pty'; },
    (h) => { h.api.rolloutPath = '/fixture/rollout-older.jsonl'; },
    (h) => { h.setRollout(fixture + JSON.stringify({
      timestamp: new Date(initialAt + 1).toISOString(), type: 'event_msg',
      payload: { type: 'task_started', turn_id: 'next' }
    })); },
    (h) => { h.rule.bossMinContextTokens = 170_000; },
    (h) => { h.control.limit = true; }
  ];
  for (const change of cases) {
    const h = mainHarness();
    h.poll();
    assert.equal(h.offers.length, 1);
    change(h);
    await h.deliver(h.offers[0]);
    assert.deepEqual(h.writes, []);
  }
});

test('the bounded production reader can offer when a long turn clipped its start', async () => {
  const h = mainHarness();
  const longRow = JSON.stringify({ type: 'response_item', payload: { output: 'x'.repeat(270 * 1024) } });
  h.setRollout([session, start, longRow, usage, complete].join('\n'));
  h.poll();
  assert.equal(h.offers.length, 1);
  const submitted = h.deliver(h.offers[0]);
  h.hook('PostCompact');
  await submitted;
  assert.deepEqual(h.writes, [[h.pty.id, command]]);
  assert.equal(h.reads.length, 2);
  assert.ok(h.reads.every(({ size, position }) => size === 256 * 1024 && position > 0));
});

test('typing before submission holds the command across Stop, and typing after Enter preserves tracking', async () => {
  const h = mainHarness();
  h.poll();
  h.write('my draft');
  h.stop();
  await h.deliver(h.offers[0]);
  assert.deepEqual(h.writes, [[h.pty.id, 'my draft']]);
  h.expire(h.offers[0]);
  h.poll();
  assert.equal(h.offers.length, 1);

  // The operator clears their own draft. Camp never sends a cleanup key.
  h.write('\x15');
  h.stop();
  h.poll();
  assert.equal(h.offers.length, 2);
  const submitted = h.deliver(h.offers[1]);
  h.write('next draft');
  h.hook('PreCompact', 'older-thread');
  assert.equal(h.logs.length, 1);
  h.hook('PreCompact');
  h.hook('PostCompact');
  await submitted;
  assert.deepEqual(h.writes, ['my draft', '\x15', command, 'next draft'].map((text) => [h.pty.id, text]));
  assert.deepEqual(h.logs.map(({ kind }) => kind), [
    'boss-codex-compact-submitted', 'boss-codex-compact-accepted', 'boss-codex-compact-completed'
  ]);
});

test('unconfirmed Enter is never resent and a late matching hook still counts after typing', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = mainHarness();
  h.poll();
  const submitted = h.deliver(h.offers[0]);
  t.mock.timers.tick(10_000);
  await submitted;
  assert.equal(h.logs.at(-1).kind, 'boss-codex-compact-unconfirmed');
  h.write('next');
  h.hook('PreCompact');
  h.hook('PostCompact');
  h.write('\r');
  h.stop();
  h.expire(h.offers[0]);
  h.poll();
  await h.deliver(h.offers[0]);
  assert.equal(h.offers.length, 1);
  assert.deepEqual(h.writes.map(([, bytes]) => bytes), [command, 'next', '\r']);
  assert.deepEqual(h.logs.map(({ kind }) => kind), [
    'boss-codex-compact-submitted', 'boss-codex-compact-unconfirmed',
    'boss-codex-compact-accepted', 'boss-codex-compact-completed'
  ]);
});

test('the renderer queue effect holds offers for work, draft, picker, boot, limits and stale PTYs', async () => {
  const h = mainHarness();
  let flush;
  let closed;
  let now = initialAt;
  const pending = [];
  const calls = [];
  const agent = { id: 'boss', ptyId: h.pty.id, status: 'idle', provider: 'codex', isGod: true };
  const state = { agents: [agent], messageQueues: {}, setQueueHold() {} };
  const bootGraceUntil = { current: {} };
  const lastFlush = { current: {} };
  const limits = { current: false };
  let block = null;
  const api = {
    config: { onboardingComplete: true },
    useEffect: (effect) => { closed = effect(); },
    useStore: { getState: () => state, subscribe: () => () => {} },
    window: { cth: {
      onBossCodexCompactDue: (fn) => { h.listen(fn); return () => { h.listen(undefined); }; },
      hiveBossCodexCompact: (offerId) => {
        calls.push(offerId);
        const submitted = h.deliver({ offerId });
        pending.push(submitted);
        return submitted;
      },
      controlSnapshot: async () => ({ autoDeliveryPaused: true })
    } },
    Date: { now: () => now },
    canDeliverToAgent, queueHoldReason, runExclusive, inferAgentProvider,
    ptyQuietMs: () => 0,
    QUIESCE_IDLE_MS: 1000,
    deliveryHeldByLimit: (flag) => flag,
    terminalAutomationBlockFor: (_id, _now, keepInputHolds) => {
      assert.ok(keepInputHolds);
      return block;
    },
    lastFlush, bootGraceUntil, limitWaits: limits,
    turnGate: { current: { sample() {}, holdFor: () => false, delivered() {} } },
    setInterval: (fn) => { flush = fn; return 1; },
    clearInterval() {},
    setTimeout: () => 1,
    clearTimeout() {}
  };
  new Function(...Object.keys(api), rendererCode)(...Object.values(api));
  h.poll();
  const due = h.offers[0];
  state.messageQueues.boss = [{ id: 'work' }];
  flush();
  await new Promise(setImmediate);
  delete state.messageQueues.boss;
  for (const hold of ['draft', 'picker', 'settling']) {
    block = hold;
    flush();
  }
  block = null;
  bootGraceUntil.current.boss = now + 1;
  flush();
  delete bootGraceUntil.current.boss;
  limits.current = true;
  flush();
  limits.current = false;
  agent.ptyId = 'old-pty';
  flush();
  agent.ptyId = h.pty.id;
  agent.status = 'waiting';
  flush();
  agent.status = 'idle';
  now = due.expiresAt;
  flush();
  assert.deepEqual(calls, []);
  assert.deepEqual(h.writes, []);
  h.expire(due);
  h.poll();
  flush();
  flush();
  assert.deepEqual(calls, [h.offers[1].offerId]);
  assert.deepEqual(h.writes, [[h.pty.id, command]]);
  h.hook('PreCompact');
  await Promise.all(pending);
  closed();
});
