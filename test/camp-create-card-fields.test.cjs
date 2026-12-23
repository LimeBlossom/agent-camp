'use strict';

/**
 * create_card must carry dependsOn into the task-create payload (validated like patch_card's
 * dependsOn: existing card ids, no self-dependency, no cycle), and an unknown field must be
 * refused by name instead of silently dropped (the 2026-12-05 camp-boss-stop-any-bug-progress
 * card landed todo with dependsOn [] because the create dropped the field).
 */

const HARM = require('../test-support/camp-harm.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { handleCampMcpCall, CAMP_MCP_TOOLS } = loadTs('src/main/campTools.ts');

const EXISTING = 'camp-boss-stop-unfiled-followup';

/** A hive root whose tasks.json holds the one card the dependency points at. */
function hiveWith(t, tasks) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'create-card-fields-'));
  t.after(() => rmTree(root));
  fs.writeFileSync(path.join(root, 'tasks.json'), JSON.stringify({ tasks }));
  return root;
}

function create(root, args) {
  const outboxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'create-card-out-'));
  const res = handleCampMcpCall('create_card', {
    title: 'Stop any bug progress',
    project: 'PokeCamp', ...HARM,
    assignee: 'charmander-mv1d931e',
    ...args
  }, { hiveRoot: root, agentId: 'boss', outboxDir });
  const files = fs.readdirSync(outboxDir).filter((f) => f.endsWith('.json'));
  const body = files.length ? JSON.parse(fs.readFileSync(path.join(outboxDir, files[0]), 'utf8')) : null;
  return { res, body };
}

test('create_card dependsOn round-trips into the task-create payload', (t) => {
  const root = hiveWith(t, [{ id: EXISTING, status: 'doing', dependsOn: [] }]);
  const { res, body } = create(root, { dependsOn: [EXISTING] });
  assert.ok(!res.isError, res.content[0].text);
  assert.equal(body.act, 'task-create');
  assert.deepEqual(body.body.dependsOn, [EXISTING]);
});

test('the create_card schema declares dependsOn', () => {
  const tool = (CAMP_MCP_TOOLS || []).find((t) => t.name === 'create_card');
  assert.ok(tool, 'CAMP_MCP_TOOLS must export create_card');
  assert.ok('dependsOn' in tool.inputSchema.properties, 'schema lacks dependsOn');
});

test('create_card refuses a dependsOn that names no existing card, and writes nothing', (t) => {
  const root = hiveWith(t, [{ id: EXISTING, status: 'doing', dependsOn: [] }]);
  const { res, body } = create(root, { dependsOn: ['no-such-card'] });
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /no-such-card/);
  assert.equal(body, null);
});

test('create_card refuses a dependsOn that is not a list of card ids', (t) => {
  const root = hiveWith(t, []);
  const { res, body } = create(root, { dependsOn: 'camp-boss-stop-unfiled-followup' });
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /dependsOn/);
  assert.equal(body, null);
});

test('create_card refuses an unknown field by name and writes nothing', (t) => {
  const root = hiveWith(t, [{ id: EXISTING, status: 'doing', dependsOn: [] }]);
  const { res, body } = create(root, { dependson: [EXISTING] });
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /dependson/);
  assert.equal(body, null);
});
