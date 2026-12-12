'use strict';

/** Dec 4 catalog update: Carbon models and the canonical Orchestrator Argon id. Inventory:
 *  agents/quaxly-mulcpt5f/research/camp-ops-weekly-engine-ledger-20261204.md (recorded `agy models`). */

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');
const catalog = require('../src/shared/modelCatalog.json');
const published = require('../docs/model-catalog.json');
const { migrateModel, isCatalogModel, isRetiredModel, resolveNamedModel } = loadTs('src/shared/modelCatalogCheck.ts');

const ids = (c) => c.providers.antigravity.map((m) => m.id);
const label = (c, id) => c.providers.antigravity.find((m) => m.id === id)?.label;

test('Carbon variants and Orchestrator Carbon carry the CLI ids and labels', () => {
  assert.equal(label(catalog, 'gemini-pro-orchestrator'), 'Orchestrator (Carbon)');
  assert.equal(label(catalog, 'Gemini 4 Carbon (High)'), 'Gemini 4 Carbon · High');
  assert.equal(label(catalog, 'Gemini 4 Carbon (Medium)'), 'Gemini 4 Carbon · Med');
  assert.equal(label(catalog, 'Gemini 4 Carbon (Low)'), 'Gemini 4 Carbon · Low');
});

test('Orchestrator Argon uses the live CLI id, and the old id is retired to it', () => {
  assert.equal(label(catalog, 'gemini-pro-orchestrator-argon'), 'Orchestrator (Argon)');
  assert.ok(!ids(catalog).includes('gemini-pro-orchestrator-g1-pro'));
  assert.ok(isRetiredModel('antigravity', 'gemini-pro-orchestrator-g1-pro'));
  assert.equal(migrateModel('antigravity', 'gemini-pro-orchestrator-g1-pro'), 'gemini-pro-orchestrator-argon');
  assert.equal(resolveNamedModel('antigravity', 'gemini-pro-orchestrator-g1-pro').model, 'gemini-pro-orchestrator-argon');
  assert.ok(isCatalogModel('antigravity', 'gemini-pro-orchestrator-argon'));
});

test('the orchestrators stay; direct Argon and Flash entries are retired (card 2255)', () => {
  for (const id of ['gemini-pro-orchestrator-neon', 'gemini-pro-orchestrator-argon']) assert.ok(ids(catalog).includes(id), id);
  for (const id of ['Gemini 4 Argon (High)', 'Gemini 4 Argon (Medium)', 'Gemini 4 Argon (Low)',
    'Gemini 3.8 Flash (High)', 'Gemini 3.8 Flash (Medium)', 'Gemini 3.8 Flash (Low)'])
    assert.ok(!ids(catalog).includes(id), id);
});

test('the published catalog carries the same Antigravity list', () => {
  assert.deepEqual(published.providers.antigravity, catalog.providers.antigravity);
});
