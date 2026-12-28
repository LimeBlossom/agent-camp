'use strict';

// hive-sandbox-3: a jailed (research) agent fetches only hosts on its task's allowlist.
// PreToolUse logs denials and tells the worker how to request a grant.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { logText } = require('../test-support/hive-log.cjs');

const { netDecision, urlHostsOf, hostAllowed } = loadTs('src/main/netAllow.ts');
const { planTaskMessage } = loadTs('src/main/taskPatch.ts');

test('a host matches itself and its subdomains, never a lookalike', () => {
  assert.equal(hostAllowed('docs.unity3d.com', ['unity3d.com']), true);
  assert.equal(hostAllowed('unity3d.com', ['unity3d.com']), true);
  assert.equal(hostAllowed('evilunity3d.com', ['unity3d.com']), false);
  assert.equal(hostAllowed('UNITY3D.com', ['unity3d.com']), true);
  assert.equal(hostAllowed('example.org', []), false);
});

test('loopback is always allowed (Chrome devtools, Blender MCP)', () => {
  for (const h of ['localhost', '127.0.0.1', '::1', '[::1]']) assert.equal(hostAllowed(h, []), true, h);
});

test('urls are read from fetch, browser and shell tool input', () => {
  assert.deepEqual(urlHostsOf('read_url_content', { Url: 'https://docs.unity3d.com/Manual/x.html' }), ['docs.unity3d.com']);
  assert.deepEqual(urlHostsOf('browser_navigate', { url: 'http://Evil.Example:8080/a' }), ['evil.example']);
  assert.deepEqual(urlHostsOf('run_command', { CommandLine: 'curl -s https://a.test/x && wget http://b.test/y' }), ['a.test', 'b.test']);
  assert.deepEqual(urlHostsOf('Bash', { command: 'git status' }), []);
});

test('shell punctuation after a bare host is not part of the host (live canary 11-22: github.com; was denied)', async () => {
  const cmd = "curl -sS https://github.com; echo $?; curl https://a.test|cat; curl https://b.test&& true; curl https://c.test,https://d.test";
  assert.deepEqual(urlHostsOf('run_command', { CommandLine: cmd }), ['github.com', 'a.test', 'b.test', 'c.test', 'd.test']);
  assert.deepEqual(netDecision({ toolName: 'run_command', input: { CommandLine: 'curl https://github.com; echo exit=$?' }, allow: ['github.com'], taskId: 't' }).blocked, []);
});

test('file writes are not fetches: a cited URL in a note is not checked', async () => {
  assert.deepEqual(urlHostsOf('write_to_file', { TargetFile: '/x.md', CodeContent: 'see https://evil.example' }), []);
  assert.deepEqual(urlHostsOf('Write', { file_path: '/x.md', content: 'https://evil.example' }), []);
  assert.deepEqual(urlHostsOf('replace_file_content', { ReplacementContent: 'https://evil.example' }), []);
});

// net-deny 2026-12-21 19:52:33 CST: finish_card was refused for dl.google.com, a source its brief only cited.
const { CAMP_TEXT_TOOLS } = loadTs('src/main/netAllow.ts');
const { CAMP_MCP_TOOLS } = loadTs('src/main/campTools.ts');
const { WORKER_MCP_TOOLS, REVIEWER_MCP_TOOLS, KEEPER_MCP_TOOLS, VISUAL_REVIEWER_MCP_TOOLS } = loadTs('src/main/workerTools.ts');
const SERVED_CAMP_TOOLS = [...CAMP_MCP_TOOLS, ...WORKER_MCP_TOOLS, ...REVIEWER_MCP_TOOLS, ...KEEPER_MCP_TOOLS, ...VISUAL_REVIEWER_MCP_TOOLS].map((t) => t.name);
/** Camp tools that load a page, run a command or an agent, use a git remote, or carry no free text. */
const CHECKED_CAMP_TOOLS = ['capture_page', 'floor', 'merge', 'merge_preflight', 'push_branch', 'restart_camp', 'run_credits_card', 'swap_screenshots', 'unarchive_agent', 'who'];

test('a camp card or mail tool is not a fetch: a URL cited in its text is not checked', () => {
  const calls = [
    ['finish_card', { cardId: 'c-1', summary: 'done', brief: 'Source: https://dl.google.com/linux/chrome/deb/ stable main' }],
    ['finish_card', { cardId: 'c-1', summary: 'done', brief: 'the script runs curl https://$HOST/x' }],
    ['patch_my_card', { id: 'c-1', notesAppend: 'see https://evil.example/a' }],
    ['inform', { to: 'boss', subject: 's', body: 'see https://evil.example/a' }],
    ['report_friction', { card: 'c-1', what: 'https://evil.example/a was refused', expected: 'allowed' }],
    ['set_focus', { effort: 'high', effortQuote: 'max it, per https://evil.example/a' }]
  ];
  for (const [name, input] of calls) {
    assert.deepEqual(netDecision({ toolName: `mcp__camp__${name}`, input, allow: [], taskId: 't' }), { blocked: [] }, name);
    // agy wraps the same call, and its shim passes the wrapper through to the hook.
    const wrapped = { ServerName: 'camp', ToolName: name, Arguments: input };
    assert.deepEqual(netDecision({ toolName: 'call_mcp_tool', input: wrapped, allow: [], taskId: 't' }), { blocked: [] }, `agy ${name}`);
  }
});

test('page-loading tools, and a text tool name on another server, are still checked', () => {
  const calls = [
    ['mcp__camp__capture_page', { uiState: { url: 'https://evil.example/a' } }],
    ['mcp__camp__merge_preflight', { testCommand: 'curl https://evil.example/a' }],
    ['WebFetch', { url: 'https://evil.example/a', prompt: 'p' }],
    ['mcp__other__finish_card', { brief: 'https://evil.example/a' }],
    ['mcp__camp__not_a_known_tool', { text: 'https://evil.example/a' }],
    // Names the write-tool pattern matches: an unlisted camp tool is checked whatever it is called.
    ['mcp__camp__run_credits_card', { text: 'https://evil.example/a' }],
    ['mcp__camp__patch_from_page', { text: 'https://evil.example/a' }],
    ['call_mcp_tool', { ServerName: 'camp', ToolName: 'capture_page', Arguments: { uiState: { url: 'https://evil.example/a' } } }],
    ['call_mcp_tool', { ServerName: 'other', ToolName: 'finish_card', Arguments: { brief: 'https://evil.example/a' } }]
  ];
  for (const [toolName, input] of calls) {
    const d = netDecision({ toolName, input, allow: ['unity3d.com'], taskId: 't' });
    assert.deepEqual(d.blocked, ['evil.example'], toolName);
    assert.ok(d.deny, toolName);
  }
});

test('every served camp tool is either listed as text-only or checked, so a new one must be classified', () => {
  assert.deepEqual([...new Set(SERVED_CAMP_TOOLS)].sort(), [...CAMP_TEXT_TOOLS, ...CHECKED_CAMP_TOOLS].sort());
  for (const name of CHECKED_CAMP_TOOLS) assert.deepEqual(urlHostsOf(`mcp__camp__${name}`, { x: 'https://evil.example' }), ['evil.example'], name);
});

const requestInstruction = /if this card truly needs .*send (?:the )?boss a request .*card, .*host,? and why/i;

test('a disallowed host is refused with a request instruction naming host and task', async () => {
  const d = netDecision({ toolName: 'read_url_content', input: { Url: 'https://evil.example/p' }, allow: ['unity3d.com'], taskId: 'res-1' });
  assert.deepEqual(d.blocked, ['evil.example']);
  assert.match(d.deny, requestInstruction);
  assert.match(d.deny, /evil\.example/);
  assert.match(d.deny, /res-1/);
  const ok = netDecision({ toolName: 'read_url_content', input: { Url: 'https://docs.unity3d.com/p' }, allow: ['unity3d.com'], taskId: 'res-1' });
  assert.equal(ok.deny, undefined);
});

test('only the Boss can set a card allowlist', async () => {
  const tasks = [{ id: 'res-1', title: 'r', status: 'doing', assignee: 'quaxly-1' }];
  const now = '2026-11-21T06:00:00.000Z';
  const worker = planTaskMessage({ act: 'task-patch', sender: 'quaxly-1', isBoss: false, tasks, now, body: { id: 'res-1', netAllow: ['evil.example'] } });
  assert.equal(worker.ok, false);
  const boss = planTaskMessage({ act: 'task-patch', sender: 'god-1', isBoss: true, tasks, now, body: { id: 'res-1', netAllow: ['unity3d.com'] } });
  assert.equal(boss.ok, true);
  const bad = planTaskMessage({ act: 'task-patch', sender: 'god-1', isBoss: true, tasks, now, body: { id: 'res-1', netAllow: 'unity3d.com' } });
  assert.equal(bad.ok, false);
});

// wired into Camp's hook server

const { HiveManager } = loadTs('src/main/hive.ts');
const { HookServer } = loadTs('src/main/hooks.ts');

async function floor(t, cfg = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'net-allow-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'quaxly-1', name: 'Quaxly', provider: 'antigravity', cwd: home });
  await hive.ensureAgent({ id: 'bulb-1', name: 'Bulb', provider: 'claude', cwd: home });
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  hive.writeTasks([{ id: 'res-1', title: 'research', status: 'doing', assignee: 'quaxly-1', netAllow: ['unity3d.com'] }]);
  const config = { notifications: false, sandboxedAgents: ['quaxly-1'], ...cfg };
  const server = new HookServer(hive, () => null, () => config);
  const fire = (agentId, tool_name, tool_input) => server.handle({ hook_event_name: 'PreToolUse', agent_id: agentId, session_id: 's1', cwd: home, tool_name, tool_input });
  const decision = (r) => r && r.hookSpecificOutput && r.hookSpecificOutput.permissionDecision;
  const reason = (r) => r && r.hookSpecificOutput && r.hookSpecificOutput.permissionDecisionReason;
  const bossMail = () => {
    const dir = path.join(home, 'hive', 'agents', 'god-1', 'inbox');
    return fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.json'))
      .map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'))) : [];
  };
  return { home, hive, fire, decision, reason, bossMail };
}

test('a jailed agent fetches an allowed host', async (t) => {
  const { fire, decision, bossMail } = await floor(t);
  assert.notEqual(decision(await fire('quaxly-1', 'read_url_content', { Url: 'https://docs.unity3d.com/Manual' })), 'deny');
  assert.notEqual(decision(await fire('quaxly-1', 'search_web', { query: 'unity urp decals' })), 'deny');
  assert.equal(bossMail().filter((m) => /evil|allow/i.test(m.subject)).length, 0);
});

test('PreToolUse logs a denied host without mailing the Boss', async (t) => {
  const { home, hive, fire, decision, bossMail } = await floor(t);
  const r = await fire('quaxly-1', 'read_url_content', { Url: 'https://evil.example/page' });
  assert.equal(decision(r), 'deny');
  await hive.flushWrites();
  const logged = logText(hive).trim().split('\n').map((l) => JSON.parse(l)).filter((e) => e.kind === 'net-deny');
  assert.equal(logged.length, 1);
  assert.deepEqual(logged[0].hosts, ['evil.example']);
  assert.equal(logged[0].taskId, 'res-1');
  assert.deepEqual(bossMail(), []);
});

test('PreToolUse lets a jailed worker finish a card whose brief cites an unlisted URL, and still denies WebFetch there', async (t) => {
  const { hive, fire, decision } = await floor(t);
  const url = 'https://dl.google.com/linux/chrome/deb/';
  assert.notEqual(decision(await fire('quaxly-1', 'mcp__camp__finish_card', { cardId: 'res-1', summary: 'done', brief: `Source: ${url}` })), 'deny');
  assert.equal(decision(await fire('quaxly-1', 'WebFetch', { url, prompt: 'p' })), 'deny');
  await hive.flushWrites();
  const logged = logText(hive).trim().split('\n').map((l) => JSON.parse(l)).filter((e) => e.kind === 'net-deny');
  assert.deepEqual(logged.map((e) => e.tool), ['WebFetch']);
});

test('PreToolUse tells the worker how to ask the Boss for a necessary grant', async (t) => {
  const { fire, reason } = await floor(t);
  const r = await fire('quaxly-1', 'read_url_content', { Url: 'https://evil.example/page' });
  assert.match(reason(r), requestInstruction);
});

test('the allowlist is read per fetch: a granted host works on the next call', async (t) => {
  const { hive, fire, decision } = await floor(t);
  assert.equal(decision(await fire('quaxly-1', 'read_url_content', { Url: 'https://wiki.example/a' })), 'deny');
  hive.writeTasks([{ id: 'res-1', title: 'research', status: 'doing', assignee: 'quaxly-1', netAllow: ['unity3d.com', 'wiki.example'] }]);
  assert.notEqual(decision(await fire('quaxly-1', 'read_url_content', { Url: 'https://wiki.example/a' })), 'deny');
});

test('config netAllowDefault applies on top of the card list', async (t) => {
  const { fire, decision } = await floor(t, { netAllowDefault: ['wikipedia.org'] });
  assert.notEqual(decision(await fire('quaxly-1', 'read_url_content', { Url: 'https://en.wikipedia.org/wiki/X' })), 'deny');
  assert.notEqual(decision(await fire('quaxly-1', 'read_url_content', { Url: 'https://docs.unity3d.com/x' })), 'deny');
});

test('an agent outside the jail list is not restricted', async (t) => {
  const { fire, decision } = await floor(t);
  assert.notEqual(decision(await fire('bulb-1', 'WebFetch', { url: 'https://evil.example/x', prompt: 'p' })), 'deny');
});

// camp-net-hook-unresolved-var: Quaxly's `H=example.com; curl https://$H` filed a boss
// netAllow request for "$h". A host built at runtime cannot be granted by name.

test('a URL host built from a shell variable or substitution is denied as unresolvable, not as a host', () => {
  for (const cmd of ['H=example.com; curl https://$H/x', 'curl https://${H}/x', 'curl https://$(echo example.com)/x', 'curl https://api.$H.com', 'curl https://`echo a.test`/x']) {
    const d = netDecision({ toolName: 'run_command', input: { CommandLine: cmd }, allow: ['unity3d.com'], taskId: 'res-1' });
    assert.deepEqual(d.blocked, [], cmd);
    assert.ok(d.deny, cmd);
    assert.match(d.deny, /not resolvable statically; the proxy decides at runtime/, cmd);
    assert.doesNotMatch(d.deny, /send (?:the )?boss a request/i, cmd);
  }
  // A literal host beside a variable one still gets the worker request instruction.
  const mixed = netDecision({ toolName: 'run_command', input: { CommandLine: 'curl https://$H/x https://evil.example/y' }, allow: [], taskId: 'res-1' });
  assert.deepEqual(mixed.blocked, ['evil.example']);
  assert.match(mixed.deny, requestInstruction);
  assert.match(mixed.deny, /not resolvable statically/);
  // A variable in the path or query is fine: the host is literal.
  assert.equal(netDecision({ toolName: 'run_command', input: { CommandLine: 'curl https://docs.unity3d.com/$P?q=${Q}' }, allow: ['unity3d.com'], taskId: 'res-1' }).deny, undefined);
});

test('an unresolvable host is denied without a boss netAllow request or a host in the log', async (t) => {
  const { home, hive, fire, decision, reason, bossMail } = await floor(t);
  const r = await fire('quaxly-1', 'run_command', { CommandLine: 'H=example.com; curl https://$H' });
  assert.equal(decision(r), 'deny');
  assert.match(reason(r), /not resolvable statically/);
  assert.equal(bossMail().filter((m) => /net allow/i.test(m.subject)).length, 0);
  await hive.flushWrites();
  const logged = logText(hive).trim().split('\n').map((l) => JSON.parse(l)).filter((e) => e.kind === 'net-deny');
  assert.equal(logged.length, 1);
  assert.deepEqual(logged[0].hosts, []);
});

// camp-netallow-judge-defaults (a): every art card runs the Gemini judge (agy-ask), and the
// Boss was granting its three hosts by hand on each one.

const { AGY_JUDGE_NET_HOSTS } = loadTs('src/main/netAllow.ts');
const JUDGE_HOSTS = ['www.googleapis.com', 'daily-cloudcode-pa.googleapis.com', 'play.googleapis.com'];

test('the judge host set is the three hosts agy-ask dials, and nothing wider', () => {
  assert.deepEqual([...AGY_JUDGE_NET_HOSTS].sort(), [...JUDGE_HOSTS].sort());
  assert.equal(hostAllowed('fonts.googleapis.com', AGY_JUDGE_NET_HOSTS), false);
  assert.equal(hostAllowed('google.com', AGY_JUDGE_NET_HOSTS), false);
});

async function jailedCard(t, card) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'net-judge-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'bulb-1', name: 'Bulb', provider: 'claude', cwd: home });
  hive.writeTasks([{ id: 'c-1', title: 'card', status: 'doing', assignee: 'bulb-1', ...card }]);
  const server = new HookServer(hive, () => null, () => ({ notifications: false, sandboxedAgents: ['bulb-1'] }));
  return server.jailAllow('bulb-1').allow;
}

test('an art-kind card allows the judge hosts without a grant; a code card does not', async (t) => {
  for (const kind of ['splat', 'visual-judgment', 'image-making']) {
    const allow = await jailedCard(t, { kind });
    for (const h of JUDGE_HOSTS) assert.equal(hostAllowed(h, allow), true, `${kind} ${h}`);
  }
  for (const card of [{ kind: 'code' }, {}, { kind: 'research' }, { kind: 'video' }]) {
    const allow = await jailedCard(t, card);
    for (const h of JUDGE_HOSTS) assert.equal(hostAllowed(h, allow), false, `${JSON.stringify(card)} ${h}`);
  }
  // A card's own netAllow still adds on top of the judge set.
  const both = await jailedCard(t, { kind: 'splat', netAllow: ['unity3d.com'] });
  assert.equal(hostAllowed('docs.unity3d.com', both), true);
  assert.equal(hostAllowed('play.googleapis.com', both), true);
});

// card 2477: Claude in Chrome reaches the extension through Anthropic's bridge; the jail proxy
// denied it to needs-chrome workers (net-deny, 2026-12-22).
test('a doing needs-chrome card allows the Chrome bridge host; nothing else does (card 2477)', async (t) => {
  const bridge = 'bridge.claudeusercontent.com';
  assert.equal(hostAllowed(bridge, await jailedCard(t, { needs: ['chrome'] })), true);
  for (const card of [{}, { needs: ['unity'] }, { needs: ['chrome'], status: 'todo' }, { needs: ['chrome'], assignee: 'other' }]) {
    assert.equal(hostAllowed(bridge, await jailedCard(t, card)), false, JSON.stringify(card));
  }
  assert.equal(hostAllowed('claudeusercontent.com', await jailedCard(t, { needs: ['chrome'] })), false, 'the bridge only, not the parent domain');
});

// card 1170: a pool claim writes only assignee and claimId; the card's list reaches the claiming worker's jail once it is doing,
// reaches no other worker, and never touches the default.
test('a claimed pool card carries its netAllow to its claimer only (card 1170)', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'net-pool-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const hive = new HiveManager(() => home);
  for (const id of ['bulb-1', 'bulb-2']) await hive.ensureAgent({ id, name: id, provider: 'claude', cwd: home });
  const card = { id: 'c-1', title: 'card', kind: 'code', assignment: 'pool', netAllow: ['example.com'], assignee: 'bulb-1', claimId: 'x', claimedAt: '2026-12-13T00:00:00Z' };
  const server = new HookServer(hive, () => null, () => ({ notifications: false, sandboxedAgents: ['bulb-1', 'bulb-2'] }));
  hive.writeTasks([{ ...card, status: 'todo' }]);
  assert.equal(hostAllowed('example.com', server.jailAllow('bulb-1').allow), false, 'todo: not yet');
  hive.writeTasks([{ ...card, status: 'doing' }]);
  assert.equal(hostAllowed('example.com', server.jailAllow('bulb-1').allow), true);
  assert.equal(hostAllowed('example.com', server.jailAllow('bulb-2').allow), false);
  assert.deepEqual(server.jailAllow('bulb-2').allow, []);
});

// camp-netallow-judge-defaults (b): Charmander's `python3 -c` parse of a TRX file was denied
// at PreToolUse as a fetch of microsoft.com, from the XML namespace string in the command
// (net-deny tool Bash, 2026-11-27 20:06Z). A shell command is a fetch only when it runs a
// network tool or opens a connection; the jail proxy still checks every real connection.

test('a shell command that only mentions a URL is not a fetch', async () => {
  const trx = `python3 -c "import xml.etree.ElementTree as E; ns={'t':'http://schemas.microsoft.com/VisualStudio/TeamTest/2010'}; r=E.parse('a.trx'); print(len(r.findall('.//t:UnitTestResult', ns)))"`;
  for (const cmd of [trx, `grep -c 'xmlns="http://microsoft.com/schemas/VisualStudio/TeamTest/2010"' a.trx`, `echo "see https://evil.example" > notes.txt`, `git commit -m "docs: link https://evil.example"`]) {
    assert.deepEqual(urlHostsOf('Bash', { command: cmd }), [], cmd);
    assert.equal(netDecision({ toolName: 'Bash', input: { command: cmd }, allow: [], taskId: 't' }).deny, undefined, cmd);
  }
  // The Bash description field is prose, never a fetch.
  assert.deepEqual(urlHostsOf('Bash', { command: 'ls', description: 'list files from https://evil.example' }), []);
});

test('a shell command that runs a network tool or opens a connection is still checked', async () => {
  const cases = [
    ['curl -s https://evil.example/x', 'evil.example'],
    ['/usr/bin/wget http://evil.example/y', 'evil.example'],
    ['git clone https://evil.example/r.git', 'evil.example'],
    ['yt-dlp https://evil.example/v', 'evil.example'],
    [`python3 -c "import urllib.request as u; u.urlopen('https://evil.example')"`, 'evil.example'],
    [`python3 -c "import requests; requests.get('https://evil.example')"`, 'evil.example'],
    [`node -e "fetch('https://evil.example').then(r=>r.text())"`, 'evil.example'],
    ['ls && curl https://evil.example | jq .', 'evil.example']
  ];
  for (const [cmd, host] of cases) {
    assert.deepEqual(urlHostsOf('Bash', { command: cmd }), [host], cmd);
    assert.deepEqual(urlHostsOf('run_command', { CommandLine: cmd }), [host], cmd);
  }
});

test('the TRX parse is not denied and boss gets no Net allow mail', async (t) => {
  const { fire, decision, bossMail } = await floor(t);
  const cmd = `python3 -c "import xml.etree.ElementTree as E; E.parse('r.trx').getroot().tag == '{http://schemas.microsoft.com/VisualStudio/TeamTest/2010}TestRun'"`;
  assert.notEqual(decision(await fire('quaxly-1', 'run_command', { CommandLine: cmd })), 'deny');
  assert.equal(bossMail().filter((m) => /net allow/i.test(m.subject)).length, 0);
});

// Code Mode: PreToolUse also fires on the script itself. Live check 2026-12-26 (claude 2.1.358): the script has no
// fetch, require or import, and each tool it calls arrives as its own PreToolUse, which a deny stops.
test('a script is not a fetch; the calls it makes are', async (t) => {
  const code = "await tools.mcp__camp__finish_card({ cardId: 'res-1', brief: 'source https://dl.google.com/linux/chrome/deb/' })";
  assert.deepEqual(urlHostsOf('REPL', { code }), []);
  const { hive } = await floor(t, { sandboxedAgents: ['bulb-1'] });
  const server = new HookServer(hive, () => null, () => ({ notifications: false, sandboxedAgents: ['bulb-1'] }));
  const fire = async (tool_name, tool_input, tool_use_id) => (await server.handle({ hook_event_name: 'PreToolUse',
    agent_id: 'bulb-1', session_id: 's1', tool_name, tool_input, tool_use_id }))?.hookSpecificOutput?.permissionDecision;
  assert.notEqual(await fire('REPL', { code }, 'toolu_1'), 'deny');
  assert.notEqual(await fire('mcp__camp__finish_card', { cardId: 'res-1', brief: 'https://dl.google.com/' }, 'repl_1'), 'deny');
  assert.equal(await fire('WebFetch', { url: 'https://evil.example/x', prompt: 'x' }, 'repl_2'), 'deny');
  assert.equal(await fire('Bash', { command: 'curl -s https://evil.example/x' }, 'repl_3'), 'deny');
});
