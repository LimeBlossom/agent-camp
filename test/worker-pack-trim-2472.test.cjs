'use strict';

/**
 * Card 2472: a worker's fixed starting context carries only what its card's step kind can use.
 * The manifest (<hive>/context-manifest.json) now also keys custom agent types, MCP servers and
 * extra disallowed tools by work kind, and the pack's SUBAGENTS line is short.
 *
 * Unit API (src/main/contextPack.ts), on top of the card-keyed-context API:
 *   KindLayer gains agents: string[], mcp: string[], disallowedTools: string[] (each defaults []).
 *   omit gains agents: string[] (user agent files deliberately kept from every worker).
 *   manifestLint(manifest, { skills, memory, agents? }) fails on a ~/.claude/agents file that is in no kind and not omitted.
 *   BUILTIN_SKILLS_OFF: ['dataviz','claude-api','claude-approvals','update-config','code-review'], off for every worker unless the layer tags one.
 *   workerSkillOverrides(layer, userSkills, syncedSkills?) -> claudeSkillOverrides over userSkills + BUILTIN_SKILLS_OFF + 'anthropic-skills:<name>' for every synced name the layer does not tag.
 *   JAILED_USELESS_TOOLS: tools a jailed worker cannot use (WebFetch, WebSearch, Cron*, NotebookEdit, EnterWorktree).
 *   workerDisallowedTools({ layer, userAgents, jailed }) -> string[]: the base list the launch already
 *     passes, the layer's disallowedTools, 'Agent(<name>)' for every user agent the layer does not list
 *     (the supported way to hide a user agent: a deny rule on the Agent tool), and JAILED_USELESS_TOOLS when jailed.
 *   workerMcpServers(layer, servers) -> only the servers the layer lists (agent-configured ones are listed per kind).
 *   subagentsLine(engine: 'claude' | 'codex') -> the SUBAGENTS pack line, at most SUBAGENTS_LINE_CAP chars.
 *   WORKER_PACK_CAP: chars the whole worker pack (core + kind layer memory lines) may hold.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
// Read before load-ts swaps HOME for a throwaway one and drops HIVE_ROOT: these tests only read the live config.
const REAL_HOME = os.homedir();
const HIVE = process.env.HIVE_ROOT || path.join(REAL_HOME, 'HarnessAgents', 'hive');
const loadTs = require('../test-support/load-ts.cjs');

const cp = loadTs('src/main/contextPack.ts');
const { WORK_KINDS } = loadTs('src/shared/workKind.ts');
const { AGENT_GUARDS } = loadTs('src/main/agentGuard.ts');

// The manifest names Lime's own memory files, so it lives only in the hive, never in this public repo.
const hasRealManifest = fs.existsSync(path.join(HIVE, cp.CONTEXT_MANIFEST_FILE));
const realManifest = () => cp.readContextManifest(HIVE);
const USER_AGENTS = ['code-investigator', 'kaguya-critic', 'ui-expert', 'unity-specialist'];

const M = {
  kinds: {
    code: { memory: [], skills: ['test-scope'], agents: ['code-investigator'], mcp: ['camp_helper'], disallowedTools: ['SendMessage'] },
    'image-making': { memory: [], skills: ['screenshot-review'], agents: ['ui-expert'], mcp: [] }
  },
  omit: { memory: [], skills: [], agents: ['kaguya-critic', 'unity-specialist'] }
};

test('the manifest reader defaults agents, mcp and disallowedTools to empty lists', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-2472-'));
  try {
    fs.writeFileSync(path.join(dir, 'context-manifest.json'), JSON.stringify({ kinds: { code: { memory: [], skills: [] } } }));
    const m = cp.readContextManifest(dir);
    assert.deepEqual(m.kinds.code.agents, []);
    assert.deepEqual(m.kinds.code.mcp, []);
    assert.deepEqual(m.kinds.code.disallowedTools, []);
    assert.deepEqual(m.omit.agents, []);
    fs.writeFileSync(path.join(dir, 'context-manifest.json'), JSON.stringify({ kinds: { code: { memory: [], skills: [], agents: 'x' } } }));
    assert.throws(() => cp.readContextManifest(dir), /agents/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('manifestLint fails when a user agent file is in no kind and not omitted', () => {
  const have = { skills: ['test-scope', 'screenshot-review'], memory: [], agents: [...USER_AGENTS, 'brand-new-agent'] };
  const problems = cp.manifestLint(M, have);
  assert.equal(problems.length, 1, problems.join('\n'));
  assert.match(problems[0], /brand-new-agent/);
  assert.deepEqual(cp.manifestLint(M, { ...have, agents: USER_AGENTS }), []);
});

test('manifestLint fails on an agent the manifest names but no file has', () => {
  const problems = cp.manifestLint(M, { skills: ['test-scope', 'screenshot-review'], memory: [], agents: ['code-investigator'] });
  assert.ok(problems.some((p) => /ui-expert/.test(p)), problems.join('\n'));
});

test('workerSkillOverrides also turns off the built-in skills no worker uses', () => {
  const o = cp.workerSkillOverrides(M.kinds.code, ['test-scope', 'screenshot-review']);
  assert.deepEqual(o, { 'screenshot-review': 'off', dataviz: 'off', 'claude-api': 'off', 'claude-approvals': 'off', 'update-config': 'off', 'code-review': 'off' });
  assert.deepEqual([...cp.BUILTIN_SKILLS_OFF].sort(), ['claude-api', 'claude-approvals', 'code-review', 'dataviz', 'update-config']);
});

test('workerSkillOverrides turns off synced skills unless tagged, keeps a tagged builtin on, never touches workflow-authoring', () => {
  const layer = { ...M.kinds.code, skills: ['test-scope', 'code-review', 'docs', 'anthropic-skills:pdf'] };
  const o = cp.workerSkillOverrides(layer, ['test-scope'], ['docs', 'pdf', 'xlsx']);
  assert.equal(o['anthropic-skills:xlsx'], 'off');
  assert.equal(o['anthropic-skills:docs'], undefined, 'a bare tag keeps the synced skill');
  assert.equal(o['anthropic-skills:pdf'], undefined, 'a prefixed tag keeps the synced skill');
  assert.equal(o['code-review'], undefined, 'a layer-tagged builtin is never turned off');
  assert.equal(o.dataviz, 'off');
  const plain = cp.workerSkillOverrides(M.kinds.code, [], ['xlsx']);
  assert.equal(plain['code-review'], 'off');
  assert.deepEqual(cp.workerSkillOverrides(M.kinds.code, ['a']).a, 'off');
  assert.ok(!('workflow-authoring' in o) && !('workflow-authoring' in plain));
  assert.ok(!cp.BUILTIN_SKILLS_OFF.includes('workflow-authoring'));
});

test('workerDisallowedTools hides every user agent the kind layer does not list', () => {
  const d = cp.workerDisallowedTools({ layer: M.kinds.code, userAgents: USER_AGENTS, jailed: false });
  assert.ok(!d.includes('Agent(code-investigator)'), 'a listed agent stays');
  for (const a of ['kaguya-critic', 'ui-expert', 'unity-specialist']) assert.ok(d.includes(`Agent(${a})`), a);
  assert.ok(d.includes('SendMessage'), "the layer's own disallowedTools ride along");
  for (const t of ['Artifact', 'SendFeedback', 'AskUserQuestion', 'ScheduleWakeup', 'ReportFindings']) assert.ok(d.includes(t), `base ${t}`);
});

test('an empty-agents layer denies the whole Agent tool and Workflow; a layer with agents denies the others by name', () => {
  const none = cp.workerDisallowedTools({ layer: { ...M.kinds.code, agents: [] }, userAgents: USER_AGENTS, jailed: false });
  assert.ok(none.includes('Agent') && none.includes('Workflow'));
  assert.ok(!none.some((t) => t.startsWith('Agent(')), 'no per-name entries');
  const one = cp.workerDisallowedTools({ layer: M.kinds.code, userAgents: USER_AGENTS, jailed: false });
  assert.ok(!one.includes('Agent'), 'a layer listing an agent keeps the Agent tool');
  assert.ok(one.includes('Workflow'));
  for (const a of ['kaguya-critic', 'ui-expert', 'unity-specialist']) assert.ok(one.includes(`Agent(${a})`), a);
  const net = cp.workerDisallowedTools({ layer: { ...M.kinds.code, agents: [] }, userAgents: USER_AGENTS, jailed: false, network: true });
  assert.ok(!net.includes('Agent'), 'a network card keeps the Agent tool: web-fetch reads pages through it');
  assert.ok(net.includes('Agent(ui-expert)'), 'and still hides the user agents by name');
  for (const a of cp.BUILTIN_AGENT_TYPES) assert.ok(net.includes(`Agent(${a})`), `a network card hides the built-in ${a}`);
  assert.ok(!net.includes('Agent(web-fetch)'), 'web-fetch is the one type a network card keeps');
  assert.ok(!one.some((t) => cp.BUILTIN_AGENT_TYPES.some((a) => t === `Agent(${a})`)), 'a layer that lists agents keeps the built-ins');
});

test('an unjailed worker keeps WebFetch/WebSearch; a jailed one drops them and the jail-useless tools', () => {
  const open = cp.workerDisallowedTools({ layer: M.kinds.code, userAgents: [], jailed: false });
  const jailed = cp.workerDisallowedTools({ layer: M.kinds.code, userAgents: [], jailed: true });
  for (const t of ['WebFetch', 'WebSearch', 'CronCreate', 'CronDelete', 'CronList', 'NotebookEdit', 'EnterWorktree']) {
    assert.ok(!open.includes(t), `unjailed keeps ${t}`);
    assert.ok(jailed.includes(t), `jailed drops ${t}`);
    assert.ok(cp.JAILED_USELESS_TOOLS.includes(t), `${t} is a named constant`);
  }
  assert.equal(new Set(jailed).size, jailed.length, 'no duplicates');
});

test('each kind gets its own agent, MCP and tool sets', () => {
  const img = cp.kindLayer(M, 'image-making');
  assert.ok(cp.workerDisallowedTools({ layer: img, userAgents: USER_AGENTS, jailed: false }).includes('Agent(code-investigator)'));
  assert.ok(!cp.workerDisallowedTools({ layer: img, userAgents: USER_AGENTS, jailed: false }).includes('Agent(ui-expert)'));
  const servers = { camp_helper: { command: 'x' }, blender: { command: 'y' } };
  assert.deepEqual(Object.keys(cp.workerMcpServers(M.kinds.code, servers)), ['camp_helper']);
  assert.deepEqual(cp.workerMcpServers(img, servers), {});
  // The agent's own workspace switch wins over the kind default.
  assert.deepEqual(Object.keys(cp.workerMcpServers(img, servers, ['blender'])), ['blender']);
});

test('SUBAGENTS is the rule plus one line of how, for both engines', () => {
  for (const engine of ['claude', 'codex']) {
    const s = cp.subagentsLine(engine);
    assert.ok(s.length <= cp.SUBAGENTS_LINE_CAP, `${engine}: ${s.length} chars`);
    assert.match(s, /^SUBAGENTS/);
    assert.match(s, /bulk reading/);
    assert.match(s, /judgment/);
  }
  assert.ok(cp.SUBAGENTS_LINE_CAP <= 450, 'was 4.3k chars of text across the section');
  assert.match(cp.subagentsLine('codex'), /claude_helper/);
});

test('the real manifest: no Lime persona agent reaches any worker, and nothing is untagged', { skip: !hasRealManifest && 'no hive manifest on this machine' }, () => {
  const m = realManifest();
  const agentsDir = path.join(REAL_HOME, '.claude', 'agents');
  const files = fs.existsSync(agentsDir) ? fs.readdirSync(agentsDir).filter((n) => n.endsWith('.md')).map((n) => n.slice(0, -3)) : [];
  for (const k of Object.keys(m.kinds)) assert.deepEqual(m.kinds[k].agents, [], `kind ${k} lists no persona agent`);
  for (const a of files) assert.ok(m.omit.agents.includes(a), `agent ${a} is omitted`);
  for (const k of WORK_KINDS) assert.deepEqual(cp.kindLayer(m, k).mcp, [], `kind ${k} has no blender or other user MCP`);
});

// The real Claude worker pack against WORKER_PACK_CAP, and the per-kind sets on the launch path,
// are checked in CI by test/worker-launch-trim-2472.test.cjs.

function packFixture(n, desc) {
  const files = Array.from({ length: n }, (_, i) => `feedback_rule_${String(i).padStart(3, '0')}.md`);
  const index = files.map((f) => `- [${f}](${f}) - ${desc}`).join('\n');
  return { files, index, layer: { memory: files, skills: [], agents: [], mcp: [], disallowedTools: [] } };
}

test('buildPack drops pointer lines from the end to fit WORKER_PACK_CAP and says how many it left out', () => {
  const { index, layer } = packFixture(60, 'x'.repeat(100));
  const core = 'CORE-START ' + 'c'.repeat(11_000) + ' CORE-END';
  const volatile = 'VOLATILE-START ' + 'v'.repeat(600) + ' VOLATILE-END';
  let reported = 0;
  const pack = cp.buildPack({ core, layer, memoryIndex: index, memoryDir: '/mem', volatile, onOverCap: () => { reported++; } });
  assert.ok(pack.length <= cp.WORKER_PACK_CAP, String(pack.length));
  assert.equal(reported, 0, 'a pack that fits is not reported');
  assert.ok(pack.startsWith(core + '\n\n'), 'core whole and first');
  assert.ok(pack.endsWith('\n\n' + volatile), 'volatile whole and last');
  const pointers = pack.split('\n').filter((l) => l.startsWith('- feedback_rule_'));
  const m = /- (\d+) more pointers left out to fit the pack; MEMORY\.md in \/mem lists them\./.exec(pack);
  assert.ok(m, 'the left-out line is present');
  assert.equal(pointers.length + Number(m[1]), 60, 'kept plus left out is every pointer');
  assert.ok(pointers.length > 0 && Number(m[1]) > 0);
  assert.deepEqual(pointers.map((l) => l.split(':')[0]), Array.from({ length: pointers.length }, (_, i) => `- feedback_rule_${String(i).padStart(3, '0')}.md`), 'the first pointers are the ones kept');
  assert.ok(pack.indexOf('left out') > pack.lastIndexOf('- feedback_rule_'), 'the line ends the block');
  assert.ok(pack.length + 100 > cp.WORKER_PACK_CAP, 'it kept as many pointers as fit');
});

test('buildPack output for a set that fits is unchanged: no left-out line, same text as before', () => {
  const { files, index, layer } = packFixture(5, 'short description');
  const lines = cp.memoryLines(index, files).map(cp.memoryPointer);
  const expected = ['CORE', `MEMORY for this step (/mem; read a file when its line applies):\n${lines.join('\n')}`, 'VOL'].join('\n\n');
  assert.equal(cp.buildPack({ core: 'CORE', layer, memoryIndex: index, memoryDir: '/mem', volatile: ' VOL ' }), expected);
  assert.equal(cp.buildPack({ core: 'CORE', layer: { ...layer, memory: [] }, memoryIndex: index }), 'CORE');
});

test('buildPack keeps core and volatile whole and reports when they alone exceed the cap', () => {
  const { index, layer } = packFixture(5, 'short description');
  const core = 'C'.repeat(12_000);
  const volatile = 'V'.repeat(3_000);
  const seen = [];
  const pack = cp.buildPack({ core, layer, memoryIndex: index, volatile, onOverCap: (n) => seen.push(n) });
  assert.equal(pack, core + '\n\n' + volatile, 'both whole, no pointer block');
  assert.deepEqual(seen, [pack.length]);
});
