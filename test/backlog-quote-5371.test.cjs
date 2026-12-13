'use strict';

/** Card 5371: the Boss shelves a card only on Lime's recorded word (backlogQuote in the card's humanQA). */

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { planTaskMessage } = loadTs('src/main/taskPatch.ts');
const { CAMP_MCP_TOOLS } = loadTs('src/main/campTools.ts');

const NOW_ISO = '2026-12-12T07:00:00Z';
const card = (extra = {}) => ({
  id: 'c1', title: 'A card', status: 'todo', assignee: 'w1', dependsOn: [], difficulty: 'normal',
  humanQA: [{ q: 'Now or later?', a: 'Put it in the backlog, not now.', answers: 'yes_no', answeredAt: NOW_ISO }],
  ...extra
});
const plan = (sender, body, c = card(), act = 'task-patch') => planTaskMessage({
  act, sender, isBoss: sender === 'boss', tasks: act === 'task-create' ? [] : [c], now: NOW_ISO, body
});

test('Boss shelve with no quote is refused', () => {
  const p = plan('boss', { id: 'c1', backloggedAt: NOW_ISO });
  assert.equal(p.ok, false);
  assert.match(p.reason, /backlogQuote/);
});

test('Boss shelve with a quote not in humanQA is refused', () => {
  const p = plan('boss', { id: 'c1', backloggedAt: NOW_ISO, backlogQuote: 'Lime said shelve it' });
  assert.equal(p.ok, false);
  assert.match(p.reason, /backlogQuote/);
});

test('Boss shelve with a dismissed answer quote is refused', () => {
  const c = card({ humanQA: [{ q: 'q', a: 'backlog it', answeredAt: NOW_ISO, dismissedAt: NOW_ISO }] });
  assert.equal(plan('boss', { id: 'c1', backloggedAt: NOW_ISO, backlogQuote: 'backlog it' }, c).ok, false);
});

test('Boss shelve with a quote matching a humanQA answer is accepted, quote not stored', () => {
  const p = plan('boss', { id: 'c1', backloggedAt: NOW_ISO, backlogQuote: 'Put it in the backlog, not now.' });
  assert.equal(p.ok, true, p.reason);
  assert.equal(p.patch.backloggedAt, NOW_ISO);
  assert.equal('backlogQuote' in p.patch, false);
});

test('Lime UI shelve (harness sender) needs no quote', () => {
  const p = planTaskMessage({ act: 'task-patch', sender: 'harness', isBoss: true, tasks: [card({ humanQA: [] })], now: NOW_ISO, body: { id: 'c1', backloggedAt: NOW_ISO } });
  assert.equal(p.ok, true, p.reason);
  assert.equal(p.patch.backloggedAt, NOW_ISO);
});

test('Boss un-backlog needs no quote', () => {
  const p = plan('boss', { id: 'c1', backloggedAt: null }, card({ backloggedAt: NOW_ISO }));
  assert.equal(p.ok, true, p.reason);
});

test('Boss create that shelves is refused (a new card has no recorded Lime answer)', () => {
  const p = plan('boss', { title: 'New', project: 'PokeCamp', backloggedAt: NOW_ISO, backlogQuote: 'backlog' }, null, 'task-create');
  assert.equal(p.ok, false);
  assert.match(p.reason, /backlog/i);
});

test('patch_card schema carries backlogQuote', () => {
  const t = CAMP_MCP_TOOLS.find((x) => x.name === 'patch_card');
  assert.ok(t.inputSchema.properties.backlogQuote);
  assert.match(t.inputSchema.properties.backloggedAt.description, /backlogQuote/);
});
