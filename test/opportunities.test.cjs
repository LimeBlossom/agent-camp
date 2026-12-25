'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { applyOpportunityChange, withIds, emptyOpportunityState, opportunityViews, settleSteps, campProblems, planOpportunityAlerts, alertMessage, parseOpportunityState } = loadTs('src/shared/opportunities.ts');

const NOW = new Date(2027, 0, 1, 9);
const TODAY = '2027-01-01';
const CARDS = [{ id: 'c1', title: 'Finish the page', status: 'todo', assignee: 'w1' }];

function change(state, args, { cards = CARDS, now = NOW } = {}) {
  let n = state.steps.length + state.opportunities.length;
  const newId = () => `id${++n}`;
  return applyOpportunityChange(state, withIds(args, state, newId), !args.id, { now, by: 'test', cards, newId });
}
function must(state, args, opts) {
  const r = change(state, args, opts);
  assert.equal(r.ok, true, r.error);
  return r.state;
}
const add = (state, title, closes, steps = []) => must(state, { title, closes, steps });
const step = (title, due, extra = {}) => ({ title, due, owner: 'human', ...extra });

test('open opportunities come soonest closing first, ended ones after', () => {
  let s = add(emptyOpportunityState(), 'Late one', '2027-03-01');
  s = add(s, 'Soon one', '2027-01-20');
  s = add(s, 'Skipped one', '2027-01-10');
  s = must(s, { id: s.opportunities[2].id, skipped: 'not this year' });
  assert.deepEqual(opportunityViews(s, CARDS, TODAY).map((v) => [v.title, v.phase]), [['Soon one', 'open'], ['Late one', 'open'], ['Skipped one', 'skipped']]);
});

test('risk follows the steps, not the closing date', () => {
  const s = add(emptyOpportunityState(), 'Grant', '2027-06-01', [step('Budget', '2027-01-20')]);
  const risk = (day) => opportunityViews(s, CARDS, day)[0].risk;
  assert.equal(risk('2027-01-01'), 'onTrack');
  assert.equal(risk('2027-01-18'), 'atRisk');
  assert.equal(risk('2027-01-21'), 'late');
});

test('no plan, a card-less Camp step, a vanished card and a card parked past the day are each a risk', () => {
  const view = (steps, cards = CARDS) => opportunityViews(must(emptyOpportunityState(), { title: 'X', closes: '2027-06-01', steps }), cards, TODAY)[0];
  assert.equal(view([]).problem, 'noSteps');
  assert.equal(view([step('a', '2027-05-01', { owner: 'camp' })]).steps[0].problem, 'noCard');
  const s = must(emptyOpportunityState(), { title: 'X', closes: '2027-06-01', steps: [step('a', '2027-05-01', { owner: 'camp', cardId: 'c1' })] });
  assert.equal(opportunityViews(s, CARDS, TODAY)[0].risk, 'onTrack');
  assert.equal(opportunityViews(s, [], TODAY)[0].steps[0].problem, 'cardMissing');
});

test('a shared step finished once is finished for every opportunity', () => {
  let s = add(emptyOpportunityState(), 'One', '2027-02-01', [step('Page', '2027-01-20', { owner: 'camp', cardId: 'c1' })]);
  s = add(s, 'Two', '2027-03-01', [step('Page', '2027-01-20', { owner: 'camp', cardId: 'c1' })]);
  assert.equal(s.steps.length, 1);
  assert.deepEqual(opportunityViews(s, CARDS, TODAY)[0].steps[0].sharedWith, ['Two']);
  const settled = settleSteps(s, [{ ...CARDS[0], status: 'done' }], NOW);
  // The closed card has left the board: the finish is kept.
  assert.deepEqual(opportunityViews(settled, [], TODAY).map((v) => v.steps[0].done), [true, true]);
});

test('a superseded card hands the step to its replacement', () => {
  const s = add(emptyOpportunityState(), 'One', '2027-02-01', [step('Page', '2027-01-20', { owner: 'camp', cardId: 'c1' })]);
  const cards = [{ ...CARDS[0], status: 'done', supersededBy: 'c2' }, { id: 'c2', title: 'New', status: 'todo', assignee: 'w1' }];
  assert.equal(settleSteps(s, cards, NOW), null);
  assert.equal(opportunityViews(s, cards, TODAY)[0].steps[0].cardId, 'c2');
});

test('refusals', () => {
  const s = add(emptyOpportunityState(), 'One', '2027-02-01', [step('Page', '2027-01-20', { cardId: 'c1' })]);
  const id = s.opportunities[0].id;
  const error = (args) => { const r = change(s, args); assert.equal(r.ok, false, JSON.stringify(args)); return r.error; };
  assert.match(error({ title: 'No date' }), /closes must be/);
  assert.match(error({ title: 'Gone', closes: '2026-12-31' }), /already passed/);
  assert.match(error({ title: 'one', closes: '2027-02-01' }), /already tracked/);
  assert.match(error({ title: 'Bad day', closes: '2027-02-30' }), /calendar day/);
  assert.match(error({ title: 'Bad link', closes: '2027-02-01', url: 'file:///etc/passwd' }), /http/);
  assert.match(error({ id, submitted: ' ' }), /proof/);
  assert.match(error({ id, skipped: '' }), /reason/);
  assert.match(error({ id, closes: '2027-01-10' }), /after "One" closes/);
  assert.match(error({ id, steps: [{ id: s.steps[0].id, done: true }] }), /when its card c1 closes/);
  assert.match(error({ id, steps: [step('Other', '2027-01-20', { cardId: 'nope' })] }), /unknown card/);
  assert.match(error({ id, closing: '2027-02-02' }), /unknown field/);
  assert.match(error({ id: 'nope', title: 'x' }), /unknown opportunity/);
});

test('an unread closing date passing is missed, and can still be recorded as submitted', () => {
  const s = add(emptyOpportunityState(), 'One', '2027-01-05');
  assert.equal(opportunityViews(s, [], '2027-01-05')[0].phase, 'open');
  assert.equal(opportunityViews(s, [], '2027-01-06')[0].phase, 'missed');
  const done = must(s, { id: s.opportunities[0].id, submitted: 'mail 12' }, { now: new Date(2027, 0, 6) });
  assert.equal(opportunityViews(done, [], '2027-01-06')[0].phase, 'submitted');
});

test('a damaged file is an error, never an empty list', () => {
  assert.throws(() => parseOpportunityState({}), /not readable/);
});

test('only what Camp holds is mailed to Camp', () => {
  const s = add(emptyOpportunityState(), 'One', '2027-02-01', [step('Mine', '2027-01-02'), step('Camps', '2027-01-20', { owner: 'camp' })]);
  assert.deepEqual(campProblems(opportunityViews(s, CARDS, TODAY)).map((p) => [p.step.title, p.step.problem]), [['Camps', 'noCard']]);
});

test('alerts: each lead once, a late step daily, nothing once submitted', () => {
  const s = add(emptyOpportunityState(), 'Show', '2027-03-01', [step('Shots', '2027-01-20')]);
  const keys = (state, day) => planOpportunityAlerts(opportunityViews(state, CARDS, day), day).map((a) => a.key.split(':').slice(1).join(':'));
  const id = s.steps[0].id;
  assert.deepEqual(keys(s, '2027-01-10'), []);
  assert.deepEqual(keys(s, '2027-01-17'), [`due:${id}:2027-01-20:3`]);
  assert.deepEqual(keys(s, '2027-01-18'), [`due:${id}:2027-01-20:3`]);
  assert.deepEqual(keys(s, '2027-01-19'), [`due:${id}:2027-01-20:1`]);
  assert.notDeepEqual(keys(s, '2027-01-21'), keys(s, '2027-01-22'));
  const done = must(s, { id: s.opportunities[0].id, submitted: 'ok' });
  assert.deepEqual(keys(done, '2027-03-05'), []);
  const text = alertMessage(planOpportunityAlerts(opportunityViews(s, CARDS, '2027-01-19'), '2027-01-19'));
  assert.match(text, /^Show: closes Mon, Mar 1, in 41 days\n- Yours, due tomorrow: Shots$/);
});

const DRAFT = [{ id: 'draft', status: 'done', assignee: 'w1' }, { id: 'send', status: 'blocked', assignee: 'w1' }];
const ticked = () => {
  const s = must(emptyOpportunityState(), { title: 'Fest', closes: '2027-02-01', steps: [step('Submit the form', '2027-01-20', { owner: 'camp', cardId: 'draft' })] }, { cards: DRAFT });
  return settleSteps(s, DRAFT, NOW);
};

test('unticking a step its closed card ticked unlinks that card, so it stays unticked', () => {
  const s = ticked();
  const next = must(s, { id: s.opportunities[0].id, steps: [{ id: s.steps[0].id, done: false }] }, { cards: DRAFT });
  assert.equal(next.steps[0].cardId, undefined);
  assert.equal(settleSteps(next, DRAFT, NOW), null);
  assert.equal(opportunityViews(next, DRAFT, TODAY)[0].steps[0].done, false);
  assert.match(next.opportunities[0].history.at(-1).what, /unlinked draft/);
});

test('moving a ticked step to another card drops the tick the old card gave it', () => {
  const s = ticked();
  const next = must(s, { id: s.opportunities[0].id, steps: [{ id: s.steps[0].id, cardId: 'send' }] }, { cards: DRAFT });
  assert.equal(next.steps[0].doneAt, undefined);
  assert.equal(opportunityViews(next, DRAFT, TODAY)[0].steps[0].done, false);
});
