/** A run's clock. A project whose Library is missing or stale is imported before anything else runs, so the timeout a
 *  request asked for is counted from the end of that import. The import is ended only when it makes no progress, and
 *  an overall limit from the run's start ends whatever is left. */

import { PROJECT_LOADED_MARKER } from './unityLoadScan';

/** Minutes an import may go without progress. The scan before the first asset writes nothing: on 2026-12-23 one was quiet
 *  for over 14 minutes on a busy disk (run roster-stills-refresh-1), so this is well above that. */
export const UNITY_IMPORT_STALL_MINUTES_DEFAULT = 30;
/** Minutes a whole run may take: the longest timeout a request may ask for (60) after an import of the same length. */
export const UNITY_RUN_LIMIT_MINUTES_DEFAULT = 120;
/** One day. A larger setting is a typing mistake, and setTimeout fires at once past 24.8 days. */
const MINUTES_MAX = 1440;

const minutesOr = (v: unknown, valid: (n: number) => boolean, fallback: number): number =>
  typeof v === 'number' && valid(v) && v <= MINUTES_MAX ? v : fallback;

/** 0 turns the check off; the overall limit still ends the run. */
export function importStallMinutesFor(v: unknown): number {
  return minutesOr(v, (n) => n >= 0, UNITY_IMPORT_STALL_MINUTES_DEFAULT);
}

/** The overall limit in seconds. The merge gate stops waiting at the timeout it asked for, so its runs end there too. */
export function runLimitSecFor(minutes: unknown, askedSec: number, gate: boolean): number {
  const sec = minutesOr(minutes, (n) => n > 0, UNITY_RUN_LIMIT_MINUTES_DEFAULT) * 60;
  return gate ? Math.min(sec, askedSec) : sec;
}

const REFRESH_START = 'Application.AssetDatabase Initial Refresh Start';
const REFRESH_END = 'Application.AssetDatabase Initial Refresh End';
const ASSET_LINE = 'Start importing ';
/** A refresh whose scripts do not compile stops here and never prints its end. On 2026-12-23 this line was in all 94 of
 *  the 1,123 kept logs that failed that way and in no other. A start line alone proves nothing: 7 runs with a kept
 *  Library timed out while such a refresh was still going, one after 1,162 s of loading assemblies. */
const COMPILE_FAILED = 'Scripts have compiler errors.';

export type RunPart = 'import' | 'test';
export interface StopNote { ranOut: RunPart; text: string }

export interface RunClockOptions {
  startedMs: number;
  timeoutSec: number;
  /** Seconds from the start at which the run ends whatever it is doing. */
  overallSec: number;
  /** The bytes of unity.log from an offset on. May throw while there is no log. */
  read: (offset: number) => Buffer;
  /** Known when the Camp before a restart saw the import end. */
  importEndedMs?: number | null;
}

export class RunClock {
  readonly startedMs: number;
  importEndedMs: number | null;
  private assets = 0;
  private importSeen: boolean;
  private logDone = false;
  /** Seconds Unity itself reported for the import. */
  private refreshSec: number | null = null;
  private offset = 0;
  private partial = '';

  constructor(private readonly o: RunClockOptions) {
    this.startedMs = o.startedMs;
    this.importEndedMs = o.importEndedMs ?? null;
    this.importSeen = this.importEndedMs !== null;
  }

  get importing(): boolean { return this.importSeen && this.importEndedMs === null; }

  /** Reads what the log gained since the last call; true when that moved the run's end. */
  follow(nowMs: number): boolean {
    if (this.logDone) return false;
    const before = this.endsAtMs();
    let chunk: Buffer;
    try { chunk = this.o.read(this.offset); } catch { return false; }
    this.offset += chunk.length;
    const lines = (this.partial + chunk.toString('latin1')).split('\n');
    this.partial = lines.pop() ?? '';
    for (const line of lines) {
      if (line.startsWith(ASSET_LINE)) { this.assets++; this.importSeen = true; }
      else if (line.startsWith(REFRESH_START)) this.importSeen = true;
      else if (line.startsWith(REFRESH_END) || (line.startsWith('Asset Pipeline Refresh') && line.includes('InitialRefreshV2'))) {
        const total = /Total: ([\d.]+) seconds/.exec(line);
        if (total) this.refreshSec = Number(total[1]);
        this.importSeen = true;
        this.importEndedMs ??= nowMs;
        this.logDone = true;
        this.partial = '';
        break;
      } else if (line.startsWith(COMPILE_FAILED) || line.startsWith(PROJECT_LOADED_MARKER)) {
        // Over without an end line. With no asset imported there was no import, and the run is timed from its start.
        if (this.assets) this.importEndedMs ??= nowMs;
        else this.importSeen = this.importEndedMs !== null;
        this.logDone = true;
        this.partial = '';
        break;
      }
    }
    return this.endsAtMs() !== before;
  }

  /** A run whose log shows no import is timed from its start. */
  endsAtMs(): number {
    const overall = this.startedMs + this.o.overallSec * 1000;
    return this.importing ? overall : Math.min(overall, this.ownEndMs());
  }

  /** The limit endsAtMs() comes from. */
  limitSec(): number { return this.atOverall() ? this.o.overallSec : this.o.timeoutSec; }

  /** Which part of the run was going on, for the reason of a run the broker ended. Null when nothing was imported:
   *  a warm project's refresh ends without an asset, and its run has only the one part. */
  stopNote(nowMs: number, timedOut: boolean): StopNote | null {
    if (!this.importing && !this.assets) return null;
    const assets = !this.assets ? 'before its first asset' : `${this.assets.toLocaleString('en-US')} asset${this.assets === 1 ? '' : 's'}`;
    const sec = `${this.importSec(nowMs)} s`;
    const limit = timedOut && this.atOverall() ? ', at the overall limit' : '';
    return this.importing
      ? { ranOut: 'import', text: `; ran out in: import, ${assets}, ${sec}${limit}` }
      : { ranOut: 'test', text: `; ran out in: test, after an import of ${assets} in ${sec}${limit}` };
  }

  /** For result.json: comparing the counts of two runs of one project shows whether the second imported everything again. */
  facts(nowMs: number): { importSec?: number; importedAssets?: number } {
    return this.assets ? { importSec: this.importSec(nowMs), importedAssets: this.assets } : {};
  }

  private ownEndMs(): number { return (this.importEndedMs ?? this.startedMs) + this.o.timeoutSec * 1000; }

  private atOverall(): boolean {
    return this.importing || this.startedMs + this.o.overallSec * 1000 < this.ownEndMs();
  }

  /** Without Unity's own figure, the time from the run's start, Unity's startup included. */
  private importSec(nowMs: number): number {
    return Math.round(this.refreshSec ?? ((this.importEndedMs ?? nowMs) - this.startedMs) / 1000);
  }
}
