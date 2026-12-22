'use strict';

require('../test-support/fixture-identity.cjs');

/**
 * The worker pack (--append-system-prompt, Codex AGENTS.md) is byte-identical for every worker of one
 * provider on one hive, so the prompt cache is shared. What is per agent or per card (identity, workspace,
 * Unity and tools lines, memory pointers, prior assignee) is the seat, typed at the top of the session's
 * first message. A launch that types no seat gets the full per-agent pack.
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
const { VISUAL_CHECK_TIERS } = loadTs('src/shared/workKind.ts');
const { priorAssigneeLine } = loadTs('src/main/cardClone.ts');

const CODE_LINE = '- [feedback_no_magic_numbers.md](feedback_no_magic_numbers.md) - Named constants, not magic numbers';
const ART_LINE = '- [feedback_engine_capture_is_the_last_step.md](feedback_engine_capture_is_the_last_step.md) - When iterating on an art look';
const CODE_POINTER = '- feedback_no_magic_numbers.md: Named constants, not magic numbers';
const ART_POINTER = '- feedback_engine_capture_is_the_last_step.md: When iterating on an art look';
const UNITY_MARK = 'UNITY: harness only';
const RESUME_LINE = 'Camp restarted onto abc1234 at 10:00 CST. Continue card wwr-x.';

const sh = (cwd, ...args) => String(execFileSync('git', args, { cwd, stdio: 'pipe' })).trim();
const promptOf = (inj) => inj.args[inj.args.indexOf('--append-system-prompt') + 1];

function setEnv(t, vars) {
  for (const [k, v] of Object.entries(vars)) {
    const was = process.env[k];
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
    t.after(() => { if (was === undefined) delete process.env[k]; else process.env[k] = was; });
  }
}

function floor(t) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'md-shared-pack-')));
  t.after(() => rmTree(base));
  const home = path.join(base, 'user');
  setEnv(t, { HOME: home, USERPROFILE: home, MD_HIVE_SCRATCH_ROOT: path.join(base, 'scratch'), CLAUDE_CONFIG_DIR: undefined, CODEX_HOME: undefined });
  assert.equal(os.homedir(), home, 'home redirect failed; aborting before touching the real home');
  const w = (rel, text) => { const p = path.join(base, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); };
  w('user/.claude/memory/MEMORY.md', ['# Memory Index', CODE_LINE, ART_LINE, ''].join('\n'));
  const vaultHome = path.join(base, 'Vault');
  fs.mkdirSync(vaultHome, { recursive: true });
  const repo = path.join(base, 'GameDev', 'Game');
  fs.mkdirSync(repo, { recursive: true });
  sh(repo, 'init', '-q', '-b', 'master');
  fs.writeFileSync(path.join(repo, 'README.md'), 'x\n');
  sh(repo, 'add', 'README.md');
  sh(repo, 'commit', '-q', '-m', 'base');
  const hive = new HiveManager(() => path.join(base, 'harness'));
  hive.ensureHive();
  const root = hive.root();
  fs.writeFileSync(path.join(root, 'projects.json'), JSON.stringify([{ name: 'WWR', repo, base: 'master' }]));
  fs.writeFileSync(path.join(root, 'context-manifest.json'), JSON.stringify({
    kinds: {
      code: { memory: ['feedback_no_magic_numbers.md'], skills: [] },
      'image-making': { memory: ['feedback_engine_capture_is_the_last_step.md'], skills: [] }
    },
    omit: { memory: [], skills: [] }
  }));
  const setCards = (cards) => fs.writeFileSync(path.join(root, 'tasks.json'), JSON.stringify({ tasks: cards }));
  return { base, home, root, hive, vaultHome, setCards };
}

const A = { id: 'bulb-1', name: 'Bulb' };
const B = { id: 'pip-2', name: 'Pip' };
const metaOf = (who, provider) => ({ ...who, provider });
const cardFor = (who, kind) => ({ id: `wwr-${who.id}`, title: 'Strip', project: 'WWR', status: 'doing', assignee: who.id, kind });

/** Two workers on one hive: different name, id, workspace, kind layer and Unity capability. */
async function twoWorkers(t, provider) {
  const f = floor(t);
  f.setCards([cardFor(A, 'code'), cardFor(B, 'image-making')]);
  f.hive.setRuntimeInfo({ version: '9.9.9', packaged: false });
  await f.hive.ensureAgent({ ...metaOf(A, provider), cwd: f.vaultHome });
  f.hive.setWorkspace(A.id, { unity: true });
  const a = await f.hive.ensureAgent({ ...metaOf(A, provider), cwd: f.vaultHome });
  const b = await f.hive.ensureAgent({ ...metaOf(B, provider), cwd: f.vaultHome });
  return { f, a, b };
}

const assertAgentFree = (pack, who, f, label) => {
  assert.ok(!new RegExp(`\\b${who.name}\\b`).test(pack), `${label}: name ${who.name} in the shared pack`);
  assert.ok(!pack.includes(who.id), `${label}: id ${who.id} in the shared pack`);
  assert.ok(!pack.includes(f.hive.agentDir(who.id)), `${label}: workspace of ${who.id} in the shared pack`);
};

test('claude: two different workers get the same shared pack, with nothing per agent in it', async (t) => {
  const { f, a, b } = await twoWorkers(t, 'claude');
  assert.strictEqual(promptOf(a), promptOf(b));
  for (const who of [A, B]) assertAgentFree(promptOf(a), who, f, 'claude');
  assert.ok(promptOf(a).includes('<workspace>'), 'the pack names the workspace by its placeholder');
  assert.ok(promptOf(a).includes(path.join('<workspace>', 'memory.md')), 'paths use the placeholder with native separators');
  assert.ok(promptOf(a).includes(VISUAL_CHECK_TIERS));
  assert.ok(promptOf(a).includes('END OF TURN:'));
  assert.ok(promptOf(a).includes('RUNNING BUILD:'));
  assert.ok(!promptOf(a).includes(UNITY_MARK), 'the Unity line is in the seat');
  assert.ok(!promptOf(a).includes('MEMORY for this step'), 'the pointers are in the seat');
  assert.ok(!/\$AGENT_DIR|%AGENT_DIR%/.test(promptOf(a)), 'never shell syntax for the workspace variable');
  assert.ok(/AGENT_DIR environment variable \(your id and name are in AGENT_ID and AGENT_NAME\)/.test(promptOf(a)), 'a session that lost its first message can still find its seat');
});

test('claude: each worker\'s seat carries its own identity, workspace, pointers and Unity line', async (t) => {
  const { f, a, b } = await twoWorkers(t, 'claude');
  const seatA = a.kickoff, seatB = b.kickoff;
  assert.ok(seatA.startsWith(`You are "Bulb" (bulb-1)`), seatA.slice(0, 80));
  assert.ok(seatB.startsWith(`You are "Pip" (pip-2)`), seatB.slice(0, 80));
  assert.ok(seatA.includes(`Your private workspace (<workspace>) is ${f.hive.agentDir(A.id)}`));
  assert.ok(seatB.includes(`Your private workspace (<workspace>) is ${f.hive.agentDir(B.id)}`));
  assert.ok(path.isAbsolute(f.hive.agentDir(A.id)));
  assert.ok(seatA.includes(CODE_POINTER) && !seatA.includes(ART_POINTER));
  assert.ok(seatB.includes(ART_POINTER) && !seatB.includes(CODE_POINTER));
  assert.ok(seatA.includes(UNITY_MARK) && seatA.includes(path.join(f.hive.agentDir(A.id), 'unity-requests')));
  assert.ok(!seatB.includes(UNITY_MARK));
  assert.ok(!seatA.includes('PRIOR ASSIGNEE') && !seatB.includes('PRIOR ASSIGNEE'));
  assert.ok(/TOOLS YOU HAVE/.test(seatA) && /TOOLS YOU HAVE/.test(seatB), 'the tools line is in the seat');
  assert.ok(!/TOOLS YOU HAVE/.test(promptOf(a)));
  assert.ok(seatA.includes('Task `wwr-bulb-1`') || seatA.includes('wwr-bulb-1'), 'the start text follows the seat');
});

test('workerPack: shared pack strictly equal for two workers, one with a prior assignee and tools line', async (t) => {
  const f = floor(t);
  const layers = { code: { memory: ['feedback_no_magic_numbers.md'], skills: [], agents: [], mcp: [], disallowedTools: [] }, art: { memory: ['feedback_engine_capture_is_the_last_step.md'], skills: [], agents: [], mcp: [], disallowedTools: [] } };
  const prior = { holder: 'old-9', branch: 'old-9/wwr-x' };
  const pack = (who, layer, tools, work) => f.hive.workerPack(metaOf(who, 'claude'), f.hive.agentDir(who.id), f.root, {}, tools, { layer, ...work }, true);
  const a = pack(A, layers.code, 'TOOLS A', { prior });
  const b = pack(B, layers.art, 'TOOLS B', {});
  assert.strictEqual(a.pack, b.pack);
  assert.ok(!a.pack.includes('TOOLS A') && !a.pack.includes('old-9') && !a.pack.includes('PRIOR ASSIGNEE'));
  assert.ok(a.seat.includes('TOOLS A') && a.seat.includes(priorAssigneeLine(prior)));
  assert.ok(b.seat.includes('TOOLS B') && !b.seat.includes('PRIOR ASSIGNEE'));
  assert.ok(a.seat.indexOf(CODE_POINTER) < a.seat.indexOf('PRIOR ASSIGNEE'), 'pointers, then the prior-assignee line');
  const full = f.hive.workerPack(metaOf(A, 'claude'), f.hive.agentDir(A.id), f.root, {}, 'TOOLS A', { layer: layers.code, prior }, false);
  assert.equal(full.seat, '');
  assert.ok(full.pack.includes(`You are "Bulb" (bulb-1)`) && full.pack.includes('TOOLS A') && full.pack.includes(CODE_POINTER) && full.pack.includes('PRIOR ASSIGNEE'));
});

test('injectedPromptParts: .all is still the per-agent prompt; a section override gets placeholders in the shared pack', (t) => {
  const f = floor(t);
  fs.mkdirSync(path.join(f.root, 'prompts', 'sections'), { recursive: true });
  fs.writeFileSync(path.join(f.root, 'prompts', 'sections', 'guardrailsLine.md'), 'Guardrails for {{name}} ({{id}}) in {{dir}}.');
  const dir = f.hive.agentDir(A.id);
  const parts = f.hive.injectedPromptParts(metaOf(A, 'claude'), dir, f.root, false, false, undefined, 'TOOLS A');
  assert.ok(parts.all.includes(`You are "Bulb" (bulb-1), an autonomous agent`));
  assert.ok(parts.all.includes(`Your private workspace is ${dir}.`));
  assert.ok(parts.all.includes('Guardrails for Bulb (bulb-1) in ' + dir));
  const shared = parts.shared.stable + parts.shared.volatile;
  assert.ok(shared.includes('Guardrails for <name> (<id>) in <workspace>.'));
  assert.ok(!shared.includes('Bulb') && !shared.includes('bulb-1') && !shared.includes(dir) && !shared.includes('TOOLS A'));
});

test('claude: a resume prompt is typed after the seat', async (t) => {
  const f = floor(t);
  f.setCards([cardFor(A, 'code')]);
  const inj = await f.hive.ensureAgent({ ...metaOf(A, 'claude'), cwd: f.vaultHome }, { resumePrompt: RESUME_LINE });
  assert.ok(inj.kickoff.startsWith(`You are "Bulb" (bulb-1)`));
  assert.ok(inj.kickoff.includes(CODE_POINTER));
  assert.ok(inj.kickoff.endsWith(`\n\n${RESUME_LINE}`));
  assert.ok(!promptOf(inj).includes('bulb-1'));
});

test('claude: a launch that types no seat gets the full per-agent pack (no work to type, or a plain resume)', async (t) => {
  const f = floor(t);
  f.setCards([]);
  const idle = await f.hive.ensureAgent({ ...metaOf(A, 'claude'), cwd: f.vaultHome });
  assert.equal(idle.kickoff, undefined, 'mail alone types nothing');
  const dir = f.hive.agentDir(A.id);
  assert.ok(promptOf(idle).includes(`You are "Bulb" (bulb-1)`));
  assert.ok(promptOf(idle).includes(`Your private workspace is ${dir}.`));
  assert.ok(promptOf(idle).includes(path.join(dir, 'memory.md')));
  assert.ok(promptOf(idle).includes('TOOLS YOU HAVE'));

  f.setCards([cardFor(A, 'code')]);
  const plain = await f.hive.ensureAgent({ ...metaOf(A, 'claude'), cwd: f.vaultHome }, { plainResume: true });
  assert.ok(promptOf(plain).includes(`You are "Bulb" (bulb-1)`) && promptOf(plain).includes(CODE_POINTER), 'main types no kickoff on a plain resume');
  assert.ok(!plain.kickoff.startsWith('You are "Bulb"'), 'no seat is typed as well');
});

test('codex: AGENTS.md holds the shared pack and then the seat, and the shared part matches across workers', async (t) => {
  const { f, a, b } = await twoWorkers(t, 'codex');
  const md = (inj) => fs.readFileSync(path.join(inj.env.CODEX_HOME, 'AGENTS.md'), 'utf8');
  const [mdA, mdB] = [md(a), md(b)];
  const sharedA = mdA.slice(0, mdA.indexOf('You are "Bulb"')).trimEnd();
  const sharedB = mdB.slice(0, mdB.indexOf('You are "Pip"')).trimEnd();
  assert.ok(sharedA.length > 1000);
  assert.strictEqual(sharedA, sharedB);
  assert.ok(sharedA.includes(VISUAL_CHECK_TIERS) && sharedA.includes('<workspace>'));
  assert.ok(mdA.includes(`Your private workspace (<workspace>) is ${f.hive.agentDir(A.id)}`));
  assert.ok(mdA.includes(CODE_POINTER) && mdA.includes(UNITY_MARK));
  assert.ok(mdB.includes(ART_POINTER) && !mdB.includes(UNITY_MARK));
  assert.equal(a.kickoff, undefined, 'a Codex worker is not typed a kickoff; its first prompt is the work');
});
