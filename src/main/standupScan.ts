import { spawn } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { formatLeftovers, scanLeftovers, triageLeftovers, type ScanRoot } from './leftovers';
import { SCRATCH_SCAN_DEPTH, formatReclaim, runReclaim, runScratchHolding, vaultCitedScratchPaths } from './scratchReclaim';
import { sweepTmpWorktrees } from './tmpWorktreeSweep';
import { scratchWaits, type ScratchWaitSettings } from '../shared/scratchWaits';
import { obsidianVaults } from './workspacePaths';
import { formatStrayFiles, scanStrayFiles } from './strayFiles';

// The hourly ops standup's scan: leftover worktrees, the vault's scratch citations, scratch
// clean-up and holding, stray files. It forks hundreds of git, find and du processes and reads
// the whole ledger, so it runs in a child (standupScanChild.ts) and never on Camp's main thread,
// where the jail proxy and every timer live (card 2421).

export const STRAY_BASELINE_FILE = 'stray-baseline.json';

/** A scan that has not finished by then is stopped, and the standup goes out without its section. */
export const STANDUP_SCAN_TIMEOUT_MS = 15 * 60_000;

export interface StandupScanInput { hiveRoot: string; registeredRepos: string[]; scratchRoot: string; home: string; strayDirs: string[]; scratchCleanup?: ScratchWaitSettings }
/** `leftovers` is the tail section, `head` the scratch clean-up report, `cleanup` whether the tail lists something to act on now. */
export interface StandupScanResult { leftovers: string | null; cleanup: boolean; head: string | null }
type LogRow = Record<string, unknown>;

async function readJson<T>(p: string, fallback: T): Promise<T> {
  try { return JSON.parse(await readFile(p, 'utf8')) as T; } catch { return fallback; }
}

/** Runs the whole scan in this process; the child calls it. Reads registry.json and tasks.json itself. */
export async function scanForStandup(input: StandupScanInput, log: (row: LogRow) => void): Promise<StandupScanResult> {
  const { hiveRoot, registeredRepos: registered, scratchRoot: scratch, home } = input;
  const registry = await readJson<{ agents?: Record<string, { name?: string; cwd?: string }> }>(join(hiveRoot, 'registry.json'), { agents: {} });
  const ledger = await readJson<{ tasks?: unknown[] }>(join(hiveRoot, 'tasks.json'), { tasks: [] });
  const entries = Object.entries(registry.agents ?? {});
  const agentNames = entries.map(([, a]) => a.name ?? '');
  const agentIds = entries.map(([id]) => id);
  const agents = entries.map(([id, a]) => ({ id, cwd: a.cwd }));
  const tasks = Array.isArray(ledger.tasks) ? ledger.tasks : [];
  let copiesSinceMs: number | undefined;
  try { copiesSinceMs = (await stat(hiveRoot)).birthtimeMs || undefined; } catch { /* lists every copy */ }
  const roots: ScanRoot[] = [...registered, join(home, 'src'), { path: scratch, depth: SCRATCH_SCAN_DEPTH }];
  const waits = scratchWaits(input.scratchCleanup);
  let safeLeftovers = 0;
  const leftovers = scanLeftovers(roots, agentNames, { copiesSinceMs, tasks, agents })
    .then(async (list) => {
      const nowMs = Date.now();
      let cited: string[] | null = null;
      let skipped: string | null = null;
      try { cited = vaultCitedScratchPaths(obsidianVaults(registered), scratch, agentIds); } catch (e) {
        skipped = `Scratch clean-up skipped: the vault could not be read for cited paths (${String((e as Error).message ?? e)}).`;
      }
      const reclaim = cited && await runReclaim(list, { scratchRoot: scratch, hiveRoot, agents, tasks, cited, dryRun: false, nowMs, waits, log });
      const holding = cited && await runScratchHolding({ scratchRoot: scratch, hiveRoot, agentIds, agents, tasks, cited, dryRun: false, nowMs, log });
      const removed = new Set([...(reclaim?.removed ?? []), ...(reclaim?.archived ?? [])].map((r) => r.path));
      const rest = list.filter((l) => !removed.has(l.path));
      safeLeftovers = triageLeftovers(rest, nowMs, waits.finishedMs).safe.length;
      return { head: [skipped, formatReclaim(reclaim, holding, home)].filter(Boolean).join('\n\n') || null, tail: formatLeftovers(rest, home, nowMs, waits.finishedMs) };
    })
    .catch((e) => { console.error('[standup] leftover scan', e); return null; });
  try { sweepTmpWorktrees({ log }); } catch (e) { console.error('[standup] tmp worktree sweep', e); }
  const baselineFile = join(hiveRoot, STRAY_BASELINE_FILE);
  const strays = scanStrayFiles(input.strayDirs, baselineFile, agentNames)
    .then((list) => formatStrayFiles(list, baselineFile))
    .catch((e) => { console.error('[standup] stray-files scan', e); return null; });
  const [l, st] = await Promise.all([leftovers, strays]);
  return { leftovers: [l?.tail, st].filter(Boolean).join('\n\n') || null, cleanup: safeLeftovers > 0 || !!st, head: l?.head ?? null };
}

/** Forks `script` (the standupScanChild build entry) as plain node and relays its log rows to `log`.
 *  Rejects when the child ends without a result or outlives STANDUP_SCAN_TIMEOUT_MS. */
export function runStandupScanOffMain(
  input: StandupScanInput, log: (row: LogRow) => void, opts: { script: string; execPath?: string; timeoutMs?: number }
): Promise<StandupScanResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(opts.execPath ?? process.execPath, [opts.script, JSON.stringify(input)], {
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'], env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
    });
    let result: StandupScanResult | null = null;
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill(); }, opts.timeoutMs ?? STANDUP_SCAN_TIMEOUT_MS);
    child.on('message', (msg: { type?: string; row?: LogRow; result?: StandupScanResult }) => {
      if (msg?.type === 'log' && msg.row) { try { log(msg.row); } catch { /* a lost log row is not a failed scan */ } }
      else if (msg?.type === 'result' && msg.result) result = msg.result;
    });
    child.once('error', (e) => { clearTimeout(timer); reject(e); });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      if (result && !timedOut) resolve(result);
      else reject(new Error(timedOut ? 'standup scan child timed out' : `standup scan child ended (${signal ?? code}) without a result`));
    });
  });
}
