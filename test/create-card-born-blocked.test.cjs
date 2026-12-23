'use strict';

/**
 * A card meant to wait on Lime is created blocked in ONE task-create, so the harness never sees
 * it as todo and never wakes its assignee for it (the create-then-block race of 2026-11-29).
 */

const HARM = require('../test-support/camp-harm.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { createCard, handleCampMcpCall, CAMP_MCP_TOOLS } = loadTs('src/main/campTools.ts');
const { planTaskMessage, taskCardHowToBoss } = loadTs('src/main/taskPatch.ts');
const { TodoNudger, openCards } = loadTs('src/main/todoNudge.ts');
const { isCardBlocked } = loadTs('src/shared/waitingOn.ts');

const base = { title: 'T', assignee: 'charmander-mv1d931e', project: 'PokeCamp', ...HARM, outboxDir: '/o' };
const Q = '**Should Charmander fix the guard?** Yes or no.';

function capture() {
  const files = [];
  return { files, writeFileFn: (p, c) => files.push({ p, body: JSON.parse(c) }) };
}

test('create_card rejects status blocked', () => {
  const w = capture();
  const made = createCard({ ...base, status: 'blocked', writeFileFn: w.writeFileFn });
  assert.equal(made.ok, false);
  assert.match(made.error, /status/);
  assert.equal(w.files.length, 0);
});

test('create_card status accepts todo, doing and done only', () => {
  const w = capture();
  assert.equal(createCard({ ...base, status: 'todo', writeFileFn: w.writeFileFn }).ok, true);
  for (const status of ['blocked', 'waiting']) {
    const r = createCard({ ...base, status, writeFileFn: w.writeFileFn });
    assert.equal(r.ok, false, `status ${status} should be refused`);
    assert.match(r.error, /status/);
  }
});

test('create_card with an ask writes ONE task-create carrying humanQAAppend without status blocked', () => {
  for (const status of [undefined, 'todo']) {
    const w = capture();
    const made = createCard({ ...base, status, questionMd: Q, answers: 'yes_no', writeFileFn: w.writeFileFn });
    assert.equal(made.ok, true, made.error);
    assert.equal(w.files.length, 1, 'one outbox file, so nothing races');
    const body = w.files[0].body.body;
    assert.equal(w.files[0].body.act, 'task-create');
    assert.notEqual(body.status, 'blocked');
    assert.equal(body.humanQAAppend.q, Q);
    assert.equal(body.humanQAAppend.answers, 'yes_no');
  }
});

test('create_card ask uses the ask_lime decision validation', () => {
  const w = capture();
  const noAnswers = createCard({ ...base, questionMd: Q, writeFileFn: w.writeFileFn });
  assert.equal(noAnswers.ok, false);
  assert.match(noAnswers.error, /answers/);
  const missing = createCard({ ...base, questionMd: Q, answers: ['A', 'B'], writeFileFn: w.writeFileFn });
  assert.equal(missing.ok, false);
  assert.match(missing.error, /do not appear in question_md/);
  const strayAnswers = createCard({ ...base, answers: 'yes_no', writeFileFn: w.writeFileFn });
  assert.equal(strayAnswers.ok, false);
  assert.match(strayAnswers.error, /question_md/);
  assert.equal(w.files.length, 0, 'a refused create writes nothing');
});

test('the create_card MCP call passes status and the ask through', (t) => {
  const tool = CAMP_MCP_TOOLS.find((t) => t.name === 'create_card');
  assert.deepEqual(tool.inputSchema.properties.status.enum, ['todo', 'doing', 'done']);
  assert.ok(tool.inputSchema.properties.question_md, 'create_card lists question_md');
  assert.ok(tool.inputSchema.properties.answers, 'create_card lists answers');
  assert.match(tool.description, /waiting|blocked/i);
  const out = handleCampMcpCall('create_card', { title: 'T', assignee: 'charmander-mv1d931e', project: 'PokeCamp', ...HARM, question_md: Q, answers: 'yes_no' },
    { outboxDir: require('../test-support/temp-dir.cjs').makeTempDir(t, 'md-born-blocked-') });
  assert.equal(out.isError, undefined, out.content?.[0]?.text);
  assert.match(out.content[0].text, /humanQAAppend|todo/);
});

test('the harness keeps a created card derived-blocked with its ask', () => {
  const now = '2026-11-29T20:45:09.000Z';
  const plan = planTaskMessage({ act: 'task-create', sender: 'god', isBoss: true, tasks: [], now,
    body: { id: 'c1', title: 'T', assignee: 'charmander-mv1d931e', project: 'PokeCamp', ...HARM, humanQAAppend: { q: Q, answers: 'yes_no' } } });
  assert.equal(plan.ok, true, plan.reason);
  assert.equal(plan.card.status, 'todo');
  assert.equal(isCardBlocked(plan.card, [plan.card]), true);
  assert.equal(plan.card.humanQA.length, 1);
  assert.equal(plan.card.humanQA[0].q, Q);
});

test('a task-create carrying an ask is born derived-blocked even when it says todo', () => {
  const plan = planTaskMessage({ act: 'task-create', sender: 'god', isBoss: true, tasks: [], now: '2026-11-29T20:45:09.000Z',
    body: { id: 'c1', title: 'T', assignee: 'charmander-mv1d931e', project: 'PokeCamp', ...HARM, status: 'todo', humanQAAppend: { q: Q, answers: 'yes_no' } } });
  assert.equal(plan.ok, true, plan.reason);
  assert.equal(plan.card.status, 'todo');
  assert.equal(isCardBlocked(plan.card, [plan.card]), true);
});

test('an agent whose only card is blocked is not nudged or woken for it', () => {
  const ledger = [{ id: 'c1', title: 'T', assignee: 'charmander-mv1d931e', status: 'blocked' }];
  assert.deepEqual(openCards('charmander-mv1d931e', ledger), []);
  const nudges = [];
  const pending = [];
  const nudger = new TodoNudger({
    facts: (id) => ({ eligible: true, hasMail: false, cards: openCards(id, ledger) }),
    nudge: (id) => { nudges.push(id); return true; },
    ignored: () => {},
    scheduler: { set: (fn) => { pending.push(fn); return pending.length; }, clear: () => {} }
  });
  nudger.noteHook('charmander-mv1d931e', 'Stop');
  while (pending.length) pending.shift()();
  assert.deepEqual(nudges, []);
});

test('the protocol line tells the Boss how to create a card that waits', () => {
  const line = taskCardHowToBoss('/hive/agents/god/outbox');
  assert.doesNotMatch(line, /status defaults to todo\)/);
  assert.doesNotMatch(line, /for a card that waits send/, 'the harness holds a dependency wait itself');
  assert.match(line, /derives blocked automatically/);
});
