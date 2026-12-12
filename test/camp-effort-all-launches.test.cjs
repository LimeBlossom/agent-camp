'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { claudeHelperArgv } = loadTs('src/main/claudeHelper.ts');
const { hiddenClaudeArgs } = loadTs('src/main/hiddenClaudeArgs.ts');
const { codexInspectionConfig } = loadTs('src/main/codexHelperInspection.ts');

const settingsOf = (args) => JSON.parse(args[args.indexOf('--settings') + 1]);

test('the Claude helper launches at medium in read and run mode', () => {
  for (const mode of ['read', 'run']) {
    const { args } = claudeHelperArgv({ task: 't', model: 'm', mode });
    assert.equal(settingsOf(args).effortLevel, 'medium', mode);
  }
});

test('the hidden Claude session (memory condense) launches at medium', () => {
  const args = hiddenClaudeArgs({ model: 'claude-haiku-5-5', disallowedTools: ['Edit'], addDirs: [] });
  assert.equal(settingsOf(args).effortLevel, 'medium');
  assert.equal(args[args.indexOf('--model') + 1], 'claude-haiku-5-5');
});

test('the Codex inspection app-server launches at medium', () => {
  assert.ok(codexInspectionConfig('/x/models.json').includes('model_reasoning_effort="medium"'));
});
