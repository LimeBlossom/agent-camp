'use strict';
// Card 651: an agy worker's session must get the worker card tools, and a spawn without them fails loudly.
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');
const { campRoleFor, agyConfigHasCamp } = loadTs('src/main/campRole.ts');

test('the shared agy camp entry serves the worker tools to a non-Boss session and Boss tools to the Boss', () => {
  const shared = { CAMP_BOSS_ID: 'god' };
  assert.equal(campRoleFor({ ...shared, AGENT_ID: 'bulbasaur-1' }), 'worker');
  assert.equal(campRoleFor({ ...shared, AGENT_ID: 'god' }), 'owner');
  assert.equal(campRoleFor({ ...shared }), 'none');
  assert.equal(campRoleFor({ CAMP_ROLE: 'worker', AGENT_ID: 'x' }), 'worker');
  assert.equal(campRoleFor({ CAMP_ROLE: 'dispatcher', ...shared, AGENT_ID: 'p' }), 'dispatcher');
  assert.equal(campRoleFor({ AGENT_ID: 'x' }), 'owner');
});

test('the spawn check catches a config without the camp server', () => {
  assert.equal(agyConfigHasCamp(null), false);
  assert.equal(agyConfigHasCamp('{oops'), false);
  assert.equal(agyConfigHasCamp(JSON.stringify({ mcpServers: { blender: { command: 'uvx', args: ['b'] } } })), false);
  assert.equal(agyConfigHasCamp(JSON.stringify({ mcpServers: { camp: { command: 'node', args: ['s.js'] } } })), true);
});

