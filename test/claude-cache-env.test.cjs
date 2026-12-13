'use strict';

// Workers and one-shot helpers run on the 5-minute prompt cache; the Boss keeps the 1-hour one.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { claudeSessionCacheEnv, SHORT_CACHE_ENV } = loadTs('src/shared/claudeCacheEnv.ts');
const { runHelperCommand } = loadTs('src/main/cardExploration.ts');

test('a worker session gets the 5-minute cache and the Boss does not', () => {
  assert.deepEqual(SHORT_CACHE_ENV, { FORCE_PROMPT_CACHING_5M: '1' });
  assert.deepEqual(claudeSessionCacheEnv(false), { FORCE_PROMPT_CACHING_5M: '1' });
  assert.deepEqual(claudeSessionCacheEnv(true), {});
});

test('a helper run (reviews, exploration) is spawned with the 5-minute cache', async () => {
  const out = await runHelperCommand({ command: process.execPath, args: ['-e', 'process.stdout.write(process.env.FORCE_PROMPT_CACHING_5M || "unset")'] }, process.cwd());
  assert.equal(out.stdout, '1');
});
