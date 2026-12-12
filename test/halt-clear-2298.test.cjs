'use strict';

// Card task-20261207203753-2298: Agent tile keeps saying "stopped" long after
// Lime pressed Stop in its panel, and nothing obvious clears it.
// Tests: halt/unhalt/halt-held logging; a halt persists across restarts of the
// halted card/claim and clears on new work; HookServer enforces the halt through
// restarts and releases on new work; the tile Clear button; versioned control
// state (including undefined-version paths) so a stale snapshot never overwrites
// a newer control:changed event.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ts = require('typescript');
const React = require('react');
const ReactDOMServer = require('react-dom/server');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const ROOT = path.resolve(__dirname, '..');
const { ControlRegistry } = loadTs('src/main/control.ts');
const { HookServer } = loadTs('src/main/hooks.ts');
const { HiveManager } = loadTs('src/main/hive.ts');
const { sessionWorkOf } = loadTs('src/shared/openCards.ts');
const { ControlVersionGate, controlSnapshotUpdates } = loadTs('src/renderer/src/store/liveControl.ts');

function loadAgentCard() {
  const code = fs.readFileSync(path.join(ROOT, 'src/renderer/src/components/AgentCard.tsx'), 'utf8');
  const out = ts.transpileModule(code, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React, esModuleInterop: true }
  }).outputText;
  const mod = { exports: {} };
  const req = (name) => {
    if (name === 'react') return React;
    if (name === 'react-i18next') return { useTranslation: () => ({ t: (k, opts) => opts?.defaultValue ?? k }) };
    if (name === './PixelBadge') return { PixelBadge: ({ status }) => React.createElement('span', { 'data-badge': status }, status) };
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

test('ControlRegistry logs control-halt and control-unhalt transitions', () => {
  const events = [];
  const control = new ControlRegistry((ev) => events.push(ev));

  control.halt('worker-1', 'operator', { cardId: 'card-a' });
  assert.equal(control.snapshot('worker-1').halted, true);
  assert.deepEqual(events, [
    { kind: 'control-halt', agentId: 'worker-1', reason: 'operator', cardId: 'card-a' }
  ]);

  // Idempotent halt does not spam duplicate log rows.
  control.halt('worker-1', 'operator', { cardId: 'card-a' });
  assert.equal(events.length, 1);

  control.unhalt('worker-1', 'session-start', { cardId: 'card-b' });
  assert.equal(control.snapshot('worker-1').halted, false);
  assert.deepEqual(events, [
    { kind: 'control-halt', agentId: 'worker-1', reason: 'operator', cardId: 'card-a' },
    { kind: 'control-unhalt', agentId: 'worker-1', reason: 'session-start', cardId: 'card-b' }
  ]);

  // Unhalt when not halted is a no-op.
  control.unhalt('worker-1', 'operator');
  assert.equal(events.length, 2);

  // Resume clears halt and logs control-unhalt only if it was halted.
  control.pause('worker-1', true);
  control.resume('worker-1');
  assert.equal(events.length, 2, 'resume without halt must not log control-unhalt');

  control.halt('worker-1');
  control.resume('worker-1');
  assert.equal(control.snapshot('worker-1').halted, false);
  assert.deepEqual(events.slice(2), [
    { kind: 'control-halt', agentId: 'worker-1', reason: 'operator' },
    { kind: 'control-unhalt', agentId: 'worker-1', reason: 'operator-resume' }
  ]);
});

test('a halt persists across restarts of the halted card/claim and clears only on new work', () => {
  const events = [];
  const control = new ControlRegistry((ev) => events.push(ev));

  // Stop pressed on card-1 (claim-1): a restart on the same card and claim keeps the halt.
  control.halt('w', 'operator', { cardId: 'card-1', claimId: 'claim-1' });
  assert.equal(control.sessionStarted('w', { cardId: 'card-1', claimId: 'claim-1' }), false);
  assert.equal(control.snapshot('w').halted, true, 'restart on the halted card must not clear Stop');
  assert.deepEqual(events.at(-1), { kind: 'control-halt-held', agentId: 'w', reason: 'same-work', cardId: 'card-1' });

  // A session start that names no card also holds the halt.
  assert.equal(control.sessionStarted('w', {}), false);
  assert.equal(control.snapshot('w').halted, true, 'a start with no card must not clear Stop');
  assert.deepEqual(events.at(-1), { kind: 'control-halt-held', agentId: 'w', reason: 'same-work' });

  // Starting a different card is new work: the halt ends.
  assert.equal(control.sessionStarted('w', { cardId: 'card-2' }), true);
  assert.equal(control.snapshot('w').halted, false);
  assert.deepEqual(events.at(-1), { kind: 'control-unhalt', agentId: 'w', reason: 'session-start', cardId: 'card-2' });

  // Starting the same card under a new pool claim is also new work.
  control.halt('w', 'operator', { cardId: 'card-2', claimId: 'claim-1' });
  assert.equal(control.sessionStarted('w', { cardId: 'card-2', claimId: 'claim-2' }), true);
  assert.equal(control.snapshot('w').halted, false);
  assert.deepEqual(events.at(-1), { kind: 'control-unhalt', agentId: 'w', reason: 'session-start', cardId: 'card-2' });

  // Starting a session when not halted is a no-op and logs nothing.
  const before = events.length;
  assert.equal(control.sessionStarted('idle', { cardId: 'card-3' }), false);
  assert.equal(events.length, before);
});

test('sessionWorkOf selects the active card (doing before todo, explicit cardId override) with its claimId', () => {
  const tasks = [
    { id: 'c-todo', assignee: 'w', status: 'todo', priority: 'high', claimId: 'cl-2' },
    { id: 'c-doing', assignee: 'w', status: 'doing', priority: 'low', claimId: 'cl-1' },
    { id: 'c-done', assignee: 'w', status: 'done', priority: 'high' }
  ];
  assert.deepEqual(sessionWorkOf('w', tasks), { cardId: 'c-doing', claimId: 'cl-1' });
  assert.deepEqual(sessionWorkOf('w', tasks, 'c-todo'), { cardId: 'c-todo', claimId: 'cl-2' });
  assert.deepEqual(sessionWorkOf('w', tasks, 'c-done'), {});
  assert.deepEqual(sessionWorkOf('other', tasks), {});
});

test('HookServer stops a halted agent across same-card restarts and resumes once new work clears the halt', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-halt-2298-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'w-1', name: 'Worker', provider: 'claude', cwd: home });

  const events = [];
  const control = new ControlRegistry((ev) => events.push(ev));
  const server = new HookServer(hive, () => null, () => ({}), control);
  const fire = () => server.handle({ agent_id: 'w-1', hook_event_name: 'PreToolUse', tool_name: 'Bash', session_id: 's1' });

  // Halt on card-1: hook returns continue:false and the badge stays halted.
  control.halt('w-1', 'operator', { cardId: 'card-1' });
  const stopped = await fire();
  assert.equal(stopped.continue, false);
  assert.equal(control.snapshot('w-1').halted, true);

  // Even if a restart on card-1 runs sessionStarted after a hook already fired, the halt holds and hooks still stop.
  assert.equal(control.sessionStarted('w-1', { cardId: 'card-1' }), false);
  assert.equal(control.snapshot('w-1').halted, true);
  assert.equal((await fire()).continue, false);

  // When a session starts on card-2, the halt clears and hooks no longer stop the agent.
  assert.equal(control.sessionStarted('w-1', { cardId: 'card-2' }), true);
  assert.equal(control.snapshot('w-1').halted, false);
  const resumed = await fire();
  assert.notEqual(resumed.continue, false);
});

test('AgentCard renders a one-click Clear button when halted and AgentStrip wires controlUnhalt', () => {
  const AgentCard = loadAgentCard();
  const base = {
    name: 'Charmander',
    character: 'charmander',
    accent: 'red',
    status: 'idle',
    project: 'PokeCamp',
    description: 'Worker'
  };

  const haltedHtml = ReactDOMServer.renderToStaticMarkup(React.createElement(AgentCard, {
    ...base,
    halted: true,
    onClearHalt: () => {}
  }));
  assert.ok(haltedHtml.includes('data-badge="stopped"'), haltedHtml);
  assert.ok(haltedHtml.includes('Clear'), `expected one-click Clear button on halted tile; got ${haltedHtml}`);

  const clearHtml = ReactDOMServer.renderToStaticMarkup(React.createElement(AgentCard, {
    ...base,
    halted: false,
    onClearHalt: () => {}
  }));
  assert.ok(!clearHtml.includes('data-badge="stopped"'), clearHtml);
  assert.ok(!clearHtml.includes('>Clear<'), `Clear button must not show when not halted; got ${clearHtml}`);

  const stripSrc = fs.readFileSync(path.join(ROOT, 'src/renderer/src/components/AgentStrip.tsx'), 'utf8');
  assert.match(stripSrc, /onClearHalt=/, 'AgentStrip must pass onClearHalt to AgentCard');
  assert.match(stripSrc, /controlUnhalt/, 'AgentStrip must call window.cth.controlUnhalt');
});

test('control changes carry a rising version and one flags snapshot covers every agent', () => {
  const control = new ControlRegistry();
  const seen = [];
  control.onChange((id, snap) => seen.push({ id, version: snap.version }));
  control.halt('a');
  control.pause('b', true);
  assert.deepEqual(seen.map((s) => s.version), [1, 2]);
  assert.deepEqual(control.flagsSnapshot(['a', 'b', 'c']), {
    version: 2,
    agents: { a: { paused: false, halted: true }, b: { paused: true, halted: false }, c: { paused: false, halted: false } }
  });
});

test('a control:changed event that lands between a snapshot request and its reply wins over the stale reply', () => {
  const control = new ControlRegistry();
  const events = [];
  control.onChange((id, s) => events.push({ agentId: id, paused: s.paused, halted: s.halted, version: s.version }));
  control.halt('a');
  control.halt('b');

  const gate = new ControlVersionGate();
  const tiles = { a: { id: 'a', halted: false }, b: { id: 'b', halted: false } };
  const applyEvent = (ev) => { if (gate.acceptEvent(ev.agentId, ev.version)) tiles[ev.agentId] = { id: ev.agentId, toolsBlocked: ev.paused, halted: ev.halted }; };

  // The renderer asks for a snapshot (both halted) ...
  const reply = control.flagsSnapshot(['a', 'b']);
  // ... the operator clears 'a' and its event lands before the reply.
  events.length = 0;
  control.unhalt('a');
  applyEvent(events[0]);
  assert.equal(tiles.a.halted, false);

  const updates = controlSnapshotUpdates(reply, gate, Object.values(tiles));
  assert.deepEqual(updates, [{ id: 'b', toolsBlocked: false, halted: true }], 'the stale reply must not re-halt a, and still reconciles b');

  // An event older than an applied snapshot is ignored too.
  const fresh = control.flagsSnapshot(['a', 'b']);
  controlSnapshotUpdates(fresh, gate, Object.values(tiles));
  assert.equal(gate.acceptEvent('b', fresh.version - 1), false);
  assert.equal(gate.acceptEvent('b', fresh.version + 1), true);
});

test('ControlVersionGate handles undefined versions and equal-version boundaries', () => {
  const gate = new ControlVersionGate();

  // Unversioned event and snapshot are accepted when no versioned state has been seen yet.
  assert.equal(gate.acceptEvent('a', undefined), true);
  assert.equal(gate.acceptSnapshot('a', undefined), true);

  // Once a versioned event lands, unversioned snapshots are rejected (cannot clobber versioned state),
  // while unversioned events remain accepted without erasing the stored version.
  assert.equal(gate.acceptEvent('a', 5), true);
  assert.equal(gate.acceptSnapshot('a', undefined), false);
  assert.equal(gate.acceptEvent('a', undefined), true);
  assert.equal(gate.acceptEvent('a', 4), false, 'unversioned event must not erase stored version 5');

  // Equal version: events require strictly newer (>), snapshots allow same-or-newer (>=).
  assert.equal(gate.acceptEvent('a', 5), false);
  assert.equal(gate.acceptSnapshot('a', 5), true);
  assert.equal(gate.acceptSnapshot('a', 4), false);
  assert.equal(gate.acceptSnapshot('a', 6), true);
  assert.equal(gate.acceptEvent('a', 6), false);
  assert.equal(gate.acceptEvent('a', 7), true);
});
