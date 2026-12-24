'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { claudeHelperArgv } = loadTs('src/main/claudeHelper.ts');
const { hiddenClaudeArgs } = loadTs('src/main/hiddenClaudeArgs.ts');
const { codexInspectionConfig } = loadTs('src/main/codexHelperInspection.ts');

const settingsOf = (args) => JSON.parse(args[args.indexOf('--settings') + 1]);

test('the Claude helper launches at high with no saved value in read and run mode', () => {
  for (const mode of ['read', 'run']) {
    const { args } = claudeHelperArgv({ task: 't', model: 'm', mode });
    assert.equal(settingsOf(args).effortLevel, 'high', mode);
  }
});

test('the hidden Claude session (memory condense) launches at high with no saved value', () => {
  const args = hiddenClaudeArgs({ model: 'claude-haiku-5-5', disallowedTools: ['Edit'], addDirs: [] });
  assert.equal(settingsOf(args).effortLevel, 'high');
  assert.equal(args[args.indexOf('--model') + 1], 'claude-haiku-5-5');
});

test('the Codex inspection app-server launches at high with no saved value', () => {
  assert.ok(codexInspectionConfig('/x/models.json').includes('model_reasoning_effort="high"'));
});

test('max reaches Claude as --effort max on the helper and hidden argv (settings alone run at medium)', () => {
  for (const mode of ['read', 'run']) {
    const { args } = claudeHelperArgv({ task: 't', model: 'm', mode, effort: 'max' });
    assert.equal(args[args.indexOf('--effort') + 1], 'max', mode);
    assert.equal(args[args.length - 2], '--');
  }
  assert.equal(claudeHelperArgv({ task: 't', model: 'm', mode: 'read', effort: 'high' }).args.includes('--effort'), false);
  const hidden = hiddenClaudeArgs({ model: 'm', disallowedTools: ['Edit'], addDirs: [], effort: 'max' });
  assert.equal(hidden[hidden.indexOf('--effort') + 1], 'max');
});

test('max reaches the subscription review Claude argv as --effort max', async () => {
  const { runSubscriptionReview } = loadTs('src/main/subscriptionReview.ts');
  let seen;
  await runSubscriptionReview('/x', 'p', { find: (n) => (n === 'claude' ? '/bin/claude' : null), effort: 'max', timeoutSec: 1, exec: async (_b, a) => { seen = a; return { code: 1, stdout: '' }; } });
  assert.ok(seen && seen[seen.indexOf('--effort') + 1] === 'max');
});
