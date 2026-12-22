'use strict';

// Workers and one-shot helpers run on the 5-minute prompt cache; Pikachu and Pichu keep the 1-hour one.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { claudeSessionCacheEnv, SHORT_CACHE_ENV } = loadTs('src/shared/claudeCacheEnv.ts');
const { runHelperCommand } = loadTs('src/main/cardExploration.ts');

const roster = (dispatcher) => ({ isGod: (id) => id === 'pikachu', dispatcherId: () => dispatcher });

test('a worker session gets the 5-minute cache and the Boss does not', () => {
  assert.deepEqual(SHORT_CACHE_ENV, { FORCE_PROMPT_CACHING_5M: '1' });
  assert.deepEqual(claudeSessionCacheEnv('bulbasaur', roster('pichu')), { FORCE_PROMPT_CACHING_5M: '1' });
  assert.deepEqual(claudeSessionCacheEnv('pikachu', roster('pichu')), {});
});

test('the dispatcher waits on mail like the Boss and keeps the 1-hour cache', () => {
  assert.deepEqual(claudeSessionCacheEnv('pichu', roster('pichu')), {});
  assert.deepEqual(claudeSessionCacheEnv('pichu', roster(null)), { FORCE_PROMPT_CACHING_5M: '1' });
});

test('a helper run (reviews, exploration) is spawned with the 5-minute cache', async () => {
  const out = await runHelperCommand({ command: process.execPath, args: ['-e', 'process.stdout.write(process.env.FORCE_PROMPT_CACHING_5M || "unset")'] }, process.cwd());
  assert.equal(out.stdout, '1');
});
