/**
 * A Unity run that only repeats itself. A run stuck retrying one step keeps appending the same line to unity.log
 * ("Failed to create GICache directory ..." 345,895 times in an hour), so its log looks alive to the stall watch.
 */
import { disk, readRange } from './unityBrokerOs';

/** Minutes a log may repeat itself, with no other work showing, before the run is ended. */
export const UNITY_LOG_LOOP_MINUTES_DEFAULT = 10;

/** Repeats a minute, averaged over the window, that make a loop. A heartbeat line (one a second is 60) stays under it. */
export const LOG_LOOP_MIN_REPEATS_PER_MIN = 100;

/** One logged message is several lines: the text, its managed and native stack and a "(Filename: ...)" line. A cycle
 *  longer than this is not seen, since each line is forgotten before it comes back. */
const LOOP_DISTINCT_LINES = 200;

/** Silence longer than this ends a loop: a burst of warnings and then a quiet bake is not a run repeating itself. */
const LOOP_GAP_MS = 60_000;

/** Most bytes one check reads. A log growing faster than this is judged on its newest lines. */
const MAX_READ_BYTES = 8 * 1024 * 1024;

const REASON_LINE_CHARS = 160;
const MS_PER_MIN = 60_000;

/** The configured window in minutes; 0 turns the check off, anything invalid takes the default. */
export function logLoopMinutesFor(cfg: number | undefined): number {
  return typeof cfg === 'number' && Number.isFinite(cfg) && cfg >= 0 ? cfg : UNITY_LOG_LOOP_MINUTES_DEFAULT;
}

/** Starts with the words outcomeOf (unityRepeat.ts) and the broker's own-kill checks match. */
export function logLoopReason(line: string, minutes: number): string {
  return `hung on a repeated log line: unity.log repeated "${line.slice(0, REASON_LINE_CHARS)}" and nothing new for ${minutes} minutes; the process group was killed`;
}

interface RecentLine {
  text: string;
  /** Repeats counted by each check since the newest distinct line first appeared; checks older than the window are dropped. */
  repeats: Array<{ atMs: number; count: number }>;
}

const repeatsOf = (line: RecentLine): number => line.repeats.reduce((sum, r) => sum + r.count, 0);

/** Follows one run's unity.log. Each check reads only what was appended since the last one. */
export class LogLoopWatch {
  private offset = 0;
  /** The last distinct lines by text, oldest first. */
  private recent = new Map<string, RecentLine>();
  private sinceMs = 0;
  private lastLineMs = 0;

  constructor(private readonly logPath: string) {}

  /** The reason to end the run with, or null. `cfg` is the configured window in minutes. */
  reason(nowMs: number, cfg: number | undefined, otherWorkMs: () => number): string | null {
    const minutes = logLoopMinutesFor(cfg);
    const line = this.check(nowMs, minutes, otherWorkMs);
    return line === null ? null : logLoopReason(line, minutes);
  }

  /** The line the run is stuck on, or null. `otherWorkMs` gives the newest sign of work outside the log; it walks
   *  folders, so it is asked only when the log alone would end the run. */
  check(nowMs: number, minutes: number, otherWorkMs: () => number): string | null {
    if (minutes <= 0) return null;
    const lines = this.appendedLines();
    if (!lines.length) return null;
    if (nowMs - this.lastLineMs > LOOP_GAP_MS) this.restart(nowMs);
    this.lastLineMs = nowMs;
    for (const text of lines) {
      const known = this.recent.get(text);
      if (known) {
        const last = known.repeats.at(-1);
        if (last?.atMs === nowMs) last.count++;
        else known.repeats.push({ atMs: nowMs, count: 1 });
        continue;
      }
      this.recent.set(text, { text, repeats: [] });
      if (this.recent.size > LOOP_DISTINCT_LINES) this.recent.delete(this.recent.keys().next().value!);
      this.restart(nowMs);
    }
    const windowMs = minutes * MS_PER_MIN;
    for (const r of this.recent.values()) r.repeats = r.repeats.filter((c) => c.atMs > nowMs - windowMs);
    if (nowMs - this.sinceMs < windowMs) return null;
    const worst = [...this.recent.values()].reduce((a, b) => (repeatsOf(b) > repeatsOf(a) ? b : a));
    if (repeatsOf(worst) < LOG_LOOP_MIN_REPEATS_PER_MIN * minutes) return null;
    const worked = otherWorkMs();
    if (nowMs - worked < windowMs) { this.sinceMs = worked; return null; }
    return worst.text;
  }

  private restart(nowMs: number): void {
    this.sinceMs = nowMs;
    for (const r of this.recent.values()) r.repeats = [];
  }

  /** The whole, non-blank lines appended since the last call; a line still being written waits for the next. */
  private appendedLines(): string[] {
    try {
      const size = disk.statSync(this.logPath).size;
      if (size < this.offset) this.offset = 0;
      if (size === this.offset) return [];
      const start = Math.max(this.offset, size - MAX_READ_BYTES);
      const bytes = readRange(this.logPath, start, size - start);
      const end = bytes.lastIndexOf('\n') + 1;
      const first = start > this.offset ? bytes.indexOf('\n') + 1 : 0;
      this.offset = start + end;
      return bytes.subarray(first, end).toString('utf8').split('\n').map((l) => l.trim()).filter(Boolean);
    } catch { return []; }
  }
}
