'use strict';

// Card 1915: a fresh start on a picked model must run that model. The config's default command can already
// carry a --model flag (the Boss's saved default); appending the pick left two flags, and the first one won.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { buildSpawnCommand } = loadTs('src/shared/agentProvider.ts');

/** The model a spawn runs: the first --model value, as main's spawnModelArg reads it. */
const modelOf = (command) => {
  const args = command.split(/\s+/);
  const at = args.indexOf('--model');
  return at >= 0 ? args[at + 1] : undefined;
};

test('a picked model replaces a --model already in the default command', () => {
  const cmd = buildSpawnCommand({ defaultCommand: 'claude --model claude-haiku-5-5' }, 'claude-sonnet-5-5', 'claude');
  assert.equal(cmd, 'claude --model claude-sonnet-5-5');
  assert.equal(modelOf(cmd), 'claude-sonnet-5-5');
});

test('the command carries exactly one --model flag after a pick', () => {
  const cmd = buildSpawnCommand({ defaultCommand: 'claude --model claude-haiku-5-5 --verbose' }, 'claude-sonnet-5-5', 'claude');
  assert.equal(cmd.split('--model').length - 1, 1);
  assert.match(cmd, /--verbose/, 'other flags are kept');
});

test('with no pick, the default command keeps its own model', () => {
  assert.equal(buildSpawnCommand({ defaultCommand: 'claude --model claude-haiku-5-5' }, undefined, 'claude'), 'claude --model claude-haiku-5-5');
});

test('a quoted model name replaces the default model too', () => {
  const cmd = buildSpawnCommand({ defaultCommand: 'claude --model "old model"' }, 'new-model', 'claude');
  assert.equal(modelOf(cmd), 'new-model');
  assert.equal(cmd.split('--model').length - 1, 1);
});
