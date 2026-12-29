'use strict';

// Claude Code puts a subagent's own id in agent_id. The deny checks must still judge the agent that runs it.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { HookServer } = loadTs('src/main/hooks.ts');
const { HOOK_SHIM } = loadTs('src/main/hiveDocs.ts');

const URL_ = 'https://' + 'example.com/page';

async function floor(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'boss-sub-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'worker-1', name: 'Worker', provider: 'claude', cwd: home });
  const events = [];
  const halted = new Set();
  const control = { shouldHalt: (id) => halted.has(id), toolDecision: () => ({ deny: false }), takeSteer: () => null };
  const server = new HookServer(hive, () => null, () => ({ notifications: false }), control);
  server.onEvent = (agentId, event) => events.push([agentId, event]);
  server.start();
  t.after(() => server.stop());
  const shim = path.join(home, 'shim.cjs');
  fs.writeFileSync(shim, HOOK_SHIM);
  // The whole path of a subagent's call: Claude Code's payload, the real shim, the socket, the server.
  const fire = (owner, tool_name, tool_input) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [shim], { env: { ...process.env, AGENT_ID: owner, HIVE_SOCK: hive.sockPath() } });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.on('error', reject);
    child.on('close', () => resolve(out ? JSON.parse(out) : {}));
    child.stdin.end(JSON.stringify({ hook_event_name: 'PreToolUse', agent_id: 'a0123456789abcdef', agent_type: 'general-purpose', session_id: 's1', cwd: home, tool_name, tool_input }));
  });
  return { fire, events, halted, hive };
}

const decision = (r) => r.hookSpecificOutput && r.hookSpecificOutput.permissionDecision;
const reason = (r) => (r.hookSpecificOutput && r.hookSpecificOutput.permissionDecisionReason) || '';

test('a Boss subagent is denied the web and the ask tool like the Boss', async (t) => {
  const { fire } = await floor(t);
  for (const [tool, input] of [['Bash', { command: `curl ${URL_}` }], ['mcp__claude-in-chrome__not_on_the_hidden_list', { url: URL_ }]]) {
    const r = await fire('god-1', tool, input);
    assert.equal(decision(r), 'deny', tool);
    assert.match(reason(r), /web/, tool);
  }
  assert.equal(decision(await fire('god-1', 'request_user_input', { questions: [] })), 'deny');
});

test("a worker subagent is not held to the Boss rules, and HALT on its worker stops it", async (t) => {
  const { fire, halted } = await floor(t);
  assert.doesNotMatch(reason(await fire('worker-1', 'Bash', { command: `curl ${URL_}` })), /no web access/);
  halted.add('worker-1');
  assert.equal((await fire('worker-1', 'Bash', { command: 'true' })).continue, false);
});

test("a subagent's events stay under its own id", async (t) => {
  const { fire, events } = await floor(t);
  await fire('god-1', 'Read', { file_path: '/dev/null' });
  assert.deepEqual(events.filter(([, e]) => e === 'PreToolUse').map(([id]) => id), ['a0123456789abcdef']);
});
