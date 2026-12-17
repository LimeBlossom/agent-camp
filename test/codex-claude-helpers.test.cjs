'use strict';

// camp-codex-subagent-fanout (Lime 2026-11-27: "Codex should open Claude helpers"). A Codex
// agent never spawns Codex subagents: the catalog Camp hands it carries no
// multi_agent_version and its multi-agent features are off, on the config and on the
// command line. Its helpers run on Claude through the camp_helper MCP tool instead.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const electron = require.resolve('electron');
require.cache[electron] = {
  id: electron, filename: electron, loaded: true,
  exports: { Notification: class { show() {} static isSupported() { return false; } } }
};

const { stripSubagentCatalog, disableCodexSubagents, codexNoSubagentArgs, CODEX_SUBAGENT_CATALOG } = loadTs('src/shared/codexSubagents.ts');
const { claudeHelperArgv, helperConclusion, getHelperMcpTools, handleHelperMcpCall, CLAUDE_HELPER_TOOL } = loadTs('src/main/claudeHelper.ts');
const { jailPlan, PROVIDER_NET_HOSTS } = loadTs('src/main/agentJail.ts');
const { HiveManager } = loadTs('src/main/hive.ts');

const CACHE = JSON.stringify({
  fetched_at: '2026-11-27T00:00:00Z',
  models: [
    { slug: 'gpt-6.2-astra', multi_agent_version: 'v2', multi_agent_reasoning_effort: 'low', context_window: 1 },
    { slug: 'gpt-5.6-luna', multi_agent_version: 'v1' },
    { slug: 'gpt-reserve' }
  ]
});

/** Runs `fn` with HOME (and so os.homedir()) pointed at a temp home holding a Codex models cache. */
async function withHome(fn) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-codex-helpers-'));
  fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
  fs.writeFileSync(path.join(home, '.codex', 'models_cache.json'), CACHE);
  const prev = process.env.HOME;
  process.env.HOME = home;
  try { return await fn(home); } finally { process.env.HOME = prev; rmTree(home); }
}

const cfgOf = (home, id) => fs.readFileSync(path.join(home, 'hive', 'agents', id, '.codex', 'config.toml'), 'utf8');
const topLevel = (cfg) => cfg.split(/^\s*\[/m)[0];
const featuresTable = (cfg) => (/^\[features\]\n([\s\S]*?)(?=^\[|(?![\s\S]))/m.exec(cfg) ?? [])[1] ?? '';
const promptOf = (args) => args.find((a) => typeof a === 'string' && a.includes('HIVE PROTOCOL')) ?? '';

// --- 1. Codex's own subagents are off ---

test('the stripped catalog drops multi_agent_version from every model and keeps the rest', () => {
  const out = JSON.parse(stripSubagentCatalog(CACHE));
  assert.deepEqual(out.models.map((m) => m.slug), ['gpt-6.2-astra', 'gpt-5.6-luna', 'gpt-reserve']);
  for (const m of out.models) assert.equal('multi_agent_version' in m, false, m.slug);
  assert.equal(out.models[0].context_window, 1);
  assert.equal(stripSubagentCatalog('not json'), null);
  assert.equal(stripSubagentCatalog('{"models":"x"}'), null);
});

test('disableCodexSubagents turns both multi-agent features off over a user setting, idempotently', () => {
  const user = 'model = "gpt-6.2-astra"\n[features]\nmulti_agent = true\nimage_generation = true\n';
  const once = disableCodexSubagents(user, '/a/b/cat.json');
  assert.equal(disableCodexSubagents(once, '/a/b/cat.json'), once);
  const f = featuresTable(once);
  assert.match(f, /^multi_agent = false$/m);
  assert.match(f, /^multi_agent_v2 = false$/m);
  assert.match(f, /^image_generation = true$/m);
  assert.doesNotMatch(once, /multi_agent = true/);
  assert.match(topLevel(once), /^model_catalog_json = "\/a\/b\/cat\.json"$/m);
  assert.doesNotMatch(disableCodexSubagents('', null), /model_catalog_json/);
});

test('codexNoSubagentArgs repeats the switch as -c overrides', () => {
  assert.deepEqual(codexNoSubagentArgs('/x/cat.json'), [
    '-c', 'features.multi_agent=false', '-c', 'features.multi_agent_v2=false', '-c', 'model_catalog_json="/x/cat.json"'
  ]);
  assert.deepEqual(codexNoSubagentArgs(null), ['-c', 'features.multi_agent=false', '-c', 'features.multi_agent_v2=false']);
});

test('a Codex agent spawn and its respawn both launch with subagents off', async () => {
  await withHome(async (home) => {
    const hive = new HiveManager(() => home);
    for (let i = 0; i < 2; i++) {
      const inj = await hive.ensureAgent({ id: 'x1', name: 'X', provider: 'codex', cwd: home });
      const cfg = cfgOf(home, 'x1');
      const catalog = path.join(home, 'hive', 'agents', 'x1', '.codex', CODEX_SUBAGENT_CATALOG);
      assert.match(featuresTable(cfg), /^multi_agent = false$/m, `spawn ${i}`);
      assert.match(featuresTable(cfg), /^multi_agent_v2 = false$/m, `spawn ${i}`);
      assert.ok(topLevel(cfg).includes(`model_catalog_json = ${JSON.stringify(catalog)}`), `spawn ${i}`);
      const models = JSON.parse(fs.readFileSync(catalog, 'utf8')).models;
      assert.ok(models.length === 3 && models.every((m) => !('multi_agent_version' in m)), `spawn ${i}`);
      // On the command line too, since a resume can run in another agent's CODEX_HOME.
      const joined = inj.args.join(' ');
      assert.ok(joined.includes('-c features.multi_agent=false'), joined);
      assert.ok(joined.includes(`-c model_catalog_json=${JSON.stringify(catalog)}`), joined);
    }
  });
});

test('a Claude agent keeps its subagents: no Codex switch on its command line', async () => {
  await withHome(async (home) => {
    const hive = new HiveManager(() => home);
    const inj = await hive.ensureAgent({ id: 'c1', name: 'C', provider: 'claude', cwd: home });
    assert.ok(!inj.args.join(' ').includes('multi_agent'));
    // Card 2479: a Claude worker's bulk reading goes to the cheap-model helper, not to a same-model subagent.
    assert.match(promptOf(inj.args), /^SUBAGENTS[^\n]*bulk reading[^\n]*\nHow: the `claude_helper` tool/m);
    assert.doesNotMatch(promptOf(inj.args), /Hand bulk reading to a subagent|How: the Agent tool/);
  });
});

// --- 2. Codex agents start Claude helpers ---

test('the helper launches Claude, read-only by default, on the model it is given', () => {
  const { command, args } = claudeHelperArgv({ task: 'sweep the logs', model: 'claude-sonnet-5-5' });
  assert.equal(command, 'claude');
  assert.ok(!/codex/i.test([command, ...args].join(' ')));
  assert.ok(args.includes('-p'));
  assert.deepEqual(args.slice(-2), ['--', 'sweep the logs']);
  assert.equal(args[args.indexOf('--model') + 1], 'claude-sonnet-5-5');
  assert.equal(args[args.indexOf('--output-format') + 1], 'json');
  const allowed = args[args.indexOf('--allowedTools') + 1].split(',');
  assert.deepEqual(allowed.sort(), ['Glob', 'Grep', 'Read']);
  const denied = args[args.indexOf('--disallowedTools') + 1].split(',');
  for (const t of ['Bash', 'Edit', 'Write', 'NotebookEdit', 'Agent']) assert.ok(denied.includes(t), t);
});

test('run mode adds Bash for test runs but still never edits; no model means no --model flag', () => {
  const { args } = claudeHelperArgv({ task: 't', mode: 'run' });
  assert.ok(!args.includes('--model'));
  assert.ok(args[args.indexOf('--allowedTools') + 1].split(',').includes('Bash'));
  const denied = args[args.indexOf('--disallowedTools') + 1].split(',');
  for (const t of ['Edit', 'Write', 'NotebookEdit', 'Agent']) assert.ok(denied.includes(t), t);
  assert.ok(!denied.includes('Bash'));
});

test('only the conclusion comes back from the helper output', () => {
  const ok = JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'three files mention it', usage: { input_tokens: 9 } });
  assert.deepEqual(helperConclusion(ok), { ok: true, text: 'three files mention it' });
  assert.equal(helperConclusion(JSON.stringify({ is_error: true, result: 'limit hit' })).ok, false);
  assert.equal(helperConclusion('garbage').ok, false);
});

test('the claude_helper MCP tool runs Claude in the agent cwd and returns the conclusion only', async () => {
  assert.equal(CLAUDE_HELPER_TOOL, 'claude_helper');
  const tool = getHelperMcpTools().find((t) => t.name === 'claude_helper');
  assert.ok(tool && tool.inputSchema.required.includes('task'));
  const calls = [];
  const run = async (argv, cwd) => {
    calls.push({ argv, cwd });
    return { code: 0, stdout: JSON.stringify({ is_error: false, result: 'the answer', usage: {} }) };
  };
  const deps = {
    run, cwd: '/w',
    resolvePlan: async () => ({ candidates: [{ provider: 'claude', model: 'claude-opus-5-5' }] })
  };
  const res = await handleHelperMcpCall('claude_helper', { task: 'find it' }, deps);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].argv.command, 'claude');
  assert.equal(calls[0].cwd, '/w');
  assert.ok(calls[0].argv.args.includes('claude-opus-5-5'));
  assert.deepEqual(res.content, [{ type: 'text', text: 'the answer' }]);
  assert.notEqual(res.isError, true);
  const bad = await handleHelperMcpCall('claude_helper', {}, deps);
  assert.equal(bad.isError, true);
  assert.equal(calls.length, 1, 'no task, no launch');
});

test('a Codex agent config registers the Camp helper with access to the live hook socket and isolated Codex home', async () => {
  await withHome(async (home) => {
    const hive = new HiveManager(() => home);
    await hive.ensureAgent({ id: 'x2', name: 'X', provider: 'codex', cwd: home });
    const cfg = cfgOf(home, 'x2');
    const table = (/^\[mcp_servers\.camp_helper\]\n([\s\S]*?)(?=^\[(?!mcp_servers\.camp_helper\.)|(?![\s\S]))/m.exec(cfg) ?? [])[0] ?? '';
    assert.ok(table, cfg);
    assert.ok(table.includes(`command = ${JSON.stringify(process.execPath)}`), table);
    assert.match(table, /claudeHelperMcpServer\.js/);
    assert.match(table, /ELECTRON_RUN_AS_NODE = "1"/);
    assert.ok(table.includes(`CAMP_HOOK_SOCK = ${JSON.stringify(hive.sockPath())}`), table);
    assert.ok(table.includes(`CODEX_HOME = ${JSON.stringify(path.join(home, 'hive', 'agents', 'x2', '.codex'))}`), table);
    const timeout = Number((/^tool_timeout_sec = (\d+)$/m.exec(table) ?? [])[1]);
    assert.ok(timeout >= 600, `tool_timeout_sec ${timeout}`);
  });
});

test('a jailed Codex agent can run its Claude helper: Claude state writable, Anthropic reachable', () => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'md-codex-helper-jail-')));
  try {
    const home = path.join(base, 'home');
    const hive = path.join(base, 'hive');
    const agentDir = path.join(hive, 'agents', 'x3');
    for (const d of [path.join(agentDir, '.codex'), path.join(hive, 'bin'), path.join(base, 'scratch', 'x3'), path.join(home, '.codex')]) fs.mkdirSync(d, { recursive: true });
    const r = jailPlan({ provider: 'codex', agentId: 'x3', home, agentDir, hiveRoot: hive, scratchRoot: path.join(base, 'scratch'), cwd: agentDir, extraWritable: [], runtimeDirs: [], mainTrees: [] });
    assert.equal(r.ok, true, r.error);
    assert.ok(r.plan.writable.includes(path.join(home, '.claude', 'projects')), JSON.stringify(r.plan.writable));
    assert.ok(PROVIDER_NET_HOSTS.codex.includes('anthropic.com'));
  } finally { rmTree(base); }
});

// --- 3. The SUBAGENTS line a Codex agent gets points at the Claude helper ---

test('a Codex agent is told to use claude_helper, never Codex subagents', async () => {
  await withHome(async (home) => {
    const hive = new HiveManager(() => home);
    await hive.ensureAgent({ id: 'x4', name: 'X', provider: 'codex', cwd: home });
    // A Codex worker's protocol lives in its AGENTS.md; argv carries only the work.
    const prompt = fs.readFileSync(path.join(home, 'hive', 'agents', 'x4', '.codex', 'AGENTS.md'), 'utf8');
    assert.match(prompt, /HIVE PROTOCOL/, 'the protocol rides in AGENTS.md');
    assert.match(prompt, /^SUBAGENTS[^\n]*\nHow: the `claude_helper` tool/m);
    assert.doesNotMatch(prompt, /How: the Agent tool/);
  });
});
