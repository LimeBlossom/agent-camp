import { spawn } from 'node:child_process';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { loadavg } from 'node:os';
import { join } from 'node:path';
import { formatLeftovers, formatSessionWorktrees, scanLeftovers, triageLeftovers, type ScanRoot } from './leftovers';
import { SCRATCH_SCAN_DEPTH, formatReclaim, reclaimUnityCaches, runReclaim, runScratchHolding, splitSessionLeftovers, unityCacheRoots, vaultCitedScratchPaths, type CacheReport, type HoldingReport, type ReclaimReport } from './scratchReclaim';
import { heldWorkPaths } from './projectSwitches';
import { agentStamp } from './agentTime';
import { sweepTmpWorktrees } from './tmpWorktreeSweep';
import { scratchWaits, type ScratchWaitSettings } from '../shared/scratchWaits';
import { freeGbOf, lowDiskSettings, shortCacheWaits, type LowDiskSettings } from '../shared/lowDisk';
import { freeBytesOn } from './lowDiskGuard';
import { obsidianVaults } from './workspacePaths';
import { formatStrayFiles, scanStrayFiles } from './strayFiles';

// The hourly ops standup's scan: leftover worktrees, the vault's scratch citations, scratch
// clean-up and holding, stray files. It forks hundreds of git, find and du processes and reads
// the whole ledger, so it runs in a child (standupScanChild.ts) and never on Camp's main thread,
// where the jail proxy and every timer live (card 2421).

export const STRAY_BASELINE_FILE = 'stray-baseline.json';
/** In the hive root: every session worktree the sweep report's one line counts. */
export const SESSION_WORKTREES_FILE = 'session-worktrees.md';

/** A scan that has not finished by then is killed, and the standup says so in place of its section. */
export const STANDUP_SCAN_TIMEOUT_MS = 15 * 60_000;

export interface StandupScanInput { hiveRoot: string; registeredRepos: string[]; scratchRoot: string; home: string; strayDirs: string[]; scratchCleanup?: ScratchWaitSettings; lowDisk?: LowDiskSettings;
  /** The low-disk guard's pass: the Unity cache step alone, with the short wait. */
  cachesOnly?: boolean }
/** `leftovers` is the tail section, `head` the scratch clean-up report, `cleanup` whether the tail lists something to act on now.
 *  `killed` is the standup problem line for a scan that was killed (killedProblem), null for one that finished. */
export interface StandupScanResult { leftovers: string | null; cleanup: boolean; head: string | null; killed: string | null }
/** Sent as each step starts, so a killed scan still reports: `step` reads after "while", `head` is the clean-up report so far. */
export interface StandupScanProgress { step: string; head: string | null }
type LogRow = Record<string, unknown>;

async function readJson<T>(p: string, fallback: T): Promise<T> {
  try { return JSON.parse(await readFile(p, 'utf8')) as T; } catch { return fallback; }
}

/** Runs the whole scan in this process; the child calls it. Reads registry.json and tasks.json itself. */
export async function scanForStandup(input: StandupScanInput, log: (row: LogRow) => void, progress: (p: StandupScanProgress) => void = () => {}, readFree?: () => number): Promise<StandupScanResult> {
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
  const low = lowDiskSettings(input.lowDisk);
  const freeGb = low.enabled ? freeGbOf(readFree ?? (() => freeBytesOn(scratch))) : null;
  const cacheWaits = input.cachesOnly || (freeGb !== null && freeGb < low.cacheBelowGb) ? shortCacheWaits(input.scratchCleanup, low) : waits;
  const sessionRoots = unityCacheRoots(input.scratchCleanup?.unityCacheRoots, home);
  let safeLeftovers = 0;
  const skipped: string[] = [];
  let caches: CacheReport | null = null;
  let reclaim: ReclaimReport | null = null;
  let holding: HoldingReport | null = null;
  /** Null when the vault cannot be read; `step` is the part of the clean-up that then does not run. */
  const readCited = (step: string): string[] | null => {
    try { return vaultCitedScratchPaths(obsidianVaults(registered), scratch, agentIds, hiveRoot); } catch (e) {
      skipped.push(`${step} skipped: the vault could not be read for cited paths (${String((e as Error).message ?? e)}).`);
      return null;
    }
  };
  const headNow = (): string | null => [...skipped, formatReclaim(reclaim, holding, home, caches)].filter(Boolean).join('\n\n') || null;
  let step = '';
  const send = (): void => progress({ step, head: headNow() });
  const at = (next: string): void => { step = next; send(); };
  const cleanUp = async (): Promise<{ head: string | null; tail: string | null }> => {
    at('freeing Unity caches');
    const citedFirst = readCited('Unity cache clean-up');
    try {
      caches = citedFirst && await reclaimUnityCaches({ scratchRoot: scratch, extraRoots: sessionRoots, hiveRoot, agents, cited: citedFirst, dryRun: false, nowMs: Date.now(), waits: cacheWaits, log, onChange: (r) => { caches = r; send(); } });
    } catch (e) {
      console.error('[standup] Unity cache clean-up', e);
      skipped.push(`Unity cache clean-up failed: ${String((e as Error).message ?? e)}.`);
    }
    if (input.cachesOnly) return { head: headNow(), tail: null };
    const list = await scanLeftovers(roots, agentNames, { copiesSinceMs, tasks, agents, hiveRoot, onPhase: at });
    const nowMs = Date.now();
    at('removing finished worktrees');
    // Read again: a note written during a long scan may cite a path the steps below would remove.
    const vaultCited = readCited('Finished worktree and idle scratch clean-up');
    const cited = vaultCited && [...vaultCited, ...heldWorkPaths(hiveRoot, tasks, scratch)];
    reclaim = cited && await runReclaim(list, { scratchRoot: scratch, hiveRoot, agents, tasks, cited, dryRun: false, nowMs, waits, log, onChange: (r) => { reclaim = r; send(); } });
    at('holding idle scratch');
    holding = cited && await runScratchHolding({ scratchRoot: scratch, hiveRoot, agentIds, agents, tasks, cited, dryRun: false, nowMs, log, onChange: (r) => { holding = r; send(); } });
    const removed = new Set([...(reclaim?.removed ?? []), ...(reclaim?.archived ?? [])].map((r) => r.path));
    let rest = list.filter((l) => !removed.has(l.path));
    let sessionLine: string | null = null;
    let sessionSafe = 0;
    at('checking session worktrees');
    try {
      const { others, sessions } = await splitSessionLeftovers(sessionRoots, rest, agentNames, { copiesSinceMs, tasks, agents, hiveRoot });
      rest = others;
      const file = join(hiveRoot, SESSION_WORKTREES_FILE);
      const report = formatSessionWorktrees(sessions, home, file, nowMs, waits.finishedMs);
      await writeFile(file, report.full);
      sessionLine = report.line;
      sessionSafe = triageLeftovers(sessions, nowMs, waits.finishedMs).safe.length;
    } catch (e) {
      console.error('[standup] session worktrees', e);
      skipped.push(`Session worktree report failed: ${String((e as Error).message ?? e)}.`);
    }
    safeLeftovers = triageLeftovers(rest, nowMs, waits.finishedMs).safe.length + sessionSafe;
    return { head: headNow(), tail: [formatLeftovers(rest, home, nowMs, waits.finishedMs), sessionLine].filter(Boolean).join('\n') || null };
  };
  const leftovers = cleanUp().catch((e) => { console.error('[standup] leftover scan', e); return { head: headNow(), tail: null }; });
  if (input.cachesOnly) return { leftovers: null, cleanup: false, head: (await leftovers).head, killed: null };
  try { sweepTmpWorktrees({ log }); } catch (e) { console.error('[standup] tmp worktree sweep', e); }
  const baselineFile = join(hiveRoot, STRAY_BASELINE_FILE);
  const strays = scanStrayFiles(input.strayDirs, baselineFile, agentNames)
    .then((list) => formatStrayFiles(list, baselineFile))
    .catch((e) => { console.error('[standup] stray-files scan', e); return null; });
  const [l, st] = await Promise.all([leftovers, strays]);
  return { leftovers: [l.tail, st].filter(Boolean).join('\n\n') || null, cleanup: safeLeftovers > 0 || !!st, head: l.head, killed: null };
}

/** The standup problem line for a scan killed at `atMs`. It names the time because runOpsStandup drops a problem
 *  list equal to the last one it sent, and a second kill in the same step must reach the Boss too. */
export function killedProblem(step: string, afterMs: number, atMs: number): string {
  return `Hourly scratch scan cut short at ${agentStamp(atMs)}: it was killed after ${Math.round(afterMs / 60_000)} min while ${step}. `
    + 'Leftover worktrees, idle scratch and stray files are not fully checked this hour. If it happens again, card the slow step (log.jsonl, kind standup-scan-killed).';
}

/** Forks `script` (the standupScanChild build entry) as plain node and relays its log rows to `log`.
 *  A child killed by a signal or by STANDUP_SCAN_TIMEOUT_MS logs `standup-scan-killed` and resolves with `killed`
 *  set and the clean-up report it had reached as `head`. Rejects when the child cannot start or exits on its own without a result. */
type ScanOptions = { script: string; execPath?: string; timeoutMs?: number };
/** The scan child running now. One at a time: two would delete the same caches. */
let scanning: Promise<unknown> | null = null;

/** Waits for a running scan child, or with ifBusy 'skip' resolves null instead. */
export function runStandupScanOffMain(input: StandupScanInput, log: (row: LogRow) => void, opts: ScanOptions & { ifBusy: 'skip' }): Promise<StandupScanResult | null>;
export function runStandupScanOffMain(input: StandupScanInput, log: (row: LogRow) => void, opts: ScanOptions): Promise<StandupScanResult>;
export async function runStandupScanOffMain(input: StandupScanInput, log: (row: LogRow) => void, opts: ScanOptions & { ifBusy?: 'skip' }): Promise<StandupScanResult | null> {
  if (scanning && opts.ifBusy === 'skip') return null;
  while (scanning) await scanning;
  const run = forkScan(input, log, opts);
  const slot = run.then(() => {}, () => {}).then(() => { scanning = null; });
  scanning = slot;
  return run;
}

function forkScan(input: StandupScanInput, log: (row: LogRow) => void, opts: ScanOptions): Promise<StandupScanResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(opts.execPath ?? process.execPath, [opts.script, JSON.stringify(input)], {
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'], env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
    });
    const startedMs = Date.now();
    let result: StandupScanResult | null = null;
    let reached: StandupScanProgress | null = null;
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill(); }, opts.timeoutMs ?? STANDUP_SCAN_TIMEOUT_MS);
    child.on('message', (msg: { type?: string; row?: LogRow; progress?: StandupScanProgress; result?: StandupScanResult }) => {
      if (msg?.type === 'log' && msg.row) { try { log(msg.row); } catch { /* a lost log row is not a failed scan */ } }
      else if (msg?.type === 'progress' && msg.progress) reached = msg.progress;
      else if (msg?.type === 'result' && msg.result) result = msg.result;
    });
    child.once('error', (e) => { clearTimeout(timer); reject(e); });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      if (result) { resolve(result); return; }
      if (!timedOut && !signal) { reject(new Error(`standup scan child ended (${code}) without a result`)); return; }
      const atMs = Date.now();
      const afterMs = atMs - startedMs;
      const step = reached?.step ?? 'starting';
      try { log({ kind: 'standup-scan-killed', step, afterMs, timedOut, signal, load1: loadavg()[0] }); } catch { /* the standup still says it */ }
      resolve({ leftovers: null, cleanup: false, head: reached?.head ?? null, killed: killedProblem(step, afterMs, atMs) });
    });
  });
}
