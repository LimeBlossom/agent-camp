'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');
const { MAX_AGENT_TOKEN_CAP } = loadTs('src/shared/tokenCaps.ts');

// config.ts resolves its file through Electron's app.getPath() and a swappable file store: both point at memory.
const electron = require.resolve('electron');
require.cache[electron] = {
  id: electron,
  filename: electron,
  loaded: true,
  exports: { app: { getPath: () => '/memory/userData' } }
};

const { readConfig, setAgentTokenCap, writeConfig, setConfigFileStore } = loadTs('src/main/config.ts');
const { memoryConfigStore } = require('../test-support/memory-config-store.cjs');

test.beforeEach(() => setConfigFileStore(memoryConfigStore()));
test.after(() => setConfigFileStore());

test('consecutive agent caps survive an interleaved config update', () => {
  writeConfig({ agentTokenCaps: { existing: 50 } });

  setAgentTokenCap('jim', 100);
  writeConfig({ registeredRepos: ['/workspace/project'] });
  setAgentTokenCap('pam', 200);

  const config = readConfig();
  assert.deepEqual(config.agentTokenCaps, {
    existing: 50,
    jim: 100,
    pam: 200
  });
  assert.deepEqual(config.registeredRepos, ['/workspace/project']);
});

test('setting and clearing caps use the latest persisted map', () => {
  writeConfig({ agentTokenCaps: { existing: 50, obsolete: 75 } });

  setAgentTokenCap('jim', 100);
  setAgentTokenCap('obsolete', undefined);
  setAgentTokenCap('pam', 200);

  assert.deepEqual(readConfig().agentTokenCaps, {
    existing: 50,
    jim: 100,
    pam: 200
  });
});

test('invalid agent-cap IPC values cannot reach persisted config', () => {
  const baseline = { existing: 50 };
  writeConfig({ agentTokenCaps: baseline });
  for (const [agentId, tokenCap] of [
    ['', 100],
    [null, 100],
    ['jim', null],
    ['jim', 0],
    ['jim', -1],
    ['jim', 1.5],
    ['jim', Number.NaN],
    ['jim', MAX_AGENT_TOKEN_CAP + 1]
  ]) {
    assert.throws(() => setAgentTokenCap(agentId, tokenCap), /invalid agent token cap/i);
  }
  assert.deepEqual(readConfig().agentTokenCaps, baseline);
});
