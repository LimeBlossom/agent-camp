'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { whoLookup, handleCampMcpCall } = loadTs('src/main/campTools.ts');

function hive(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'md-who-'));
  t.after(() => rmTree(root));
  fs.writeFileSync(path.join(root, 'registry.json'), JSON.stringify({ agents: {
    'charmander-1': { name: 'Charmander', provider: 'claude', status: 'idle' },
    'chespin-2': { name: 'Chespin', provider: 'codex', status: 'idle', dormant: true },
    'piplup-3': { name: 'Piplup', provider: 'codex', status: 'working' }
  } }));
  fs.writeFileSync(path.join(root, 'fleet.json'), JSON.stringify({ agents: [
    { id: 'charmander-1', name: 'Charmander', model: 'claude-opus-5-5', breaker: 'healthy', lastActiveSecAgo: 120, inboxBacklog: 0 },
    { id: 'chespin-2', name: 'Chespin', model: 'gpt-6-luna', dormant: true, breaker: 'healthy' },
    { id: 'piplup-3', name: 'Piplup', model: 'gpt-6.1-sol', breaker: 'steering', lastActiveSecAgo: 3000, inboxBacklog: 2 }
  ] }));
  fs.writeFileSync(path.join(root, 'tasks.json'), JSON.stringify({ tasks: [
    { id: 'card-a', assignee: 'charmander-1', status: 'doing' },
    { id: 'card-b', assignee: 'chespin-2', status: 'todo' }
  ] }));
  return root;
}

test('who gives provider, model, state and card in one line', (t) => {
  const root = hive(t);
  assert.equal(whoLookup({ hiveRoot: root, agent: 'charmander' }).line, 'Charmander [charmander-1] | claude | claude-opus-5-5 | idle | active 2m ago | doing card-a');
  assert.equal(whoLookup({ hiveRoot: root, agent: 'chespin-2' }).line, 'Chespin [chespin-2] | codex | gpt-6-luna | dormant | 1 todo');
  assert.equal(whoLookup({ hiveRoot: root, agent: 'pip' }).line, 'Piplup [piplup-3] | codex | gpt-6.1-sol | working | breaker steering | active 50m ago | inbox 2');
});

test('an ambiguous or unknown name is refused with the candidates', (t) => {
  const root = hive(t);
  assert.match(whoLookup({ hiveRoot: root, agent: 'ch' }).error, /matches Charmander, Chespin/);
  assert.match(whoLookup({ hiveRoot: root, agent: 'zz' }).error, /no agent/);
  const res = handleCampMcpCall('who', { agent: 'Piplup' }, { hiveRoot: root, agentId: 'god' });
  assert.match(res.content[0].text, /^Piplup \[piplup-3\] \| codex/);
});
