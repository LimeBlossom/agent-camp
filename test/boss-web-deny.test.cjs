'use strict';

// Card 2448: the Boss has no web access of its own; a worker reads the web under its card allowlist.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { HookServer } = loadTs('src/main/hooks.ts');
const { bossWebDecision } = loadTs('src/main/netAllow.ts');
const { BOSS_HIDDEN_CHROME_TOOLS } = loadTs('src/main/hiveTypes.ts');

async function floor(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'boss-web-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'worker-1', name: 'Worker', provider: 'claude', cwd: home });
  const server = new HookServer(hive, () => null, () => ({ notifications: false }));
  const fire = (agentId, tool_name, tool_input) => server.handle({
    hook_event_name: 'PreToolUse', agent_id: agentId, session_id: 's1', cwd: home, tool_name, tool_input
  });
  const decision = (r) => r && r.hookSpecificOutput && r.hookSpecificOutput.permissionDecision;
  return { fire, decision, hive };
}

const URL_ = 'https://' + 'example.com/page';

test('the Boss WebFetch and WebSearch are denied; a worker is not denied by this rule', async (t) => {
  const { fire, decision } = await floor(t);
  assert.equal(decision(await fire('god-1', 'WebFetch', { url: URL_ })), 'deny');
  assert.equal(decision(await fire('god-1', 'WebSearch', { query: 'x' })), 'deny');
  assert.equal(decision(await fire('god-1', 'mcp__fetch__fetch', { url: URL_ })), 'deny');
  assert.notEqual(decision(await fire('worker-1', 'WebFetch', { url: URL_ })), 'deny' + 'x');
  const w = await fire('worker-1', 'WebSearch', { query: 'x' });
  assert.ok(!(w && w.hookSpecificOutput && /no web access/.test(w.hookSpecificOutput.permissionDecisionReason || '')));
});

test('Boss shell network tools are denied even with HIVE_GUARD_OVERRIDE, and the reason names a worker card', async (t) => {
  const { fire, decision } = await floor(t);
  for (const cmd of [`curl ${URL_}`, `HIVE_GUARD_OVERRIDE=1 curl ${URL_}`, 'wget example.org/x', 'agy-ask "q"', 'ssh host ls', 'python3 -c "import urllib.request as u; u.urlopen(1)"']) {
    const r = await fire('god-1', 'Bash', { command: cmd });
    assert.equal(decision(r), 'deny', cmd);
    assert.match(r.hookSpecificOutput.permissionDecisionReason, /worker card/, cmd);
  }
});

test('loopback and git push stay allowed for the Boss', async (t) => {
  const { fire } = await floor(t);
  const denied = async (c) => {
    const r = await fire('god-1', 'Bash', { command: c });
    return !!(r && r.hookSpecificOutput && /no web access/.test(r.hookSpecificOutput.permissionDecisionReason || ''));
  };
  assert.equal(await denied('curl http://127.0.0.1:4000/hook'), false);
  assert.equal(await denied('curl http://localhost:4000/x'), false);
  assert.equal(await denied('git push origin main'), false);
  assert.equal(await denied('git fetch origin && git pull'), false);
  assert.equal(await denied('git status'), false);
  assert.equal(await denied('git clone ' + URL_), true);
  assert.equal(await denied('git -C /tmp/d clone ' + URL_), true);
  assert.equal(await denied('git -c http.proxy=x ls-remote ' + URL_), true);
  assert.equal(await denied('git --git-dir=/x/.git ls-remote ' + URL_), true);
  assert.equal(await denied('git -C "/my dir" clone ' + URL_), true);
  assert.equal(await denied('git -C /tmp/d push origin main'), false);
  assert.equal(await denied('git -c a=b fetch origin && git -C d pull'), false);
  assert.equal(await denied("jq -n '{note: \"use http now\"}' > out.json"), false);
  assert.equal(await denied("echo 'run curl later'"), false);
  assert.equal(await denied("bash -c 'curl " + URL_ + "'"), true);
  assert.equal(await denied("agy-ask 'q'"), true);
  assert.equal(await denied('git push origin x && curl ' + URL_), true);
});

const CHROME = 'mcp__claude-in-chrome__';
const LOCAL = 'http://127.0.0.1:8781';

test('every Claude in Chrome page tool is denied for the Boss, local addresses and unknown tools included', async (t) => {
  const { fire, decision } = await floor(t);
  const calls = {
    navigate: { url: LOCAL, tabId: 1 }, read_page: { tabId: 1 }, get_page_text: { tabId: 1 }, computer: { action: 'screenshot', tabId: 1 },
    javascript_tool: { action: 'javascript_exec', text: '1', tabId: 1 }, browser_batch: { actions: [] }, tabs_create_mcp: {}, new_tool: {}
  };
  for (const [name, input] of Object.entries(calls)) {
    const r = await fire('god-1', CHROME + name, input);
    assert.equal(decision(r), 'deny', name);
    assert.match(r.hookSpecificOutput.permissionDecisionReason, /no web access.*worker card/, name);
  }
});

test('the Boss may still check the Chrome connection and close tabs', async (t) => {
  const { fire, decision } = await floor(t);
  assert.notEqual(decision(await fire('god-1', CHROME + 'tabs_context_mcp', {})), 'deny');
  assert.notEqual(decision(await fire('god-1', CHROME + 'tabs_close_mcp', { tabId: 1 })), 'deny');
});

test('a worker on a needs-chrome card keeps every Claude in Chrome tool', async (t) => {
  const { fire, decision, hive } = await floor(t);
  fs.writeFileSync(path.join(hive.root(), 'tasks.json'), JSON.stringify({ tasks: [
    { id: 'c1', title: 'T', status: 'doing', assignee: 'worker-1', dependsOn: [], needs: ['chrome'] }
  ] }), 'utf8');
  for (const [name, input] of [['navigate', { url: LOCAL, tabId: 1 }], ['read_page', { tabId: 1 }], ['new_tool', {}], ['tabs_context_mcp', {}]]) {
    assert.notEqual(decision(await fire('worker-1', CHROME + name, input)), 'deny', name);
  }
});

test('every Chrome tool hidden from the Boss at launch is also denied by the hook', () => {
  assert.ok(BOSS_HIDDEN_CHROME_TOOLS.length > 0);
  for (const name of BOSS_HIDDEN_CHROME_TOOLS) assert.ok(bossWebDecision(name, {}), name);
});

test('bossWebDecision is a pure check: URLs in a file write are citations', () => {
  assert.equal(bossWebDecision('Write', { file_path: '/x', content: URL_ }), undefined);
  assert.equal(bossWebDecision('Bash', { command: 'echo ' + URL_ }), undefined);
});
