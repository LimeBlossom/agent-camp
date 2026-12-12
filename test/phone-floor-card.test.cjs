'use strict';

/**
 * followup-backlog-20261205023919-w57k: each agent row on the phone floor names the card the agent is
 * working on (its doing card, the same pick as the desktop tiles). A title longer than the label limit
 * falls back to the card nickname, so the row never carries a wall of text.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { phoneSnapshot } = loadTs('src/main/phone.ts');
const { cardNickname, MAX_NICKNAME_CHARS } = loadTs('src/shared/cardNickname.ts');

const WORKER = 'bulbasaur-muek49ok';
const SDK_WORKER = 'squirtle-mx8ikxoy';
const NOW = Date.parse('2026-12-05T01:00:00Z');
const LABEL_MAX = 60;

const card = (over = {}) => ({ id: 'card-a', title: 'Phone floor: show the card name', status: 'doing', assignee: WORKER, ...over });

function snap({ agents = [], restorableAgents = [], tasks = [], sdk }) {
  return phoneSnapshot({
    token: () => 't', state: () => ({ agents, restorableAgents }), tasks: () => ({ tasks }), patchTask: () => false,
    sendToGod: () => {}, enqueue: () => false, sdk: () => sdk,
  }, 'build');
}

const working = (over = {}) => ({ id: WORKER, name: 'Bulbasaur', status: 'working', action: 'Bash: npm test', ...over });
const agentOf = (s, id) => s.agents.find((a) => a.id === id);

test('a working agent with a doing card carries that card title on its row', () => {
  const s = snap({ agents: [working()], tasks: [card()] });
  assert.deepEqual(agentOf(s, WORKER).card, { id: 'card-a', label: 'Phone floor: show the card name' });
});

test('the highest-priority doing card is the one shown', () => {
  const tasks = [
    card({ id: 'low', title: 'Low one', priority: 'low' }),
    card({ id: 'high', title: 'High one', priority: 'high' }),
  ];
  const s = snap({ agents: [working()], tasks });
  assert.equal(agentOf(s, WORKER).card.id, 'high');
  assert.equal(agentOf(s, WORKER).card.label, 'High one');
});

test('a title longer than the label limit shows the card nickname instead', () => {
  const longTitle = 'Phone floor: make the agent row show the card name for a long title';
  const s = snap({ agents: [working()], tasks: [card({ title: longTitle })] });
  const label = agentOf(s, WORKER).card.label;
  assert.equal(label, cardNickname({ title: longTitle }));
  assert.notEqual(label, 'card-a');
  assert.ok(label.length <= MAX_NICKNAME_CHARS, `nickname ${label} fits the nickname limit`);
});

test('a long title with its own nickname shows that nickname', () => {
  const longTitle = 'x'.repeat(LABEL_MAX + 1);
  const s = snap({ agents: [working()], tasks: [card({ title: longTitle, nickname: 'Short handle' })] });
  assert.equal(agentOf(s, WORKER).card.label, 'Short handle');
});

test('a title exactly at the label limit is shown as it is', () => {
  const title = 'y'.repeat(LABEL_MAX);
  const s = snap({ agents: [working()], tasks: [card({ title })] });
  assert.equal(agentOf(s, WORKER).card.label, title);
});

test('a working agent whose started card is still todo shows that card, as on the desktop', () => {
  const s = snap({ agents: [working()], tasks: [card({ status: 'todo' })] });
  assert.deepEqual(agentOf(s, WORKER).card, { id: 'card-a', label: 'Phone floor: show the card name' });
});

test('a working agent with a todo and a doing card shows the doing card', () => {
  const tasks = [
    card({ id: 'todo-card', title: 'Todo one', status: 'todo', priority: 'high' }),
    card({ id: 'doing-card', title: 'Doing one', status: 'doing', priority: 'low' }),
  ];
  const s = snap({ agents: [working()], tasks });
  assert.deepEqual(agentOf(s, WORKER).card, { id: 'doing-card', label: 'Doing one' });
});

test('an idle agent does not show its todo card on the row', () => {
  const s = snap({ agents: [working({ status: 'idle' })], tasks: [card({ status: 'todo' })] });
  assert.equal(agentOf(s, WORKER).card, undefined);
});

test('another agent\'s doing card is not shown on this row', () => {
  const s = snap({ agents: [working()], tasks: [card({ assignee: 'someone-else' })] });
  assert.equal(agentOf(s, WORKER).card, undefined);
});

test('a headless (SDK) worker with only a todo card shows that todo card while its wake runs', () => {
  const sdk = { enrolled: [SDK_WORKER], wakes: { [SDK_WORKER]: { running: true, lastStreamAt: NOW, queuedMessageIds: [], stalled: false, wake: 'todo', cardId: 'card-t', turns: 1, current: { label: 'Read: a.ts', at: NOW } } } };
  const s = snap({
    restorableAgents: [{ id: SDK_WORKER, name: 'Squirtle', character: 'squirtle', recentAssistantText: 'hi' }],
    tasks: [card({ id: 'card-t', title: 'SDK todo', status: 'todo', assignee: SDK_WORKER })],
    sdk,
  });
  assert.equal(agentOf(s, SDK_WORKER).headless, true);
  assert.deepEqual(agentOf(s, SDK_WORKER).card, { id: 'card-t', label: 'SDK todo' });
});

test('a headless (SDK) worker row names its doing card too', () => {
  const sdk = { enrolled: [SDK_WORKER], wakes: { [SDK_WORKER]: { running: true, lastStreamAt: NOW, queuedMessageIds: [], stalled: false, wake: 'doing', cardId: 'card-s', turns: 2, current: { label: 'Read: a.ts', at: NOW } } } };
  const s = snap({
    restorableAgents: [{ id: SDK_WORKER, name: 'Squirtle', character: 'squirtle', recentAssistantText: 'hi' }],
    tasks: [card({ id: 'card-s', title: 'SDK card', assignee: SDK_WORKER })],
    sdk,
  });
  assert.equal(agentOf(s, SDK_WORKER).headless, true);
  assert.deepEqual(agentOf(s, SDK_WORKER).card, { id: 'card-s', label: 'SDK card' });
});
