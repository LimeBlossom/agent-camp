/** A Unity request that already failed the same way, on the same code, does not get another slot unchanged.
 *  The merge gate's runs never come here. */
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { MachineLoad } from './unityLoad';
import { UNITY_OOM_REASON } from './unityMemory';
import { isStartupHang } from './unityStartupHang';

export const UNITY_REPEAT_FAILURE_LIMIT_DEFAULT = 2;
/** 1-minute load per core from which a failure is blamed on the machine. The 12-23 failing windows ran at 6.4 to 7.6. */
export const UNITY_OVERLOAD_LOAD_PER_CORE_DEFAULT = 4;
/** Disk pressure (some avg10, percent) from which a hang is blamed on the disk. A 20 min timeout on 12-23 ran at 74 to 90. */
export const UNITY_OVERLOAD_IO_PRESSURE_DEFAULT = 60;
export const UNITY_REPEAT_FILE = 'unity-repeat-history.json';
const MAX_KEYS = 300;
export const REPEAT_REFUSAL_PREFIX = 'refused: ';

export type FailureKind = 'hang' | 'exit';
export interface RepeatFailure { kind: FailureKind; reqId: string; agentId: string; at: number; reason: string; resultPath: string; logPath: string | null; loadPerCore: number | null; ioPressure?: number | null }
export interface RepeatEntry { state: string; fails: RepeatFailure[] }
/** Kept in the run's owner.json, so a run adopted after a Camp restart is still counted. */
export interface RepeatMark { key: string; state: string; loadPerCore: number | null; ioPressure?: number | null }
export interface FinishedRun { ok: boolean; exitCode: number | null; reason?: string; environment?: boolean }

/** The names a run's own request hands out: agents name outputs after them, so they must not make a request new. */
export interface RunNames { reqId: string; resultsDirs: string[] }

export function requestKey(project: string, method: string | null | undefined, args: unknown, env: Record<string, string>, run: RunNames): string {
  const unnamed = (v: unknown): unknown => (typeof v === 'string' && run.reqId ? v.split(run.reqId).join('<id>') : v);
  const list: unknown[] = Array.isArray(args) ? args : [];
  // The broker pins -testResults into the results folder and adds it to a test run without one.
  const kept = list.filter((a, i) => a !== '-testResults' && !(list[i - 1] === '-testResults' && !String(a).startsWith('-')));
  const sortedEnv = Object.keys(env).sort().map((k) => [k,
    run.resultsDirs.some((d) => env[k] === d || env[k].startsWith(`${d}/`)) ? '<results>' : unnamed(env[k])]);
  return createHash('sha256').update(JSON.stringify([project, method ?? null, kept.map(unnamed), sortedEnv])).digest('hex');
}

/** 128 + SIGINT, SIGKILL or SIGTERM, as bwrap reports them. Other high codes are Unity crashing. */
const STOPPED_EXITS = new Set([130, 137, 143]);

/** 'pass' clears the history; null (cancelled, orphaned, memory kill, never ran) leaves it as it is. */
export function outcomeOf(r: FinishedRun): 'pass' | FailureKind | null {
  if (r.ok) return 'pass';
  if (r.environment) return null;
  const reason = r.reason ?? '';
  // A hang at editor startup happens before any of the request's code, so it says nothing about the request.
  if (isStartupHang(reason)) return null;
  if (/^(timed out|stalled|hung after work|hung on a repeated log line)/.test(reason)) return 'hang';
  // The kernel can kill a child process and leave Unity to exit with a plain code 1.
  if (reason.startsWith(UNITY_OOM_REASON) || /earlyoom/i.test(reason)) return null;
  return r.exitCode !== null && r.exitCode > 0 && !STOPPED_EXITS.has(r.exitCode) ? 'exit' : null;
}

export const loadPerCore = (l: MachineLoad | null | undefined): number | null => (l && l.cpus > 0 ? l.load1 / l.cpus : null);

export function afterRun(entry: RepeatEntry | undefined, state: string, failure: RepeatFailure, keep: number): RepeatEntry {
  const same = entry?.state === state ? entry.fails.filter((f) => f.kind === failure.kind) : [];
  return { state, fails: [...same, failure].slice(-keep) };
}

export function repeatRefusal(entry: RepeatEntry | undefined, state: string, limit: number, overloadAt: number, ioOverloadAt: number): string | null {
  if (limit <= 0 || !entry || entry.state !== state || entry.fails.length < limit) return null;
  const last = entry.fails.slice(-limit);
  const overloaded = (f: RepeatFailure): boolean => (overloadAt > 0 && (f.loadPerCore ?? 0) >= overloadAt)
    || (f.kind === 'hang' && ioOverloadAt > 0 && (f.ioPressure ?? 0) >= ioOverloadAt);
  if (last.every(overloaded)) return null;
  const seen = last.map((f) => `${f.agentId}/${f.reqId} (${f.reason}; result ${f.resultPath}; log ${f.logPath ?? 'none'})`).join(' and ');
  return `${REPEAT_REFUSAL_PREFIX}this request (same project, executeMethod, args, env and code, uncommitted changes included) already failed `
    + `${last.length} times in a row, so Unity was not run: ${seen}. Read those logs, then change the code or the request; a longer timeoutSec alone does not make it new.`;
}

interface RepeatDisk {
  readFileSync(path: string, encoding: 'utf8'): string;
  writeFileSync(path: string, data: string, encoding: 'utf8'): void;
}

export interface RepeatDeps {
  root: () => string | null;
  disk: () => RepeatDisk;
  now: () => number;
  /** Unset = nothing is counted or refused. */
  codeState: () => ((project: string) => Promise<string | null>) | undefined;
  load: () => MachineLoad | null;
  limit: () => unknown;
  overloadAt: () => unknown;
  ioOverloadAt: () => unknown;
}

export class UnityRepeat {
  constructor(private readonly deps: RepeatDeps) {}

  private limit(): number {
    const v = this.deps.limit();
    return Number.isInteger(v) && (v as number) >= 0 ? (v as number) : UNITY_REPEAT_FAILURE_LIMIT_DEFAULT;
  }

  private overloadAt(): number {
    const v = this.deps.overloadAt();
    return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : UNITY_OVERLOAD_LOAD_PER_CORE_DEFAULT;
  }

  private ioOverloadAt(): number {
    const v = this.deps.ioOverloadAt();
    return typeof v === 'number' && v >= 0 && v <= 100 ? v : UNITY_OVERLOAD_IO_PRESSURE_DEFAULT;
  }

  /** Before a claimed agent run starts: why it must not, or the mark to keep with it. Never throws. */
  async admit(project: string, method: string | null | undefined, args: unknown, env: Record<string, string>, run: RunNames): Promise<{ refusal?: string; mark?: RepeatMark }> {
    try {
      const read = this.deps.codeState();
      if (!read || this.limit() === 0) return {};
      const state = await read(project);
      if (!state) return {};
      const key = requestKey(project, method, args, env, run);
      const refusal = repeatRefusal(this.load()[key], state, this.limit(), this.overloadAt(), this.ioOverloadAt());
      if (refusal) return { refusal };
      const now = this.deps.load();
      return { mark: { key, state, loadPerCore: loadPerCore(now), ioPressure: now?.ioPressure ?? null } };
    } catch (e) {
      console.error('[unity] repeat check skipped:', e);
      return {};
    }
  }

  /** Counts a finished run under its mark. Never throws: a lost count only delays a refusal. */
  note(mark: unknown, agentId: string, reqId: string, result: FinishedRun & { logPath: string | null }, resultPath: string): void {
    try {
      const m = mark as Partial<RepeatMark> | null | undefined;
      const outcome = outcomeOf(result);
      if (!m || typeof m.key !== 'string' || typeof m.state !== 'string' || !outcome) return;
      const all = this.load();
      const prior = all[m.key];
      if (outcome === 'pass' && !prior) return;
      delete all[m.key];
      if (outcome !== 'pass') {
        const atStart = typeof m.loadPerCore === 'number' ? m.loadPerCore : null;
        const now = this.deps.load();
        const atEnd = loadPerCore(now);
        const io = [m.ioPressure, now?.ioPressure].filter((v): v is number => typeof v === 'number');
        all[m.key] = afterRun(prior, m.state, {
          kind: outcome, reqId, agentId, at: this.deps.now(), reason: result.reason ?? '', resultPath, logPath: result.logPath,
          loadPerCore: atStart === null && atEnd === null ? null : Math.max(atStart ?? 0, atEnd ?? 0),
          ioPressure: io.length ? Math.max(...io) : null
        }, Math.max(1, this.limit()));
      }
      const root = this.deps.root();
      if (root) this.deps.disk().writeFileSync(join(root, UNITY_REPEAT_FILE), JSON.stringify(Object.fromEntries(Object.entries(all).slice(-MAX_KEYS))) + '\n', 'utf8');
    } catch (e) {
      console.error('[unity] repeat history not saved:', e);
    }
  }

  /** A missing or torn file is an empty history: nothing is refused. */
  private load(): Record<string, RepeatEntry> {
    try {
      const raw: unknown = JSON.parse(this.deps.disk().readFileSync(join(this.deps.root() ?? '', UNITY_REPEAT_FILE), 'utf8'));
      return Object.fromEntries(Object.entries(raw && typeof raw === 'object' ? raw : {})
        .filter(([, e]) => typeof (e as RepeatEntry)?.state === 'string' && Array.isArray((e as RepeatEntry).fails))) as Record<string, RepeatEntry>;
    } catch { return {}; }
  }
}
