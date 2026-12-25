/** Reads a run's unity.log as it grows, and picks the stall window for the part of the run the log shows. */
import { disk } from './unityBrokerOs';

/** Minutes without progress before a run counts as hung (Lime 2026-12-05: a frozen run held the slot 25 min). */
export const UNITY_STALL_MINUTES_DEFAULT = 15;

/** Stall window when the request does not set one: a -runTests run (compile, import, play-mode tests) is quiet far longer than a short batch call. */
export const UNITY_STALL_MINUTES_TESTS_DEFAULT = 45;

/** Minutes of silence allowed while a -runTests Unity is still loading the project (before "[Project] Loading completed"). A healthy load logs within a minute or two;
 *  the 2026-12-13 GT gate hangs (two runs) both went silent right after "Unloading 22 Unused Serialized files" and sat 45 minutes holding the slot. */
export const UNITY_LOAD_STALL_MINUTES_DEFAULT = 10;

export const PROJECT_LOADED_MARKER = '[Project] Loading completed';
/** Per log: the run that owns the state, where its last scan stopped, and whether the marker was seen (it stays seen). Keeps each tick to the bytes appended since the last one.
 *  The state belongs to one run: a different run key, or the run ending (dropLoadScan), starts the next scan at offset 0 with the marker unseen, whatever the old log held. */
const loadScan = new Map<string, { runKey: string; offset: number; done: boolean }>();
/** Most logs (or, for the broker's Library walks, folders) remembered at once. */
export const LOAD_SCAN_CAP = 64;
/** Most bytes one projectLoadFinished call reads; a larger unscanned log resumes at the saved offset on the next call, so no tick reads an unbounded log. */
export const LOAD_SCAN_MAX_READ_BYTES = 8 * 1024 * 1024;

/** The scan key of a run: its id and launch time. */
export function runScanKey(id: string, startedMs: number): string { return `${id}@${startedMs}`; }

/** Forget a log's scan state (the run ended). */
export function dropLoadScan(logPath: string): void {
  for (const key of loadScan.keys()) if (key.startsWith(`${logPath}\0`)) loadScan.delete(key);
}

/** What a log holds from `offset` on, at most LOAD_SCAN_MAX_READ_BYTES of it. Throws while there is no log. */
export function readLogFrom(logPath: string, offset: number): Buffer {
  const len = Math.min(disk.statSync(logPath).size - offset, LOAD_SCAN_MAX_READ_BYTES);
  return len > 0 ? readRange(logPath, offset, len) : Buffer.alloc(0);
}

function readRange(logPath: string, start: number, len: number): Buffer {
  const buf = Buffer.alloc(len);
  const fd = disk.openSync(logPath, 'r');
  let got = 0;
  try {
    while (got < len) {
      const n = disk.readSync(fd, buf, got, len - got, start + got);
      if (n === 0) break;
      got += n;
    }
  } finally { disk.closeSync(fd); }
  return buf.subarray(0, got);
}

/** True once unity.log holds `marker`. Reads only what was appended since the last call, at most LOAD_SCAN_MAX_READ_BYTES. */
export function logShows(logPath: string, marker: string, runKey = ''): boolean {
  const key = `${logPath}\0${marker}`;
  let seen = loadScan.get(key);
  if (!seen || seen.runKey !== runKey) seen = { runKey, offset: 0, done: false };
  try {
    const size = disk.statSync(logPath).size;
    if (size < seen.offset) seen.offset = 0; // shrank under the same run: rescan from the start
    if (!seen.done) {
      // Back up one marker length so a marker split across two reads is still found.
      const start = Math.max(0, seen.offset - marker.length);
      const end = Math.min(size, start + LOAD_SCAN_MAX_READ_BYTES);
      if (end > start) {
        seen.done = readRange(logPath, start, end - start).toString('utf8').includes(marker);
        seen.offset = end;
      }
    }
    loadScan.set(key, seen);
    if (loadScan.size > LOAD_SCAN_CAP) loadScan.delete(loadScan.keys().next().value as string);
    return seen.done;
  } catch { return false; }
}

/** True once unity.log shows that the project finished loading (the tests can start). */
export function projectLoadFinished(logPath: string, runKey = ''): boolean {
  return logShows(logPath, PROJECT_LOADED_MARKER, runKey);
}

/** The stall window for a run now: the normal one, cut to the load window while a -runTests run has not finished loading its project. A configured value is final. */
export function effectiveStallMinutes(configured: number | undefined, runTests: boolean, logPath: string, loadMinutes = UNITY_LOAD_STALL_MINUTES_DEFAULT, runKey = ''): { minutes: number; loading: boolean } {
  const base = stallMinutesFor(configured, runTests);
  const explicit = typeof configured === 'number' && Number.isFinite(configured) && configured >= 0;
  if (base > 0 && runTests && !explicit && loadMinutes > 0 && loadMinutes < base && !projectLoadFinished(logPath, runKey)) return { minutes: loadMinutes, loading: true };
  return { minutes: base, loading: false };
}

/** The suffix a load-phase stall reason carries: where the log stopped. */
export function loadStallNote(logPath: string): string {
  let last = '';
  try { last = disk.readFileSync(logPath, 'utf8').split('\n').map((l) => l.trim()).filter(Boolean).pop() ?? ''; } catch { /* no log */ }
  return ` (Unity hung while loading the project, before "[Project] Loading completed"; unity.log ends at: "${last.slice(0, 160) || 'nothing'}")`;
}

/** Minutes without progress before a run is killed as hung: the config value (0 disables) else the default for the run's kind. */
export function stallMinutesFor(configured: number | undefined, runTests: boolean): number {
  if (typeof configured === 'number' && Number.isFinite(configured) && configured >= 0) return configured;
  return runTests ? UNITY_STALL_MINUTES_TESTS_DEFAULT : UNITY_STALL_MINUTES_DEFAULT;
}
