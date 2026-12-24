'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-camp-mcp-codex-'));
  t.after(() => rmTree(home));
  return { home, hive: new HiveManager(() => home) };
}

function codexConfig(injection, home, agentId) {
  assert.equal(injection.env.CODEX_HOME, path.join(home, 'hive', 'agents', agentId, '.codex'));
  return fs.readFileSync(path.join(injection.env.CODEX_HOME, 'config.toml'), 'utf8');
}

function table(config, name) {
  return config.split(/(?=^\[)/m).find((part) => part.startsWith(`[${name}]\n`));
}

function assertTomlValue(section, key, value) {
  assert.ok(section.split('\n').includes(`${key} = ${JSON.stringify(value)}`), section);
}

test('a fresh Codex Boss start projects packaged camp and camp_helper into its launch config', async (t) => {
  const { home, hive } = fixture(t);
  const campConfigPath = path.join(home, 'Camp settings', 'config.json');
  const injection = await hive.ensureAgent(
    { id: 'god', name: 'Boss', isGod: true, provider: 'codex', cwd: home },
    { campConfigPath }
  );
  const config = codexConfig(injection, home, 'god');
  const helper = table(config, 'mcp_servers.camp_helper');
  assert.ok(helper, 'camp_helper must remain registered for the Boss');
  assert.match(helper, /claudeHelperMcpServer\.js/);
  assertTomlValue(table(config, 'mcp_servers.camp_helper.env'), 'AGENT_ID', 'god');

  const camp = table(config, 'mcp_servers.camp');
  assert.ok(camp, 'camp must be registered in the Codex Boss launch config');
  assertTomlValue(camp, 'command', process.execPath);
  assertTomlValue(camp, 'args', [hive.campMcpServerScript()]);
  const env = table(config, 'mcp_servers.camp.env');
  assert.ok(env, 'camp must carry its launch environment');
  assertTomlValue(env, 'ELECTRON_RUN_AS_NODE', '1');
  assertTomlValue(env, 'HIVE_ROOT', path.join(home, 'hive'));
  assertTomlValue(env, 'AGENT_ID', 'god');
  assertTomlValue(env, 'CAMP_CONFIG_PATH', campConfigPath);
  assertTomlValue(env, 'CAMP_MERGE_CLEANUP', '0');
});

test('a Codex worker started after the Boss gets camp_helper and the worker-role camp, never the Boss camp', async (t) => {
  const { home, hive } = fixture(t);
  await hive.ensureAgent({ id: 'god', name: 'Boss', isGod: true, provider: 'codex', cwd: home });
  const injection = await hive.ensureAgent({
    id: 'worker', name: 'Worker', provider: 'codex', cwd: home
  });
  const config = codexConfig(injection, home, 'worker');
  assertTomlValue(table(config, 'mcp_servers.camp.env'), 'CAMP_ROLE', 'worker');
  assertTomlValue(table(config, 'mcp_servers.camp.env'), 'AGENT_ID', 'worker');
  assert.doesNotMatch(table(config, 'mcp_servers.camp.env'), /CAMP_BOSS_ID/);
  assert.ok(table(config, 'mcp_servers.camp_helper'), 'camp_helper must remain registered for workers');
  assertTomlValue(table(config, 'mcp_servers.camp_helper.env'), 'AGENT_ID', 'worker');
  // Card 580: connects took up to 21 s under load, against limits of 20 s (Codex) and 30 s (Claude).
  assert.match(table(config, 'mcp_servers.camp'), /startup_timeout_sec = 120/);
  assert.match(table(config, 'mcp_servers.camp_helper'), /startup_timeout_sec = 120/);
  assert.equal(injection.env.MCP_TIMEOUT, '120000');
});
