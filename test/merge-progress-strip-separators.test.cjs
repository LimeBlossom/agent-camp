'use strict';
// Renders MergeProgressStrip with a stubbed snapshot and checks the stats row the user reads.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const React = require('react');
const ReactDOMServer = require('react-dom/server');
const ts = require('typescript');

const ROOT = path.join(__dirname, '..');
const en = JSON.parse(fs.readFileSync(path.join(ROOT, 'src/renderer/src/i18n/locales/en.json'), 'utf8'));

function translate(key, opts = {}) {
  const leaf = key.split('.').reduce((o, k) => (o ? o[k] : undefined), en);
  const raw = typeof leaf === 'string' ? leaf
    : en.kanban[key.split('.')[1] + (opts.count === 1 ? '_one' : '_other')];
  return String(raw).replace(/{{(\w+)}}/g, (_, k) => String(opts[k]));
}

function render(lane) {
  const src = fs.readFileSync(path.join(ROOT, 'src/renderer/src/components/MergeProgressStrip.tsx'), 'utf8');
  const out = ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React, target: ts.ScriptTarget.ES2020 } }).outputText;
  const fakeReact = { ...React, useState: () => [{ lanes: [lane] }, () => {}], useEffect: () => {} };
  const mod = { exports: {} };
  const req = (id) => (id === 'react' ? fakeReact : id === 'react-i18next' ? { useTranslation: () => ({ t: translate }) } : {});
  new Function('React', 'module', 'exports', 'require', out)(fakeReact, mod, mod.exports, req);
  return ReactDOMServer.renderToStaticMarkup(React.createElement(mod.exports.MergeProgressStrip));
}

const lane = { lane: 'gt', running: true, cards: 16, elapsedMin: 12, expectedMin: 3, run: 2, runsMax: 3, runElapsedMin: 9, fraction: 1, overrun: true, queue: [] };

function statParts(html) {
  const row = html.match(/<div style="display:flex;flex-wrap:wrap;column-gap:4px[^"]*">(.*?)<\/div>/);
  assert.ok(row, 'stats row (wrapping flex, column-gap) must render');
  return [...row[1].matchAll(/<span style="([^"]*)">([^<]*)<\/span>/g)].map((m) => ({ style: m[1], text: m[2] }));
}

test('merge strip stats are one non-breaking part each, dot trailing the previous part', () => {
  const parts = statParts(render(lane));
  assert.deepEqual(parts.map((p) => p.text), ['16 cards ·', 'run 2 of up to 3 ·', '9 of ~3 min ·', '12 min in all']);
  for (const p of parts) assert.match(p.style, /white-space:nowrap/);
  for (const p of parts) assert.ok(!p.text.startsWith('·'), 'a wrapped line must never start with a dot');
});

test('idle lane with no run shows a single part and no dot', () => {
  const parts = statParts(render({ ...lane, running: false, cards: 0, run: null, runsMax: null, runElapsedMin: null, overrun: false }));
  assert.deepEqual(parts.map((p) => p.text), ['idle']);
});
