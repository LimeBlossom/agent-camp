'use strict';

// Lime 2026-12-05 (card task-20261205113320-1882): clicking a floor sprite for a headless Agent SDK
// worker has no PTY behind it. The click must only select the agent. It must not attach to or open
// a terminal, and it must not give the agent a ptyId.

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');

const ROOT = join(__dirname, '..');
const { floorAgentsOf, setFloorSdkState } = loadTs('src/renderer/src/scene/office/floorAgents.ts');
const { useStore } = loadTs('src/renderer/src/store/store.ts');
const { restoreFocus } = loadTs('src/renderer/src/store/focusMode.ts');

const agent = (id, extra = {}) => ({ id, name: id, status: 'idle', action: 'dormant', lastPrompt: undefined, ...extra });
const running = { running: true, lastStreamAt: 1, queuedMessageIds: [], stalled: false, wake: 'todo', cardId: 'c1', turns: 3, current: { label: 'Bash: node --test', at: 5 } };

// The floor's click handler for a Character, exactly as OfficeFloor.tsx wires it.
const floorClick = (id) => useStore.getState().select(id);

test('the floor wires a sprite click to select(id) and nothing else', () => {
  const src = readFileSync(join(ROOT, 'src/renderer/src/scene/office/OfficeFloor.tsx'), 'utf8');
  assert.match(src, /onClick: \(id\) => useStore\.getState\(\)\.select\(id\),/);
});

test('clicking a headless SDK worker selects it and opens no PTY terminal', () => {
  setFloorSdkState({ enrolled: ['squirtle'], wakes: { squirtle: running } });
  try {
    const restorableAgents = [agent('squirtle')];
    useStore.setState({ agents: [agent('bulba', { ptyId: 'pty-bulba' })], restorableAgents, archivedAgents: [], selectedId: 'bulba', ccTabRequest: { id: 'x' } });
    const before = useStore.getState();
    const sprite = floorAgentsOf({ agents: before.agents, restorableAgents, archivedAgents: [] }).find((a) => a.id === 'squirtle');
    assert.ok(sprite, 'the SDK worker is drawn on the floor');
    assert.equal(sprite.ptyId, undefined, 'the drawn sprite has no PTY');

    const agentsBefore = before.agents;
    floorClick(sprite.id);

    const after = useStore.getState();
    assert.equal(after.selectedId, 'squirtle');
    assert.equal(after.ccTabRequest, null, 'no terminal tab is requested');
    assert.equal(after.agents, agentsBefore, 'the roster is not rewritten, so no PTY is attached');
    assert.equal(after.agents.some((a) => a.id === 'squirtle'), false);
    assert.equal(after.restorableAgents.find((a) => a.id === 'squirtle').ptyId, undefined);
  } finally {
    setFloorSdkState(null);
  }
});

test('focus mode does not pick the selected headless worker as its PTY target', () => {
  const candidates = [agent('squirtle'), agent('bulba', { ptyId: 'pty-bulba' })];
  assert.equal(restoreFocus(true, null, candidates, 'squirtle'), 'bulba');
  assert.equal(restoreFocus(true, null, [agent('squirtle')], 'squirtle'), null);
});
