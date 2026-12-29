/** What Camp does when the drive its checkouts live on runs low (config.json `lowDisk`, read at every use). */
import { MAX_SCRATCH_WAIT_HOURS, MIN_SCRATCH_WAIT_HOURS, scratchWaits, type ScratchWaitSettings, type ScratchWaits } from './scratchWaits';

export interface LowDiskSettings {
  /** Only an explicit false turns the guard off. */
  enabled?: boolean;
  /** Below this many GB free, idle Unity caches are cleared at once, with the short wait. */
  cacheBelowGb?: number;
  /** Below this many GB free, no new Unity checkout is made and Lime is alerted. */
  holdBelowGb?: number;
  checkMinutes?: number;
  /** The short wait; it never lengthens scratchCleanup.unityCacheHours. */
  cacheWaitHours?: number;
  /** Program and arguments; {message} is replaced by the alert. Exit 0 means delivered. */
  alertCommand?: string[];
}
export type LowDisk = Required<Omit<LowDiskSettings, 'alertCommand'>> & { alertCommand: string[] | null };

export const MESSAGE_SLOT = '{message}';
export const BYTES_PER_GB = 1024 ** 3;
const DEFAULT_CACHE_BELOW_GB = 300;
const DEFAULT_HOLD_BELOW_GB = 100;
const DEFAULT_CHECK_MINUTES = 5;
const MAX_CHECK_MINUTES = 60;
const DEFAULT_CACHE_WAIT_HOURS = 0.5;
const HOUR_MS = 3_600_000;

export function lowDiskSettings(raw?: unknown): LowDisk {
  const s = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const num = (v: unknown, ok: (n: number) => boolean, dflt: number): number => (typeof v === 'number' && Number.isFinite(v) && ok(v) ? v : dflt);
  const cache = num(s.cacheBelowGb, (n) => n > 0, DEFAULT_CACHE_BELOW_GB);
  const hold = num(s.holdBelowGb, (n) => n > 0, DEFAULT_HOLD_BELOW_GB);
  const ordered = cache > hold;
  const cmd = s.alertCommand;
  return {
    enabled: s.enabled !== false,
    cacheBelowGb: ordered ? cache : DEFAULT_CACHE_BELOW_GB,
    holdBelowGb: ordered ? hold : DEFAULT_HOLD_BELOW_GB,
    checkMinutes: num(s.checkMinutes, (n) => n >= 1 && n <= MAX_CHECK_MINUTES, DEFAULT_CHECK_MINUTES),
    cacheWaitHours: num(s.cacheWaitHours, (n) => n >= MIN_SCRATCH_WAIT_HOURS && n <= MAX_SCRATCH_WAIT_HOURS, DEFAULT_CACHE_WAIT_HOURS),
    alertCommand: Array.isArray(cmd) && cmd.every((a) => typeof a === 'string') && cmd.some((a) => a.includes(MESSAGE_SLOT)) ? cmd : null
  };
}

/** GB free, or null for a reading that is none (a throw, NaN, a negative). */
export function freeGbOf(readFree: () => number): number | null {
  try { const b = readFree(); return Number.isFinite(b) && b >= 0 ? b / BYTES_PER_GB : null; } catch { return null; }
}

/** The waits with the Unity cache wait shortened to lowDisk.cacheWaitHours. */
export function shortCacheWaits(scratch: ScratchWaitSettings | undefined, s: LowDisk): ScratchWaits {
  const w = scratchWaits(scratch);
  return { ...w, unityCacheMs: Math.min(w.unityCacheMs, s.cacheWaitHours * HOUR_MS) };
}
