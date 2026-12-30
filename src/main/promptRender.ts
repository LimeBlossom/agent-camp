// Card 2200: the harness prices prompt growth by rendering what the models receive at a commit (the worker and Boss start
// prompts for four sample card shapes, the worker and Boss role prompts per provider and memory, graph and tools flags, the camp MCP tool list, the bundled message templates,
// the setup prompt seed and the worker and Boss launch config), not by scanning source. toolDetail is left out: its phrases
// reach only the UI.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTreeSync } from './removeTree';
import { fenceHost } from './hostFence';

type GitCmd = (cwd: string, args: string[]) => { status: number; stdout: string; stderr: string };

/** What a render needs from a commit's tree: the source, its bundled resources and the TypeScript loader. */
export const RENDER_PATHS: readonly string[] = ['src', 'resources', 'test-support', 'package.json', 'tsconfig.json', 'tsconfig.node.json', 'tsconfig.web.json'];
/** A cold render transpiles hive.ts and its imports; past this the commit counts as unrenderable. */
const RENDER_TIMEOUT_MS = 120_000;
const ARCHIVE_MAX_BYTES = 512 * 1024 * 1024;

/** The only parent variables the render child inherits: it runs the commit under review, so secrets must not reach it. */
const RENDER_ENV_ALLOW: readonly string[] = ['PATH', 'TMPDIR', 'LANG', 'LC_ALL'];

/** The environment for the render child: the allow-listed parent variables, a throwaway HOME, and ELECTRON_RUN_AS_NODE. */
export function renderChildEnv(parent: NodeJS.ProcessEnv, home: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const k of RENDER_ENV_ALLOW) if (parent[k] !== undefined) env[k] = parent[k];
  env.HOME = home;
  env.ELECTRON_RUN_AS_NODE = '1';
  return env;
}

/** Runs in a child node on an exported tree (argv[2]) with that tree's own loader, and prints the rendered sizes as JSON. */
const RENDER_SCRIPT = String.raw`'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const dir = process.argv[2];
const loadTs = require(path.join(dir, 'test-support', 'load-ts.cjs'));
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-render-home-'));
const root = path.join(home, 'hive');
fs.mkdirSync(root, { recursive: true });
try {
  const sizes = {};
  const { startPromptText } = loadTs('src/shared/dormantWake.ts');
  const agentDir = path.join(root, 'agents', 'a');
  const base = (isGod) => ({
    isGod,
    memoryPath: path.join(agentDir, 'memory.md'),
    archivePath: path.join(agentDir, 'memory-archive.md'),
    memoryChars: 100,
    myTasksPath: path.join(agentDir, 'my-tasks.md'),
    tasksPath: path.join(root, 'tasks.json'),
    inboxDir: path.join(agentDir, 'inbox'),
    tasks: [],
    messages: [],
    owned: []
  });
  const card = { id: 'task-1', status: 'doing', title: 'Sample card', project: 'PokeCamp', description: 'Sample description.', brief: 'Sample brief.', bossNotes: ['Sample note.'] };
  const plainCard = { id: 'task-2', title: 'Plain card', project: 'Other' };
  const message = { id: 'm1', from: 'boss', subject: 'Sample message' };
  const owned = [{ id: 'task-3', title: 'Owned card', waitingOn: [{ kind: 'restart' }] }];
  // Each shape reaches a different branch of the start prompt: a described PokeCamp card, a bare card of another
  // project, mail alone, and a wake that carries a handoff, a Boss reason and parked cards.
  const shapes = {
    full: { tasks: [card], messages: [message] },
    plain: { tasks: [plainCard] },
    mailOnly: { messages: [message] },
    wake: { tasks: [], messages: [message], handoff: 'Sample handoff.', bossReason: 'Sample reason.', owned }
  };
  for (const [shape, extra] of Object.entries(shapes)) {
    for (const isGod of [false, true]) {
      sizes['start:' + shape + ':' + (isGod ? 'boss' : 'worker')] = startPromptText({ ...base(isGod), ...extra }).length;
    }
  }
  const { HiveManager } = loadTs('src/main/hive.ts');
  const hive = new HiveManager(() => home);
  // The role prompt varies by provider, role and the memory, graph and tools lines a launch adds.
  for (const provider of ['claude', 'codex']) {
    for (const isGod of [false, true]) {
      const id = isGod ? 'boss' : 'w1';
      const meta = { id, name: id, isGod, provider };
      for (const memory of [false, true]) {
        for (const graph of [false, true]) {
          const key = ['role', provider, isGod ? 'boss' : 'worker', memory ? 'mem' : '', graph ? 'kg' : ''].join(':');
          sizes[key] = hive.injectedPrompt(meta, path.join(root, 'agents', id), root, memory, graph, '/sample/kg-cli', 'Sample tools line.').length;
        }
      }
    }
  }
  const { CAMP_MCP_TOOLS } = loadTs('src/main/campTools.ts');
  sizes.tools = JSON.stringify(CAMP_MCP_TOOLS).length;
  const { BUNDLED_MESSAGE_TEMPLATES } = loadTs('src/main/messageTemplates.ts');
  sizes.messages = JSON.stringify(BUNDLED_MESSAGE_TEMPLATES).length;
  const { toolCatalog, setupPrompt } = loadTs('src/shared/toolCatalog.ts');
  sizes.setup = setupPrompt(toolCatalog().map((t) => ({ ...t, found: false, path: null, installCommand: t.install.posix }))).length;
  const { buildWorkerLaunch } = loadTs('src/main/workerLaunch.ts');
  const launch = (isGod, agentId) => JSON.stringify(buildWorkerLaunch({ requestCommand: 'claude', autoMode: true, isGod, agentId }));
  sizes.launch = launch(false, 'w1').length + launch(true, 'boss').length;
  process.stdout.write(JSON.stringify(sizes));
} finally {
  fs.rmSync(home, { recursive: true, force: true });
}
`;

/** Rendered prompt sizes per commit sha: a merge base is shared by every branch cut from it. A sha that failed to render
 *  is cached as UNRENDERABLE, so a commit that cannot render costs one 120 s attempt, not one per merge check. */
const UNRENDERABLE = 'unrenderable' as const;
const renderedCache = new Map<string, number | typeof UNRENDERABLE>();
/** Renders under way, so two callers asking for one sha share the child. */
const inFlight = new Map<string, Promise<void>>();

/** The cached result for `sha`: a total, undefined when it cannot render, or 'unknown' when it was never tried. */
export function peekRenderedPromptChars(sha: string): number | undefined | 'unknown' {
  const hit = renderedCache.get(sha);
  return hit === undefined ? 'unknown' : hit === UNRENDERABLE ? undefined : hit;
}

/** Forget cached renders (tests). */
export function clearRenderedPromptCache(): void {
  renderedCache.clear();
  inFlight.clear();
}

/** What a render needs from the repo before any child runs; undefined when this sha has no renderable tree. */
function renderPaths(repo: string, sha: string, gitCmd: GitCmd): string[] | undefined {
  const top = gitCmd(repo, ['ls-tree', '--name-only', sha]);
  if (top.status !== 0) return undefined;
  const present = new Set(top.stdout.split('\n').map((s) => s.trim()).filter(Boolean));
  if (!present.has('src') || !present.has('test-support')) return undefined;
  if (!existsSync(join(repo, 'node_modules'))) return undefined;
  return RENDER_PATHS.filter((p) => present.has(p));
}

function totalOf(stdout: string): number | undefined {
  const sizes = JSON.parse(stdout) as Record<string, unknown>;
  const values = Object.values(sizes);
  if (!values.length || !values.every((v) => typeof v === 'number')) return undefined;
  return (values as number[]).reduce((a, b) => a + b, 0);
}

/** A child run that never blocks the main thread: resolves with its exit status and stdout, null status on timeout or spawn error. */
function runAsync(cmd: string, args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number; stdin?: NodeJS.ReadableStream }): Promise<{ status: number | null; stdout: string }> {
  return new Promise((resolve) => {
    let out = '';
    let done = false;
    const finish = (status: number | null): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ status, stdout: out });
    };
    const child = spawn(cmd, args, { cwd: opts.cwd, env: opts.env, stdio: [opts.stdin ? 'pipe' : 'ignore', 'pipe', 'ignore'] });
    const timer = setTimeout(() => { child.kill('SIGKILL'); finish(null); }, opts.timeoutMs ?? RENDER_TIMEOUT_MS);
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (d: string) => { if (out.length < ARCHIVE_MAX_BYTES) out += d; });
    child.on('error', () => finish(null));
    child.on('close', (code) => finish(code));
    opts.stdin?.pipe(child.stdin!);
  });
}

/** Renders `sha` without blocking the main thread and caches the outcome, a failure included. */
async function renderAsync(repo: string, sha: string, gitCmd: GitCmd): Promise<void> {
  const paths = renderPaths(repo, sha, gitCmd);
  if (!paths) { renderedCache.set(sha, UNRENDERABLE); return; }
  const dir = mkdtempSync(join(tmpdir(), 'md-render-tree-'));
  try {
    const tree = join(dir, 'tree');
    mkdirSync(tree);
    const archive = spawn('git', ['archive', '--format=tar', sha, '--', ...paths], { cwd: repo, stdio: ['ignore', 'pipe', 'ignore'] });
    const archiveDone = new Promise<number | null>((resolve) => { archive.on('error', () => resolve(null)); archive.on('close', (c) => resolve(c)); });
    const x = await runAsync('tar', ['-x', '-C', tree], { stdin: archive.stdout!, timeoutMs: RENDER_TIMEOUT_MS });
    if (x.status !== 0 || (await archiveDone) !== 0) { renderedCache.set(sha, UNRENDERABLE); return; }
    symlinkSync(join(repo, 'node_modules'), join(tree, 'node_modules'));
    const script = join(dir, 'render.cjs');
    writeFileSync(script, RENDER_SCRIPT);
    const fenced = fenceHost(process.execPath, [script, tree]);
    const run = await runAsync(fenced.file, fenced.args, { cwd: tree, env: renderChildEnv(process.env, dir) });
    const total = run.status === 0 ? totalOf(run.stdout) : undefined;
    renderedCache.set(sha, total ?? UNRENDERABLE);
  } catch {
    renderedCache.set(sha, UNRENDERABLE);
  } finally {
    removeTreeSync(dir);
  }
}

/** Starts (or joins) the non-blocking render of `sha` and resolves when its outcome is cached. */
export function prewarmRenderedPrompt(repo: string, sha: string, gitCmd: GitCmd): Promise<void> {
  if (renderedCache.has(sha)) return Promise.resolve();
  let p = inFlight.get(sha);
  if (!p) {
    p = renderAsync(repo, sha, gitCmd).finally(() => inFlight.delete(sha));
    inFlight.set(sha, p);
  }
  return p;
}

/** True while a render of `sha` is under way. */
export function renderInFlight(sha: string): boolean {
  return inFlight.has(sha);
}

/** Total characters of rendered prompt and tool-description text at `sha` in `repo`, or undefined when that tree cannot render.
 *  A sha already rendered (or failed) answers from the cache; only a sha nobody warmed renders here, on the calling thread. */
export function renderedPromptChars(repo: string, sha: string, gitCmd: GitCmd): number | undefined {
  const seen = peekRenderedPromptChars(sha);
  if (seen !== 'unknown') return seen;
  const paths = renderPaths(repo, sha, gitCmd);
  if (!paths) { renderedCache.set(sha, UNRENDERABLE); return undefined; }
  const dir = mkdtempSync(join(tmpdir(), 'md-render-tree-'));
  try {
    const tar = spawnSync('git', ['archive', '--format=tar', sha, '--', ...paths], { cwd: repo, maxBuffer: ARCHIVE_MAX_BYTES });
    if (tar.status !== 0 || !tar.stdout?.length) throw new Error('archive');
    const tree = join(dir, 'tree');
    mkdirSync(tree);
    const x = spawnSync('tar', ['-x', '-C', tree], { input: tar.stdout, maxBuffer: ARCHIVE_MAX_BYTES });
    if (x.status !== 0) throw new Error('tar');
    symlinkSync(join(repo, 'node_modules'), join(tree, 'node_modules'));
    const script = join(dir, 'render.cjs');
    writeFileSync(script, RENDER_SCRIPT);
    const fenced = fenceHost(process.execPath, [script, tree]);
    const run = spawnSync(fenced.file, fenced.args, { cwd: tree, encoding: 'utf8', timeout: RENDER_TIMEOUT_MS, env: renderChildEnv(process.env, dir), maxBuffer: 1024 * 1024 });
    const total = run.status === 0 ? totalOf(run.stdout) : undefined;
    renderedCache.set(sha, total ?? UNRENDERABLE);
    return total;
  } catch {
    renderedCache.set(sha, UNRENDERABLE);
    return undefined;
  } finally {
    removeTreeSync(dir);
  }
}
