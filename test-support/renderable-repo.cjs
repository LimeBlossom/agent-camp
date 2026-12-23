'use strict';

// Card 2200: a throwaway Camp repo whose lime/local is this checkout's own source tree, so the harness can render the
// real worker start prompt, Boss prompt and camp MCP tool descriptions at the merge base and at the branch tip.
// One seed repo per test process; every fixture is a cheap --shared clone of it with its own worker branch.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const rmTree = require('./rm-tree.cjs');

const ROOT = path.resolve(__dirname, '..');
/** What the renderers need from the checkout: the source, its bundled resources and the toolchain config. */
const RENDER_PATHS = ['src', 'resources', 'test-support', 'package.json', 'tsconfig.json', 'tsconfig.node.json', 'tsconfig.web.json'];

const git = (...args) => {
  const r = spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) throw new Error('git ' + args.join(' ') + ' failed: ' + (r.stderr || r.stdout));
  return r.stdout.trim();
};

let seed = null;

/** The seed repo: lime/local holds the working-tree copy of RENDER_PATHS (uncommitted edits included). */
function seedRepo() {
  if (seed) return seed;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-render-seed-'));
  process.on('exit', () => rmTree(dir));
  git('init', '-q', '-b', 'lime/local', dir);
  const files = spawnSync('git', ['-C', ROOT, 'ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...RENDER_PATHS], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).stdout.split('\0').filter(Boolean);
  for (const rel of files) {
    const from = path.join(ROOT, rel);
    if (!fs.existsSync(from)) continue;
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.copyFileSync(from, path.join(dir, rel));
  }
  git('-C', dir, 'add', '-A');
  git('-C', dir, 'commit', '-qm', 'seed');
  seed = dir;
  return dir;
}

/** Applies edits ({ rel: text | (old) => new }) in `dir` and stages them. An edit function sees '' for a new file. */
function applyEdits(dir, edits) {
  for (const [rel, edit] of Object.entries(edits)) {
    const abs = path.join(dir, rel);
    const old = fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8') : '';
    const next = typeof edit === 'function' ? edit(old) : edit;
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, next);
    git('-C', dir, 'add', rel);
  }
}

/** Commits edits on the worktree's branch (amend: true rewrites the tip instead). */
function commitEdits(wt, edits, { amend = false, message = 'worker change' } = {}) {
  applyEdits(wt, edits);
  git('-C', wt, 'commit', '-q', ...(amend ? ['--amend', '--no-edit'] : ['-m', message]));
  return git('-C', wt, 'rev-parse', 'HEAD');
}

/** A repo (lime/local = this checkout) with branch worker/camp-1 checked out in a worktree and `edits` committed on it. */
function renderableRepo(t, edits, { branch = 'worker/camp-1' } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-render-repo-'));
  t.after(() => rmTree(tmp));
  const repo = path.join(tmp, 'repo');
  git('clone', '-q', '--shared', '-b', 'lime/local', seedRepo(), repo);
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(repo, 'node_modules'));
  fs.appendFileSync(path.join(repo, '.git', 'info', 'exclude'), '\nnode_modules\n');
  const wt = path.join(tmp, 'wt');
  git('-C', repo, 'worktree', 'add', '-q', '-b', branch, wt, 'lime/local');
  const head = Object.keys(edits).length ? commitEdits(wt, edits) : git('-C', wt, 'rev-parse', 'HEAD');
  return { repo, wt, branch, head, deps: { repos: { GT: repo, HoHo: repo, Camp: repo } } };
}

/** Inserts `text` before the first `anchor` in `src`; throws when the anchor is gone so a stale fixture fails loudly. */
function insertBefore(src, anchor, text, rel) {
  const at = src.indexOf(anchor);
  if (at < 0) throw new Error('fixture anchor not found in ' + rel + ': ' + anchor);
  return src.slice(0, at) + text + src.slice(at);
}

/** Replaces the first `anchor` in `src`; throws when the anchor is gone. */
function replaceOnce(src, anchor, text, rel) {
  if (!src.includes(anchor)) throw new Error('fixture anchor not found in ' + rel + ': ' + anchor);
  return src.replace(anchor, () => text);
}


// Edits whose effect on the rendered prompts is known (card 2200). Each throws when its anchor is gone.

const HIVE = 'src/main/hive.ts';
/** The role prompt text moved here from hive.ts (card 4500). */
const HIVE_PROMPTS = 'src/main/hivePrompts.ts';
const DORMANT = 'src/shared/dormantWake.ts';
const CAMP_TOOLS = 'src/main/campToolDefsAsks.ts';
const ENV_LINE = '    `Env vars available to you: AGENT_ID, AGENT_NAME, HIVE_ROOT, AGENT_DIR.`';
const READ_MEMORY = '  steps.push(`Read ${w.memoryPath}.`);';

/** A multi-line template literal in the role prompt both Boss and worker get; every line is under 60 characters. */
const bossPromptGrows = { [HIVE_PROMPTS]: (s) => insertBefore(s, ENV_LINE, '    `Keep the queue short.\nRead each card once.\nReport in one line.\nThen end the turn.`,\n', HIVE_PROMPTS) };
/** The same shape of literal in hive.ts that no prompt renders. */
const deadTemplate = { [HIVE]: (s) => s + '\nexport const NOT_A_PROMPT_2200 = `Nothing renders this.\nIt is only a constant.\nNo model reads it.`;\n' };
/** Short concatenated strings added to the worker start prompt. */
const startPromptGrows = { [DORMANT]: (s) => insertBefore(s, READ_MEMORY, "  steps.push('Keep it short. ' +\n    'Read each card once. ' +\n    'Report in one line.');\n", DORMANT) };

/** Growth reached only when a launch sets semanticMemory: the default flags render none of it. */
const memoryLineGrows = { [HIVE_PROMPTS]: (s) => replaceOnce(s, 'memory.md, memory-archive.md and your other', 'Keep each recall short. memory.md, memory-archive.md and your other', HIVE_PROMPTS) };
/** Growth reached only by a wake that carries a handoff note: the sample card shape renders none of it. */
const handoffGrows = { [DORMANT]: (s) => replaceOnce(s, 'That session may have left uncommitted changes:', 'Keep your first reply to one line. That session may have left uncommitted changes:', DORMANT) };
/** Growth in the Boss idle line, reached only when no work is pending. */
const idleLineGrows = { [DORMANT]: (s) => replaceOnce(s, "'Then wait for the next message.'", "'Then wait for the next message. Keep your reply to one line.'", DORMANT) };

/** Edits the tool definitions in campToolDefsAsks.ts (the first tool, ask_lime, onward) with `fn` (its text after the opening brace). */
const inTools = (fn, file = CAMP_TOOLS, tool = 'ASK_LIME_TOOL') => ({
  [file]: (s) => {
    const m = new RegExp('export const ' + tool + '[^=\\n]*=\\s*\\{').exec(s);
    if (!m) throw new Error('fixture anchor not found: ' + tool + ' definition');
    const cut = m.index + m[0].length;
    const rest = fn(s.slice(cut));
    if (rest === s.slice(cut)) throw new Error('fixture edit changed nothing in the tool definitions');
    return s.slice(0, cut) + rest;
  }
});
const toolDescriptionGrows = inTools((r) => r.replace("description: '", () => "description: 'Read this whole description first. "));
const toolDescriptionShrinks = inTools((r) => r.replace(/description: '([^'\\]{40,})'/, (_, d) => "description: '" + d.slice(0, 20) + "'"));
const toolEnumGrows = inTools((r) => r.replace(/enum: \[([^\]]*)\]/, (_, v) => 'enum: [' + v + ", 'shutdown2200']"), 'src/main/campToolDefsCards.ts', 'CREATE_CARD_TOOL');
const toolCodeOnly = { [CAMP_TOOLS]: (s) => s + '\nexport function helper2200(n: number): string {\n  return `helper value ${n} for an unused code path, never a tool description`;\n}\n' };

const MESSAGE_TEMPLATES = 'src/main/messageTemplates.ts';
const TOOL_CATALOG = 'src/shared/toolCatalog.ts';
const TOOL_DETAIL = 'src/shared/toolDetail.ts';
const WORKER_LAUNCH = 'src/main/workerLaunch.ts';
/** Grows a bundled message template, the setup prompt seed, or a worker's launch config (rendered, so net higher). */
const messageTemplateGrows = { [MESSAGE_TEMPLATES]: (s) => replaceOnce(s, "    'You have {{count}}", "    'Read each one in full. You have {{count}}", MESSAGE_TEMPLATES) };
const setupPromptGrows = { [TOOL_CATALOG]: (s) => replaceOnce(s, "'Set up my missing local tooling.", "'Set up my missing local tooling now, one tool at a time.", TOOL_CATALOG) };
const workerLaunchGrows = { [WORKER_LAUNCH]: (s) => replaceOnce(s, "CLAUDE_CODE_AUTO_COMPACT_WINDOW: '250000'", "CLAUDE_CODE_AUTO_COMPACT_WINDOW: '2500000'", WORKER_LAUNCH) };
/** A thought-bubble phrase: the UI shows it, no model reads it. */
const toolDetailGrows = { [TOOL_DETAIL]: (s) => replaceOnce(s, "'updating the to-do list'", "'updating the to-do list for the card'", TOOL_DETAIL) };
/** Adds a startFresh call to hive.ts: wake code the harness cannot price. */
const wakeCallAdded = { [HIVE]: (s) => s + '\nexport function wake2200(h: Record<string, (n: number) => void>, n: number): number {\n  h.startFresh(n);\n  return n;\n}\n' };

module.exports = {
  renderableRepo, commitEdits, insertBefore, replaceOnce, git,
  HIVE, bossPromptGrows, deadTemplate, startPromptGrows, memoryLineGrows, handoffGrows, idleLineGrows, toolDescriptionGrows, toolDescriptionShrinks, toolEnumGrows, toolCodeOnly,
  messageTemplateGrows, setupPromptGrows, workerLaunchGrows, toolDetailGrows, wakeCallAdded
};
