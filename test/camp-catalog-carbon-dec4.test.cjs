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

test('Carbon models are retired from the list; Orchestrator Carbon stays', () => {
  assert.equal(label(catalog, 'gemini-pro-orchestrator'), 'Orchestrator (Carbon)');
  for (const id of ['Gemini 4 Carbon (High)', 'Gemini 4 Carbon (Medium)', 'Gemini 4 Carbon (Low)']) {
    assert.ok(!ids(catalog).includes(id), id);
  }
});

test('Orchestrator Argon is retired to Orchestrator Neon, and so is the g1-pro id', () => {
  assert.ok(!ids(catalog).includes('gemini-pro-orchestrator-argon'));
  assert.ok(!ids(catalog).includes('gemini-pro-orchestrator-g1-pro'));
  assert.ok(isRetiredModel('antigravity', 'gemini-pro-orchestrator-g1-pro'));
  assert.ok(isRetiredModel('antigravity', 'gemini-pro-orchestrator-argon'));
  assert.equal(migrateModel('antigravity', 'gemini-pro-orchestrator-g1-pro'), 'gemini-pro-orchestrator-neon');
  assert.equal(resolveNamedModel('antigravity', 'gemini-pro-orchestrator-g1-pro').model, 'gemini-pro-orchestrator-neon');
  assert.equal(migrateModel('antigravity', 'gemini-pro-orchestrator-argon'), 'gemini-pro-orchestrator-neon');
  assert.ok(isCatalogModel('antigravity', 'gemini-pro-orchestrator-neon'));
});

test('the orchestrators stay; direct Argon and Flash entries are retired (card 2255)', () => {
  for (const id of ['gemini-pro-orchestrator-neon', 'gemini-pro-orchestrator']) assert.ok(ids(catalog).includes(id), id);
  for (const id of ['Gemini 4 Argon (High)', 'Gemini 4 Argon (Medium)', 'Gemini 4 Argon (Low)',
    'Gemini 3.8 Flash (High)', 'Gemini 3.8 Flash (Medium)', 'Gemini 3.8 Flash (Low)'])
    assert.ok(!ids(catalog).includes(id), id);
});

test('the Helium models are listed as unverified, with a speciality saying so', () => {
  for (const [id, text] of [['gemini-helium-low', 'Low'], ['gemini-helium-medium', 'Med'], ['gemini-helium-high', 'High'], ['gemini-helium-xhigh', 'xHigh']]) {
    assert.equal(label(catalog, id), `Gemini Helium · ${text}`, id);
  }
  assert.match(catalog.speciality['gemini-helium'].strengths, /no in-house findings yet/);
});

test('no retired-map target is itself a retired ID', () => {
  for (const [provider, map] of Object.entries(catalog.retired)) {
    for (const [from, to] of Object.entries(map)) {
      assert.ok(!isRetiredModel(provider, to), `${provider} ${from} -> ${to} is retired`);
    }
  }
});
