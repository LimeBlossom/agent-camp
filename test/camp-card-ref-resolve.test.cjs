'use strict';

// Card 2053: a bare card number, or an id whose timestamp is wrong, resolves to the one card whose -NNNN
// suffix matches. An unknown suffix is refused as before; an ambiguous one is refused with its candidates.

const HARM = require('../test-support/camp-harm.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { handleCampMcpCall } = loadTs('src/main/campTools.ts');
const { planTaskMessage } = loadTs('src/main/taskPatch.ts');

const NOW = '2026-12-06T10:00:00.000Z';
const REAL = 'task-20261206051210-2041';
const OTHER = 'task-20261206072335-2053';
const WRONG_TS = 'task-20261206004608-2041';
const card = (id, extra = {}) => ({
  id, title: id, status: 'todo', priority: 'medium', dependsOn: [],
  createdAt: NOW, assignee: 'worker-1', project: 'PokeCamp', ...HARM, ...extra
});
const bossPatch = (body, tasks) => planTaskMessage({ act: 'task-patch', sender: 'god-1', isBoss: true, tasks, now: NOW, body });

test('a bare card number resolves to the one card with that suffix', () => {
  const plan = bossPatch({ id: '2041', notesAppend: 'x' }, [card(REAL), card(OTHER)]);
  assert.equal(plan.ok, true, plan.reason);
  assert.equal(plan.id, REAL);
});

test('an id with the wrong timestamp resolves to the one card with that suffix', () => {
  const plan = bossPatch({ id: WRONG_TS, notesAppend: 'x' }, [card(REAL), card(OTHER)]);
  assert.equal(plan.ok, true, plan.reason);
  assert.equal(plan.id, REAL);
});

test('an unknown suffix is still refused', () => {
  const plan = bossPatch({ id: 'task-20261206004608-9999', notesAppend: 'x' }, [card(REAL)]);
  assert.equal(plan.ok, false);
  assert.match(plan.reason, /no card task-20261206004608-9999/);
});

test('an ambiguous suffix is refused and lists the candidates', () => {
  const other = 'task-20260101010101-2041';
  const plan = bossPatch({ id: '2041', notesAppend: 'x' }, [card(REAL), card(other)]);
  assert.equal(plan.ok, false);
  assert.match(plan.reason, /ambiguous/);
  assert.match(plan.reason, new RegExp(REAL));
  assert.match(plan.reason, new RegExp(other));
});

test('a full id that exists is taken as typed, even when another card shares its suffix', () => {
  const other = 'task-20260101010101-2041';
  const plan = bossPatch({ id: REAL, notesAppend: 'x' }, [card(REAL), card(other)]);
  assert.equal(plan.ok, true, plan.reason);
  assert.equal(plan.id, REAL);
});

test('a dependsOn given as a bare number is stored as the full id on a new card', () => {
  const plan = planTaskMessage({
    act: 'task-create', sender: 'god-1', isBoss: true, now: NOW, tasks: [card(REAL)],
    body: { title: 'New', project: 'PokeCamp', ...HARM, assignee: 'worker-1', dependsOn: ['2041'] }
  });
  assert.equal(plan.ok, true, plan.reason);
  assert.deepEqual(plan.card.dependsOn, [REAL]);
});

function tempHive(t, tasks) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'card-ref-'));
  t.after(() => rmTree(root));
  fs.writeFileSync(path.join(root, 'tasks.json'), JSON.stringify({ tasks }));
  const outboxDir = path.join(root, 'outbox');
  fs.mkdirSync(outboxDir);
  return { root, outboxDir };
}

// An MCP reply: { ok, ...result } when it succeeded, { ok: false, error } when it was refused.
function mcpResult(res) {
  return res.isError ? { ok: false, error: res.content[0].text } : { ok: true, ...JSON.parse(res.content[0].text) };
}

function outboxBody(outboxDir) {
  const files = fs.readdirSync(outboxDir).filter((f) => f.endsWith('.json'));
  assert.equal(files.length, 1, 'one outbox file');
  return JSON.parse(fs.readFileSync(path.join(outboxDir, files[0]), 'utf8'));
}

test('patch_card with a bare number writes the full id and reports it', (t) => {
  const { root, outboxDir } = tempHive(t, [card(REAL), card(OTHER)]);
  const res = mcpResult(handleCampMcpCall('patch_card', { id: '2041', notesAppend: 'x' }, { hiveRoot: root, agentId: 'god', outboxDir }));
  assert.equal(res.ok, true, res.error);
  assert.equal(res.cardId, REAL);
  assert.equal(res.resolvedFrom, '2041');
  assert.equal(outboxBody(outboxDir).body.id, REAL);
});

test('patch_card with an unknown suffix is refused', (t) => {
  const { root, outboxDir } = tempHive(t, [card(REAL)]);
  // patch_card queues the typed id as it was; the harness refuses it with "no card" when it applies the patch.
  const res = mcpResult(handleCampMcpCall('patch_card', { id: '9999', notesAppend: 'x' }, { hiveRoot: root, agentId: 'god', outboxDir }));
  assert.equal(res.resolvedFrom, undefined);
  assert.equal(outboxBody(outboxDir).body.id, '9999');
  const plan = bossPatch({ id: '9999', notesAppend: 'x' }, [card(REAL)]);
  assert.equal(plan.ok, false);
  assert.match(plan.reason, /no card 9999/);
});

test('patch_card with an ambiguous suffix is refused and lists the candidates', (t) => {
  const other = 'task-20260101010101-2041';
  const { root, outboxDir } = tempHive(t, [card(REAL), card(other)]);
  const res = mcpResult(handleCampMcpCall('patch_card', { id: '2041', notesAppend: 'x' }, { hiveRoot: root, agentId: 'god', outboxDir }));
  assert.equal(res.ok, false);
  assert.match(res.error, /ambiguous/);
  assert.match(res.error, new RegExp(REAL));
  assert.match(res.error, new RegExp(other));
  assert.equal(fs.readdirSync(outboxDir).length, 0);
});

test('create_card resolves a bare-number dependsOn and related to full ids', (t) => {
  const { root, outboxDir } = tempHive(t, [card(REAL), card(OTHER)]);
  const res = mcpResult(handleCampMcpCall('create_card', { title: 'New', project: 'PokeCamp', ...HARM, assignee: 'worker-1', dependsOn: ['2041'], related: ['2053'] }, { hiveRoot: root, agentId: 'god', outboxDir }));
  assert.equal(res.ok, true, res.error);
  const body = outboxBody(outboxDir).body;
  assert.deepEqual(body.dependsOn, [REAL]);
  assert.deepEqual(body.related, [OTHER]);
});
