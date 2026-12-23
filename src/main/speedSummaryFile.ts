/**
 * Keeps <hive>/speed-summary.md current. log.jsonl is read by following it, so each refresh pays only for new rows
 * and no read blocks the thread.
 */
import { rename, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { JsonlFollower } from './jsonlFollow';
import { SPEED_ROW_NEEDLES, parseSpeedRow, speedSummaryMarkdown, submittedInId, unityRuns, type SpeedRow, type UnityRun } from './speedSummary';

export interface SpeedSummarySettings { shortHours: number; longDays: number; topMethods: number }

export interface SpeedSummaryDeps {
  root: () => string | null;
  settings: () => SpeedSummarySettings;
  now: () => number;
  /** Resolves once the rows logged so far are on disk. */
  flushed: () => Promise<unknown>;
  log: (row: Record<string, unknown>) => void;
}

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** Rows this far older than the longest window are kept, for what a card in the window began before it. */
const LOOKBACK_DAYS = 7;
const REFRESH_KINDS = new Set(['app-start', 'suite-queue-state-dropped']);
/** A request file written this long after its run started belongs to a later request of the same id. */
const LATE_FILE_SLACK_MS = 3000;
const STAT_BATCH = 32;

interface Reader { root: string; keptDays: number; follower: JsonlFollower; rows: SpeedRow[]; read: number; skipped: number; submitted: Map<string, number | null> }

export function createSpeedSummary(deps: SpeedSummaryDeps): { onLogRow: (kind: unknown) => void; refresh: () => Promise<void> } {
  let reader: Reader | null = null;
  let running: Promise<void> | null = null;
  let again = false;

  const open = (root: string, keptDays: number): Reader => {
    const path = join(root, 'log.jsonl');
    const r = { root, keptDays, rows: [] as SpeedRow[], read: 0, skipped: 0, submitted: new Map<string, number | null>() } as Reader;
    r.follower = new JsonlFollower(path, SPEED_ROW_NEEDLES, (line) => {
      const row = parseSpeedRow(line);
      if (!row) { r.skipped++; return; }
      r.read++;
      if (row.ts >= deps.now() - keptDays * DAY_MS) r.rows.push(row);
    }, () => { r.rows.length = 0; r.read = 0; r.skipped = 0; });
    return r;
  };

  const submitKey = (run: UnityRun): string => `${run.agent}/${run.reqId}/${run.start}`;

  /** When the request file was written. Its id says so for the harness's own requests. */
  const findSubmitted = async (root: string, run: UnityRun): Promise<number | null> => {
    const dir = run.agent === 'preflight' ? join(root, 'unity-preflight', 'requests') : join(root, 'agents', run.agent, 'unity-requests');
    const times = await Promise.all(['', '.running', '.done', '.failed'].map((sub) =>
      stat(join(dir, sub, `${run.reqId}.json`)).then((s) => s.mtimeMs, () => null)));
    const fit = times.filter((t): t is number => t !== null && t <= (run.start ?? run.end) + LATE_FILE_SLACK_MS);
    return fit.length ? Math.max(...fit) : null;
  };

  const write = async (): Promise<void> => {
    const root = deps.root();
    if (!root) return;
    const { shortHours, longDays, topMethods } = deps.settings();
    const keptDays = Math.max(longDays, Math.ceil(shortHours / 24)) + LOOKBACK_DAYS;
    if (!reader || reader.root !== root || reader.keptDays < keptDays) reader = open(root, keptDays);
    const r = reader;
    await deps.flushed();
    await r.follower.catchUp();
    const now = deps.now();
    const stale = r.rows.findIndex((row) => row.ts >= now - r.keptDays * DAY_MS);
    r.rows.splice(0, stale < 0 ? r.rows.length : stale);

    const unknown = unityRuns(r.rows).filter((run) => run.start !== undefined && submittedInId(run.reqId) === undefined
      && run.end >= now - longDays * DAY_MS && !r.submitted.has(submitKey(run)));
    for (let i = 0; i < unknown.length; i += STAT_BATCH) {
      await Promise.all(unknown.slice(i, i + STAT_BATCH).map(async (run) => { r.submitted.set(submitKey(run), await findSubmitted(root, run)); }));
    }

    const markdown = speedSummaryMarkdown({
      rows: r.rows, nowMs: now, topMethods, rowsRead: r.read, rowsSkipped: r.skipped,
      submittedAt: (run) => submittedInId(run.reqId) ?? r.submitted.get(submitKey(run)) ?? undefined,
      windows: [{ label: `${shortHours} hours`, ms: shortHours * HOUR_MS }, { label: `${longDays} days`, ms: longDays * DAY_MS }]
    });
    const file = join(root, 'speed-summary.md');
    await writeFile(`${file}.tmp`, markdown, 'utf8');
    await rename(`${file}.tmp`, file);
  };

  /** One refresh at a time; anything asked for during one is served by a single further pass. */
  const refresh = (): Promise<void> => {
    if (running) { again = true; return running; }
    running = (async () => {
      do {
        again = false;
        try { await write(); } catch (e) {
          try { deps.log({ kind: 'speed-summary-failed', error: String(e) }); } catch { /* side work never throws */ }
        }
      } while (again);
      running = null;
    })();
    return running;
  };

  return { refresh, onLogRow: (kind) => { if (REFRESH_KINDS.has(kind as string)) void refresh(); } };
}
