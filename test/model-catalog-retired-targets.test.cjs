'use strict';

// Generic guard: no retired alias may point at another retired ID.
// Catches a retirement that chains an alias onto a model that is itself retired.

const test = require('node:test');
const assert = require('node:assert/strict');
const catalog = require('../src/shared/modelCatalog.json');

test('no retired alias targets a retired ID', () => {
  const offenders = [];
  for (const [provider, aliases] of Object.entries(catalog.retired || {})) {
    for (const [oldId, target] of Object.entries(aliases)) {
      if (catalog.retired[provider][target] !== undefined) {
        offenders.push(provider + ': ' + oldId + ' -> ' + target + ' (retired)');
      }
    }
  }
  assert.deepEqual(offenders, []);
});

// No source file outside the catalog may quote a retired ID: a literal in code would
// route work to a model the catalog has already retired.
test('no source file outside the catalog quotes a retired ID', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const SRC = path.join(__dirname, '..', 'src');
  const CATALOG = path.join(SRC, 'shared', 'modelCatalog.json');
  const CODE = /\.(ts|tsx|js|cjs|mjs|json)$/;
  const retiredIds = Object.values(catalog.retired).flatMap((aliases) => Object.keys(aliases));
  const offenders = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (CODE.test(entry.name) && full !== CATALOG) {
        const text = fs.readFileSync(full, 'utf8');
        for (const id of retiredIds) {
          if (text.includes('"' + id + '"') || text.includes("'" + id + "'")) offenders.push(path.relative(SRC, full) + ': ' + id);
        }
      }
    }
  };
  walk(SRC);
  assert.deepEqual(offenders, []);
});
