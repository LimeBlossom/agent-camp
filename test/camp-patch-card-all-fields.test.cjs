'use strict';

// Live 2026-11-30: the Boss sent patch_card resultsAppend; the tool's schema lacked it,
// stripped it silently and the harness refused an {id}-only patch as "nothing to change".

const HARM = require('../test-support/camp-harm.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { handleCampMcpCall, CAMP_MCP_TOOLS } = loadTs('src/main/campTools.ts');
const { BOSS_PATCH_FIELDS, planTaskMessage } = loadTs('src/main/taskPatch.ts');

function call(args) {
  const outboxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'patch-all-'));
  const res = handleCampMcpCall('patch_card', { id: 'c1', ...args }, { hiveRoot: outboxDir, agentId: 'a', outboxDir });
  const files = fs.readdirSync(outboxDir).filter((f) => f.endsWith('.json'));
  const body = files.length ? JSON.parse(fs.readFileSync(path.join(outboxDir, files[0]), 'utf8')).body : null;
  return { res, body };
}

test('a resultsAppend patch reaches the outbox payload', () => {
  const ra = { label: 'answer', text: 'Shipped.' };
  const { res, body } = call({ resultsAppend: ra });
  assert.ok(!res.isError, res.content[0].text);
  assert.deepEqual(body.resultsAppend, ra);
});

test('an unknown field errors loudly and writes nothing', () => {
  const { res, body } = call({ resultsAppendd: { label: 'answer', text: 'x' } });
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /resultsAppendd/);
  assert.equal(body, null);
});

test('the patch_card schema lists every field the harness validator accepts', () => {
  const tool = (CAMP_MCP_TOOLS || []).find((t) => t.name === 'patch_card');
  assert.ok(tool, 'CAMP_MCP_TOOLS must export patch_card');
  for (const f of BOSS_PATCH_FIELDS) assert.ok(f in tool.inputSchema.properties, `schema lacks ${f}`);
});

test('both card schemas list every known need', () => {
  const { CARD_NEEDS } = loadTs('src/shared/cardNeeds.ts');
  for (const name of ['create_card', 'patch_card']) {
    const tool = CAMP_MCP_TOOLS.find((t) => t.name === name);
    assert.deepEqual(tool.inputSchema.properties.needs.items.enum, [...CARD_NEEDS], name);
  }
});

test('create_card and patch_card carry approvalRequired onto the ledger', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'approval-card-'));
  t.after(() => rmTree(root));
  const ctx = { hiveRoot: root, agentId: 'boss', outboxDir: root };
  const plan = ({ act, body }, tasks) => planTaskMessage({
    act, body, tasks, sender: 'boss', isBoss: true, now: 'now'
  });
  const created = handleCampMcpCall('create_card', {
    id: 'c', title: 'Review UI', project: 'PokeCamp', ...HARM, assignee: 'worker', approvalRequired: true
  }, ctx);
  const create = plan(JSON.parse(created.content[0].text).createPayload, []);
  assert.equal(create.card.approvalRequired, true);
  const patched = handleCampMcpCall('patch_card', { id: 'c', approvalRequired: false }, ctx);
  const patch = plan(JSON.parse(patched.content[0].text).patchPayload, [create.card]);
  assert.equal(patch.patch.approvalRequired, false);
});
