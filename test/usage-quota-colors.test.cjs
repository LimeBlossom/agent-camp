'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const React = require('react');
const ReactDOMServer = require('react-dom/server');
const ts = require('typescript');

const root = path.join(__dirname, '..');
const componentDir = path.join(root, 'src/renderer/src/components');
const tokensCss = fs.readFileSync(path.join(root, 'src/renderer/src/design/tokens.css'), 'utf8');

function loadStyle() {
  const source = fs.readFileSync(path.join(componentDir, 'usageChipStyle.ts'), 'utf8');
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, esModuleInterop: true }
  }).outputText;
  const mod = { exports: {} };
  new Function('module', 'exports', compiled)(mod, mod.exports);
  return mod.exports;
}

function renderChip(file, exportName, state) {
  const source = fs.readFileSync(path.join(componentDir, file), 'utf8');
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React, esModuleInterop: true }
  }).outputText;
  const customReact = { ...React, useState: () => [state, () => {}], useEffect: () => {} };
  const mod = { exports: {} };
  const req = (name) => name === 'react' ? customReact
    : name.includes('usageChipStyle') ? loadStyle()
      : name.includes('agyRefresh') ? { refreshInMs: () => 0 } : {};
  new Function('React', 'module', 'exports', 'require', compiled)(customReact, mod, mod.exports, req);
  return ReactDOMServer.renderToStaticMarkup(React.createElement(mod.exports[exportName]));
}

test('remaining quota colors use inclusive yellow, orange, and red thresholds', () => {
  const { usageColorForRemaining } = loadStyle();
  assert.equal(usageColorForRemaining(50), 'var(--cth-quota-yellow)');
  assert.equal(usageColorForRemaining(25), 'var(--cth-quota-orange)');
  assert.equal(usageColorForRemaining(10), 'var(--cth-quota-red)');
  assert.equal(usageColorForRemaining(51), 'var(--cth-quota-green)');
  assert.equal(usageColorForRemaining(26), 'var(--cth-quota-yellow)');
  assert.equal(usageColorForRemaining(11), 'var(--cth-quota-orange)');
});

function cssColor(block, token) {
  const match = block.match(new RegExp(`${token}:\\s*(#[0-9A-Fa-f]{6})`));
  assert.ok(match, `missing ${token}`);
  return match[1];
}

function luminance(hex) {
  const channels = hex.slice(1).match(/../g).map((part) => parseInt(part, 16) / 255)
    .map((value) => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
  return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
}

function contrastRatio(foreground, background) {
  const a = luminance(foreground);
  const b = luminance(background);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

test('quota text tokens meet 4.5:1 contrast on the chip surface in both themes', () => {
  const lightRoot = tokensCss.match(/:root\s*\{([\s\S]*?)\n\}/)?.[1];
  const darkRoot = tokensCss.match(/:root\[data-cth-theme='dark'\]\s*\{([\s\S]*?)\n\}/)?.[1];
  assert.ok(lightRoot && darkRoot, 'light and dark token blocks must exist');
  for (const [theme, block] of [['light', lightRoot], ['dark', darkRoot]]) {
    const surface = cssColor(block, '--cth-paper-100');
    for (const color of ['green', 'yellow', 'orange', 'red']) {
      const foreground = cssColor(block, `--cth-quota-${color}`);
      assert.ok(contrastRatio(foreground, surface) >= 4.5,
        `${theme} ${color}: ${foreground} on ${surface} must meet 4.5:1`);
    }
  }
});

function assertSegmentColor(html, label, percent, color) {
  assert.ok(html.includes(`<span style="color:${color}">${label} ${percent}%</span>`), `${label} ${percent}% should use ${color}`);
}

test('each Claude quota window gets its own color', () => {
  const html = renderChip('ClaudeLimitsChip.tsx', 'ClaudeLimitsChip', {
    fiveHour: { percent: 90 }, sevenDay: { percent: 49 }, updatedAt: Date.now()
  });
  assertSegmentColor(html, '5h', 90, 'var(--cth-quota-red)');
  assertSegmentColor(html, 'wk', 49, 'var(--cth-quota-green)');
});

test('each Codex quota window gets its own color', () => {
  const html = renderChip('CodexLimitsChip.tsx', 'CodexLimitsChip', {
    fiveHour: { percent: 90 }, weekly: { percent: 49 }, updatedAt: Date.now()
  });
  assertSegmentColor(html, '5h', 90, 'var(--cth-quota-red)');
  assertSegmentColor(html, 'wk', 49, 'var(--cth-quota-green)');
});

test('each agy quota window gets its own color using remaining quota', () => {
  const html = renderChip('AgyQuotaChip.tsx', 'AgyQuotaChip', {
    at: Date.now(), pools: [{ name: 'Gemini', label: 'gem',
      fiveHour: { remaining: 10 }, weekly: { remaining: 90 } }]
  });
  assertSegmentColor(html, '5h', 90, 'var(--cth-quota-red)');
  assertSegmentColor(html, 'wk', 10, 'var(--cth-quota-green)');
});
