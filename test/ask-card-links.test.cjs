const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');
const { linkCardIds } = loadTs('src/renderer/src/markdown/mdLinks.ts');

test('linkCardIds links known ids, skips code, links and short ids', () => {
  const out = linkCardIds('See task-123abc and `task-123abc` and [x](./task-123abc) ab', ['task-123abc', 'ab']);
  assert.equal(out, 'See [task-123abc](card:task-123abc) and `task-123abc` and [x](./task-123abc) ab');
});

test('linkCardIds leaves ids inside backtick and tilde fences alone', () => {
  const L = '[task-123abc](card:task-123abc)';
  const fenced = ['```', 'task-123abc', '```', '~~~', 'task-123abc', '~~~'].join('\n');
  const out = linkCardIds(['a task-123abc', fenced, 'z task-123abc'].join('\n'), ['task-123abc']);
  assert.equal(out, ['a ' + L, fenced, 'z ' + L].join('\n'));
});

test('a resource path in an ask renders as a link', async () => {
  const RM = await import('react-markdown');
  const React = require('react');
  const { renderToStaticMarkup } = require('react-dom/server');
  const html = renderToStaticMarkup(React.createElement(RM.default, null, 'See [brief](/tmp/x/brief.md)'));
  assert.match(html, /<a href="\/tmp\/x\/brief\.md"/);
});

test('react-markdown keeps card: hrefs with the card urlTransform and still drops javascript:', async () => {
  const RM = await import('react-markdown');
  const React = require('react');
  const { renderToStaticMarkup } = require('react-dom/server');
  const tf = (u) => (u.startsWith('card:') ? u : RM.defaultUrlTransform(u));
  const html = renderToStaticMarkup(React.createElement(RM.default, { urlTransform: tf }, '[a](card:task-1) [b](javascript:alert(1))'));
  assert.match(html, /href="card:task-1"/);
  assert.doesNotMatch(html, /javascript:/);
});

test('MarkdownPreview wires urlTransform and AskMeTab wires the card button', () => {
  const fs = require('node:fs');
  const mp = fs.readFileSync('src/renderer/src/markdown/MarkdownPreview.tsx', 'utf8');
  assert.match(mp, /urlTransform=\{[^}]*card:/);
  const am = fs.readFileSync('src/renderer/src/components/AskMeTab.tsx', 'utf8');
  assert.match(am, /onOpenCard=\{openTaskDetail\}/);
  assert.match(am, /askMe\.openCard'/);
});
