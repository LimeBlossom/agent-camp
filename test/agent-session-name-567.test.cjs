'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { withAgentSessionName } = loadTs('src/main/agentSessionName.ts');

test('a Claude agent launches with --name set to its agent name', () => {
  const args = withAgentSessionName(['--model', 'm'], { name: 'Pikachu', id: 'god' });
  assert.equal(args[args.indexOf('--name') + 1], 'Pikachu');
});

test('the agent id names the session when it has no friendly name', () => {
  const args = withAgentSessionName([], { id: 'grookey-muh33iy6' });
  assert.equal(args[args.indexOf('--name') + 1], 'grookey-muh33iy6');
});

test('an explicit --name or -n is kept', () => {
  assert.deepEqual(withAgentSessionName(['--name', 'X'], { name: 'Pikachu' }), ['--name', 'X']);
  assert.deepEqual(withAgentSessionName(['-n', 'X'], { name: 'Pikachu' }), ['-n', 'X']);
});

test('a name is reduced to one shell-safe token', () => {
  const args = withAgentSessionName([], { name: ' Mr. Mime (2) ' });
  assert.equal(args[args.indexOf('--name') + 1], 'Mr.-Mime-2');
});
