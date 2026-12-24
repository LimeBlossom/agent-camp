/** A Unity run far past what its kind has needed before is ended early. A kind is a game (ProjectSettings
 *  company and product) and an executeMethod. Test runs, player builds, lightmap bakes and projects with no
 *  imported Library keep the timeout they asked for: their length follows the work, not the method. */
import { join } from 'node:path';

export const UNITY_HISTORY_LIMIT_MULTIPLIER_DEFAULT = 3;
export const UNITY_HISTORY_LIMIT_FLOOR_SEC_DEFAULT = 1200;
export const UNITY_HISTORY_MIN_RUNS_DEFAULT = 5;
export const UNITY_HISTORY_WINDOW_DEFAULT = 20;
export const UNITY_HISTORY_FILE = 'unity-run-history.json';

export interface HistoryLimitSettings { multiplier?: unknown; floorSec?: unknown; minRuns?: unknown; window?: unknown }
interface HistoryDisk {
  existsSync(path: string): boolean;
  readFileSync(path: string, encoding: 'utf8'): string;
  writeFileSync(path: string, data: string, encoding: 'utf8'): void;
}
/** Unity prints this when its first asset refresh, which imports whatever the Library is missing, is over. */
export const FIRST_REFRESH_END_MARKER = 'Application.AssetDatabase Initial Refresh End';

/** A run's history limit. Its clock starts when the first asset refresh ends, so a slow import never
 *  counts; a run that never shows that line keeps only its asked timeout. */
export class LimitClock {
  private since: number | null = null;
  fired = false;
  constructor(readonly sec: number, readonly note: string) {}

  over(refreshed: () => boolean, nowMs: number): boolean {
    if (this.since === null) {
      if (refreshed()) this.since = nowMs;
      return false;
    }
    return (this.fired = nowMs - this.since >= this.sec * 1000);
  }
}

export interface RunCap { kind: string | null; limit: LimitClock | null }

const atLeast = (v: unknown, min: number, fallback: number): number =>
  typeof v === 'number' && Number.isFinite(v) && v >= min ? v : fallback;
const count = (v: unknown, fallback: number): number => (Number.isInteger(v) ? atLeast(v, 1, fallback) : fallback);

export class RunHistory {
  private kinds: Record<string, number[]> | null = null;
  constructor(
    private readonly root: () => string | null,
    private readonly disk: () => HistoryDisk,
    private readonly settings: () => HistoryLimitSettings | undefined
  ) {}

  /** The limit under the asked timeout, when the run's kind has enough successful runs to set one. */
  cap(project: string, method: string | null | undefined, args: string[], askedSec: number, heavy: boolean, sharedWarm = false): RunCap {
    const kind = method && !heavy && !args.includes('-runTests') ? this.kindOf(project, method) : null;
    const asked = { kind, limit: null };
    if (!kind || !(sharedWarm || this.disk().existsSync(join(project, 'Library', 'ArtifactDB')))) return asked;
    const s = this.settings() ?? {};
    const multiplier = atLeast(s.multiplier, 0, UNITY_HISTORY_LIMIT_MULTIPLIER_DEFAULT);
    const seen = (this.load()[kind] ?? []).slice(-count(s.window, UNITY_HISTORY_WINDOW_DEFAULT));
    if (!multiplier || seen.length < count(s.minRuns, UNITY_HISTORY_MIN_RUNS_DEFAULT)) return asked;
    const floor = atLeast(s.floorSec, 1, UNITY_HISTORY_LIMIT_FLOOR_SEC_DEFAULT);
    const longest = Math.max(...seen);
    const limit = Math.ceil(Math.max(floor, multiplier * longest));
    if (limit >= askedSec) return asked;
    return {
      kind,
      limit: new LimitClock(limit, ` (history limit: ${multiplier}x the longest of ${seen.length} successful runs of ${method} (${Math.round(longest)}s), at least ${floor}s, counted from the end of its first asset refresh; the request allowed ${askedSec}s)`)
    };
  }

  /** Remember a successful run. Never throws: losing one sample only delays a limit. */
  record(kind: string | null, durationSec: number): void {
    if (!kind) return;
    try {
      const kinds = this.load();
      kinds[kind] = [...(kinds[kind] ?? []), durationSec].slice(-count(this.settings()?.window, UNITY_HISTORY_WINDOW_DEFAULT));
      const root = this.root();
      if (root) this.disk().writeFileSync(join(root, UNITY_HISTORY_FILE), JSON.stringify(kinds) + '\n', 'utf8');
    } catch (e) {
      console.error('[unity] run history not saved:', e);
    }
  }

  private kindOf(project: string, method: string): string | null {
    try {
      const text = this.disk().readFileSync(join(project, 'ProjectSettings', 'ProjectSettings.asset'), 'utf8');
      const field = (name: string): string => new RegExp(`^\\s*${name}:\\s*(.+?)\\s*$`, 'm').exec(text)?.[1] ?? '';
      const product = field('productName');
      return product ? `${field('companyName')}/${product}|${method}` : null;
    } catch { return null; }
  }

  /** A missing or torn file is an empty history: every run keeps its asked timeout. */
  private load(): Record<string, number[]> {
    if (this.kinds) return this.kinds;
    const kinds: Record<string, number[]> = {};
    try {
      const raw: unknown = JSON.parse(this.disk().readFileSync(join(this.root() ?? '', UNITY_HISTORY_FILE), 'utf8'));
      for (const [kind, runs] of Object.entries(raw && typeof raw === 'object' ? raw : {})) {
        if (Array.isArray(runs)) kinds[kind] = runs.filter((r): r is number => typeof r === 'number' && r > 0);
      }
    } catch { /* none yet */ }
    return (this.kinds = kinds);
  }
}
