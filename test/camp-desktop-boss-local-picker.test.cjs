'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');

test('desktop no longer registers a local model picker or health polling path', () => {
  const main = readFileSync(resolve(__dirname, '../src/main/index.ts'), 'utf8');
  const panel = readFileSync(resolve(__dirname, '../src/renderer/src/components/CommandCenterPanel.tsx'), 'utf8');
  assert.doesNotMatch(main, /engine:bossLocalModelChoice|notifyLocalHealthChanged|probeLocalEngine/);
  assert.doesNotMatch(panel, /bossLocalModelChoice|localHealthChanged/);
});
