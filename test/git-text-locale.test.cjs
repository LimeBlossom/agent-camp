const test = require('node:test');
const assert = require('node:assert');
const loadTs = require('../test-support/load-ts.cjs');
const { gitTextEnv } = loadTs('src/main/suiteNode.ts');

test('gitTextEnv forces the C locale and drops LANGUAGE and repo overrides', () => {
  const env = gitTextEnv({ LANG: 'de_DE.UTF-8', LC_ALL: 'de_DE.UTF-8', LANGUAGE: 'de', GIT_DIR: '/x', PATH: '/bin' });
  assert.strictEqual(env.LC_ALL, 'C');
  assert.strictEqual(env.LANGUAGE, undefined);
  assert.strictEqual(env.GIT_DIR, undefined);
  assert.strictEqual(env.PATH, '/bin');
});
