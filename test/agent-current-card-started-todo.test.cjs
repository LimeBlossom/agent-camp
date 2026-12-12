'use strict';

/**
 * snip-20261201-015018: Charmander was spawned on camp-spawn-dirty-worktree-park the second it
 * was created (born todo) and never patched it to doing, so the panel header and the strip tag,
 * which only looked at doing cards, showed nothing while it worked. The card the harness started
 * a working agent on (its first open card, same order as the start message) is its current card.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const { currentCard, cardTagsFor } = loadTs('src/shared/agentCurrentCard.ts');

const CHAR = 'charmander-mv1d931e';
const snipLedger = () => [
  { id: 'older-done', title: 'Older', status: 'done', assignee: CHAR },
  { id: 'camp-spawn-dirty-worktree-park', title: 'Camp: a worker\'s leftover uncommitted files must not block its next card forever', status: 'todo', assignee: CHAR, priority: 'high', createdAt: '2026-12-01T01:48:15.378Z' },
  { id: 'camp-api-key-isolation', title: 'Camp: scope API keys', status: 'doing', assignee: 'bulbasaur-muek49ok' }
];

test('a working agent spawned on a todo card has that card as its current card', () => {
  const c = currentCard(snipLedger(), CHAR, { working: true });
  assert.ok(c, 'the header must show a card');
  assert.equal(c.id, 'camp-spawn-dirty-worktree-park');
  assert.equal(c.more, 0);
});

test('an idle agent with only todo cards has no current card', () => {
  assert.equal(currentCard(snipLedger(), CHAR, { working: false }), null);
  assert.equal(currentCard(snipLedger(), CHAR), null);
});

test('a doing card still wins over a todo card', () => {
  const tasks = [
    { id: 'td', title: 'Todo', status: 'todo', assignee: 'a', priority: 'high' },
    { id: 'dg', title: 'Doing', status: 'doing', assignee: 'a', priority: 'low' }
  ];
  assert.equal(currentCard(tasks, 'a', { working: true }).id, 'dg');
});

test('the todo pick follows the harness start order: dependency-held and blocked cards are skipped', () => {
  const tasks = [
    { id: 'dep', title: 'Dep', status: 'todo', assignee: 'x' },
    { id: 'held', title: 'Held', status: 'todo', assignee: 'a', priority: 'high', dependsOn: ['dep'] },
    { id: 'blk', title: 'Blocked', status: 'blocked', assignee: 'a', priority: 'high' },
    { id: 'low', title: 'Low', status: 'todo', assignee: 'a', priority: 'low' },
    { id: 'old', title: 'Old', status: 'todo', assignee: 'a', createdAt: '2026-11-01T00:00:00Z' },
    { id: 'new', title: 'New', status: 'todo', assignee: 'a', createdAt: '2026-12-01T00:00:00Z' }
  ];
  assert.equal(currentCard(tasks, 'a', { working: true }).id, 'old');
});

test('the strip tag covers the started todo card of a working agent, and only while it works', () => {
  const agents = [
    { id: CHAR, status: 'working' },
    { id: 'bulbasaur-muek49ok', status: 'working' },
    { id: 'quaxly', status: 'idle' }
  ];
  const ledger = [...snipLedger(), { id: 'q1', title: 'Quaxly todo', status: 'todo', assignee: 'quaxly' }];
  const tags = cardTagsFor(ledger, agents);
  assert.deepEqual(tags[CHAR].ids, ['camp-spawn-dirty-worktree-park']);
  assert.ok(tags[CHAR].name, 'the tile names the card');
  assert.deepEqual(tags['bulbasaur-muek49ok'].ids, ['camp-api-key-isolation']);
  assert.equal(tags.quaxly, undefined, 'an idle agent with only todo cards gets no tag');
});

const ts = require('typescript');

function loadUseAgentCard(tasks, sessionCards) {
  const out = ts.transpileModule(read('src/renderer/src/components/AgentCardLink.tsx'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React, esModuleInterop: true }
  }).outputText;
  let latest = null;
  const cleanups = [];
  const ReactStub = {
    useState: (init) => [init, (v) => { latest = v; }],
    useEffect: (fn) => { const c = fn(); if (typeof c === 'function') cleanups.push(c); }
  };
  const prevWindow = globalThis.window;
  globalThis.window = { cth: { hiveTasks: async () => ({ tasks }), hiveSessionCards: async () => sessionCards } };
  const mod = { exports: {} };
  const req = (name) => {
    if (name === 'react') return ReactStub;
    if (name.endsWith('agentCurrentCard')) return loadTs('src/shared/agentCurrentCard.ts');
    return {};
  };
  new Function('React', 'module', 'exports', 'require', out)(ReactStub, mod, mod.exports, req);
  return {
    useAgentCard: mod.exports.useAgentCard,
    readCard: () => latest,
    cleanup: () => { for (const c of cleanups) c(); globalThis.window = prevWindow; }
  };
}

test('the strip and the panel header both feed the agent\'s working state into the shared pick', async (t) => {
  const strip = read('src/renderer/src/components/AgentStrip.tsx');
  assert.match(strip, /cardTagsFor\(/, 'strip builds its tags from the shared pick');
  assert.ok(!/status === 'doing'/.test(strip), 'no second doing-only filter in the strip');
  const panel = read('src/renderer/src/components/AgentDetailPanel.tsx');
  assert.match(panel, /useAgentCard\(agent\.id,\s*isWorking\(agent\.status\)\)/);

  const tasks = [
    { id: 'doing-1', title: 'Doing', status: 'doing', assignee: CHAR, priority: 'high' },
    { id: 'mailed-2', title: 'Mailed', status: 'todo', assignee: CHAR, priority: 'normal' }
  ];
  const h1 = loadUseAgentCard(tasks, { [CHAR]: 'mailed-2' });
  t.after(h1.cleanup);
  h1.useAgentCard(CHAR, true);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(h1.readCard()?.id, 'mailed-2', 'working header link prefers the session card');

  const h2 = loadUseAgentCard(tasks, { [CHAR]: 'mailed-2' });
  t.after(h2.cleanup);
  h2.useAgentCard(CHAR, false);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(h2.readCard()?.id, 'mailed-2', 'an idle live session keeps its session card (card 2279)');

  const h3 = loadUseAgentCard(tasks, {});
  t.after(h3.cleanup);
  h3.useAgentCard(CHAR, false);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(h3.readCard()?.id, 'doing-1', 'with no live session the header falls back to the first session card');
});
