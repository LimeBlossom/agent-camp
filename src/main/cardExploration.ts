/** Card-start exploration (card 2479): a throwaway cheap-model helper reads what the card points at and its findings go on the card. */
import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { SHORT_CACHE_ENV } from '../shared/claudeCacheEnv';
import { EXPLORATION_MARKER } from '../shared/explorationBlock';
import { claudeHelperArgv, helperModelForKind, helperStreamOf, type HelperRun, type HelperUsage } from './claudeHelper';
import { settingEffort } from './effortSetting';

export { EXPLORATION_MARKER } from '../shared/explorationBlock';
/** The longest findings kept on a card; the worker re-reads them every turn. */
export const EXPLORATION_MAX_CHARS = 4000;
/** A helper run past this is dropped: the worker starts without findings rather than waiting. */
export const EXPLORATION_TIMEOUT_MS = 180_000;

/** Runs the helper's claude CLI from Camp's main process, read-only (claudeHelperArgv denies every write tool).
 *  The child leads its own process group so an abort kills the CLI's MCP servers and tool subprocesses too;
 *  the group kill (process.kill(-pid)) is POSIX-only, and on Windows it falls back to killing the CLI. */
export const runHelperCommand: HelperRun = (argv, cwd, opts) => new Promise((resolve, reject) => {
  const env: NodeJS.ProcessEnv = { ...process.env, DISABLE_AUTOUPDATER: '1', ...SHORT_CACHE_ENV };
  delete env.ELECTRON_RUN_AS_NODE; delete env.HIVE_SOCK; delete env.CAMP_HOOK_SOCK;
  const child = spawn(argv.command, argv.args, { cwd, env, detached: true, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
  let stdout = '';
  child.stdout.on('data', (d) => { stdout += String(d); });
  const kill = () => {
    try { process.kill(-(child.pid as number), 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* already gone */ } }
  };
  // { once: true } only drops the listener when the signal fires, so a child that ends first must remove it.
  const unlisten = () => opts?.signal?.removeEventListener('abort', kill);
  child.on('error', (err) => { unlisten(); reject(err); });
  child.on('close', (code) => { unlisten(); resolve({ code, stdout }); });
  if (opts?.signal?.aborted) kill();
  else opts?.signal?.addEventListener('abort', kill, { once: true });
});

/** blind: the Boss set it, so the worker answers unprompted and no helper runs. */
export interface ExplorationCard { id: string; title?: string; description?: string; brief?: string; notes?: string; kind?: string; blind?: boolean }

/** One card note per failed or timed-out helper run; the notes count the attempts across fresh sessions. */
export const EXPLORATION_FAILED_NOTE = 'exploration helper failed or timed out';
/** Helper runs a card gets in all: the first plus one retry, then it starts without exploration. */
export const EXPLORATION_MAX_ATTEMPTS = 2;

export function explorationFailures(notes: string | undefined): number {
  return (notes ?? '').split(EXPLORATION_FAILED_NOTE).length - 1;
}

export function needsExploration(card: ExplorationCard): boolean {
  return card.blind !== true && !(card.brief ?? '').includes(EXPLORATION_MARKER) && explorationFailures(card.notes) < EXPLORATION_MAX_ATTEMPTS;
}

/** The longest git history Camp puts in the helper prompt. */
export const EXPLORATION_HISTORY_MAX_CHARS = 1500;
export type GitRun = (args: string[], cwd: string) => Promise<string>;
const runGitDefault: GitRun = (args, cwd) => new Promise((resolve, reject) => {
  execFile('git', args, { cwd, timeout: 10_000, maxBuffer: 1 << 20 }, (err, stdout) => (err ? reject(err) : resolve(String(stdout))));
});
/** Repo files a card's text names (src/main/x.ts:41, test/y.test.cjs), without line numbers. */
function cardFiles(card: ExplorationCard): string[] {
  const text = [card.description, card.brief, card.notes].filter(Boolean).join('\n');
  return [...new Set([...text.matchAll(/(?<![\w./-])((?:src|test|test-support|scripts)\/[\w./-]*\w\.(?:tsx?|cjs|mjs|js|json))\b/g)].map((m) => m[1]))];
}
/** Card 2494: the helper has no Bash, so Camp runs the git log it would want (commits naming the card, commits on the files it names). Capped; '' on any git error. */
export async function explorationGitHistory(card: ExplorationCard, cwd: string, runGit: GitRun = runGitDefault): Promise<string> {
  try {
    const suffix = card.id.split('-').pop() ?? card.id;
    const parts: string[] = [];
    const byCard = (await runGit(['log', '--oneline', '-8', '--all', '-i', `--grep=${suffix}`], cwd)).trim();
    if (byCard) parts.push(`Commits naming ${suffix}:\n${byCard}`);
    const files = cardFiles(card);
    if (files.length) {
      const byFiles = (await runGit(['log', '--oneline', '-5', '--', ...files], cwd)).trim();
      if (byFiles) parts.push(`Recent commits on the files the card names:\n${byFiles}`);
    }
    const text = parts.join('\n');
    if (text.length <= EXPLORATION_HISTORY_MAX_CHARS) return text;
    const cut = text.slice(0, EXPLORATION_HISTORY_MAX_CHARS);
    const nl = cut.lastIndexOf('\n');
    return nl > 0 ? cut.slice(0, nl) : cut;
  } catch { return ''; }
}

/** Card text names hive files as `hive/...`, which the helper would look for in its own folder (a game repo's worktree).
 *  Camp's repo tracks a hive/ folder of its own, so a path found there and not in the live hive stays relative. */
export function absoluteHivePaths(text: string, hiveRoot: string, cwd: string, exists: (p: string) => boolean = existsSync): string {
  const root = hiveRoot.replace(/\/+$/, '');
  return text.replace(/(?<![\w./~$-])(?:\.\/)?hive\/([^\s`'"<>()[\]{},;|]*)/g, (whole: string, rest: string) => {
    const file = rest.replace(/[.:!?*]+$/, '').replace(/:\d+(?:-\d+)?$/, '');
    return file && !exists(join(root, file)) && exists(join(cwd, 'hive', file)) ? whole : `${root}/${rest}`;
  });
}

/** where: the live hive's folder and the helper's working folder, for the card's hive/ paths. */
export function explorationTask(card: ExplorationCard, history?: string, where?: { hiveRoot: string; cwd: string }): string {
  const resolved = (v: string) => (where ? absoluteHivePaths(v, where.hiveRoot, where.cwd) : v);
  // Cut first: longer absolute paths must not push the end of the card's text past the cap.
  const part = (label: string, v?: string) => (v?.trim() ? `\n${label}:\n${resolved(v.trim().slice(0, 3000))}` : '');
  return [
    'You are a read-only exploration helper for a worker about to start a card. Read the files, tests and prior attempts the card points at and report ONLY findings the worker needs to start: the files and functions that matter with file:line, how they connect, existing tests, prior attempts or traps. Every finding must cite its file:line. You have no Bash and cannot run git: the git history Camp found is below. No plan, no code changes, under 3000 characters.',
    ...(where ? [`Your working folder is ${where.cwd}. HIVE_ROOT, Camp's hive folder, is ${where.hiveRoot}; you can read it. Search only inside those two folders or a path the card names, never a whole home folder.`] : []),
    `Card ${card.id}: ${resolved(card.title ?? '')}`,
    part('Description', card.description), part('Brief', card.brief), part('Notes', card.notes),
    history?.trim() ? `\nGit history:\n${history.trim()}` : ''
  ].join('\n');
}

export interface ExplorationResult { text: string; model: string; usage?: HelperUsage }

/** After the timeout kills the child, how long to wait for its buffered stdout before giving up on its spend. */
export const EXPLORATION_KILL_GRACE_MS = 5000;

/** Run the helper; null when it fails with no spend, empty text (with its spend) when it fails or times out. Never throws. */
export async function exploreCard(o: { card: ExplorationCard; cwd: string; hiveRoot: string | null; run: HelperRun; timeoutMs?: number; runGit?: GitRun }): Promise<ExplorationResult | null> {
  const model = helperModelForKind(o.card.kind);
  const history = await explorationGitHistory(o.card, o.cwd, o.runGit);
  const where = o.hiveRoot ? { hiveRoot: o.hiveRoot, cwd: o.cwd } : undefined;
  const argv = claudeHelperArgv({ task: explorationTask(o.card, history, where), model, mode: 'read', stream: true, effort: settingEffort(), ...(where ? { readDirs: [where.hiveRoot] } : {}) });
  const timers: ReturnType<typeof setTimeout>[] = [];
  const after = (ms: number) => new Promise<null>((resolve) => { timers.push(setTimeout(() => resolve(null), ms)); });
  const ac = new AbortController();
  try {
    const running = o.run(argv, o.cwd, { signal: ac.signal });
    running.catch(() => undefined);
    let out = await Promise.race([running, after(o.timeoutMs ?? EXPLORATION_TIMEOUT_MS)]);
    if (!out) {
      // Timed out: kill the child and ledger the turns its stream shows; a zero row still records the killed run.
      ac.abort();
      const partial = await Promise.race([running.catch(() => null), after(EXPLORATION_KILL_GRACE_MS)]);
      const spent = partial ? helperStreamOf(partial.stdout, model).usage : undefined;
      return { text: '', model, usage: { ...(spent ?? { model, input: 0, output: 0, cacheRead: 0, cacheCreation: 0, usd: 0 }), timedOut: true } };
    }
    const { usage, conclusion } = helperStreamOf(out.stdout, model);
    if (out.code !== 0 || !conclusion.ok) return usage ? { text: '', model, usage } : null;
    return { text: conclusion.text.trim().slice(0, EXPLORATION_MAX_CHARS), model, usage };
  } catch { return null; }
  finally { for (const t of timers) clearTimeout(t); }
}

/** The card brief after the findings are appended. */
export function briefWithFindings(brief: string | undefined, text: string): string {
  const prior = (brief ?? '').trim();
  return `${prior ? `${prior}\n\n` : ''}${EXPLORATION_MARKER}\n${text}`;
}
