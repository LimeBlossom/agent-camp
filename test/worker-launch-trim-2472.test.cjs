'use strict';

require('../test-support/fixture-identity.cjs');

/**
 * Card 2472 step 5 through the real launch path (HiveManager.ensureAgent), not the pure helpers:
 * per step kind, the Claude worker's --disallowed-tools (user-agent denies, jailed tools, the
 * network un-deny), its --mcp-config servers, the --settings agent deny, the Codex MCP wiring,
 * and the whole worker pack it is given against WORKER_PACK_CAP. Self-contained: no hive
 * manifest from the machine is read, so it runs in CI.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const electron = require.resolve('electron');
require.cache[electron] = {
  id: electron, filename: electron, loaded: true,
  exports: { Notification: class { show() {} static isSupported() { return false; } } }
};

const { HiveManager } = loadTs('src/main/hive.ts');
const { AGENT_GUARDS } = loadTs('src/main/agentGuard.ts');


const { WORKER_PACK_CAP, WORKER_BASE_DISALLOWED_TOOLS, JAILED_USELESS_TOOLS } = loadTs('src/main/contextPack.ts');
const { priorAssigneeLine } = loadTs('src/main/cardClone.ts');

/** Production-length stand-ins for the temp paths the pack embeds. */
const PRODUCTION_HIVE_ROOT = `/${'h'.repeat(35)}`;
const PRODUCTION_SCRATCH = `/${'s'.repeat(30)}`;
const PRODUCTION_HOME = `/${'u'.repeat(16)}`;
const USER_AGENTS = ['ui-expert', 'code-investigator', 'tech-writer'];

const sh = (cwd, ...args) => String(execFileSync('git', args, { cwd, stdio: 'pipe' })).trim();

function setEnv(t, vars) {
  for (const [k, v] of Object.entries(vars)) {
    const was = process.env[k];
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
    t.after(() => { if (was === undefined) delete process.env[k]; else process.env[k] = was; });
  }
}

// The real index mixes three line forms; 27 code entries at about 95 chars each is the code
// kind measured 2026-12-15 (2.5k chars of pointers).
const DESC = 'Before doing the thing this rule is about, check it here';
const MEMORY = Array.from({ length: 27 }, (_, i) => `feedback_studio_rule_number_${i}.md`);
const memLine = (f, i) => [`- [${f}](${f}) - ${DESC}`, `- **${DESC}**: ${f}`, `- ${f} - ${DESC}`][i % 3];

function floor(t) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'md-launch-2472-')));
  t.after(() => rmTree(base));
  const home = path.join(base, 'user');
  const scratch = path.join(base, 'scratch');
  setEnv(t, { HOME: home, USERPROFILE: home, MD_HIVE_SCRATCH_ROOT: scratch, CLAUDE_CONFIG_DIR: undefined, CODEX_HOME: undefined });
  assert.equal(os.homedir(), home, 'home redirect failed; aborting before touching the real home');
  const w = (rel, text) => { const p = path.join(base, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); };
  for (const a of USER_AGENTS) w(`user/.claude/agents/${a}.md`, `---\nname: ${a}\ndescription: persona ${a}\n---\nbody\n`);
  w('user/.claude/memory/MEMORY.md', ['# Memory Index (Global)', ...MEMORY.map(memLine), ''].join('\n'));
  for (const m of MEMORY) w(`user/.claude/memory/${m}`, 'body\n');
  for (const s of ['test-scope', 'screenshot-review']) w(`user/.claude/skills/${s}/SKILL.md`, `---\nname: ${s}\ndescription: d\n---\nx\n`);
  const vaultHome = path.join(base, 'Vault');
  fs.mkdirSync(vaultHome, { recursive: true });
  const repo = path.join(base, 'GameDev', 'Game');
  fs.mkdirSync(repo, { recursive: true });
  sh(repo, 'init', '-q', '-b', 'master');
  fs.writeFileSync(path.join(repo, 'README.md'), 'x\n');
  sh(repo, 'add', 'README.md');
  sh(repo, 'commit', '-q', '-m', 'base');
  sh(repo, 'branch', 'bulb/wwr-x');

  const hive = new HiveManager(() => path.join(base, 'harness'));
  hive.ensureHive();
  const root = hive.root();
  fs.writeFileSync(path.join(root, 'projects.json'), JSON.stringify([{ name: 'WWR', repo, base: 'master' }]));
  fs.writeFileSync(path.join(root, 'context-manifest.json'), JSON.stringify({
    kinds: {
      code: { memory: MEMORY, skills: ['test-scope'], agents: [], mcp: [], disallowedTools: [] },
      'image-making': { memory: [], skills: ['screenshot-review'], agents: ['ui-expert'], mcp: ['blender'], disallowedTools: ['NotebookEdit'] }
    },
    omit: { memory: [], skills: [], agents: ['code-investigator', 'tech-writer'], mcp: [], disallowedTools: [] }
  }));
  const setCards = (cards) => fs.writeFileSync(path.join(root, 'tasks.json'), JSON.stringify({ tasks: cards }));
  return { base, home, root, scratch, vaultHome, hive, setCards };
}

const codeCard = (over = {}) => ({ id: 'wwr-x', title: 'Strip', project: 'WWR', status: 'doing', assignee: 'bulb-1', kind: 'code', ...over });
const artCard = (over = {}) => ({
  id: 'wwr-x', title: 'Strip', project: 'WWR', status: 'doing', assignee: 'bulb-1',
  steps: [{ title: 'tests', kind: 'code' }, { title: 'export strip', kind: 'image-making' }],
  testsReady: { branch: 'bulb/wwr-x', head: 'abc1234' }, ...over
});
const agent = (provider) => ({ id: 'bulb-1', name: 'Bulb', provider });
const argOf = (inj, flag) => inj.args[inj.args.indexOf(flag) + 1];
const deniedOf = (inj) => {
  assert.equal(inj.args.filter((a) => a === '--disallowed-tools').length, 1, 'one --disallowed-tools');
  return argOf(inj, '--disallowed-tools').split(',');
};
const mcpServersOf = (inj) => {
  const a = inj.args.find((x) => x.startsWith('--mcp-config='));
  return a ? Object.keys(JSON.parse(fs.readFileSync(a.slice('--mcp-config='.length), 'utf8')).mcpServers) : [];
};
const settingsOf = (inj) => JSON.parse(fs.readFileSync(argOf(inj, '--settings'), 'utf8'));

test('memoryPointer reads all three index forms and caps a long line', () => {
  const { memoryPointer, memoryLines, MEMORY_POINTER_CAP } = loadTs('src/main/contextPack.ts');
  for (const l of ['- [a_b.md](a_b.md) - When X', '- **When X**: a_b.md', '- a_b.md - When X']) assert.equal(memoryPointer(l), '- a_b.md: When X', l);
  assert.deepEqual(memoryLines('- **x**: a_b.md\n- **y**: xa_b.md\n- [c.md](c.md)\n', ['a_b.md']), ['- **x**: a_b.md'], 'whole-token match only');
  const long = memoryPointer(`- a.md - ${'w'.repeat(300)}`);
  assert.equal(long.length, MEMORY_POINTER_CAP);
  assert.ok(long.endsWith('…'));
});

test('code kind, unjailed: the Agent tool is denied outright, web and jail tools kept, no blender MCP', async (t) => {
  const f = floor(t);
  f.setCards([codeCard()]);
  const inj = await f.hive.ensureAgent({ ...agent('claude'), cwd: f.vaultHome });
  const d = deniedOf(inj);
  for (const b of WORKER_BASE_DISALLOWED_TOOLS) assert.ok(d.includes(b), b);
  assert.ok(d.includes('Agent') && d.includes('Workflow'), 'the layer lists no agents: bare Agent and Workflow are denied');
  assert.ok(!d.some((t) => t.startsWith('Agent(')), 'no per-name entries beside the bare Agent');
  for (const j of JAILED_USELESS_TOOLS) assert.ok(!d.includes(j), `${j} kept unjailed`);
  assert.ok(inj.args.includes('--strict-mcp-config'));
  assert.ok(!mcpServersOf(inj).includes('blender'), 'code kind lists no blender');
  const deny = settingsOf(inj).permissions?.deny ?? [];
  for (const a of USER_AGENTS) assert.ok(deny.includes(`Agent(${a})`), `settings deny ${a}`);
});

test('image-making kind: its listed agent and blender MCP are kept, its listed tool denied', async (t) => {
  const f = floor(t);
  f.setCards([artCard()]);
  const inj = await f.hive.ensureAgent({ ...agent('claude'), cwd: f.vaultHome });
  const d = deniedOf(inj);
  assert.ok(!d.includes('Agent(ui-expert)'), 'the kind keeps ui-expert');
  assert.ok(d.includes('Agent(code-investigator)') && d.includes('Agent(tech-writer)'));
  assert.ok(d.includes('NotebookEdit'), 'the layer\'s disallowedTools reach the launch');
  assert.ok(mcpServersOf(inj).includes('blender'), 'the kind lists blender');
  assert.ok(!(settingsOf(inj).permissions?.deny ?? []).includes('Agent(ui-expert)'), 'settings deny keeps the kind\'s agent');
});

test('the workspace blender switch wins over a code kind that lists no blender', async (t) => {
  const f = floor(t);
  f.setCards([codeCard()]);
  await f.hive.ensureAgent({ ...agent('claude'), cwd: f.vaultHome });
  f.hive.setWorkspace('bulb-1', { mcp: { blender: true } });
  assert.ok(mcpServersOf(await f.hive.ensureAgent({ ...agent('claude'), cwd: f.vaultHome })).includes('blender'));
});

test('jailed launch denies JAILED_USELESS_TOOLS; a network card un-denies only the web tools', async (t) => {
  const f = floor(t);
  f.setCards([codeCard()]);
  const jailed = deniedOf(await f.hive.ensureAgent({ ...agent('claude'), cwd: f.vaultHome }, { jailed: true }));
  for (const j of JAILED_USELESS_TOOLS) assert.ok(jailed.includes(j), `jailed denies ${j}`);
  f.setCards([codeCard({ needs: ['network'] })]);
  const net = deniedOf(await f.hive.ensureAgent({ ...agent('claude'), cwd: f.vaultHome }, { jailed: true }));
  assert.ok(!net.includes('WebFetch') && !net.includes('WebSearch'), 'network need: web tools allowed');
  for (const j of JAILED_USELESS_TOOLS.filter((x) => !x.startsWith('Web'))) assert.ok(net.includes(j), `still denies ${j}`);
});

test('codex worker: config.toml carries blender only for a kind that lists it', async (t) => {
  const f = floor(t);
  const toml = (inj) => fs.readFileSync(path.join(inj.env.CODEX_HOME, 'config.toml'), 'utf8');
  f.setCards([artCard()]);
  assert.match(toml(await f.hive.ensureAgent({ ...agent('codex'), cwd: f.vaultHome })), /mcp_servers\.blender/);
  f.setCards([codeCard()]);
  assert.doesNotMatch(toml(await f.hive.ensureAgent({ ...agent('codex'), cwd: f.vaultHome })), /mcp_servers\.blender/);
});

test('the real Claude worker pack, at its largest, stays under WORKER_PACK_CAP', async (t) => {
  const f = floor(t);
  const now = new Date().toISOString();
  const lines = [];
  for (const guard of Object.keys(AGENT_GUARDS)) for (let i = 0; i < 50; i++) lines.push(JSON.stringify({ kind: 'guard-deny', ts: now, agentId: 'x', guard, reason: 'r' }));
  fs.appendFileSync(path.join(f.root, 'log.jsonl'), `${lines.join('\n')}\n`);
  f.setCards([codeCard({ needs: ['unity', 'network'] })]);
  const inj = await f.hive.ensureAgent({ ...agent('claude'), cwd: f.vaultHome }, { semanticMemory: true, knowledgeGraph: true });
  // The cap holds the shared pack and the memory pointers together; the pointers ride in the seat.
  const system = argOf(inj, '--append-system-prompt');
  const memoryAt = inj.kickoff.indexOf('MEMORY for this step');
  assert.ok(memoryAt >= 0, 'the seat carries the pointer block');
  const raw = `${system}\n\n${inj.kickoff.slice(memoryAt).split('\n\n')[0]}`;
  assert.ok(raw.length <= WORKER_PACK_CAP, `the launched pack is ${raw.length} chars, cap ${WORKER_PACK_CAP}`);
  // The fixture's temp paths are longer than production's, so buildPack may have dropped trailing pointers
  // to hold the cap; put them back so the size check below measures the production-length pack.
  let restored = raw;
  const left = /\n- \d+ more pointers? left out[^\n]*/.exec(raw);
  if (left) {
    const missing = MEMORY.filter((m) => !raw.includes(`- ${m}: ${DESC}`));
    restored = raw.slice(0, left.index) + missing.map((m) => `\n- ${m}: ${DESC}`).join('') + raw.slice(left.index + left[0].length);
  }
  const pack = restored.split(f.root).join(PRODUCTION_HIVE_ROOT).split(f.scratch).join(PRODUCTION_SCRATCH).split(f.home).join(PRODUCTION_HOME);
  for (const g of Object.values(AGENT_GUARDS)) assert.ok(pack.includes(g.promptLine), 'guard promptLine kept');
  for (const m of MEMORY) assert.ok(pack.includes(`- ${m}: ${DESC}`), `pointer for ${m} in all three index forms`);
  // No prior holder in this fixture; add the longest realistic PRIOR ASSIGNEE line.
  const prior = priorAssigneeLine({ holder: 'bulbasaur-muek49ok', branch: 'bulbasaur/task-20261208223700-2472' });
  const size = pack.length + 1 + prior.length;
  assert.ok(size <= WORKER_PACK_CAP, `the real worker pack is ${size} chars, cap ${WORKER_PACK_CAP}`);
});
