'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');

const { VALID_PROJECTS, getCampMcpTools } = loadTs('src/main/campTools.ts');
const { getProposeMcpTools } = loadTs('src/main/cardProposals.ts');

const NAME = 'ChillSeekersDemake';

const projectEnum = (tools, tool) => tools.find((t) => t.name === tool).inputSchema.properties.project.enum;

function hiveWith(projects) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'csd-hive-'));
  if (projects) fs.writeFileSync(path.join(root, 'projects.json'), JSON.stringify(projects));
  return root;
}

test('the bundled project list names ChillSeekersDemake apart from ChillSeekers', () => {
  assert.ok(VALID_PROJECTS.includes(NAME));
  assert.ok(VALID_PROJECTS.includes('ChillSeekers'));
});

test('without a projects.json, propose_card and create_card offer ChillSeekersDemake', () => {
  const root = hiveWith(null);
  assert.ok(projectEnum(getProposeMcpTools(root), 'propose_card').includes(NAME));
  assert.ok(projectEnum(getCampMcpTools(root), 'create_card').includes(NAME));
});

test('with a projects.json entry, propose_card and create_card offer ChillSeekersDemake', () => {
  const root = hiveWith([
    { name: 'ChillSeekers', repo: '/tmp/cs' },
    { name: NAME, repo: '/tmp/csd', base: 'main' }
  ]);
  assert.ok(projectEnum(getProposeMcpTools(root), 'propose_card').includes(NAME));
  assert.ok(projectEnum(getCampMcpTools(root), 'create_card').includes(NAME));
});

test('a projects.json without the entry hides it (so the registry entry is required)', () => {
  const root = hiveWith([{ name: 'ChillSeekers', repo: '/tmp/cs' }]);
  assert.ok(!projectEnum(getProposeMcpTools(root), 'propose_card').includes(NAME));
});
