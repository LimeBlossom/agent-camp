'use strict';

/** The hires site's model suggestions list exactly the catalog's current models. */

const test = require('node:test');
const assert = require('node:assert/strict');
const site = require('../docs/hires/models.json');
const catalog = require('../src/shared/modelCatalog.json');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const built = {};
vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../docs/hires/models.js'), 'utf8'), { window: built });
const { _comment, ...siteModels } = site;

for (const provider of ['claude', 'antigravity', 'codex']) {
  test('hires models.json ' + provider + ' matches the model catalog', () => {
    assert.deepEqual(site[provider], catalog.providers[provider].map((m) => m.id).filter(Boolean));
  });
}

test('generated models.js equals models.json with no null entries', () => {
  assert.deepEqual(JSON.parse(JSON.stringify(built.HIRE_MODELS)), siteModels);
});
