'use strict';

/**
 * camp-agent-pane-card-link: the agent detail pane header links to the card the agent is on.
 *
 * Contract (implementer builds src/renderer/src/components/AgentCardLink.tsx):
 *  - export function AgentCardLink({ card, onOpen }): null when card is null/undefined, else ONE <button>
 *    whose onClick calls onOpen(card.id), whose text carries the card id and title, and whose
 *    title attribute is the full `${id}: ${title}` (hover text when the visible text is cut).
 *  - export function useAgentCard(agentId): polls hiveTasks and returns currentCard(tasks, agentId)
 *    (same pick as the floor/roster tiles: agentCurrentCard.currentCard, no second definition).
 *  - AgentDetailPanel renders <AgentCardLink> in the header row (the block that holds the name,
 *    status chip, model and project), before the edit button, and the old CurrentCardStrip
 *    below the control row is gone (one link, not two).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('../test-support/repo-read.cjs');
const path = require('node:path');
const ts = require('typescript');
const React = require('react');
const loadTs = require('../test-support/load-ts.cjs');

const ROOT = path.join(__dirname, '..');
const COMP = 'src/renderer/src/components/AgentCardLink.tsx';
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

function loadLink() {
  assert.ok(fs.existsSync(path.join(ROOT, COMP)), `${COMP} must exist`);
  const out = ts.transpileModule(read(COMP), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React, esModuleInterop: true }
  }).outputText;
  const mod = { exports: {} };
  const req = (name) => {
    if (name === 'react') return React;
    if (name.endsWith('agentCurrentCard')) return loadTs('src/shared/agentCurrentCard.ts');
    return {};
  };
  new Function('React', 'module', 'exports', 'require', out)(React, mod, mod.exports, req);
  return mod.exports;
}

const card = { id: 'camp-x-1', title: 'Fix the thing', nickname: 'Fix', more: 0 };

function flatText(node) {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(flatText).join('');
  return flatText(node.props && node.props.children);
}

test('an agent with a card gets one button naming its id and title', () => {
  const { AgentCardLink } = loadLink();
  const el = AgentCardLink({ card, onOpen: () => {} });
  assert.equal(el.type, 'button');
  const text = flatText(el);
  assert.ok(text.includes('camp-x-1'), `button text has the card id: ${text}`);
  assert.ok(/Fix the thing|Fix/.test(text), `button text has the title or nickname: ${text}`);
});

test('clicking the link opens that card', () => {
  const { AgentCardLink } = loadLink();
  const opened = [];
  const el = AgentCardLink({ card, onOpen: (id) => opened.push(id) });
  el.props.onClick();
  assert.deepEqual(opened, ['camp-x-1']);
});

test('the link follows the card: a different card opens a different id', () => {
  const { AgentCardLink } = loadLink();
  const { currentCard } = loadTs('src/shared/agentCurrentCard.ts');
  const opened = [];
  const tasks1 = [{ id: 'a1', title: 'First', status: 'doing', assignee: 'ag' }];
  const tasks2 = [{ id: 'a1', title: 'First', status: 'done', assignee: 'ag' }, { id: 'b2', title: 'Second', status: 'doing', assignee: 'ag' }];
  AgentCardLink({ card: currentCard(tasks1, 'ag'), onOpen: (id) => opened.push(id) }).props.onClick();
  const el2 = AgentCardLink({ card: currentCard(tasks2, 'ag'), onOpen: (id) => opened.push(id) });
  assert.ok(flatText(el2).includes('b2'));
  el2.props.onClick();
  assert.deepEqual(opened, ['a1', 'b2']);
});

test('no card renders nothing, not an empty chip', () => {
  const { AgentCardLink } = loadLink();
  assert.equal(AgentCardLink({ card: null, onOpen: () => {} }), null);
  assert.equal(AgentCardLink({ card: undefined, onOpen: () => {} }), null);
});

test('a long title is cut with an ellipsis on one line and the full text is the hover title', () => {
  const { AgentCardLink } = loadLink();
  const long = 'A very long card title that will not fit in a narrow pane header '.repeat(4).trim();
  const el = AgentCardLink({ card: { id: 'camp-long', title: long, nickname: '', more: 0 }, onOpen: () => {} });
  assert.equal(el.props.title, `camp-long: ${long}`);
  const styles = [];
  (function walk(n) {
    if (!n || typeof n !== 'object') return;
    if (Array.isArray(n)) return n.forEach(walk);
    if (n.props) { if (n.props.style) styles.push(n.props.style); walk(n.props.children); }
  })(el);
  assert.ok(styles.some((s) => s.textOverflow === 'ellipsis' && s.whiteSpace === 'nowrap' && s.overflow === 'hidden'), 'some element truncates with ellipsis');
  assert.ok(styles.some((s) => s.minWidth === 0), 'truncating element has minWidth 0 so it can shrink in a flex row');
});

test('the hook reuses currentCard and refreshes per agent', () => {
  const src = read(COMP);
  assert.match(src, /export function useAgentCard/);
  assert.match(src, /currentCard\(/, 'same pick as the roster tiles');
  assert.match(src, /hiveTasks\(\)/);
  assert.match(src, /setInterval/, 'refreshes while the pane stays open');
  assert.match(src, /\[agentId\]/, 'a different agent restarts the poll');
});

test('the pane header holds the link, once, and the old strip is gone', () => {
  const src = read('src/renderer/src/components/AgentDetailPanel.tsx');
  assert.ok(!/function CurrentCardStrip/.test(src), 'old CurrentCardStrip removed');
  assert.ok(!/<CurrentCardStrip/.test(src));
  const uses = src.match(/<AgentCardLink/g) || [];
  assert.equal(uses.length, 2, 'once in the live panel header and once in the dormant/SDK panel header');
  assert.match(src, /openTaskDetail/, 'opens through the board\'s existing store path');
  const at = src.indexOf('<AgentCardLink');
  const projectAt = src.indexOf('{agent.project}</span>');
  const editAt = src.indexOf('setEditOpen(true)');
  assert.ok(projectAt > 0 && editAt > projectAt, 'anchors found');
  assert.ok(at > src.indexOf('<PixelBadge') && at < editAt, 'link sits in the header, before the edit button');
});
