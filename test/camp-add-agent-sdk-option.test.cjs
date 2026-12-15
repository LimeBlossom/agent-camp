'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('../test-support/repo-read.cjs');
const { indexSource } = require('../test-support/main-source.cjs');

const modal = readFileSync('src/renderer/src/components/AddAgentModal.tsx', 'utf8');
const preload = readFileSync('src/preload/index.ts', 'utf8');
const main = indexSource();
const english = JSON.parse(readFileSync('src/renderer/src/i18n/locales/en.json', 'utf8'));

function functionBody(source, startText, endText) {
  const start = source.indexOf(startText);
  const end = source.indexOf(endText, start);
  assert.ok(start >= 0 && end > start, `expected ${startText} block`);
  return source.slice(start, end);
}

test('Add Agent offers an explicit SDK execution choice with separate billing copy', () => {
  const text = JSON.stringify(english.addAgent);
  assert.ok(/agentSdk/.test(modal), 'modal has an explicit SDK execution option');
  assert.ok(/Agent SDK/.test(text), 'copy names Agent SDK');
  assert.ok(/Anthropic API/.test(text), 'copy identifies API billing');
  assert.ok(/promo credits/.test(text), 'copy identifies promo credits');
  assert.ok(/Claude Code subscription/.test(text), 'copy distinguishes subscription billing');
});

test('SDK option preserves Claude model picks and leaves other provider defaults alone', () => {
  const engine = functionBody(modal, "{section === 'engine' &&", "{section === 'briefing' &&");
  assert.match(engine, /isClaudeProvider\(provider\) && <Row label=\{tr\('addAgent\.execution'\)\}>[\s\S]*?checked=\{agentSdk\}/, 'SDK option is in Engine and limited to Claude');
  assert.match(engine, /\{preset\.supportsModel &&/, 'Claude model picker remains available in Engine');
  assert.ok(/const initialProvider = inferAgentProvider\(config\.defaultCommand\)/.test(modal), 'existing provider default remains');
  assert.ok(/const nextModel = isClaudeProvider\(id\) \? config\.defaultModel : config\.providerDefaultModels\?\.\[id\]/.test(modal), 'other provider model defaults remain');
});

test('SDK creation does not launch the Claude Code PTY and adds the agent only after confirmed enrollment', () => {
  const submit = functionBody(modal, 'const submit = async', '\n  return (');
  const start = submit.indexOf('const sdkCreateRes =');
  const sdkBranch = start >= 0 ? submit.slice(start, submit.indexOf('const spawnRes =', start)) : '';
  assert.ok(sdkBranch.length > 0, 'SDK path is handled before the subscription PTY path');
  assert.ok(/createAgentSdk/.test(sdkBranch), 'calls the dedicated main-process creation route');
  assert.ok(/agentId/.test(sdkBranch), 'uses the id assigned by main');
  assert.ok(/if \(!.*\.ok\)/s.test(sdkBranch), 'checks confirmed creation');
  assert.ok(/setError/.test(sdkBranch), 'surfaces actionable errors');
  assert.ok(/addAgent\(/.test(sdkBranch), 'adds the agent after creation');
  assert.ok(/return/.test(sdkBranch), 'does not fall through to subscription spawn');
});

test('main SDK creation checks the existing Anthropic key before provisioning and never falls back', () => {
  assert.ok(/createAgentSdk/.test(preload), 'preload exposes SDK creation');
  const handler = functionBody(main, "ipcMain.handle('agent-sdk:create'", "ipcMain.handle('config:setAgentTokenCap'");
  assert.ok(/integrations\.hasSecret\(providerKeyRef\('anthropic'\)\)/.test(handler), 'requires the stored Anthropic API key');
  assert.ok(/hive\.ensureAgent/.test(handler), 'provisions through the existing hive path');
  assert.ok(/agentSdkAgents/.test(handler), 'enrolls in the scheduler configuration');
  assert.ok(/return \{ ok: true, agentId/.test(handler), 'returns the actual assigned id');
  assert.ok(/catch/.test(handler) && /ok: false/.test(handler), 'reports provisioning and enrollment failures');
  assert.ok(!/spawnAgentCore|spawnPty|ptyManager\.spawn/.test(handler), 'never launches a subscription PTY');
});

test('SDK enrollment uses the assigned id, preserves existing enrollment, and scheduler remains the wake path', () => {
  const handler = functionBody(main, "ipcMain.handle('agent-sdk:create'", "ipcMain.handle('config:setAgentTokenCap'");
  assert.ok(/const agentId\s*=\s*.*id/.test(handler), 'uses main-assigned agent id');
  assert.ok(/agentSdkAgents\s*:\s*\[\.\.\./.test(handler), 'preserves existing enrollments');
  assert.ok(/agentSdkScheduler/.test(handler), 'starts the existing scheduler wake path');
  assert.ok(/enrolled:\s*\(\)\s*=>\s*\(readConfig\(\)\.agentSdkAgents/.test(main), 'scheduler reads enrolled ids');
});

test('SDK create failures, cancellation, and missing funding cannot create a subscription agent', () => {
  const submit = functionBody(modal, 'const submit = async', '\n  return (');
  const start = submit.indexOf('const sdkCreateRes =');
  const sdkBranch = start >= 0 ? submit.slice(start, submit.indexOf('const spawnRes =', start)) : '';
  assert.ok(/if \(!.*\.ok\)[\s\S]*?setError[\s\S]*?return/.test(sdkBranch), 'failure returns with a visible error');
  assert.ok(/agentId\s*=\s*.*\.agentId/.test(sdkBranch), 'uses the assigned id from main');
  assert.ok(!/spawnPty/.test(sdkBranch), 'SDK creation cannot fall through to PTY');
  const handler = functionBody(main, "ipcMain.handle('agent-sdk:create'", "ipcMain.handle('config:setAgentTokenCap'");
  assert.ok(/!hive\.enabled\(\)/.test(handler), 'requires the hive to be enabled');
  assert.ok(/ensureAgent[\s\S]*?agentSdkAgents/.test(handler), 'only enrolls after provisioning');
});
