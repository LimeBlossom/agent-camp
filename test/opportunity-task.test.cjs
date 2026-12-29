'use strict';

// A card started from an Opportunities entry, for one of its steps or for related work, is filed for the Boss and
// linked back, so the entry shows it and its step finishes when the card closes.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { startOpportunityTask } = loadTs('src/main/opportunityTask.ts');
const { changeOpportunityNow, readOpportunities, opportunityTick } = loadTs('src/main/opportunityStore.ts');
const { boardProject } = loadTs('src/main/snipCard.ts');
const { opportunityViews } = loadTs('src/shared/opportunities.ts');

const NOW = new Date(2027, 0, 1, 9);
const TODAY = '2027-01-01';

async function floor(t, fields = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-opportunity-task-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  hive.writeTasks([]);
  const root = hive.root();
  const deps = { tasks: () => hive.tasks(), log: () => {}, mailBoss: (m) => hive.send({ to: 'god-1', ...m }, 'harness') };
  const change = (args, now = NOW) => {
    const r = changeOpportunityNow(root, args, 'human', deps, now);
    assert.equal(r.ok, true, r.error);
  };
  change({
    title: 'Winter showcase', closes: '2027-02-01', project: 'WWR', url: 'https://example.com/form', notes: 'The form asks for a press kit link.',
    steps: [{ title: 'Take screenshots', owner: 'human', due: '2027-01-20' }, { title: 'Write the pitch', owner: 'human' }], ...fields
  });
  const view = () => opportunityViews(readOpportunities(root), hive.tasks().tasks, TODAY)[0];
  const card = (id) => hive.tasks().tasks.find((c) => c.id === id);
  return { hive, root, deps, change, view, card };
}

test('starting a step files a todo card for the Boss and hands the step to it', async (t) => {
  const { hive, view, card } = await floor(t);
  const before = view();
  const r = startOpportunityTask(hive, { opportunityId: before.id, stepId: before.steps[0].id }, NOW);
  assert.equal(r.ok, true, r.error);
  const c = card(r.cardId);
  assert.deepEqual([c.title, c.assignee, c.status, c.project], ['Take screenshots', 'god-1', 'todo', 'WWR']);
  for (const part of ['Winter showcase', before.id, 'closes 2027-02-01', 'Finish by 2027-01-20', 'https://example.com/form', 'The form asks for a press kit link.']) {
    assert.ok(c.description.includes(part), `the card says ${part}`);
  }
  const [step, other] = view().steps;
  assert.deepEqual([step.id, step.cardId, step.holder, step.due, step.startable], [before.steps[0].id, r.cardId, 'camp', '2027-01-20', false]);
  assert.equal(other.startable, true, 'the other step is untouched');
  const mail = hive.inbox('god-1');
  assert.equal(mail.length, 1);
  assert.ok(mail[0].subject.includes(r.cardId));
});

test("a card from an entry with no known closing date names the decide-by day as Camp's target", async (t) => {
  const { hive, view, card } = await floor(t, { closes: 'unknown', decideBy: '2027-02-01' });
  const r = startOpportunityTask(hive, { opportunityId: view().id, note: 'Draft the pitch' }, NOW);
  assert.equal(r.ok, true, r.error);
  const text = card(r.cardId).description;
  assert.ok(text.includes("no known closing date, decide by 2027-02-01 (Camp's target)"), text);
  assert.ok(text.includes('Finish by 2027-02-01'), text);
  assert.doesNotMatch(text, /undefined|which closes/);
});

test('a related task files the note as a card and joins the entry as a step', async (t) => {
  const { hive, view, card } = await floor(t);
  const note = 'Make a press kit page\n\nThe form needs its URL.';
  const r = startOpportunityTask(hive, { opportunityId: view().id, note }, NOW);
  assert.equal(r.ok, true, r.error);
  assert.equal(card(r.cardId).title, 'Make a press kit page');
  assert.ok(card(r.cardId).description.startsWith(`Lime: ${note}`));
  assert.deepEqual(view().steps.map((s) => [s.title, s.cardId]), [['Take screenshots', undefined], ['Write the pitch', undefined], ['Make a press kit page', r.cardId]]);
  const second = startOpportunityTask(hive, { opportunityId: view().id, note: 'Record a clip' }, NOW);
  assert.equal(second.ok, true, second.error);
  assert.notEqual(second.cardId, r.cardId);
});

test('closing the started card finishes its step', async (t) => {
  const { hive, root, deps, view } = await floor(t);
  const r = startOpportunityTask(hive, { opportunityId: view().id, stepId: view().steps[0].id }, NOW);
  assert.equal(r.ok, true, r.error);
  hive.writeTasks(hive.tasks().tasks.map((c) => (c.id === r.cardId ? { ...c, status: 'done' } : c)));
  opportunityTick(root, deps, NOW);
  assert.equal(view().steps[0].done, true);
});

test('a step whose card is gone can be started again', async (t) => {
  const { hive, view } = await floor(t);
  const start = () => startOpportunityTask(hive, { opportunityId: view().id, stepId: view().steps[0].id }, NOW);
  assert.equal(start().ok, true);
  hive.writeTasks([]);
  assert.equal(view().steps[0].startable, true);
  const again = start();
  assert.equal(again.ok, true, again.error);
  assert.equal(view().steps[0].cardId, again.cardId);
});

test('a related task never takes over a step whose card is gone', async (t) => {
  const { hive, view } = await floor(t);
  const first = startOpportunityTask(hive, { opportunityId: view().id, stepId: view().steps[0].id }, NOW);
  assert.equal(first.ok, true, first.error);
  assert.equal(hive.deleteTask(first.cardId), true);
  const related = startOpportunityTask(hive, { opportunityId: view().id, note: 'Make a press kit page' }, NOW);
  assert.equal(related.ok, true, related.error);
  assert.deepEqual(view().steps.map((s) => [s.title, s.cardId]), [['Take screenshots', first.cardId], ['Write the pitch', undefined], ['Make a press kit page', related.cardId]]);
  assert.notEqual(related.cardId, first.cardId);
});

test('refusals file no card and mail nobody',async (t) => {
  const { hive, change, view } = await floor(t);
  const { id, steps } = view();
  change({ id, steps: [{ id: steps[1].id, done: true }] });
  const refused = (request, why) => {
    const cards = hive.tasks().tasks.length;
    const mail = hive.inbox('god-1').length;
    const r = startOpportunityTask(hive, request, NOW);
    assert.equal(r.ok, false, JSON.stringify(request));
    assert.match(r.error, why);
    assert.deepEqual([hive.tasks().tasks.length, hive.inbox('god-1').length], [cards, mail]);
  };
  refused(null, /say what/);
  refused({ opportunityId: id, note: '  ' }, /say what/);
  refused({ opportunityId: 'nope', note: 'x' }, /unknown opportunity/);
  refused({ opportunityId: id, stepId: 'nope' }, /no step/);
  refused({ opportunityId: id, stepId: steps[1].id }, /already done/);
  assert.equal(startOpportunityTask(hive, { opportunityId: id, stepId: steps[0].id }, NOW).ok, true);
  refused({ opportunityId: id, stepId: steps[0].id }, /already does this step/);
  change({ id, skipped: 'not this year' });
  refused({ opportunityId: id, note: 'x' }, /is skipped/);
});

test('a card that cannot be linked is taken back, so a retry files the work once', async (t) => {
  const { hive, root, view } = await floor(t);
  const request = { opportunityId: view().id, stepId: view().steps[0].id };
  // A folder where the store writes its temp file makes the save throw.
  const block = path.join(root, 'opportunities.json.tmp');
  fs.mkdirSync(block);
  assert.equal(startOpportunityTask(hive, request, NOW).ok, false);
  assert.equal(hive.tasks().tasks.length, 0);
  assert.equal(hive.inbox('god-1').length, 0);
  fs.rmdirSync(block);
  assert.equal(startOpportunityTask(hive, request, NOW).ok, true);
  assert.equal(hive.tasks().tasks.length, 1);
});

test("an entry's free-text project becomes a board project, or Studio", () => {
  const valid = ['PokeCamp', 'WWR', 'Studio'];
  assert.equal(boardProject('wwr', valid), 'WWR');
  assert.equal(boardProject('Whenever We Rise', valid), 'WWR');
  assert.equal(boardProject('Some festival', valid), 'Studio');
  assert.equal(boardProject('', valid), 'Studio');
});
