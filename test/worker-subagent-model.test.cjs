'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');
const { buildPtyEnv } = loadTs('src/main/ptyEnv.ts');
const { buildWorkerLaunch, workerContextEnv, WORKER_SUBAGENT_MODEL } = loadTs('src/main/workerLaunch.ts');

test('a claude worker launches with its subagent model pinned', () => {
  const l = buildWorkerLaunch({ requestCommand: 'claude --model claude-opus-5-5', autoMode: false });
  assert.equal(l.env.CLAUDE_CODE_SUBAGENT_MODEL, WORKER_SUBAGENT_MODEL);
  assert.equal(WORKER_SUBAGENT_MODEL, 'sonnet');
});

test('the pin survives the PTY env strip of inherited CLAUDE_CODE_ markers', () => {
  const env = buildPtyEnv({ CLAUDE_CODE_SUBAGENT_MODEL: 'opus' }, '/bin', workerContextEnv('claude', false, 'grookey'));
  assert.equal(env.CLAUDE_CODE_SUBAGENT_MODEL, 'sonnet');
});

test('the Boss and non-claude workers are left alone', () => {
  assert.equal(workerContextEnv('claude', true).CLAUDE_CODE_SUBAGENT_MODEL, undefined);
  assert.equal(workerContextEnv('claude', false, 'god').CLAUDE_CODE_SUBAGENT_MODEL, undefined);
  assert.deepEqual(workerContextEnv('codex'), {});
});
