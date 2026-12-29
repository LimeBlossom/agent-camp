'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'md-art-provider-'));
const electron = require.resolve('electron');
require.cache[electron] = { id: electron, filename: electron, loaded: true, exports: { app: { getPath: () => userData } } };

const { readConfig, writeConfig } = loadTs('src/main/config.ts');

test.after(() => fs.rmSync(userData, { recursive: true, force: true }));

test('art is pinned to codex by default, and null lifts the pin', () => {
  assert.equal(readConfig().artProvider, 'codex');
  writeConfig({ artProvider: null });
  assert.equal(readConfig().artProvider, null);
});

test('agy is kept to image-making by default, and null lifts it', () => {
  assert.deepEqual(readConfig().imageOnlyProviders, ['antigravity']);
  writeConfig({ imageOnlyProviders: null });
  assert.equal(readConfig().imageOnlyProviders, null);
});
