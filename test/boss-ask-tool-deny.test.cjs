'use strict';

// camp-boss-ask-tool-hook-deny: the Boss never asks Lime through a CLI's own
// ask-the-user tool; questions go on the ASK ME board through ask_lime. Codex has
// no flag or config key that removes request_user_input, but its PreToolUse hook
// fires for it (probed live on codex-cli 0.172.0 against a mock Responses server),
// so Camp's HookServer denies it for the Boss only. Workers are unchanged.
// agy 1.5.24's ask_question goes the same way: its global PreToolUse hook fires for
// it and honours a deny (probed live 2026-12-04 through agy-hook.cjs).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { HookServer } = loadTs('src/main/hooks.ts');

async function floor(t, provider = 'codex') {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'boss-ask-tool-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider, cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'worker-1', name: 'Worker', provider, cwd: home });
  const server = new HookServer(hive, () => null, () => ({ notifications: false }));
  const fire = (agentId, tool_name, tool_input) => server.handle({
    hook_event_name: 'PreToolUse', agent_id: agentId, session_id: 's1', cwd: home, tool_name, tool_input
  });
  const decision = (r) => r && r.hookSpecificOutput && r.hookSpecificOutput.permissionDecision;
  const reason = (r) => r && r.hookSpecificOutput && r.hookSpecificOutput.permissionDecisionReason;
  const log = async () => {
    await hive.flushWrites();
    const f = path.join(home, 'hive', 'log.jsonl');
    return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  };
  return { fire, decision, reason, log };
}

const QUESTION = { questions: [{ id: 'probe', header: 'Probe', question: 'Ship it?', options: [{ label: 'yes', description: 'y' }] }] };

test('a Codex Boss calling request_user_input or request_user_input_async is denied and pointed at ask_lime', async (t) => {
  const { fire, decision, reason, log } = await floor(t);
  for (const tool of ['request_user_input', 'request_user_input_async']) {
    const r = await fire('god-1', tool, QUESTION);
    assert.equal(decision(r), 'deny', tool);
    assert.match(reason(r), /ask_lime/, tool);
    assert.match(reason(r), /ASK ME/, tool);
  }
  const denies = (await log()).filter((e) => e.kind === 'guard-deny' && e.agentId === 'god-1' && e.guard === 'boss-ask-tool');
  assert.deepEqual(denies.map((e) => e.tool), ['request_user_input', 'request_user_input_async']);
});

test('a worker calling request_user_input is not denied by the Boss rule', async (t) => {
  const { fire, decision, log } = await floor(t);
  assert.notEqual(decision(await fire('worker-1', 'request_user_input', QUESTION)), 'deny');
  assert.ok(!(await log()).some((e) => e.guard === 'boss-ask-tool'));
});

test('the Boss keeps its other tools, ask_lime included', async (t) => {
  const { fire, decision } = await floor(t);
  assert.notEqual(decision(await fire('god-1', 'mcp__camp__ask_lime', { question: 'Ship it?' })), 'deny');
  assert.notEqual(decision(await fire('god-1', 'exec_command', { cmd: 'git status' })), 'deny');
});

test('an agy Boss calling ask_question is denied and pointed at ask_lime; an agy worker is not', async (t) => {
  const { fire, decision, reason, log } = await floor(t, 'antigravity');
  const ask = { questions: [{ question: 'Ship it?', options: ['yes', 'no'] }] };
  const r = await fire('god-1', 'ask_question', ask);
  assert.equal(decision(r), 'deny');
  assert.match(reason(r), /ask_lime/);
  assert.notEqual(decision(await fire('worker-1', 'ask_question', ask)), 'deny');
  const denies = (await log()).filter((e) => e.guard === 'boss-ask-tool');
  assert.deepEqual(denies.map((e) => [e.agentId, e.tool]), [['god-1', 'ask_question']]);
});

test('the deny keys on the Boss, not its provider: a Claude or agy Boss is denied every ask tool', async (t) => {
  for (const provider of ['claude', 'antigravity']) {
    const { fire, decision } = await floor(t, provider);
    for (const tool of ['request_user_input', 'request_user_input_async', 'ask_question']) {
      assert.equal(decision(await fire('god-1', tool, QUESTION)), 'deny', `${provider} ${tool}`);
    }
  }
});

test('the Boss ask-tool check does not hide a more specific guard reason on other tools', async (t) => {
  const { fire, decision, reason, log } = await floor(t);
  const r = await fire('god-1', 'exec_command', { cmd: 'git push origin main' });
  assert.equal(decision(r), 'deny');
  assert.doesNotMatch(reason(r), /ask_lime/);
  const entries = await log();
  assert.ok(!entries.some((e) => e.guard === 'boss-ask-tool'));
});
