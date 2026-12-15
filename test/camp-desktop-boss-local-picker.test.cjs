'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('../test-support/repo-read.cjs');
const { resolve } = require('node:path');
const { indexSource } = require('../test-support/main-source.cjs');

test('desktop no longer registers a local model picker or health polling path', () => {
  const main = indexSource();
  const panel = readFileSync(resolve(__dirname, '../src/renderer/src/components/CommandCenterPanel.tsx'), 'utf8');
  assert.doesNotMatch(main, /engine:bossLocalModelChoice|notifyLocalHealthChanged|probeLocalEngine/);
  assert.doesNotMatch(panel, /bossLocalModelChoice|localHealthChanged/);
});
