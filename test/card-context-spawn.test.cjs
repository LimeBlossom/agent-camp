'use strict';

require('../test-support/fixture-identity.cjs');

/**
 * camp-card-keyed-context steps 3 and 6, through HiveManager.ensureAgent (the spawn path for
 * both engines; spec: vault Software Design/Card-Keyed Starting Context.md, Design 1, 4, 5).
 *
 * Step 3: at spawn the harness creates the card project's clone, a git worktree of the
 * project's repo under <scratch>/<agentId>/ on branch <agent name>/<card id> off the entry's
 * base, and returns it as SpawnInjection.cwd for the CLI to start in. A card on a repo-less
 * project, and a spawn with no card, start in <scratch>/<agentId>. A card whose project has no
 * projects.json entry fails the spawn loudly. The Boss is untouched.
 *
 * Step 6: the pack (core + the current step's kind layer) reaches each engine natively.
 * Codex: <CODEX_HOME>/AGENTS.md is a plain file holding the pack, rewritten on every spawn;
 * config.toml names CLAUDE.md as a project doc and copies no SessionStart inject hook; the
 * skills dir links only the kind's skills. Claude: --settings carries claudeMdExcludes for
 * the global CLAUDE.md and rules (proven in step 1), autoMemoryEnabled false and skillOverrides;
 * the pack rides in --append-system-prompt. Both get HIVE_PACK=1 so the user's SessionStart
 * inject hooks can stand down.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { logText } = require('../test-support/hive-log.cjs');

const electron = require.resolve('electron');
require.cache[electron] = {
  id: electron, filename: electron, loaded: true,
  exports: { Notification: class { show() {} static isSupported() { return false; } } }
};

const { HiveManager } = loadTs('src/main/hive.ts');
const { watchSessionFolders } = loadTs('src/main/worktreeGuard.ts');
const { poolClaimReleasePatch } = loadTs('src/main/poolWakeRetry.ts');
const { computeWaitingOn, isCardBlocked } = loadTs('src/shared/waitingOn.ts');
const { buildCore, CORE_CAP } = loadTs('src/main/contextPack.ts');
const { AGENT_GUARDS } = loadTs('src/main/agentGuard.ts');
const { VISUAL_CHECK_TIERS } = loadTs('src/shared/workKind.ts');

/** The core embeds the hive root path several times, so its length moves with the temp dir.
 *  The cap is checked with the root swapped for the production-length one. */
const PRODUCTION_HIVE_ROOT = `/${'h'.repeat(35)}`;

const CODE_LINE = '- [feedback_no_magic_numbers.md](feedback_no_magic_numbers.md) - Named constants, not magic numbers';
const ART_LINE = '- [feedback_engine_capture_is_the_last_step.md](feedback_engine_capture_is_the_last_step.md) - When iterating on an art look';
// The pack carries each index line as a short pointer (card 2472).
const CODE_POINTER = '- feedback_no_magic_numbers.md: Named constants, not magic numbers';
const ART_POINTER = '- feedback_engine_capture_is_the_last_step.md: When iterating on an art look';

const sh = (cwd, ...args) => String(execFileSync('git', args, { cwd, stdio: 'pipe' })).trim();

function setEnv(t, vars) {
  for (const [k, v] of Object.entries(vars)) {
    const was = process.env[k];
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
    t.after(() => { if (was === undefined) delete process.env[k]; else process.env[k] = was; });
  }
}

/** A floor with one GT-like repo, a vault-like home folder for the agent, and user-level
 *  Claude/Codex files whose sentinels must not reach a worker. */
function floor(t) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'md-cardctx-spawn-')));
  t.after(() => rmTree(base));
  const home = path.join(base, 'user');
  const harness = path.join(base, 'harness');
  const scratch = path.join(base, 'scratch');
  setEnv(t, { HOME: home, USERPROFILE: home, MD_HIVE_SCRATCH_ROOT: scratch, CLAUDE_CONFIG_DIR: undefined, CODEX_HOME: undefined });
  assert.equal(os.homedir(), home, 'home redirect failed; aborting before touching the real home');

  const w = (rel, text) => { const p = path.join(base, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); return p; };
  w('user/.claude/CLAUDE.md', 'GLOBAL-SENTINEL: push after committing.\n');
  w('user/.claude/rules/structural-fixes.md', 'RULES-SENTINEL\n');
  w('user/.claude/memory/MEMORY.md', ['# Memory Index (Global)', 'INDEX-HEADER-SENTINEL', CODE_LINE, ART_LINE, ''].join('\n'));
  w('user/.claude/memory/feedback_no_magic_numbers.md', 'MEMORY-BODY-SENTINEL\n');
  w('user/.claude/memory/feedback_engine_capture_is_the_last_step.md', 'MEMORY-BODY-SENTINEL\n');
  w('user/.claude/skills/test-scope/SKILL.md', '---\nname: test-scope\ndescription: scope tests\n---\nSKILL-BODY-SENTINEL\n');
  w('user/.claude/skills/screenshot-review/SKILL.md', '---\nname: screenshot-review\ndescription: review shots\n---\nSKILL-BODY-SENTINEL\n');
  w('user/.claude/settings.json', JSON.stringify({ hooks: {
    SessionStart: [{ hooks: [{ type: 'command', command: 'bash "$HOME/.claude/hooks/inject-machine-identity.sh" SessionStart' }] }],
    PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'bash "$HOME/.claude/hooks/git-guard.sh"' }] }]
  } }));
  w('user/.codex/AGENTS.md', 'HOUSE-RULES-SENTINEL\n');

  w('Vault/CLAUDE.md', 'VAULT-SENTINEL\n');
  const vaultHome = path.join(base, 'Vault', 'Software Design');
  fs.mkdirSync(vaultHome, { recursive: true });

  const repo = path.join(base, 'GameDev', 'GravityTactics');
  fs.mkdirSync(repo, { recursive: true });
  sh(repo, 'init', '-q', '-b', 'master');
  fs.writeFileSync(path.join(repo, 'CLAUDE.md'), 'GT-SENTINEL\n');
  sh(repo, 'add', 'CLAUDE.md');
  sh(repo, 'commit', '-q', '-m', 'GT base');

  const hive = new HiveManager(() => harness);
  hive.ensureHive();
  const root = hive.root();
  fs.writeFileSync(path.join(root, 'projects.json'), JSON.stringify([
    { name: 'WWR', repo, base: 'master' },
    { name: 'Rulings', repo: null }
  ]));
  fs.writeFileSync(path.join(root, 'context-manifest.json'), JSON.stringify({
    kinds: {
      code: { memory: ['feedback_no_magic_numbers.md'], skills: ['test-scope'] },
      'image-making': { memory: ['feedback_engine_capture_is_the_last_step.md'], skills: ['screenshot-review'] }
    },
    omit: { memory: [], skills: [] }
  }));
  const setCards = (cards) => fs.writeFileSync(path.join(root, 'tasks.json'), JSON.stringify({ tasks: cards }));
  return { base, home, root, scratch, repo, vaultHome, hive, setCards };
}

/** Every CLAUDE.md Claude Code (and Codex, through project_doc_fallback_filenames) would load
 *  walking up from cwd. */
function claudeMdChain(cwd) {
  const out = [];
  for (let d = cwd; ; d = path.dirname(d)) {
    const f = path.join(d, 'CLAUDE.md');
    if (fs.existsSync(f)) out.push(fs.readFileSync(f, 'utf8'));
    if (path.dirname(d) === d) return out.join('\n');
  }
}

const artCard = (over = {}) => ({
  id: 'wwr-x', title: 'Fuzzclaw strip', project: 'WWR', status: 'doing', assignee: 'bulb-1',
  steps: [{ title: 'tests', kind: 'code' }, { title: 'export strip', kind: 'image-making' }],
  testsReady: { branch: 'bulb/wwr-x', head: 'abc1234' }, ...over
});
const codeCard = (over = {}) => ({ id: 'wwr-x', title: 'Fuzzclaw strip', project: 'WWR', status: 'doing', assignee: 'bulb-1', kind: 'code', ...over });
const agent = (provider) => ({ id: 'bulb-1', name: 'Bulb', provider });
const settingsOf = (inj) => JSON.parse(fs.readFileSync(inj.args[inj.args.indexOf('--settings') + 1], 'utf8'));
const promptOf = (inj) => inj.args[inj.args.indexOf('--append-system-prompt') + 1];

for (const provider of ['claude', 'codex']) {
  test(`${provider}: a WWR card's worker starts in a harness-made GT clone, loading GT's CLAUDE.md and not the vault's`, async (t) => {
    const f = floor(t);
    f.setCards([codeCard()]);
    const inj = await f.hive.ensureAgent({ ...agent(provider), cwd: f.vaultHome });
    assert.equal(typeof inj.cwd, 'string', 'SpawnInjection.cwd names where the CLI starts');
    assert.ok(inj.cwd.startsWith(path.join(f.scratch, 'bulb-1') + path.sep), `clone ${inj.cwd} sits under the agent's scratch`);
    assert.equal(sh(inj.cwd, 'rev-parse', '--abbrev-ref', 'HEAD'), 'bulb/wwr-x');
    assert.equal(sh(inj.cwd, 'rev-parse', 'HEAD'), sh(f.repo, 'rev-parse', 'master'), 'the clone starts at the entry\'s base');
    assert.equal(sh(f.repo, 'rev-parse', '--verify', 'bulb/wwr-x'), sh(f.repo, 'rev-parse', 'master'), 'a worktree: the branch is in the project repo for the merge');
    const chain = claudeMdChain(inj.cwd);
    assert.match(chain, /GT-SENTINEL/);
    assert.doesNotMatch(chain, /VAULT-SENTINEL/);
  });
}

test('Codex worker config trusts its spawn cwd and main repository', async (t) => {
  const f = floor(t);
  f.setCards([codeCard()]);
  const projectTable = (dir) => `[projects.${JSON.stringify(fs.realpathSync(dir))}]`;
  const mainTable = projectTable(f.repo);
  const otherTable = projectTable(f.vaultHome);
  const inherited = `${mainTable}\ntrust_level = "untrusted"\n\n${otherTable}\ntrust_level = "untrusted"\n`;
  const userConfig = path.join(f.home, '.codex', 'config.toml');
  fs.writeFileSync(userConfig, inherited);
  const inj = await f.hive.ensureAgent({ ...agent('codex'), cwd: f.vaultHome });
  const workerConfig = fs.readFileSync(path.join(inj.env.CODEX_HOME, 'config.toml'), 'utf8');
  for (const table of [projectTable(inj.cwd), mainTable]) {
    assert.ok(workerConfig.includes(`${table}\ntrust_level = "trusted"\n`), table);
    assert.equal(workerConfig.split(table).length - 1, 1, table);
  }
  assert.ok(workerConfig.includes(`${otherTable}\ntrust_level = "untrusted"\n`));
  assert.equal(fs.readFileSync(userConfig, 'utf8'), inherited);
});

test('a respawn on the same card reuses its clone and keeps uncommitted work', async (t) => {
  const f = floor(t);
  f.setCards([codeCard()]);
  const first = await f.hive.ensureAgent({ ...agent('claude'), cwd: f.vaultHome });
  fs.writeFileSync(path.join(first.cwd, 'wip.cs'), 'half done');
  const again = await f.hive.ensureAgent({ ...agent('claude'), cwd: f.vaultHome });
  assert.equal(again.cwd, first.cwd);
  assert.equal(fs.readFileSync(path.join(again.cwd, 'wip.cs'), 'utf8'), 'half done');
});

test('a card on a repo-less project, and a spawn with no card, start in the agent\'s scratch folder', async (t) => {
  const f = floor(t);
  f.setCards([codeCard({ id: 'rule-1', project: 'Rulings' })]);
  const ruling = await f.hive.ensureAgent({ ...agent('claude'), cwd: f.vaultHome });
  assert.equal(ruling.cwd, path.join(f.scratch, 'bulb-1'));
  assert.ok(fs.statSync(ruling.cwd).isDirectory());
  f.setCards([]);
  const idle = await f.hive.ensureAgent({ ...agent('claude'), cwd: f.vaultHome });
  assert.equal(idle.cwd, path.join(f.scratch, 'bulb-1'), 'mail with no card never starts in the home folder\'s project');
});

test('a spawn on a card whose project has no projects.json entry fails loudly', async (t) => {
  const f = floor(t);
  f.setCards([codeCard({ project: 'ChillSeekers' })]);
  await assert.rejects(f.hive.ensureAgent({ ...agent('claude'), cwd: f.vaultHome }), /ChillSeekers[\s\S]*projects\.json|projects\.json[\s\S]*ChillSeekers/);
});

test('claude worker: claude.ai-synced skills found on disk are turned off as anthropic-skills:<name>', async (t) => {
  const f = floor(t);
  sh(f.repo, 'branch', 'bulb/wwr-x');
  f.setCards([artCard()]);
  const synced = path.join(f.home, '.claude', 'skills', 'synced', 'some-id');
  for (const n of ['pdf', 'xlsx']) {
    fs.mkdirSync(path.join(synced, n), { recursive: true });
    fs.writeFileSync(path.join(synced, n, 'SKILL.md'), '---\nname: ' + n + '\n---\n');
  }
  fs.writeFileSync(path.join(f.home, '.claude', 'skills', 'synced', 'manifest.json'), '{}');
  const s = settingsOf(await f.hive.ensureAgent({ ...agent('claude'), cwd: f.vaultHome }));
  assert.equal(s.skillOverrides['anthropic-skills:pdf'], 'off');
  assert.equal(s.skillOverrides['anthropic-skills:xlsx'], 'off');
  assert.ok(!Object.keys(s.skillOverrides).includes('manifest.json'));
});

test('claude worker: settings exclude the global CLAUDE.md, rules and auto-memory, and turn off untagged skills', async (t) => {
  const f = floor(t);
  sh(f.repo, 'branch', 'bulb/wwr-x');
  f.setCards([artCard()]);
  fs.mkdirSync(path.join(f.home, '.claude', 'agents'), { recursive: true });
  fs.writeFileSync(path.join(f.home, '.claude', 'agents', 'zed-seat.md'), '---\nname: zed-seat\n---\n');
  const inj = await f.hive.ensureAgent({ ...agent('claude'), cwd: f.vaultHome });
  const s = settingsOf(inj);
  assert.ok(Array.isArray(s.claudeMdExcludes), 'claudeMdExcludes is set');
  assert.ok(s.claudeMdExcludes.includes(path.join(f.home, '.claude', 'CLAUDE.md')), JSON.stringify(s.claudeMdExcludes));
  assert.ok(s.claudeMdExcludes.includes(path.join(f.home, '.claude', 'rules', '**')), JSON.stringify(s.claudeMdExcludes));
  assert.equal(s.autoMemoryEnabled, false, 'claudeMdExcludes cannot drop auto-memory MEMORY.md (step 1); this does');
  assert.deepEqual(s.skillOverrides, { 'test-scope': 'off', dataviz: 'off', 'claude-api': 'off', 'claude-approvals': 'off', 'update-config': 'off', 'code-review': 'off' }, 'the image-making step tags only screenshot-review; built-ins no worker uses are off too');
  assert.deepEqual(s.attribution, { commit: '', pr: '' }, 'no Claude co-author trailer on commits or PR text');
  assert.equal(inj.env.HIVE_PACK, '1');
  assert.deepEqual(s.permissions.deny, ['Agent(zed-seat)'], 'user-level agents are denied by name so they leave the Agent tool listing');
  assert.ok(Array.isArray(s.permissions.additionalDirectories), 'the sandbox writable dirs survive the deny merge');
});

test('claude worker: the pack rides in --append-system-prompt, keyed to the current step\'s kind', async (t) => {
  const f = floor(t);
  sh(f.repo, 'branch', 'bulb/wwr-x');
  f.setCards([artCard()]);
  const inj = await f.hive.ensureAgent({ ...agent('claude'), cwd: f.vaultHome });
  const prompt = promptOf(inj);
  const seat = inj.kickoff;
  assert.ok(prompt.includes(VISUAL_CHECK_TIERS), 'the core is in');
  assert.ok(seat.includes(ART_POINTER), 'the image-making step\'s memory line is in the seat');
  assert.ok(!seat.includes(CODE_POINTER), 'the finished tests step\'s code line is not');
  assert.ok(!prompt.includes(ART_POINTER), 'the shared pack holds no per-card pointer');
  for (const s of ['INDEX-HEADER-SENTINEL', 'MEMORY-BODY-SENTINEL', 'SKILL-BODY-SENTINEL', 'GLOBAL-SENTINEL', 'HOUSE-RULES-SENTINEL']) {
    assert.ok(!prompt.includes(s) && !seat.includes(s), `${s} leaked into the pack`);
  }
});

test('codex worker: AGENTS.md is the pack, a plain file that replaces a stale link and is rewritten every spawn', async (t) => {
  const f = floor(t);
  const codexHome = path.join(f.root, 'agents', 'bulb-1', '.codex');
  fs.mkdirSync(codexHome, { recursive: true });
  fs.symlinkSync(path.join(f.home, '.codex', 'AGENTS.md'), path.join(codexHome, 'AGENTS.md'));
  f.setCards([codeCard()]);
  const first = await f.hive.ensureAgent({ ...agent('codex'), cwd: f.vaultHome });
  assert.equal(first.env.CODEX_HOME, codexHome);
  const agentsMd = path.join(codexHome, 'AGENTS.md');
  assert.ok(!fs.lstatSync(agentsMd).isSymbolicLink(), 'a stale link to the user\'s AGENTS.md is replaced');
  let pack = fs.readFileSync(agentsMd, 'utf8');
  assert.ok(pack.includes(VISUAL_CHECK_TIERS));
  assert.ok(pack.includes(CODE_POINTER));
  assert.ok(!pack.includes('HOUSE-RULES-SENTINEL'));
  assert.equal(fs.readFileSync(path.join(f.home, '.codex', 'AGENTS.md'), 'utf8'), 'HOUSE-RULES-SENTINEL\n', 'the user\'s file is never written');
  assert.equal(first.env.HIVE_PACK, '1');

  f.setCards([artCard()]);
  await f.hive.ensureAgent({ ...agent('codex'), cwd: f.vaultHome });
  pack = fs.readFileSync(agentsMd, 'utf8');
  assert.ok(pack.includes(ART_POINTER), 'the next step\'s kind layer is written');
  assert.ok(!pack.includes(CODE_POINTER), 'the old layer does not survive the rewrite');
});

test('codex worker: config names CLAUDE.md as a project doc, copies no SessionStart inject hook, links only the kind\'s skills', async (t) => {
  const f = floor(t);
  sh(f.repo, 'branch', 'bulb/wwr-x');
  f.setCards([artCard()]);
  const inj = await f.hive.ensureAgent({ ...agent('codex'), cwd: f.vaultHome });
  const toml = fs.readFileSync(path.join(inj.env.CODEX_HOME, 'config.toml'), 'utf8');
  assert.match(toml, /^project_doc_fallback_filenames\s*=\s*\[[^\]]*"CLAUDE\.md"/m, 'Codex reads the clone\'s CLAUDE.md natively');
  assert.doesNotMatch(toml, /session-start/, 'the pack owns what the SessionStart inject hooks used to add');
  assert.doesNotMatch(toml, /pre-tool-use/, 'studio PreToolUse guards run centrally via HookServer, not duplicated in claude-hook-adapter');
  assert.match(toml, /\[\[hooks\.PreToolUse\]\][\s\S]*cth-hook\.cjs/, 'Codex PreToolUse routes through HookServer via cth-hook.cjs');
  const skills = fs.readdirSync(path.join(inj.env.CODEX_HOME, 'skills'));
  assert.ok(skills.includes('screenshot-review'), skills.join(', '));
  assert.ok(!skills.includes('test-scope'), 'an untagged skill is not in the native catalog');
});

test('the Boss keeps its own context: no clone, no excludes, no HIVE_PACK', async (t) => {
  const f = floor(t);
  f.setCards([codeCard({ assignee: 'god-1' })]);
  const inj = await f.hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', isGod: true, cwd: f.vaultHome });
  assert.ok(inj.cwd === undefined || inj.cwd === f.vaultHome, `the Boss starts where it always did, got ${inj.cwd}`);
  const s = settingsOf(inj);
  assert.equal(s.claudeMdExcludes, undefined);
  assert.notEqual(s.autoMemoryEnabled, false);
  assert.equal(s.skillOverrides, undefined);
  assert.equal((s.permissions || {}).deny, undefined, 'the Boss keeps the user-level agents');
  assert.equal(inj.env.HIVE_PACK, undefined);
});

/* camp-card-keyed-context review fix list (god 2026-11-30). */

const commitOn = (cwd, file, msg) => { fs.writeFileSync(path.join(cwd, file), msg); sh(cwd, 'add', file); sh(cwd, 'commit', '-q', '-m', msg); };
const writableOf = (inj) => settingsOf(inj).permissions.additionalDirectories;

test('fix 1: a recorded worktree on another card\'s branch is not reused; the worker gets its card\'s branch', async (t) => {
  const f = floor(t);
  const shared = path.join(f.scratch, 'bulb-1', 'GT-shared');
  sh(f.repo, 'branch', 'bulb/wwr-x');
  sh(f.repo, 'worktree', 'add', '-q', '-b', 'bulb/other-card', shared, 'master');
  f.setCards([codeCard({ testsReady: { branch: 'bulb/wwr-x', worktree: shared, head: 'abc' } })]);
  const inj = await f.hive.ensureAgent({ ...agent('claude'), cwd: f.vaultHome });
  assert.notEqual(inj.cwd, fs.realpathSync(shared), 'GT-shared holds another card\'s branch');
  assert.equal(sh(inj.cwd, 'rev-parse', '--abbrev-ref', 'HEAD'), 'bulb/wwr-x');
  assert.equal(sh(shared, 'rev-parse', '--abbrev-ref', 'HEAD'), 'bulb/other-card', 'the other card\'s checkout is untouched');
});

test('fix 1: a recorded worktree on the card\'s own branch is reused, renamed to the card\'s folder', async (t) => {
  const f = floor(t);
  const shared = path.join(f.scratch, 'bulb-1', 'GT-shared');
  sh(f.repo, 'worktree', 'add', '-q', '-b', 'bulb/wwr-x', shared, 'master');
  commitOn(shared, 'Mine.cs', 'card work');
  const tip = sh(shared, 'rev-parse', 'HEAD');
  f.setCards([codeCard({ testsReady: { branch: 'bulb/wwr-x', worktree: shared, head: 'abc' } })]);
  const inj = await f.hive.ensureAgent({ ...agent('claude'), cwd: f.vaultHome });
  assert.equal(inj.cwd, ownTree(f));
  assert.equal(sh(inj.cwd, 'rev-parse', 'HEAD'), tip, 'the same checkout, moved rather than copied');
  assert.equal(fs.existsSync(shared), false);
});

for (const provider of ['claude', 'codex']) {
  test(`fix 2: ${provider} worker keeps write access to its home folder, with a card and without`, async (t) => {
    const f = floor(t);
    for (const cards of [[codeCard()], [codeCard({ id: 'rule-1', project: 'Rulings' })], []]) {
      f.setCards(cards);
      const inj = await f.hive.ensureAgent({ ...agent(provider), cwd: f.vaultHome });
      if (provider === 'claude') {
        const w = writableOf(inj);
        assert.ok(w.includes(f.vaultHome), `home missing from ${JSON.stringify(w)} (cards: ${cards.map((c) => c.id)})`);
        assert.ok(w.includes(inj.cwd), 'the start folder is writable');
      } else {
        const toml = fs.readFileSync(path.join(inj.env.CODEX_HOME, 'config.toml'), 'utf8');
        assert.ok(toml.includes(JSON.stringify(f.vaultHome)), `home missing from Codex writable roots (cards: ${cards.map((c) => c.id)})`);
      }
    }
  });
}

test('fix 3: a tests-first handoff from another agent\'s scratch reaches the implementer on the handoff branch', async (t) => {
  const f = floor(t);
  const theirs = path.join(f.scratch, 'fuec-1', 'GT-x');
  sh(f.repo, 'worktree', 'add', '-q', '-b', 'fuec/wwr-x', theirs, 'master');
  commitOn(theirs, 'Tests.cs', 'failing tests');
  const head = sh(theirs, 'rev-parse', 'HEAD');
  f.setCards([codeCard({ testsReady: { branch: 'fuec/wwr-x', worktree: theirs, head, then: 'handoff' } })]);
  const inj = await f.hive.ensureAgent({ ...agent('claude'), cwd: f.vaultHome });
  assert.ok(inj.cwd.startsWith(path.join(f.scratch, 'bulb-1') + path.sep), `implementer starts in its own scratch, got ${inj.cwd}`);
  assert.equal(sh(inj.cwd, 'rev-parse', '--abbrev-ref', 'HEAD'), 'fuec/wwr-x');
  assert.equal(sh(inj.cwd, 'rev-parse', 'HEAD'), head, 'the failing tests are there');
  assert.equal(inj.cwd, ownTree(f), 'the owner\'s folder moves to the card\'s folder in the implementer\'s scratch');
  assert.equal(fs.existsSync(theirs), false, 'moved, not copied');
});

test('fix 3: a handoff whose owner left uncommitted work is refused, not started empty', async (t) => {
  const f = floor(t);
  const theirs = path.join(f.scratch, 'fuec-1', 'GT-x');
  sh(f.repo, 'worktree', 'add', '-q', '-b', 'fuec/wwr-x', theirs, 'master');
  fs.writeFileSync(path.join(theirs, 'wip.cs'), 'not committed');
  f.setCards([codeCard({ testsReady: { branch: 'fuec/wwr-x', worktree: theirs, head: 'abc', then: 'handoff' } })]);
  await assert.rejects(f.hive.ensureAgent({ ...agent('claude'), cwd: f.vaultHome }), /fuec\/wwr-x[\s\S]*uncommitted/);
  assert.equal(sh(theirs, 'rev-parse', '--abbrev-ref', 'HEAD'), 'fuec/wwr-x', 'nothing is taken from under its owner');
});

test('fix 4: in-flight work on a non-convention branch named in the brief resumes there', async (t) => {
  const f = floor(t);
  sh(f.repo, 'branch', 'fuec/wwr-x', 'master');
  const wt = path.join(f.home, '.hive-scratch', 'holi-1', 'worker-wwr-x');
  sh(f.repo, 'worktree', 'add', '-q', '-b', 'holiday/wwr-x', wt, 'master');
  commitOn(wt, 'Impl.cs', 'implementation');
  const tip = sh(wt, 'rev-parse', 'HEAD');
  f.setCards([codeCard({ testsReady: { branch: 'fuec/wwr-x', head: 'abc' }, brief: 'Branch holiday/wwr-x 161966e in worktree worker-wwr-x. Rebased on master.' })]);
  const inj = await f.hive.ensureAgent({ ...agent('claude'), cwd: f.vaultHome });
  assert.equal(inj.cwd, ownTree(f), 'the work moves to the card\'s folder');
  assert.equal(sh(inj.cwd, 'rev-parse', '--abbrev-ref', 'HEAD'), 'holiday/wwr-x');
  assert.equal(sh(inj.cwd, 'rev-parse', 'HEAD'), tip);
});

test('fix 4: a branch carrying the card id resumes in a fresh clone when nothing holds it; the base is never picked', async (t) => {
  const f = floor(t);
  sh(f.repo, 'branch', 'px/wwr-x', 'master');
  const tmp = path.join(f.base, 'tmp-wt');
  sh(f.repo, 'worktree', 'add', '-q', tmp, 'px/wwr-x');
  commitOn(tmp, 'Px.cs', 'px work');
  sh(f.repo, 'worktree', 'remove', tmp);
  const tip = sh(f.repo, 'rev-parse', 'px/wwr-x');
  f.setCards([codeCard({ notes: 'Rebased onto master; see px/wwr-x.' })]);
  const inj = await f.hive.ensureAgent({ ...agent('claude'), cwd: f.vaultHome });
  assert.equal(sh(inj.cwd, 'rev-parse', '--abbrev-ref', 'HEAD'), 'px/wwr-x');
  assert.equal(sh(inj.cwd, 'rev-parse', 'HEAD'), tip);
});

test('fix 6: a Codex pack that cannot be written refuses the spawn', async (t) => {
  const f = floor(t);
  fs.mkdirSync(path.join(f.root, 'agents', 'bulb-1', '.codex', 'AGENTS.md'), { recursive: true });
  f.setCards([codeCard()]);
  await assert.rejects(f.hive.ensureAgent({ ...agent('codex'), cwd: f.vaultHome }), /AGENTS\.md/);
});

test('fix 7: identity.md names the folder the worker starts in', async (t) => {
  const f = floor(t);
  f.setCards([codeCard()]);
  const inj = await f.hive.ensureAgent({ ...agent('claude'), cwd: f.vaultHome });
  const id = fs.readFileSync(path.join(f.root, 'agents', 'bulb-1', 'identity.md'), 'utf8');
  assert.ok(id.includes(`Working directory: ${inj.cwd}`), id);
});

test('fix 8: a half-made checkout (HEAD does not resolve) is refused, not reused', async (t) => {
  const f = floor(t);
  f.setCards([codeCard()]);
  const first = await f.hive.ensureAgent({ ...agent('claude'), cwd: f.vaultHome });
  sh(f.repo, 'update-ref', '-d', 'refs/heads/bulb/wwr-x');
  await assert.rejects(f.hive.ensureAgent({ ...agent('claude'), cwd: f.vaultHome }), /broken worktree/);
  assert.ok(fs.existsSync(first.cwd), 'nothing is deleted');
});

test('fix 9: the maximum Codex worker core stays under CORE_CAP with every guard firing', async (t) => {
  const f = floor(t);
  const now = new Date().toISOString();
  const lines = [];
  for (const guard of Object.keys(AGENT_GUARDS)) for (let i = 0; i < 50; i++) lines.push(JSON.stringify({ kind: 'guard-deny', ts: now, agentId: 'x', guard, reason: 'r' }));
  fs.appendFileSync(path.join(f.root, 'log.jsonl'), `${lines.join('\n')}\n`);
  f.setCards([codeCard({ assignee: 'bulbasaur-muek49ok', needs: ['unity'] })]);
  const meta = { ...agent('codex'), id: 'bulbasaur-muek49ok', name: 'Bulbasaur', role: 'Senior engineer: tests-first Camp, WWR and Chill Seekers code, art pipeline tooling' };
  const parts = f.hive.injectedPromptParts(meta, path.join(f.root, 'agents', meta.id), f.root, true, true);
  const core = buildCore({ rates: f.hive.coreRates(f.root), protocol: parts.stable.split(f.root).join(PRODUCTION_HIVE_ROOT) });
  assert.ok(core.length <= CORE_CAP, `the maximum Codex worker core is ${core.length} chars, cap ${CORE_CAP}`);
  for (const rule of ['-runTests', '-force-vulkan', 'BWRAP*', '5 min', 'Never copy a Library', 'result.json', 'MD_UNITY_OUT', 'PlayerPrefs', 'SetCustomRenderingResolution', 'EnterPlaymode', 'RenderTexture', 'ReadPixels']) {
    assert.ok(parts.stable.includes(rule), `the compact Unity instructions retain ${rule}`);
  }
});

test('ruling (Lime 12-07, B): two consecutive cards for one agent get their own card folders; an unmerged one is not recycled', async (t) => {
  const f = floor(t);
  f.setCards([codeCard()]);
  const first = await f.hive.ensureAgent({ ...agent('claude'), cwd: f.vaultHome });
  assert.equal(first.cwd, ownTree(f), 'one <Repo>-<card> worktree');
  commitOn(first.cwd, 'One.cs', 'card one');
  f.setCards([codeCard({ id: 'wwr-y' })]);
  const second = await f.hive.ensureAgent({ ...agent('claude'), cwd: f.vaultHome });
  assert.equal(second.cwd, ownTree(f, 'wwr-y'));
  assert.equal(sh(first.cwd, 'rev-parse', '--abbrev-ref', 'HEAD'), 'bulb/wwr-x', 'card one\'s folder is untouched');
  assert.equal(sh(second.cwd, 'rev-parse', '--abbrev-ref', 'HEAD'), 'bulb/wwr-y');
  assert.equal(sh(second.cwd, 'rev-parse', 'HEAD'), sh(f.repo, 'rev-parse', 'master'), 'the new card branches off the base');
  assert.notEqual(sh(f.repo, 'rev-parse', 'bulb/wwr-x'), sh(f.repo, 'rev-parse', 'master'), 'card one\'s commit stays on its branch');
});

/* camp-spawn-dirty-worktree-park: leftovers on another card's branch are parked there, not a
 * refusal the harness retries every minute. */

const logOf = (f, kind) => logText(f.hive).split('\n').filter(Boolean)
  .map((l) => JSON.parse(l)).filter((e) => e.kind === kind);
const spySend = (f) => {
  const sent = [];
  const send = f.hive.send.bind(f.hive);
  f.hive.send = (m, from) => { sent.push(m); return send(m, from); };
  return sent;
};
/** Card one's clone left with a staged edit, an unstaged edit, an untracked file and an ignored one,
 *  sitting in card wwr-y's folder (a folder switched by hand), so wwr-y's start meets it. */
async function leftovers(f) {
  commitOn(f.repo, '.gitignore', 'Library/\n');
  f.setCards([codeCard()]);
  const made = await f.hive.ensureAgent({ ...agent('claude'), cwd: f.vaultHome });
  sh(f.repo, 'worktree', 'move', made.cwd, ownTree(f, 'wwr-y'));
  const first = { ...made, cwd: ownTree(f, 'wwr-y') };
  commitOn(first.cwd, 'Kept.cs', 'card one');
  fs.writeFileSync(path.join(first.cwd, 'Staged.cs'), 'staged');
  sh(first.cwd, 'add', 'Staged.cs');
  fs.writeFileSync(path.join(first.cwd, 'Kept.cs'), 'edited, not staged');
  fs.writeFileSync(path.join(first.cwd, 'New.cs'), 'untracked');
  fs.mkdirSync(path.join(first.cwd, 'Library'));
  fs.writeFileSync(path.join(first.cwd, 'Library', 'cache.bin'), 'ignored');
  return first;
}

test('park (a)+(d): leftovers on another card\'s branch are parked as one commit there, then the next card starts', async (t) => {
  const f = floor(t);
  const first = await leftovers(f);
  const before = sh(f.repo, 'rev-parse', 'bulb/wwr-x');
  f.setCards([codeCard({ id: 'wwr-y' })]);
  const second = await f.hive.ensureAgent({ ...agent('claude'), cwd: f.vaultHome });
  assert.equal(second.cwd, first.cwd);
  assert.equal(sh(second.cwd, 'rev-parse', '--abbrev-ref', 'HEAD'), 'bulb/wwr-y');
  assert.equal(sh(f.repo, 'rev-parse', 'bulb/wwr-x~1'), before, 'one commit on the old branch');
  const msg = sh(f.repo, 'log', '-1', '--format=%B', 'bulb/wwr-x');
  assert.match(msg, /wwr-x/, 'the message names the old card');
  assert.match(msg, /\d{4}-\d{2}-\d{2}/, 'the message carries the date');
  assert.equal(sh(f.repo, 'show', 'bulb/wwr-x:Staged.cs'), 'staged');
  assert.equal(sh(f.repo, 'show', 'bulb/wwr-x:Kept.cs'), 'edited, not staged');
  assert.equal(sh(f.repo, 'show', 'bulb/wwr-x:New.cs'), 'untracked', 'untracked files are parked');
  assert.equal(sh(f.repo, 'ls-tree', '-r', '--name-only', 'bulb/wwr-x', '--', 'Library'), '', 'ignored files are not parked');
  assert.ok(fs.existsSync(path.join(second.cwd, 'Library', 'cache.bin')), 'the ignored file stays on disk');
  assert.equal(sh(second.cwd, 'status', '--porcelain'), '', 'the new card starts clean');
});

test('park (b): the park is logged with branch and sha, and the Boss is told once, not per retry', async (t) => {
  const f = floor(t);
  await leftovers(f);
  const sent = spySend(f);
  f.setCards([codeCard({ id: 'wwr-y' })]);
  await f.hive.ensureAgent({ ...agent('claude'), cwd: f.vaultHome });
  await f.hive.ensureAgent({ ...agent('claude'), cwd: f.vaultHome });
  const parked = logOf(f, 'card-clone-parked');
  assert.equal(parked.length, 1, JSON.stringify(parked));
  assert.equal(parked[0].branch, 'bulb/wwr-x');
  assert.equal(parked[0].sha, sh(f.repo, 'rev-parse', 'bulb/wwr-x'));
  assert.equal(parked[0].card, 'wwr-y');
  const mails = sent.filter((m) => m.to === 'god');
  assert.equal(mails.length, 1, JSON.stringify(mails));
  assert.equal(mails[0].act, 'inform');
  assert.ok(mails[0].body.includes('bulb/wwr-x') && mails[0].body.includes(parked[0].sha.slice(0, 7)), mails[0].body);
});

test('park (c): a park the commit hook refuses leaves the work in place, mails once and holds automatic wakes', async (t) => {
  const f = floor(t);
  const first = await leftovers(f);
  const hook = path.join(f.repo, '.git', 'hooks', 'pre-commit');
  fs.writeFileSync(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const before = sh(f.repo, 'rev-parse', 'bulb/wwr-x');
  const statusBefore = sh(first.cwd, 'status', '--porcelain');
  const sent = spySend(f);
  f.setCards([codeCard({ id: 'wwr-y' })]);
  await assert.rejects(f.hive.ensureAgent({ ...agent('claude'), cwd: f.vaultHome }), /park/);
  await assert.rejects(f.hive.ensureAgent({ ...agent('claude'), cwd: f.vaultHome }), /park/);
  assert.equal(sh(f.repo, 'rev-parse', 'bulb/wwr-x'), before, 'nothing committed');
  assert.equal(sh(first.cwd, 'rev-parse', '--abbrev-ref', 'HEAD'), 'bulb/wwr-x');
  assert.equal(sh(first.cwd, 'status', '--porcelain'), statusBefore, 'staged, unstaged and untracked work as it was');
  const mails = sent.filter((m) => m.to === 'god');
  assert.equal(mails.length, 1, JSON.stringify(mails));
  assert.ok(mails[0].body.includes(first.cwd) && /\b3 uncommitted/.test(mails[0].body), mails[0].body);
  assert.equal(f.hive.cloneRefusalHeld('bulb-1', 'wwr-y'), true, 'automatic wakes wait: no per-minute retry');
  assert.equal(f.hive.cloneRefusalHeld('bulb-1', 'wwr-z'), false, 'another next card is not held');
  f.hive.releaseCloneHold('bulb-1');
  assert.equal(f.hive.cloneRefusalHeld('bulb-1', 'wwr-y'), false, 'a Boss wake request releases the hold');
  fs.rmSync(hook);
  await f.hive.ensureAgent({ ...agent('claude'), cwd: f.vaultHome });
  assert.equal(sh(first.cwd, 'rev-parse', '--abbrev-ref', 'HEAD'), 'bulb/wwr-y', 'once the hook passes the park goes ahead');
});

/* camp-card-keyed-context second review fix list (god 2026-11-30 r3). */

const otherScratch = (f, ...rel) => path.join(f.home, '.hive-scratch', ...rel);
const ownTree = (f, card = 'wwr-x') => path.join(f.scratch, 'bulb-1', `GravityTactics-${card}`);

test('r3 1: a branch whose name extends the card\'s is not the card\'s branch', async (t) => {
  const f = floor(t);
  f.setCards([codeCard({ id: 'wwr-x-defaults' })]);
  const first = await f.hive.ensureAgent({ ...agent('claude'), cwd: f.vaultHome });
  commitOn(first.cwd, 'D.cs', 'defaults card');
  f.setCards([codeCard()]);
  const inj = await f.hive.ensureAgent({ ...agent('claude'), cwd: f.vaultHome });
  assert.equal(sh(inj.cwd, 'rev-parse', '--abbrev-ref', 'HEAD'), 'bulb/wwr-x');
});

test('r3 2: a clean holder in the other scratch root is released, not reused as the start folder', async (t) => {
  const f = floor(t);
  const theirs = otherScratch(f, 'fuec-1', 'MD-hot');
  sh(f.repo, 'worktree', 'add', '-q', '-b', 'fuec/wwr-x', theirs, 'master');
  commitOn(theirs, 'Tests.cs', 'failing tests');
  f.setCards([codeCard({ testsReady: { branch: 'fuec/wwr-x', worktree: theirs, head: 'abc', then: 'handoff' } })]);
  const inj = await f.hive.ensureAgent({ ...agent('claude'), cwd: f.vaultHome });
  assert.equal(inj.cwd, ownTree(f));
  assert.equal(sh(inj.cwd, 'rev-parse', '--abbrev-ref', 'HEAD'), 'fuec/wwr-x');
  assert.equal(fs.existsSync(theirs), false, 'the idle holder\'s folder moved to the card\'s folder');
});

test('r3 2: a dirty holder in the other scratch root refuses the spawn', async (t) => {
  const f = floor(t);
  const theirs = otherScratch(f, 'fuec-1', 'MD-hot');
  sh(f.repo, 'worktree', 'add', '-q', '-b', 'fuec/wwr-x', theirs, 'master');
  fs.writeFileSync(path.join(theirs, 'wip.cs'), 'x');
  f.setCards([codeCard({ testsReady: { branch: 'fuec/wwr-x', worktree: theirs, head: 'abc' } })]);
  await assert.rejects(f.hive.ensureAgent({ ...agent('claude'), cwd: f.vaultHome }), /uncommitted/);
  assert.equal(sh(theirs, 'rev-parse', '--abbrev-ref', 'HEAD'), 'fuec/wwr-x');
});

test('r3 2: a checkout outside both scratch roots holding the branch refuses and is untouched', async (t) => {
  const f = floor(t);
  const lime = path.join(f.base, 'GameDev', 'GT-lime');
  sh(f.repo, 'worktree', 'add', '-q', '-b', 'bulb/wwr-x', lime, 'master');
  f.setCards([codeCard()]);
  await assert.rejects(f.hive.ensureAgent({ ...agent('claude'), cwd: f.vaultHome }), /outside the agents' scratch/);
  assert.equal(sh(lime, 'rev-parse', '--abbrev-ref', 'HEAD'), 'bulb/wwr-x');
});

test('r3 3: a holder whose live session is on the branch\'s card is not released', async (t) => {
  const f = floor(t);
  const theirs = path.join(f.scratch, 'fuec-1', 'GT-x');
  sh(f.repo, 'worktree', 'add', '-q', '-b', 'fuec/wwr-t', theirs, 'master');
  f.hive.setLiveAgentSource(() => ['fuec-1']);
  f.setCards([
    codeCard({ testsReady: { branch: 'fuec/wwr-t', worktree: theirs, head: 'abc' } }),
    codeCard({ id: 'wwr-t', assignee: 'fuec-1' })
  ]);
  await assert.rejects(f.hive.ensureAgent({ ...agent('claude'), cwd: f.vaultHome }), /fuec-1[\s\S]*live/);
  assert.equal(sh(theirs, 'rev-parse', '--abbrev-ref', 'HEAD'), 'fuec/wwr-t');
});

test('r3 3: a detached HEAD holding commits on no branch is saved on a rescue branch, then switched', async (t) => {
  const f = floor(t);
  f.setCards([codeCard()]);
  const made = await f.hive.ensureAgent({ ...agent('claude'), cwd: f.vaultHome });
  sh(f.repo, 'worktree', 'move', made.cwd, ownTree(f, 'wwr-y'));
  const first = { cwd: ownTree(f, 'wwr-y') };
  sh(first.cwd, 'switch', '-q', '--detach');
  commitOn(first.cwd, 'Lost.cs', 'on no branch');
  const orphan = sh(first.cwd, 'rev-parse', 'HEAD');
  f.setCards([codeCard({ id: 'wwr-y' })]);
  await f.hive.ensureAgent({ ...agent('claude'), cwd: f.vaultHome });
  const rescue = sh(first.cwd, 'branch', '--list', '*/rescue-*', '--contains', orphan, '--format=%(refname:short)');
  assert.match(rescue, /rescue-[0-9a-f]{7}$/);
  assert.equal(sh(first.cwd, 'rev-parse', '--abbrev-ref', 'HEAD'), 'bulb/wwr-y');
});

test('r3 4: a registered worktree whose folder is gone does not block the card', async (t) => {
  const f = floor(t);
  const gone = path.join(f.scratch, 'bulb-1', 'GT-old');
  sh(f.repo, 'worktree', 'add', '-q', '-b', 'bulb/wwr-x', gone, 'master');
  rmTree(gone);
  f.setCards([codeCard()]);
  const inj = await f.hive.ensureAgent({ ...agent('claude'), cwd: f.vaultHome });
  assert.equal(inj.cwd, ownTree(f));
  assert.equal(sh(inj.cwd, 'rev-parse', '--abbrev-ref', 'HEAD'), 'bulb/wwr-x');
});

test('r3 5: a text-named branch counts only with the card id as a whole segment', async (t) => {
  const f = floor(t);
  for (const b of ['bulb/room-key-cue', 'bulb/wwr-xyz']) {
    sh(f.repo, 'branch', b, 'master');
    const tmp = path.join(f.base, 'tmp-wt');
    sh(f.repo, 'worktree', 'add', '-q', tmp, b);
    commitOn(tmp, 'W.cs', b);
    sh(f.repo, 'worktree', 'remove', tmp);
  }
  f.setCards([codeCard({ notes: 'Built on bulb/room-key-cue and bulb/wwr-xyz.' })]);
  const inj = await f.hive.ensureAgent({ ...agent('claude'), cwd: f.vaultHome });
  assert.equal(sh(inj.cwd, 'rev-parse', '--abbrev-ref', 'HEAD'), 'bulb/wwr-x');
});

test('r3 5: a branch already merged into the base is not resumed', async (t) => {
  const f = floor(t);
  sh(f.repo, 'switch', '-q', '-c', 'px/wwr-x');
  commitOn(f.repo, 'Px.cs', 'px work');
  sh(f.repo, 'switch', '-q', 'master');
  sh(f.repo, 'merge', '-q', '--ff-only', 'px/wwr-x');
  commitOn(f.repo, 'Later.cs', 'later');
  f.setCards([codeCard({ notes: 'Merged px/wwr-x.' })]);
  const inj = await f.hive.ensureAgent({ ...agent('claude'), cwd: f.vaultHome });
  assert.equal(sh(inj.cwd, 'rev-parse', '--abbrev-ref', 'HEAD'), 'bulb/wwr-x');
  assert.equal(sh(inj.cwd, 'rev-parse', 'HEAD'), sh(f.repo, 'rev-parse', 'master'));
});

test('r3 6: a testsReady branch that is not a local ref refuses the spawn', async (t) => {
  const f = floor(t);
  f.setCards([codeCard({ testsReady: { branch: 'fuec/nope', head: 'abc' } })]);
  await assert.rejects(f.hive.ensureAgent({ ...agent('claude'), cwd: f.vaultHome }), /fuec\/nope/);
});

/** origin: a bare copy of the fixture repo that master tracks, moved one commit ahead. */
function withOrigin(f) {
  const origin = path.join(f.base, 'origin.git');
  execFileSync('git', ['clone', '-q', '--bare', f.repo, origin]);
  sh(f.repo, 'remote', 'add', 'origin', origin);
  sh(f.repo, 'fetch', '-q', 'origin');
  sh(f.repo, 'branch', '-q', '--set-upstream-to=origin/master', 'master');
  const other = path.join(f.base, 'other');
  execFileSync('git', ['clone', '-q', origin, other]);
  commitOn(other, 'Up.cs', 'upstream');
  sh(other, 'push', '-q', 'origin', 'master');
  return { origin, tip: sh(other, 'rev-parse', 'HEAD') };
}

test('r3 8: a new card branch starts off the fetched base; a checked-out base is not moved', async (t) => {
  const f = floor(t);
  const { tip } = withOrigin(f);
  const before = sh(f.repo, 'rev-parse', 'HEAD');
  f.setCards([codeCard()]);
  const inj = await f.hive.ensureAgent({ ...agent('claude'), cwd: f.vaultHome });
  assert.equal(sh(inj.cwd, 'rev-parse', 'HEAD'), tip);
  assert.equal(sh(f.repo, 'rev-parse', 'HEAD'), before, 'Lime\'s checkout is not touched');
});

test('r3 8: a base checked out nowhere is fast-forwarded to its upstream', async (t) => {
  const f = floor(t);
  const { tip } = withOrigin(f);
  sh(f.repo, 'switch', '-q', '-c', 'side');
  f.setCards([codeCard()]);
  const inj = await f.hive.ensureAgent({ ...agent('claude'), cwd: f.vaultHome });
  assert.equal(sh(f.repo, 'rev-parse', 'master'), tip);
  assert.equal(sh(inj.cwd, 'rev-parse', 'HEAD'), tip);
});

test('r3 8: an unreachable upstream is skipped and a diverged base is never reset', async (t) => {
  const f = floor(t);
  const { origin } = withOrigin(f);
  commitOn(f.repo, 'Local.cs', 'local only');
  const local = sh(f.repo, 'rev-parse', 'master');
  f.setCards([codeCard()]);
  let inj = await f.hive.ensureAgent({ ...agent('claude'), cwd: f.vaultHome });
  assert.equal(sh(inj.cwd, 'rev-parse', 'HEAD'), local, 'diverged: off the local base');
  sh(f.repo, 'remote', 'set-url', 'origin', path.join(f.base, 'gone.git'));
  f.setCards([codeCard({ id: 'wwr-y' })]);
  inj = await f.hive.ensureAgent({ ...agent('claude'), cwd: f.vaultHome });
  assert.equal(sh(inj.cwd, 'rev-parse', 'HEAD'), local, 'offline: off the local base');
  assert.ok(fs.existsSync(origin));
});

/** Spies on the Hive's outgoing mail; returns the list it fills. */
function spyMail(f) {
  const sent = [];
  const send = f.hive.send.bind(f.hive);
  f.hive.send = (m, from) => { sent.push(m); return send(m, from); };
  return sent;
}
const upstreamOf = (cwd, branch) => {
  try { return sh(cwd, 'rev-parse', '--abbrev-ref', `${branch}@{upstream}`); } catch { return null; }
};

test('r4 1: a new card branch has no upstream, made by worktree add or by switch', async (t) => {
  const f = floor(t);
  withOrigin(f);
  f.setCards([codeCard()]);
  const first = await f.hive.ensureAgent({ ...agent('claude'), cwd: f.vaultHome });
  assert.equal(upstreamOf(first.cwd, 'bulb/wwr-x'), null, 'worktree add -b must not track origin/master');
  f.setCards([codeCard({ id: 'wwr-y' })]);
  sh(first.cwd, 'switch', '-q', '--detach');
  sh(f.repo, 'merge', '-q', '--ff-only', 'bulb/wwr-x');
  const next = await f.hive.ensureAgent({ ...agent('claude'), cwd: f.vaultHome });
  assert.equal(next.cwd, ownTree(f, 'wwr-y'), 'card one\'s merged folder is recycled, so switch -c runs');
  assert.equal(fs.existsSync(first.cwd), false);
  assert.equal(upstreamOf(next.cwd, 'bulb/wwr-y'), null, 'switch -c must not track origin/master');
});

test('r4 2: a sub-worker worktree under worktrees/<workerId> is held by that worker', async (t) => {
  const f = floor(t);
  const theirs = path.join(f.scratch, 'worktrees', 'worker-t');
  sh(f.repo, 'worktree', 'add', '-q', '-b', 'fuec/wwr-t', theirs, 'master');
  f.hive.setLiveAgentSource(() => ['worker-t']);
  f.setCards([
    codeCard({ testsReady: { branch: 'fuec/wwr-t', worktree: theirs, head: 'abc' } }),
    codeCard({ id: 'wwr-t', assignee: 'worker-t' })
  ]);
  await assert.rejects(f.hive.ensureAgent({ ...agent('claude'), cwd: f.vaultHome }), /worker-t[\s\S]*live/);
  assert.equal(sh(theirs, 'rev-parse', '--abbrev-ref', 'HEAD'), 'fuec/wwr-t');
});

test('r4 3: a live test author on another card releases its clean tests branch', async (t) => {
  const f = floor(t);
  const theirs = path.join(f.scratch, 'fuec-1', 'GT-x');
  sh(f.repo, 'worktree', 'add', '-q', '-b', 'fuec/wwr-x', theirs, 'master');
  commitOn(theirs, 'Tests.cs', 'failing tests');
  f.hive.setLiveAgentSource(() => ['fuec-1']);
  f.setCards([
    codeCard({ testsReady: { branch: 'fuec/wwr-x', worktree: theirs, head: 'abc', then: 'handoff' } }),
    codeCard({ id: 'other-card', assignee: 'fuec-1' })
  ]);
  f.hive.setAgentAtRestSource(() => true);
  const inj = await f.hive.ensureAgent({ ...agent('claude'), cwd: f.vaultHome });
  assert.equal(sh(inj.cwd, 'rev-parse', '--abbrev-ref', 'HEAD'), 'fuec/wwr-x');
  assert.equal(sh(theirs, 'rev-parse', '--abbrev-ref', 'HEAD'), 'HEAD');
});

test('r4 3: the live-holder refusal mails the Boss', async (t) => {
  const f = floor(t);
  const theirs = path.join(f.scratch, 'fuec-1', 'GT-x');
  sh(f.repo, 'worktree', 'add', '-q', '-b', 'fuec/wwr-t', theirs, 'master');
  f.hive.setLiveAgentSource(() => ['fuec-1']);
  f.setCards([
    codeCard({ testsReady: { branch: 'fuec/wwr-t', worktree: theirs, head: 'abc' } }),
    codeCard({ id: 'wwr-t', assignee: 'fuec-1' })
  ]);
  const sent = spyMail(f);
  await assert.rejects(f.hive.ensureAgent({ ...agent('claude'), cwd: f.vaultHome }));
  const mail = sent.find((m) => m.to === 'god');
  assert.ok(mail && /fuec-1/.test(mail.body), `no Boss mail naming the holder in ${JSON.stringify(sent)}`);
});

test('r4 4: a continuation branch on the assignee\'s own prefix, named in the text, resumes', async (t) => {
  const f = floor(t);
  f.setCards([codeCard()]);
  const first = await f.hive.ensureAgent({ ...agent('claude'), cwd: f.vaultHome });
  commitOn(first.cwd, 'One.cs', 'first attempt');
  sh(first.cwd, 'switch', '-q', '-c', 'bulb/wwr-x-c2');
  commitOn(first.cwd, 'Two.cs', 'second attempt');
  sh(first.cwd, 'switch', '-q', '--detach');
  sh(f.repo, 'branch', 'fuec/wwr-x-c3', 'bulb/wwr-x-c2');
  sh(f.repo, 'worktree', 'add', '-q', path.join(f.base, 'tmp-c3'), 'fuec/wwr-x-c3');
  commitOn(path.join(f.base, 'tmp-c3'), 'Three.cs', 'someone else');
  sh(f.repo, 'worktree', 'remove', path.join(f.base, 'tmp-c3'));
  f.setCards([codeCard({ notes: 'Continued on bulb/wwr-x-c2; fuec/wwr-x-c3 is a different idea.' })]);
  const inj = await f.hive.ensureAgent({ ...agent('claude'), cwd: f.vaultHome });
  assert.equal(sh(inj.cwd, 'rev-parse', '--abbrev-ref', 'HEAD'), 'bulb/wwr-x-c2');
});

test('r4 5: a reopened card whose convention branch is merged starts at the base, by add or by switch', async (t) => {
  const f = floor(t);
  f.setCards([codeCard()]);
  const first = await f.hive.ensureAgent({ ...agent('claude'), cwd: f.vaultHome });
  commitOn(first.cwd, 'Done.cs', 'card work');
  sh(first.cwd, 'switch', '-q', '--detach');
  sh(f.repo, 'merge', '-q', '--ff-only', 'bulb/wwr-x');
  commitOn(f.repo, 'Later.cs', 'later on master');
  const reopened = await f.hive.ensureAgent({ ...agent('claude'), cwd: f.vaultHome });
  assert.equal(sh(reopened.cwd, 'rev-parse', '--abbrev-ref', 'HEAD'), 'bulb/wwr-x');
  assert.equal(sh(reopened.cwd, 'rev-parse', 'HEAD'), sh(f.repo, 'rev-parse', 'master'), 'switch path: brought up to the base');
  sh(reopened.cwd, 'switch', '-q', '--detach');
  sh(f.repo, 'worktree', 'remove', reopened.cwd);
  commitOn(f.repo, 'Later2.cs', 'later again');
  const again = await f.hive.ensureAgent({ ...agent('claude'), cwd: f.vaultHome });
  assert.equal(sh(again.cwd, 'rev-parse', 'HEAD'), sh(f.repo, 'rev-parse', 'master'), 'add path: brought up to the base');
});

test('r4 6: a missing testsReady branch refusal mails the Boss', async (t) => {
  const f = floor(t);
  f.setCards([codeCard({ testsReady: { branch: 'fuec/nope', head: 'abc' } })]);
  const sent = spyMail(f);
  await assert.rejects(f.hive.ensureAgent({ ...agent('claude'), cwd: f.vaultHome }), /fuec\/nope/);
  const mail = sent.find((m) => m.to === 'god');
  assert.ok(mail && /fuec\/nope/.test(mail.body), `no Boss mail in ${JSON.stringify(sent)}`);
});

// ---- camp-cardctx-review-followups ----------------------------------------

test('f3: a live holder mid-turn on an unrelated card releases its clean branch', async (t) => {
  const f = floor(t);
  const theirs = path.join(f.scratch, 'fuec-1', 'GT-x');
  sh(f.repo, 'worktree', 'add', '-q', '-b', 'fuec/wwr-x', theirs, 'master');
  commitOn(theirs, 'Tests.cs', 'failing tests');
  f.hive.setLiveAgentSource(() => ['fuec-1']);
  f.hive.setAgentAtRestSource(() => false);
  // Its session runs on the other card, in another folder.
  f.hive.sessionCardIds.set('fuec-1', 'other-card');
  watchSessionFolders({ sessions: () => [{ agentId: 'fuec-1', starting: false, cwd: f.vaultHome, card: 'other-card', pid: process.pid }], starting: () => [], scratchRoots: () => [f.scratch], log: () => {} });
  t.after(() => watchSessionFolders(null));
  f.setCards([
    codeCard({ testsReady: { branch: 'fuec/wwr-x', worktree: theirs, head: 'abc', then: 'handoff' } }),
    codeCard({ id: 'other-card', assignee: 'fuec-1' })
  ]);
  const got = await f.hive.ensureAgent({ ...agent('claude'), cwd: f.vaultHome });
  assert.ok(got.cwd, 'the card starts on the released branch');
  assert.equal(sh(theirs, 'rev-parse', '--abbrev-ref', 'HEAD'), 'HEAD', 'the unrelated holder is released (detached)');
});

test('f3: with no at-rest source a live holder counts as mid-turn', async (t) => {
  const f = floor(t);
  const theirs = path.join(f.scratch, 'fuec-1', 'GT-x');
  sh(f.repo, 'worktree', 'add', '-q', '-b', 'fuec/wwr-x', theirs, 'master');
  f.hive.setLiveAgentSource(() => ['fuec-1']);
  f.setCards([
    codeCard({ testsReady: { branch: 'fuec/wwr-x', worktree: theirs, head: 'abc' } }),
    codeCard({ id: 'other-card', assignee: 'fuec-1' })
  ]);
  await assert.rejects(f.hive.ensureAgent({ ...agent('claude'), cwd: f.vaultHome }), /mid-turn/);
  assert.equal(sh(theirs, 'rev-parse', '--abbrev-ref', 'HEAD'), 'fuec/wwr-x');
});

test('f5a: an own-prefix branch named in the text for a longer card id is not a continuation', async (t) => {
  const f = floor(t);
  f.setCards([codeCard({ id: 'wwr-x-defaults' })]);
  const first = await f.hive.ensureAgent({ ...agent('claude'), cwd: f.vaultHome });
  commitOn(first.cwd, 'D.cs', 'defaults card');
  sh(first.cwd, 'switch', '-q', '--detach');
  f.setCards([codeCard({ notes: 'Related: bulb/wwr-x-defaults holds the defaults card.' })]);
  const inj = await f.hive.ensureAgent({ ...agent('claude'), cwd: f.vaultHome });
  assert.equal(sh(inj.cwd, 'rev-parse', '--abbrev-ref', 'HEAD'), 'bulb/wwr-x');
});

for (const [label, branch] of [['a -c2 continuation', 'fuec/wwr-t-c2'], ['a suffix-named tests branch', 'fuec/red-tests-for-t']]) {
  test(`f5b: a live holder at rest on the card whose ${label} it holds is not released`, async (t) => {
    const f = floor(t);
    const theirs = path.join(f.scratch, 'fuec-1', 'GT-x');
    sh(f.repo, 'worktree', 'add', '-q', '-b', branch, theirs, 'master');
    commitOn(theirs, 'Tests.cs', 'failing tests');
    f.hive.setLiveAgentSource(() => ['fuec-1']);
    f.hive.setAgentAtRestSource(() => true);
    f.setCards([
      codeCard({ testsReady: { branch, worktree: theirs, head: 'abc' } }),
      codeCard({ id: 'wwr-t', assignee: 'fuec-1', testsReady: { branch, worktree: theirs, head: 'abc' } })
    ]);
    await assert.rejects(f.hive.ensureAgent({ ...agent('claude'), cwd: f.vaultHome }), /fuec-1[\s\S]*live/);
    assert.equal(sh(theirs, 'rev-parse', '--abbrev-ref', 'HEAD'), branch);
  });
}

test('f5c: a card with no project, or no usable projects.json entry, mails the Boss', async (t) => {
  const f = floor(t);
  const sent = spyMail(f);
  f.setCards([codeCard({ project: undefined })]);
  await assert.rejects(f.hive.ensureAgent({ ...agent('claude'), cwd: f.vaultHome }), /no project/);
  f.setCards([codeCard({ project: 'ChillSeekers' })]);
  await assert.rejects(f.hive.ensureAgent({ ...agent('claude'), cwd: f.vaultHome }), /ChillSeekers/);
  const boss = sent.filter((m) => m.to === 'god');
  assert.ok(boss.some((m) => /no project/.test(m.body)), `no Boss mail for the missing project in ${JSON.stringify(sent)}`);
  assert.ok(boss.some((m) => /ChillSeekers/.test(m.body)), `no Boss mail for the missing entry in ${JSON.stringify(sent)}`);
});

// ---- a card's own worktree on a detached HEAD or the base, and keep/discard on uncommitted files ----

const startCard = (f) => f.hive.ensureAgent({ ...agent('claude'), cwd: f.vaultHome });
const record = (f, dirtyWorktreeResolution) => f.hive.patchTask('wwr-x', { dirtyWorktreeResolution });
const headName = (cwd) => sh(cwd, 'rev-parse', '--abbrev-ref', 'HEAD');
const read = (...p) => fs.readFileSync(path.join(...p), 'utf8');
const discardRefs = (f) => sh(f.repo, 'for-each-ref', '--format=%(refname)', 'refs/camp-discard').split('\n').filter(Boolean);
const ledgerCard = (f, id = 'wwr-x') => f.hive.tasks().tasks.find((c) => c.id === id);
const bossMail = (sent) => sent.filter((m) => m.to === 'god');

/** The card's own worktree with a red commit on the card branch, and a warm Library. */
async function ownWithRedCommit(f) {
  commitOn(f.repo, '.gitignore', 'Library/\n');
  f.setCards([codeCard()]);
  const { cwd } = await startCard(f);
  commitOn(cwd, 'Red.cs', 'red tests');
  fs.mkdirSync(path.join(cwd, 'Library'));
  fs.writeFileSync(path.join(cwd, 'Library', 'cache.bin'), 'warm');
  return cwd;
}
/** Detached at the parent of the red commit, as the symptom check leaves it. */
async function detachedAtParent(f) {
  const cwd = await ownWithRedCommit(f);
  sh(cwd, 'switch', '-q', '--detach', 'bulb/wwr-x~1');
  return cwd;
}
async function ownOnBase(f) {
  const cwd = await ownWithRedCommit(f);
  sh(cwd, 'switch', '-q', '--ignore-other-worktrees', 'master');
  return cwd;
}

test('own detached worktree: untracked files alone go along to the card branch', async (t) => {
  const f = floor(t);
  const cwd = await detachedAtParent(f);
  const tip = sh(f.repo, 'rev-parse', 'bulb/wwr-x');
  fs.writeFileSync(path.join(cwd, 'evidence.txt'), 'parent run');
  fs.mkdirSync(path.join(cwd, 'shots'));
  fs.writeFileSync(path.join(cwd, 'shots', 'a b é.txt'), 'shot');
  const inj = await startCard(f);
  assert.equal(inj.cwd, cwd);
  assert.equal(headName(cwd), 'bulb/wwr-x');
  assert.equal(sh(f.repo, 'rev-parse', 'bulb/wwr-x'), tip, 'nothing is committed');
  assert.equal(read(cwd, 'evidence.txt'), 'parent run');
  assert.equal(read(cwd, 'shots', 'a b é.txt'), 'shot');
  assert.equal(read(cwd, 'Red.cs'), 'red tests');
  assert.match(sh(cwd, 'status', '--porcelain'), /\?\? evidence\.txt/, 'still untracked');
});

/** Untracked files in the way of the switch, each of them tracked on the card branch: saved, cleared, started. */
for (const [name, content] of [['identical to', 'red tests'], ['different from', 'mine']]) {
  test(`own detached worktree: an untracked copy ${name} the card branch's file is saved and the worker starts`, async (t) => {
    const f = floor(t);
    const sent = spyMail(f);
    const cwd = await detachedAtParent(f);
    fs.writeFileSync(path.join(cwd, 'Red.cs'), content);
    fs.writeFileSync(path.join(cwd, 'unrelated.txt'), 'evidence');
    const inj = await startCard(f);
    assert.equal(inj.cwd, cwd);
    assert.equal(headName(cwd), 'bulb/wwr-x');
    assert.equal(read(cwd, 'Red.cs'), 'red tests');
    assert.equal(read(cwd, 'unrelated.txt'), 'evidence');
    const refs = discardRefs(f);
    assert.equal(refs.length, 1);
    assert.equal(sh(f.repo, 'show', `${refs[0]}:Red.cs`), content);
    assert.throws(() => sh(f.repo, 'cat-file', '-e', `${refs[0]}:unrelated.txt`), 'only the blockers are saved');
    const notes = String(ledgerCard(f).notes);
    assert.equal(notes.split(refs[0]).length, 2, notes);
    assert.match(notes, /Red\.cs/);
    assert.equal(bossMail(sent).length, 0);
  });
}

/** A clean/smudge pair for Red.cs, set after the branch commits, as git-lfs filters a tracked file. */
function filterRed(f, clean, smudge) {
  sh(f.repo, 'config', 'filter.red.clean', clean);
  sh(f.repo, 'config', 'filter.red.smudge', smudge);
  fs.writeFileSync(path.join(f.repo, '.git', 'info', 'attributes'), 'Red.cs filter=red\n');
}

test('own detached worktree: a switch that fails after clearing a blocker names the saved copy', async (t) => {
  const f = floor(t);
  const cwd = await detachedAtParent(f);
  fs.writeFileSync(path.join(f.repo, '.git', 'hooks', 'post-checkout'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  fs.writeFileSync(path.join(cwd, 'Red.cs'), 'mine');
  let refusal = '';
  await assert.rejects(startCard(f), (e) => { refusal = e.message; return true; });
  const [ref] = discardRefs(f);
  assert.ok(refusal.includes(ref) && refusal.includes('Red.cs'), refusal);
  const notes = String(ledgerCard(f).notes);
  assert.ok(notes.includes(`git cat-file --filters ${ref}:<file>`) && notes.includes('Red.cs'), notes);
});

test('own detached worktree: the command in the blocker note gives back a filtered file\'s own bytes', async (t) => {
  const f = floor(t);
  const cwd = await detachedAtParent(f);
  filterRed(f, 'sed s/^/ptr:/', 'sed s/^ptr://');
  fs.writeFileSync(path.join(cwd, 'Red.cs'), 'mine');
  await startCard(f);
  const [, args, ref] = String(ledgerCard(f).notes).match(/git (cat-file --filters|show) (\S+):<file>/);
  assert.equal(sh(f.repo, ...args.split(' '), `${ref}:Red.cs`), 'mine');
});

test('own detached worktree: a copy that does not give back the same bytes is refused, nothing removed', async (t) => {
  const f = floor(t);
  const cwd = await detachedAtParent(f);
  filterRed(f, 'sed s/mine/other/', 'cat');
  fs.writeFileSync(path.join(cwd, 'Red.cs'), 'mine');
  await assert.rejects(startCard(f), /uncommitted files/);
  assert.equal(read(cwd, 'Red.cs'), 'mine');
  assert.equal(headName(cwd), 'HEAD');
});

test('own detached worktree: a blocker beside an edited tracked file is refused, nothing removed', async (t) => {
  const f = floor(t);
  const cwd = await ownWithRedCommit(f);
  commitOn(cwd, '.gitignore', 'Library/\nTemp/\n');
  sh(cwd, 'switch', '-q', '--detach', 'bulb/wwr-x~2');
  fs.writeFileSync(path.join(cwd, 'Red.cs'), 'mine');
  fs.writeFileSync(path.join(cwd, '.gitignore'), 'edited');
  await assert.rejects(startCard(f), /uncommitted files/);
  assert.equal(read(cwd, 'Red.cs'), 'mine');
  assert.equal(read(cwd, '.gitignore'), 'edited');
  assert.equal(discardRefs(f).length, 0);
});

test('own detached worktree: a blocker whose copy cannot be saved is left and the start refused', async (t) => {
  const f = floor(t);
  const cwd = await detachedAtParent(f);
  fs.writeFileSync(path.join(cwd, 'Red.cs'), 'mine');
  // A ref of this name leaves no room for any ref below it.
  sh(f.repo, 'update-ref', 'refs/camp-discard', 'master');
  await assert.rejects(startCard(f), /will not carry/);
  assert.equal(headName(cwd), 'HEAD');
  assert.equal(read(cwd, 'Red.cs'), 'mine');
  assert.equal(sh(cwd, 'status', '--porcelain'), '?? Red.cs');
});

test('own detached worktree: a symlink where the branch has a file is refused', async (t) => {
  const f = floor(t);
  const cwd = await detachedAtParent(f);
  fs.symlinkSync('nowhere', path.join(cwd, 'Red.cs'));
  const sent = spyMail(f);
  await assert.rejects(startCard(f), /will not carry[\s\S]*dirtyWorktreeResolution discard/);
  assert.equal(headName(cwd), 'HEAD');
  assert.equal(bossMail(sent).length, 1);
  assert.match(bossMail(sent)[0].body, /patch_card id=wwr-x dirtyWorktreeResolution="discard"/, 'the mail names the route that works');
  assert.doesNotMatch(bossMail(sent)[0].body, /dirtyWorktreeResolution="keep"/, 'and not the one that cannot');
  assert.match(bossMail(sent)[0].body, /Red\.cs/);
  assert.equal(fs.readlinkSync(path.join(cwd, 'Red.cs')), 'nowhere');
  assert.equal(discardRefs(f).length, 0);
});

test('own detached worktree: a blocker beside a folder in place of a file is put back and the start refused', async (t) => {
  const f = floor(t);
  const cwd = await ownWithRedCommit(f);
  commitOn(cwd, 'Extra', 'a file');
  sh(cwd, 'switch', '-q', '--detach', 'bulb/wwr-x~2');
  fs.writeFileSync(path.join(cwd, 'Red.cs'), 'mine');
  fs.mkdirSync(path.join(cwd, 'Extra'));
  fs.writeFileSync(path.join(cwd, 'Extra', 'in.txt'), 'kept');
  await assert.rejects(startCard(f), /will not carry/);
  assert.equal(headName(cwd), 'HEAD');
  assert.equal(read(cwd, 'Red.cs'), 'mine');
  assert.equal(read(cwd, 'Extra', 'in.txt'), 'kept');
});

test('own detached worktree: a recorded keep on a blocker is not overridden; a recorded discard then clears it', async (t) => {
  const f = floor(t);
  const cwd = await detachedAtParent(f);
  fs.writeFileSync(path.join(cwd, 'Red.cs'), 'mine');
  record(f, 'keep');
  await assert.rejects(startCard(f), /recorded keep was not applied/);
  assert.equal(read(cwd, 'Red.cs'), 'mine');
  assert.equal(headName(cwd), 'HEAD');
  assert.equal(discardRefs(f).length, 0);

  record(f, 'discard');
  await startCard(f);
  assert.equal(headName(cwd), 'bulb/wwr-x');
  assert.equal(read(cwd, 'Red.cs'), 'red tests');
  const refs = discardRefs(f);
  assert.equal(refs.length, 1);
  assert.equal(sh(f.repo, 'show', `${refs[0]}:Red.cs`), 'mine');
});

/** Every ref outside camp's own saved copies, so a test can tell that nothing was committed anywhere. */
const branchTips = (f) => sh(f.repo, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads');

for (const answer of ['keep', 'discard']) {
  test(`own detached worktree: tracked changes are refused and never committed; a recorded ${answer} is applied`, async (t) => {
    const f = floor(t);
    const cwd = await detachedAtParent(f);
    fs.writeFileSync(path.join(cwd, 'CLAUDE.md'), 'staged\n');
    sh(cwd, 'add', 'CLAUDE.md');
    fs.writeFileSync(path.join(cwd, 'note.txt'), 'untracked');
    const tips = branchTips(f);
    const sent = spyMail(f);
    await assert.rejects(startCard(f), /dirtyWorktreeResolution keep/);
    assert.equal(headName(cwd), 'HEAD');
    assert.equal(branchTips(f), tips, 'nothing is committed');
    assert.equal(ledgerCard(f).dirtyWorktreeWait?.path, cwd, 'the question is recorded');
    assert.equal(bossMail(sent).length, 1);
    record(f, answer);
    await startCard(f);
    assert.equal(headName(cwd), 'bulb/wwr-x');
    assert.equal(branchTips(f), tips, 'still nothing committed');
    assert.equal(read(cwd, 'CLAUDE.md'), answer === 'keep' ? 'staged\n' : 'GT-SENTINEL\n');
    assert.equal(fs.existsSync(path.join(cwd, 'note.txt')), answer === 'keep');
    assert.equal(discardRefs(f).length, answer === 'keep' ? 0 : 1);
  });

  test(`own detached worktree: a ${answer} recorded before any question is applied, not cleared unused`, async (t) => {
    const f = floor(t);
    const cwd = await detachedAtParent(f);
    fs.writeFileSync(path.join(cwd, 'CLAUDE.md'), 'edited\n');
    const tips = branchTips(f);
    record(f, answer);
    await startCard(f);
    assert.equal(headName(cwd), 'bulb/wwr-x');
    assert.equal(branchTips(f), tips, 'nothing is committed');
    assert.equal(read(cwd, 'CLAUDE.md'), answer === 'keep' ? 'edited\n' : 'GT-SENTINEL\n');
    assert.equal(discardRefs(f).length, answer === 'keep' ? 0 : 1);
    assert.equal(ledgerCard(f).dirtyWorktreeResolution, undefined);
    if (answer === 'discard') assert.ok(String(ledgerCard(f).notes).includes(`git stash apply ${discardRefs(f)[0]}`));
  });
}

test('own detached worktree: a switch that fails on a stale index.lock offers no discard and records no wait', async (t) => {
  const f = floor(t);
  const cwd = await detachedAtParent(f);
  fs.writeFileSync(path.join(cwd, 'evidence.txt'), 'parent run');
  const lock = sh(cwd, 'rev-parse', '--path-format=absolute', '--git-path', 'index.lock');
  // A folder in the lock's place fails the switch and is not a lock a dead git left, so the start does not clear it.
  fs.mkdirSync(lock);
  const sent = spyMail(f);
  await assert.rejects(startCard(f), (e) => /could not switch[\s\S]*index\.lock/.test(e.message) && !/discard/.test(e.message));
  assert.equal(ledgerCard(f).dirtyWorktreeWait, undefined);
  assert.equal(bossMail(sent).length, 1);
  assert.doesNotMatch(bossMail(sent)[0].body, /discard/);
  fs.rmdirSync(lock);
  await startCard(f);
  assert.equal(headName(cwd), 'bulb/wwr-x');
  assert.equal(read(cwd, 'evidence.txt'), 'parent run');
});

test('own detached worktree with commits on no branch: a refused park asks, leaves HEAD as it was, and discard starts the card', async (t) => {
  const f = floor(t);
  const cwd = await detachedAtParent(f);
  commitOn(cwd, 'Loose.cs', 'on no branch');
  const loose = sh(cwd, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(cwd, 'CLAUDE.md'), 'edited\n');
  const hook = path.join(f.repo, '.git', 'hooks', 'pre-commit');
  fs.writeFileSync(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  await assert.rejects(startCard(f), /could not park[\s\S]*dirtyWorktreeResolution/);
  assert.equal(headName(cwd), 'HEAD', 'the checkout is as it was');
  assert.equal(sh(cwd, 'rev-parse', 'HEAD'), loose);
  assert.equal(ledgerCard(f).dirtyWorktreeWait?.path, cwd);
  record(f, 'discard');
  await startCard(f);
  assert.equal(headName(cwd), 'bulb/wwr-x');
  assert.equal(read(cwd, 'CLAUDE.md'), 'GT-SENTINEL\n');
  assert.equal(discardRefs(f).length, 1);
  assert.equal(sh(f.repo, 'rev-parse', `bulb-1/rescue-${loose.slice(0, 7)}`), loose, 'the loose commit stays on its rescue branch');
});

test('own worktree stopped in a merge: the refusal says keep and discard do not apply yet, and the answer waits', async (t) => {
  const f = floor(t);
  const cwd = await ownOnBase(f);
  sh(cwd, 'switch', '-q', '--detach', 'bulb/wwr-x~1');
  fs.writeFileSync(path.join(cwd, 'CLAUDE.md'), 'edited\n');
  fs.writeFileSync(path.join(sh(cwd, 'rev-parse', '--absolute-git-dir'), 'MERGE_HEAD'), `${sh(cwd, 'rev-parse', 'HEAD')}\n`);
  record(f, 'discard');
  await assert.rejects(startCard(f), /finish or abort[\s\S]*do not apply until then/);
  assert.equal(read(cwd, 'CLAUDE.md'), 'edited\n');
  assert.equal(ledgerCard(f).dirtyWorktreeResolution, 'discard', 'it is applied once the merge is done');
  assert.deepEqual(discardRefs(f), []);
});

test('own worktree on the base: a modified tracked file is refused without a resolution, and keep takes it along', async (t) => {
  const f = floor(t);
  const cwd = await ownOnBase(f);
  fs.writeFileSync(path.join(cwd, 'CLAUDE.md'), 'edited\n');
  await assert.rejects(startCard(f), /dirtyWorktreeResolution keep/);
  assert.equal(read(cwd, 'CLAUDE.md'), 'edited\n');
  assert.equal(headName(cwd), 'master');
  record(f, 'keep');
  await startCard(f);
  assert.equal(headName(cwd), 'bulb/wwr-x');
  assert.equal(read(cwd, 'CLAUDE.md'), 'edited\n');
  assert.deepEqual(discardRefs(f), []);
  assert.equal(ledgerCard(f).dirtyWorktreeResolution, undefined, 'the start clears the resolution');
});

test('own worktree on the base: discard clears only the uncommitted files, and the saved copy brings them back', async (t) => {
  const f = floor(t);
  const cwd = await ownOnBase(f);
  fs.writeFileSync(path.join(cwd, 'CLAUDE.md'), 'edited\n');
  fs.writeFileSync(path.join(cwd, 'New.cs'), 'new');
  fs.symlinkSync(f.vaultHome, path.join(cwd, 'Pack'), 'dir');
  await assert.rejects(startCard(f), /discard/);
  record(f, 'discard');
  await startCard(f);
  assert.equal(headName(cwd), 'bulb/wwr-x');
  assert.equal(read(cwd, 'CLAUDE.md'), 'GT-SENTINEL\n');
  assert.equal(fs.existsSync(path.join(cwd, 'New.cs')), false);
  assert.equal(read(cwd, 'Library', 'cache.bin'), 'warm', 'ignored files stay');
  assert.ok(fs.lstatSync(path.join(cwd, 'Pack')).isSymbolicLink(), 'a pack mount stays');
  const [ref] = discardRefs(f);
  assert.ok(ref, 'a copy was saved');
  assert.ok(String(ledgerCard(f).notes).includes(`git stash apply ${ref}`), 'the card says how to recover them');
  sh(cwd, 'stash', 'apply', ref);
  assert.equal(read(cwd, 'CLAUDE.md'), 'edited\n');
  assert.equal(read(cwd, 'New.cs'), 'new');
});

test('own worktree on the base: a discard that would lose a nested repo\'s files changes nothing and says so', async (t) => {
  const f = floor(t);
  const cwd = await ownOnBase(f);
  fs.writeFileSync(path.join(cwd, 'CLAUDE.md'), 'edited\n');
  const nested = path.join(cwd, 'nested');
  fs.mkdirSync(nested);
  sh(nested, 'init', '-q');
  commitOn(nested, 'Inner.cs', 'inner');
  await assert.rejects(startCard(f), /dirtyWorktreeResolution/);
  record(f, 'discard');
  await assert.rejects(startCard(f), /discard was not applied[\s\S]*nested git repo/);
  assert.equal(read(cwd, 'CLAUDE.md'), 'edited\n');
  assert.equal(read(nested, 'Inner.cs'), 'inner');
  assert.equal(sh(cwd, 'diff', '--cached', '--name-only'), '', 'the index is as it was');
  assert.deepEqual(discardRefs(f), []);
});

test('a question about the worker\'s own files stays for the answer, and ends when the card moves to another worker', async (t) => {
  const f = floor(t);
  const cwd = await ownOnBase(f);
  f.setCards([codeCard({ assignment: 'pool' })]);
  fs.writeFileSync(path.join(cwd, 'CLAUDE.md'), 'edited\n');
  await assert.rejects(startCard(f), /dirtyWorktreeResolution/);
  await f.hive.liftDirtyWaits();
  assert.equal(ledgerCard(f).dirtyWorktreeWait?.path, cwd, 'a pool pass leaves it for the Boss to answer');
  f.hive.patchTask('wwr-x', { assignee: 'fuec-1' });
  await f.hive.liftDirtyWaits();
  assert.equal(ledgerCard(f).dirtyWorktreeWait, undefined, 'another worker does not wait on files it never uses');
});

test('a question about the worker\'s own files outlives the refused start\'s claim, and the answer reaches only that folder', async (t) => {
  const f = floor(t);
  const cwd = await ownOnBase(f);
  f.setCards([codeCard({ status: 'todo', assignment: 'pool', claimId: 'claim-a' })]);
  fs.writeFileSync(path.join(cwd, 'CLAUDE.md'), 'edited\n');
  await assert.rejects(startCard(f), /dirtyWorktreeResolution/);
  f.hive.patchTask('wwr-x', poolClaimReleasePatch());
  await f.hive.liftDirtyWaits();
  const card = ledgerCard(f);
  assert.equal(card.dirtyWorktreeWait?.path, cwd, 'nobody else holds the card, so the question stays');
  assert.equal(isCardBlocked(card, [card]), true, 'the pool does not claim it');
  assert.equal(computeWaitingOn(card, [card]).find((w) => w.kind === 'dirty-worktree')?.mustAct, 'boss');

  // B's own folder for the card, detached with a change of its own.
  const other = path.join(path.dirname(path.dirname(cwd)), 'fuec-1', path.basename(cwd));
  sh(f.repo, 'worktree', 'add', '-q', '--detach', other, 'bulb/wwr-x~1');
  fs.writeFileSync(path.join(other, 'CLAUDE.md'), 'B edit\n');
  record(f, 'discard');
  f.hive.patchTask('wwr-x', { assignee: 'fuec-1', claimId: 'claim-b' });
  await assert.rejects(f.hive.ensureAgent({ id: 'fuec-1', name: 'Fuec', provider: 'claude', cwd: f.vaultHome }), /dirtyWorktreeResolution/);
  assert.equal(read(cwd, 'CLAUDE.md'), 'GT-SENTINEL\n', 'the folder the mail named is cleared');
  assert.equal(read(other, 'CLAUDE.md'), 'B edit\n', 'the answer does not reach B\'s folder');
  assert.equal(discardRefs(f).length, 1);
  assert.equal(ledgerCard(f).dirtyWorktreeWait?.path, other, 'B\'s files get their own question');
  assert.equal(ledgerCard(f).dirtyWorktreeResolution, undefined);
});

test('a discard that fails under another worker\'s start stays a question about the first worker\'s own files', async (t) => {
  const f = floor(t);
  const cwd = await ownOnBase(f);
  f.setCards([codeCard({ status: 'todo', assignment: 'pool', claimId: 'claim-a' })]);
  fs.writeFileSync(path.join(cwd, 'CLAUDE.md'), 'edited\n');
  await assert.rejects(startCard(f), /dirtyWorktreeResolution/);
  f.hive.patchTask('wwr-x', poolClaimReleasePatch());
  // A is still running, between turns: a question without the own-folder mark would ask A to commit.
  f.hive.liveHolder = (id) => id === 'bulb-1' ? { card: null, atRest: true, atRestKnown: true } : null;
  record(f, 'discard');
  fs.writeFileSync(path.join(cwd, 'CLAUDE.md'), 'edited again\n');
  f.hive.patchTask('wwr-x', { assignee: 'fuec-1', claimId: 'claim-b' });
  await assert.rejects(f.hive.ensureAgent({ id: 'fuec-1', name: 'Fuec', provider: 'claude', cwd: f.vaultHome }), /changed after the question/);
  f.hive.patchTask('wwr-x', poolClaimReleasePatch());
  await f.hive.liftDirtyWaits();
  const card = ledgerCard(f);
  assert.equal(card.dirtyWorktreeWait?.path, cwd);
  assert.equal(computeWaitingOn(card, [card]).find((w) => w.kind === 'dirty-worktree')?.mustAct, 'boss', 'nobody can commit these for the Boss');
  assert.equal(read(cwd, 'CLAUDE.md'), 'edited again\n', 'nothing was cleared');
});

/** fuec-1's worktree on a branch of the card, with one uncommitted file and a warm Library. */
function heldByOther(f) {
  commitOn(f.repo, '.gitignore', 'Library/\n');
  const theirs = path.join(f.scratch, 'fuec-1', 'GT-x');
  sh(f.repo, 'worktree', 'add', '-q', '-b', 'fuec/wwr-x', theirs, 'master');
  fs.writeFileSync(path.join(theirs, 'wip.cs'), 'not committed');
  fs.mkdirSync(path.join(theirs, 'Library'));
  fs.writeFileSync(path.join(theirs, 'Library', 'cache.bin'), 'warm');
  f.setCards([codeCard(), codeCard({ id: 'other-card', assignee: 'fuec-1' })]);
  return theirs;
}

for (const resolution of ['discard', 'keep']) {
  test(`a holder that woke on another card after the question: ${resolution} is applied once it is at rest`, async (t) => {
    const f = floor(t);
    const theirs = heldByOther(f);
    await assert.rejects(startCard(f), /keep or discard/);
    record(f, resolution);
    let atRest = false;
    f.hive.setLiveAgentSource(() => ['fuec-1']);
    f.hive.setAgentAtRestSource(() => atRest);
    if (resolution === 'discard') {
      await assert.rejects(startCard(f), /discard was not applied: fuec-1 is busy/);
      assert.equal(read(theirs, 'wip.cs'), 'not committed', 'nothing changes under an open turn');
      atRest = true;
      // The refused start left a wait, which the pool pass ends before the card is offered again.
      assert.equal(ledgerCard(f).branchHeldWait?.path, theirs);
      await f.hive.liftBranchHeldWaits();
      assert.equal(ledgerCard(f).branchHeldWait, undefined);
    } else atRest = true;
    await startCard(f);
    assert.equal(read(theirs, 'Library', 'cache.bin'), 'warm', 'the folder its session runs in stays, Library and all');
    assert.equal(fs.existsSync(path.join(theirs, 'wip.cs')), resolution === 'keep');
    const refs = discardRefs(f);
    assert.equal(refs.length, resolution === 'keep' ? 0 : 1);
    if (refs.length) assert.equal(sh(f.repo, 'show', `${refs[0]}:wip.cs`), 'not committed');
  });
}

test('discard on a dead holder\'s worktree keeps its Library', async (t) => {
  const f = floor(t);
  const theirs = heldByOther(f);
  await assert.rejects(startCard(f), /keep or discard/);
  record(f, 'discard');
  const inj = await startCard(f);
  const where = fs.existsSync(theirs) ? theirs : inj.cwd;
  assert.equal(read(where, 'Library', 'cache.bin'), 'warm');
  assert.equal(fs.existsSync(path.join(where, 'wip.cs')), false);
  assert.equal(discardRefs(f).length, 1);
});
