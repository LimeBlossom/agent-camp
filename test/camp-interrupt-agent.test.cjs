'use strict';

// Boss interrupt (card task-20261207-boss-interrupt): the interrupt_agent camp tool, the
// queued-mail hold while an interrupt is typed, and the agent tile line.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ts = require('typescript');
const React = require('react');
const ReactDOMServer = require('react-dom/server');
const loadTs = require('../test-support/load-ts.cjs');

const { CAMP_MCP_TOOLS, handleCampMcpCall, handleCampMcpCallAwaited } = loadTs('src/main/campTools.ts');
const { ControlRegistry } = loadTs('src/main/control.ts');
const { WorkerWakeWatchdog, WORKER_WAKE_IDLE_MS } = loadTs('src/main/workerWake.ts');
const { queueHoldReason } = loadTs('src/renderer/src/hooks/queueDelivery.ts');
const { interruptTileLine, INTERRUPT_TILE_MS } = loadTs('src/shared/agentInterruptView.ts');

function floor(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camp-interrupt-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const agents = { chief: { id: 'chief', name: 'Boss', isGod: true }, worker: { id: 'worker', name: 'Worker', isGod: false } };
  fs.writeFileSync(path.join(root, 'registry.json'), JSON.stringify({ godId: 'chief', agents }));
  fs.writeFileSync(path.join(root, 'tasks.json'), JSON.stringify({ tasks: [] }));
  const outboxDir = path.join(root, 'outbox');
  fs.mkdirSync(outboxDir);
  const context = (agentId = 'chief') => ({ hiveRoot: root, agentId, outboxDir });
  const call = (args, agentId = 'chief') => handleCampMcpCall('interrupt_agent', args, context(agentId));
  const queued = () => fs.readdirSync(outboxDir).filter((f) => f.endsWith('.json')).map((f) => JSON.parse(fs.readFileSync(path.join(outboxDir, f), 'utf8')));
  return { root, outboxDir, context, call, queued };
}

test('interrupt_agent schema: agentId and message required, killRunning a boolean', () => {
  const tool = CAMP_MCP_TOOLS.find((t) => t.name === 'interrupt_agent');
  assert.ok(tool, 'the Boss needs interrupt_agent in its tool list');
  assert.deepEqual([...tool.inputSchema.required].sort(), ['agentId', 'message']);
  assert.equal(tool.inputSchema.properties.killRunning.type, 'boolean');
  assert.match(tool.description, /Boss only/i);
});

test('the Boss queues an interrupt for the harness, not ordinary mail', (t) => {
  const { call, queued } = floor(t);
  const response = call({ agentId: 'worker', message: 'Stop the render', killRunning: true });
  assert.notEqual(response.isError, true, response.content[0].text);
  const [m] = queued();
  assert.match(m.receiptId, /^edit-/);
  assert.deepEqual({ to: m.to, act: m.act, body: m.body }, { to: 'harness', act: 'interrupt-agent', body: { agentId: 'worker', message: 'Stop the render', killRunning: true } });
});

for (const [label, args, caller, why] of [
  ['a worker caller', { agentId: 'chief', message: 'stop' }, 'worker', /boss|forbidden/i],
  ['the Boss on itself', { agentId: 'chief', message: 'stop' }, 'chief', /itself/i],
  ['no message', { agentId: 'worker' }, 'chief', /message/i],
  ['a non-boolean killRunning', { agentId: 'worker', message: 'stop', killRunning: 'true' }, 'chief', /killRunning/]
]) {
  test('interrupt_agent refuses ' + label + ' before queueing', (t) => {
    const { call, queued } = floor(t);
    const response = call(args, caller);
    assert.equal(response.isError, true);
    assert.match(response.content[0].text, why);
    assert.deepEqual(queued(), []);
  });
}

test('the tool result says what actually happened, read from the harness receipt', async (t) => {
  const { outboxDir, context } = floor(t);
  const answer = (async () => {
    for (let i = 0; i < 200; i++) {
      const f = fs.readdirSync(outboxDir).find((x) => x.endsWith('.json'));
      if (f) {
        const m = JSON.parse(fs.readFileSync(path.join(outboxDir, f), 'utf8'));
        fs.unlinkSync(path.join(outboxDir, f));
        fs.mkdirSync(path.join(outboxDir, '.receipts'), { recursive: true });
        fs.writeFileSync(path.join(outboxDir, '.receipts', m.receiptId + '.json'), JSON.stringify({
          receiptId: m.receiptId, outcome: 'applied', act: 'interrupt-agent', id: null,
          applied: { outcome: 'nothing running', delivered: 'prompt', killedPids: [] },
          note: 'worker was idle: message typed as its next prompt'
        }));
        return;
      }
      await new Promise((r) => setTimeout(r, 10));
    }
  })();
  const res = await handleCampMcpCallAwaited('interrupt_agent', { agentId: 'worker', message: 'Read this' }, context(), { timeoutMs: 3000, pollMs: 10, graceMs: 100 });
  await answer;
  assert.notEqual(res.isError, true, res.content[0].text);
  const body = JSON.parse(res.content[0].text);
  assert.equal(body.ok, true);
  assert.equal(body.applied.outcome, 'nothing running');
  assert.match(body.note, /idle/);
});

test('control registry: an interrupt in flight is a hold the floor can see', () => {
  const c = new ControlRegistry();
  const seen = [];
  c.onChange((id, snap) => seen.push([id, snap.interruptPending]));
  assert.equal(c.snapshot('w').interruptPending, false);
  c.holdForInterrupt('w', true);
  assert.equal(c.snapshot('w').interruptPending, true);
  c.holdForInterrupt('w', false);
  assert.equal(c.snapshot('w').interruptPending, false);
  assert.deepEqual(seen, [['w', true], ['w', false]]);
});

test('queued mail waits behind an interrupt in flight, even a manual send', () => {
  assert.equal(queueHoldReason({ interruptPending: true, autoDeliveryPaused: false }, false), 'interrupt');
  assert.equal(queueHoldReason({ interruptPending: true, autoDeliveryPaused: false }, true), 'interrupt');
  assert.equal(queueHoldReason({ interruptPending: false, autoDeliveryPaused: true }, false), 'paused');
  assert.equal(queueHoldReason({ interruptPending: false, autoDeliveryPaused: true }, true), null, 'send now still releases a paused floor');
  assert.equal(queueHoldReason(undefined, false), null);
  const src = fs.readFileSync('src/renderer/src/hooks/useHive.ts', 'utf8');
  assert.match(src, /queueHoldReason\(/, 'the renderer queue uses the shared gate');
});

test('the main-process inbox wake never types over an interrupt in flight', () => {
  const w = new WorkerWakeWatchdog();
  w.noteSpawn('pty-alice', 0);
  const now = 200_000;
  const fact = { agentId: 'alice', ptyId: 'pty-alice', lastOutputAt: now - WORKER_WAKE_IDLE_MS - 1, inboxIds: ['m1'], autoDeliveryPaused: false, paused: false, halted: false };
  assert.deepEqual(w.decide([{ ...fact, interruptPending: true }], now), []);
  assert.deepEqual(w.decide([fact], now), ['alice']);
});

test('tile line: who interrupted and when (Chicago time), killed count, then it fades', () => {
  const at = Date.UTC(2026, 11, 7, 23, 42);
  const line = interruptTileLine({ by: 'god', byName: 'Boss', at, outcome: 'interrupted', killedPids: [210, 211] }, at + 60_000);
  assert.match(line, /Interrupted/);
  assert.match(line, /17:42 CST/);
  assert.match(line, /Boss/);
  assert.match(line, /killed 2/);
  assert.doesNotMatch(interruptTileLine({ by: 'camp', byName: 'Camp', at, outcome: 'interrupted', killedPids: [] }, at), /killed/);
  assert.match(interruptTileLine({ by: 'camp', byName: 'Camp', at, outcome: 'interrupted', killedPids: [] }, at), /Camp/);
  assert.equal(interruptTileLine({ by: 'god', byName: 'Boss', at, outcome: 'interrupted', killedPids: [] }, at + INTERRUPT_TILE_MS + 1), '');
  assert.equal(interruptTileLine(undefined, at), '');
});

function loadAgentCard() {
  const code = fs.readFileSync('src/renderer/src/components/AgentCard.tsx', 'utf8');
  const out = ts.transpileModule(code, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React, esModuleInterop: true }
  }).outputText;
  const mod = { exports: {} };
  const req = (name) => {
    if (name === 'react') return React;
    if (name === 'react-i18next') return { useTranslation: () => ({ t: (k) => k }) };
    if (name === './PixelBadge') return { PixelBadge: () => null };
    if (name === './SpritePortrait') return { SpritePortrait: () => null };
    if (name === './AgentNameEditor') return { AgentNameEditor: () => null };
    if (name === './PixelPanel') return { PixelPanel: ({ children }) => React.createElement('div', null, children) };
    if (name === './terminalPool') return { useHasTerminalDraft: () => false };
    if (name === '@shared/agentCurrentCard') return loadTs('src/shared/agentCurrentCard.ts');
    if (name === '@shared/agentJobsView') return loadTs('src/shared/agentJobsView.ts');
    if (name === '@/store/store') return { useStore: () => ({}) };
    return {};
  };
  new Function('React', 'module', 'exports', 'require', out)(React, mod, mod.exports, req);
  return mod.exports.AgentCard;
}

test('agent tile shows the interrupt line, and the strip passes it', () => {
  const AgentCard = loadAgentCard();
  const base = { name: 'Fennekin', character: 'fennekin', accent: 'red', status: 'idle', project: 'Vault', description: 'Vault Keeper' };
  const html = ReactDOMServer.renderToStaticMarkup(React.createElement(AgentCard, { ...base, ptyId: 'pty-1', interruptLine: 'Interrupted 17:42 CST by Boss (killed 2)' }));
  assert.ok(html.includes('Interrupted 17:42 CST by Boss (killed 2)'), html);
  const plain = ReactDOMServer.renderToStaticMarkup(React.createElement(AgentCard, { ...base, ptyId: 'pty-1' }));
  assert.ok(!plain.includes('Interrupted'), plain);
  const strip = fs.readFileSync('src/renderer/src/components/AgentStrip.tsx', 'utf8');
  assert.match(strip, /interruptLine=\{/);
});
