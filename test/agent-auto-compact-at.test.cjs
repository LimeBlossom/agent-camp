'use strict';

/**
 * Card snip-20261212-223225: Lime sets one agent's auto-compact point from its row.
 * Stored per agent (config.agentAutoCompactAt, tokens at which the CLI compacts), it reaches the
 * spawn: Claude gets CLAUDE_CODE_AUTO_COMPACT_WINDOW = point + 33k buffer (floored at Claude's 100k
 * minimum), Codex gets -c model_auto_compact_token_limit=<point>. It overrides the worker cap and the
 * Boss budget for that agent only, and applies on the next spawn.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'md-auto-compact-at-'));
const electron = require.resolve('electron');
require.cache[electron] = { id: electron, filename: electron, loaded: true, exports: { app: { getPath: () => userData } } };

const { readConfig, setAgentAutoCompactAt, writeConfig } = loadTs('src/main/config.ts');
const {
  contextLaunch, CLAUDE_AUTOCOMPACT_BUFFER_TOKENS, CLAUDE_MIN_AUTO_COMPACT_WINDOW, MIN_AUTO_COMPACT_AT, MAX_AUTO_COMPACT_AT,
  WORKER_SUBAGENT_MODEL,
} = loadTs('src/main/workerLaunch.ts');

test.after(() => fs.rmSync(userData, { recursive: true, force: true }));

const spawnOpts = (over = {}) => ({ id: 'w1', env: { HIVE_AGENT_ID: 'x' }, args: ['--model', 'm', 'prompt'], hive: { isGod: false, id: 'w1' }, ...over });

test('the per-agent point persists, clears, and survives an interleaved config write', () => {
  writeConfig({ agentAutoCompactAt: { other: 150000 } });
  setAgentAutoCompactAt('pikachu', 120000);
  writeConfig({ orchestratorMaySpawn: true });
  assert.deepEqual(readConfig().agentAutoCompactAt, { other: 150000, pikachu: 120000 });
  setAgentAutoCompactAt('pikachu', undefined);
  assert.deepEqual(readConfig().agentAutoCompactAt, { other: 150000 });
});

test('invalid points are refused and leave the config alone', () => {
  writeConfig({ agentAutoCompactAt: { a: 100000 } });
  for (const bad of [0, -1, 1.5, NaN, '90000', MIN_AUTO_COMPACT_AT - 1, MAX_AUTO_COMPACT_AT + 1]) {
    assert.throws(() => setAgentAutoCompactAt('a', bad), /invalid auto-compact/, String(bad));
  }
  assert.throws(() => setAgentAutoCompactAt('  ', 100000), /invalid auto-compact/);
  assert.deepEqual(readConfig().agentAutoCompactAt, { a: 100000 });
});

test('the minimum point is the one whose window is Claude Code\'s minimum window', () => {
  assert.equal(MIN_AUTO_COMPACT_AT + CLAUDE_AUTOCOMPACT_BUFFER_TOKENS, CLAUDE_MIN_AUTO_COMPACT_WINDOW);
});

test('a Claude worker with a point gets window = point + buffer, replacing the 250k cap', () => {
  const out = contextLaunch(spawnOpts(), 'claude', undefined, 120000);
  assert.deepEqual(out.env, { HIVE_AGENT_ID: 'x', CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(120000 + CLAUDE_AUTOCOMPACT_BUFFER_TOKENS), CLAUDE_CODE_SUBAGENT_MODEL: WORKER_SUBAGENT_MODEL });
  assert.deepEqual(out.args, ['--model', 'm', 'prompt']);
});

test('without a point nothing changes: worker keeps 250000, Boss keeps its budget window', () => {
  assert.equal(contextLaunch(spawnOpts(), 'claude', undefined, undefined).env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, '250000');
  const rule = { enabled: true, bossMinContextTokens: 150000 };
  const boss = contextLaunch(spawnOpts({ hive: { isGod: true, id: 'god' } }), 'claude', rule, undefined);
  assert.equal(boss.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, String(150000 + CLAUDE_AUTOCOMPACT_BUFFER_TOKENS));
});

test('the Boss with a point uses it instead of the global budget', () => {
  const rule = { enabled: true, bossMinContextTokens: 150000 };
  const boss = contextLaunch(spawnOpts({ hive: { isGod: true, id: 'god' } }), 'claude', rule, 90000);
  assert.equal(boss.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, String(90000 + CLAUDE_AUTOCOMPACT_BUFFER_TOKENS));
  const off = contextLaunch(spawnOpts({ hive: { isGod: true, id: 'god' } }), 'claude', { enabled: false }, 90000);
  assert.equal(off.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, String(90000 + CLAUDE_AUTOCOMPACT_BUFFER_TOKENS));
});

test('a Codex agent with a point gets the raw token limit as a root -c arg, ahead of the prompt', () => {
  const out = contextLaunch(spawnOpts(), 'codex', undefined, 120000);
  assert.deepEqual(out.args, ['-c', 'model_auto_compact_token_limit=120000', '--model', 'm', 'prompt']);
  assert.deepEqual(out.env, { HIVE_AGENT_ID: 'x' });
});

test('a Boss SDK wake carries the per-agent window, which wins over the budget', () => {
  const { sdkWakeRequestFor } = loadTs('src/main/bossWakeRequest.ts');
  const deps = { systemPrompt: () => 'B', mcpServers: () => ({}), compactRule: () => ({ enabled: true, bossMinContextTokens: 150000 }), compactAt: (id) => (id === 'god' ? 90000 : undefined) };
  assert.equal(sdkWakeRequestFor({ agentId: 'god', boss: true }, deps).autoCompactWindow, 90000 + CLAUDE_AUTOCOMPACT_BUFFER_TOKENS);
  assert.equal(sdkWakeRequestFor({ agentId: 'god', boss: true }, { ...deps, compactAt: () => undefined }).autoCompactWindow, 150000 + CLAUDE_AUTOCOMPACT_BUFFER_TOKENS);
});

test('a provider with no known knob gets nothing added', () => {
  const out = contextLaunch(spawnOpts(), 'gemini', undefined, 120000);
  assert.deepEqual(out, { env: { HIVE_AGENT_ID: 'x' }, args: ['--model', 'm', 'prompt'] });
});
