'use strict';
// Card 651: an agy worker's session must get the worker card tools, and a spawn without them fails loudly.
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');
const { campRoleFor, agyCampProblem } = loadTs('src/main/campRole.ts');

test('the shared agy camp entry serves the worker tools to a non-Boss session and Boss tools to the Boss', () => {
  const shared = { CAMP_BOSS_ID: 'god' };
  assert.equal(campRoleFor({ ...shared, AGENT_ID: 'bulbasaur-1' }), 'worker');
  assert.equal(campRoleFor({ ...shared, AGENT_ID: 'god' }), 'owner');
  assert.equal(campRoleFor({ ...shared }), 'none');
  assert.equal(campRoleFor({ CAMP_ROLE: 'worker', AGENT_ID: 'x' }), 'worker');
  assert.equal(campRoleFor({ CAMP_ROLE: 'dispatcher', ...shared, AGENT_ID: 'p' }), 'dispatcher');
  assert.equal(campRoleFor({ AGENT_ID: 'x' }), 'owner');
});

const RUNNING = { command: '/tmp/.mount_new/camp', args: ['/tmp/.mount_new/campMcpServer.js'] };
const OLD = { command: '/tmp/.mount_old/camp', args: ['/tmp/.mount_old/campMcpServer.js'] };
const config = (camp) => JSON.stringify({ mcpServers: { blender: { command: 'uvx', args: ['b'] }, ...(camp ? { camp } : {}) } });
const all = () => true;

test('the spawn check catches a config without the camp server', () => {
  assert.match(agyCampProblem(null, RUNNING, all), /missing or empty/);
  assert.match(agyCampProblem('{oops', RUNNING, all), /not valid JSON/);
  assert.match(agyCampProblem('null', RUNNING, all), /not registered/);
  assert.match(agyCampProblem(config(), RUNNING, all), /not registered/);
  assert.match(agyCampProblem(config({ args: RUNNING.args }), RUNNING, all), /no command/);
  assert.match(agyCampProblem(config({ command: RUNNING.command, args: [] }), RUNNING, all), /no script/);
  assert.equal(agyCampProblem(config(RUNNING), RUNNING, all), null);
});

test('the spawn check catches a command or script that is gone', () => {
  const only = (kept) => (p) => p === kept;
  assert.match(agyCampProblem(config(RUNNING), RUNNING, only(RUNNING.args[0])), /command \/tmp\/\.mount_new\/camp does not exist/);
  assert.match(agyCampProblem(config(RUNNING), RUNNING, only(RUNNING.command)), /script \/tmp\/\.mount_new\/campMcpServer\.js does not exist/);
});

test('the spawn check catches another build\'s command or script, even while it still exists', () => {
  assert.match(agyCampProblem(config(OLD), RUNNING, all), /command is \/tmp\/\.mount_old\/camp, not the running Camp's/);
  assert.match(agyCampProblem(config({ ...RUNNING, args: OLD.args }), RUNNING, all), /script is \/tmp\/\.mount_old\/campMcpServer\.js, not the running Camp's/);
});

