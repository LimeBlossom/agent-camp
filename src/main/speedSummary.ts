/**
 * Camp's own speed numbers, from rows of log.jsonl to the markdown of speed-summary.md. Pure: speedSummaryFile.ts
 * does the reading and writing. The file is for the human and for sessions outside Camp; no agent prompt carries it.
 */
import { INTEGRATION_BRANCH } from './harnessFfMerge';

/** The fields this summary reads off a log row. */
export interface SpeedRow {
  ts: number;
  kind: string;
  branch?: string;
  target?: string;
  card?: string;
  id?: string;
  agentId?: string;
  from?: string;
  reason?: string;
  outcome?: string;
  state?: string;
  job?: string;
  early?: string;
  head?: string;
  ok?: boolean;
  durationMs?: number;
  durationSec?: number;
  red?: boolean;
  branches?: string[];
  failingFiles?: string[];
  reqId?: string;
  executeMethod?: string;
}

/** A line of log.jsonl is read only when it holds one of these. A new kind in a count below is added here too. */
export const SPEED_ROW_NEEDLES: readonly string[] = [
  ...['suite-queued', 'suite-started', 'suite-finished', 'suite-queue-state-dropped', 'suite-requeued', 'app-start', 'rework',
    'done-precheck-passed', 'done-to-reviewer', 'review-open', 'auto-merge', 'land-push', 'design-review',
    'unity-run-start', 'unity-preflight-start', 'unity-run', 'unity-preflight-run'].map((k) => `"kind":"${k}"`),
  '-batch-gate"', '-batch-gate-run"', '-batch-verdict-missed"'
];

const TEXT_FIELDS = ['branch', 'target', 'card', 'id', 'agentId', 'from', 'reason', 'outcome', 'state', 'job', 'early', 'head', 'reqId', 'executeMethod'] as const;
const NUMBER_FIELDS = ['durationMs', 'durationSec'] as const;
const LIST_FIELDS = ['branches', 'failingFiles'] as const;

/** The row, cut down to what is counted so weeks of rows stay small in memory. null: the line is not a readable row. */
export function parseSpeedRow(line: string): SpeedRow | null {
  let raw: Record<string, unknown>;
  try { raw = JSON.parse(line) as Record<string, unknown>; } catch { return null; }
  if (typeof raw?.ts !== 'number' || typeof raw.kind !== 'string') return null;
  const row: Record<string, unknown> = { ts: raw.ts, kind: raw.kind };
  for (const k of TEXT_FIELDS) if (typeof raw[k] === 'string') row[k] = raw[k];
  for (const k of NUMBER_FIELDS) if (typeof raw[k] === 'number') row[k] = raw[k];
  for (const k of LIST_FIELDS) if (Array.isArray(raw[k])) row[k] = raw[k];
  if (typeof raw.ok === 'boolean') row.ok = raw.ok;
  if (Array.isArray(raw.red) && raw.red.length) row.red = true;
  return row as unknown as SpeedRow;
}

export const LANES = ['camp', 'gt'] as const;
export type Lane = typeof LANES[number];
const LANE_OF_TARGET: Readonly<Record<string, Lane>> = { [INTEGRATION_BRANCH.Camp]: 'camp', [INTEGRATION_BRANCH.GT]: 'gt' };
const STATIC_TESTS = new Set(['test/no-fixed-sleeps.test.cjs', 'test/typecheck.test.cjs', 'test/main-line-ceiling.test.cjs']);
/** A solo run no longer than this answered from earlier evidence and ran no suite. */
const SOLO_RUN_MIN_MS = 45_000;
/** How far apart a solo run and the batch row that reports the same run can be stamped. */
const SAME_RUN_SLACK_MS = 1000;
const REQUEUE_MATCH_MS = 10_000;

const MINUTE_MS = 60_000;
const inSpan = (ts: number, from: number, to: number): boolean => ts >= from && ts < to;
const rank = (sorted: number[], p: number): number | null => sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] : null;
const sorted = (values: number[]): number[] => [...values].sort((a, b) => a - b);

export const LOST_CAUSES = ['static-only red', 'lost batch verdict', 'target moved', 'restart', 'no verdict'] as const;
export type LostCause = typeof LOST_CAUSES[number];

export interface LaneStats {
  landed: number;
  medianMin: number | null;
  p90Min: number | null;
  runsPerCard: number | null;
  redRuns: number;
  lostMin: Record<LostCause, number>;
}

interface Episode { lane: Lane; branch: string; start: number; end: number }
interface SoloRun { branch: string; start: number; end: number; red: boolean }

/** Rows are in log order. A card is one branch from its first queueing until the queue drops it as merged. */
export function laneStats(rows: readonly SpeedRow[], from: number, to: number): Record<Lane, LaneStats> {
  const laneOfBranch = new Map<string, Lane>();
  const queuedAt = new Map<string, number>();
  const episodes: Episode[] = [];
  const gates = new Map<string, number[]>();
  const solo = new Map<string, SoloRun[]>();
  const started = new Map<string, SpeedRow>();
  const running = new Map<string, number>();
  const requeued = new Map<string, number[]>();
  const missed = new Map<string, number>();
  const lastRunMark: Partial<Record<Lane, number>> = {};
  const finished: SpeedRow[] = [];
  const out = Object.fromEntries(LANES.map((l) => [l, { redRuns: 0, lostMin: Object.fromEntries(LOST_CAUSES.map((c) => [c, 0])) }])) as unknown as Record<Lane, LaneStats>;
  const lose = (lane: Lane | undefined, cause: LostCause, ms: number, at: number): void => {
    if (lane && inSpan(at, from, to)) out[lane].lostMin[cause] += ms / MINUTE_MS;
  };

  for (const r of rows) {
    const b = r.branch ?? '';
    const targetLane = LANE_OF_TARGET[r.target ?? ''];
    if (r.kind === 'suite-queued') {
      if (targetLane) laneOfBranch.set(b, targetLane);
      if (!queuedAt.has(b)) queuedAt.set(b, r.ts);
    } else if (r.kind === 'suite-queue-state-dropped') {
      const start = queuedAt.get(b);
      const lane = laneOfBranch.get(b);
      if (start !== undefined && r.reason === 'merged' && lane) episodes.push({ lane, branch: b, start, end: r.ts });
      if (r.reason === 'merged' || r.reason === 'closed' || r.reason === 'failed') queuedAt.delete(b);
    } else if (r.kind === 'suite-started' && !r.early && r.job !== 'merge-review') {
      started.set(b, r);
      if (!running.has(b)) running.set(b, r.ts);
      if (targetLane) lastRunMark[targetLane] = r.ts;
    } else if (r.kind === 'suite-finished') {
      running.delete(b);
      if (r.job === 'merge-review') continue;
      finished.push(r);
      const s = started.get(b);
      if (!r.early && s) {
        started.delete(b);
        if (!solo.has(b)) solo.set(b, []);
        solo.get(b)!.push({ branch: b, start: s.ts, end: r.ts, red: !!r.red });
      }
    } else if (r.kind === 'app-start') {
      for (const [branch, at] of running) lose(laneOfBranch.get(branch), 'restart', r.ts - at, r.ts);
      running.clear();
    } else if (r.kind === 'suite-requeued') {
      if (!requeued.has(b)) requeued.set(b, []);
      requeued.get(b)!.push(r.ts);
    } else if (r.kind.endsWith('-batch-gate')) {
      for (const branch of r.branches ?? []) {
        if (!gates.has(branch)) gates.set(branch, []);
        gates.get(branch)!.push(r.ts);
      }
    } else if (r.kind.endsWith('-batch-gate-run') && targetLane) {
      const since = lastRunMark[targetLane];
      lastRunMark[targetLane] = r.ts;
      if (r.ok !== false) continue;
      if (inSpan(r.ts, from, to)) out[targetLane].redRuns++;
      const files = r.failingFiles ?? [];
      if (since !== undefined && files.length && files.every((f) => STATIC_TESTS.has(f))) lose(targetLane, 'static-only red', r.ts - since, r.ts);
    } else if (r.kind.endsWith('-batch-verdict-missed')) {
      missed.set(b, (missed.get(b) ?? 0) + 1);
    }
    // The rerun after a lost verdict is what the miss cost.
    if (r.kind === 'suite-finished' && r.durationMs) {
      for (let n = missed.get(b) ?? 0; n > 0; n--) lose(laneOfBranch.get(b), 'lost batch verdict', r.durationMs, r.ts);
      missed.delete(b);
    }
  }

  for (const r of finished) {
    const lane = laneOfBranch.get(r.branch ?? '');
    if (requeued.get(r.branch ?? '')?.some((at) => Math.abs(at - r.ts) <= REQUEUE_MATCH_MS)) lose(lane, 'target moved', r.durationMs ?? 0, r.ts);
    if (r.outcome === 'gate-failure') lose(lane, 'no verdict', r.durationMs ?? 0, r.ts);
  }
  const batched = (run: SoloRun): boolean => !!gates.get(run.branch)?.some((at) => at >= run.start - SAME_RUN_SLACK_MS && at <= run.end + SAME_RUN_SLACK_MS);
  for (const runs of solo.values()) {
    for (const run of runs) {
      const lane = laneOfBranch.get(run.branch);
      if (lane && run.red && !batched(run) && inSpan(run.end, from, to)) out[lane].redRuns++;
    }
  }
  for (const lane of LANES) {
    const landed = episodes.filter((e) => e.lane === lane && inSpan(e.end, from, to));
    const latency = sorted(landed.map((e) => (e.end - e.start) / MINUTE_MS));
    let runs = 0;
    for (const e of landed) {
      runs += (gates.get(e.branch) ?? []).filter((at) => at >= e.start && at <= e.end).length;
      runs += (solo.get(e.branch) ?? []).filter((j) => j.start >= e.start - SAME_RUN_SLACK_MS && j.start < e.end && j.end - j.start > SOLO_RUN_MIN_MS && !batched(j)).length;
    }
    Object.assign(out[lane], { landed: landed.length, medianMin: rank(latency, 0.5), p90Min: rank(latency, 0.9), runsPerCard: landed.length ? runs / landed.length : null });
  }
  return out;
}

export interface ReworkStats {
  sendBacks: number;
  bySource: Record<string, number>;
  cards: number;
  answered: number;
  medianMin: number | null;
  p90Min: number | null;
  repeatsAtHead: number;
}

const ACCEPTED_DONE = new Set(['done-precheck-passed', 'done-to-reviewer', 'review-open', 'auto-merge', 'land-push', 'design-review']);
/** The harness logs an accepted done a moment around the send-back it replaces; only a later one answers it. */
const ANSWER_AFTER_MS = 1000;
const NAMED_SOURCES = new Set(['harness', 'god', 'pichu']);

export function reworkStats(rows: readonly SpeedRow[], from: number, to: number): ReworkStats {
  const accepted = new Map<string, number[]>();
  const head = new Map<string, string>();
  const sentBackHead = new Map<string, string>();
  const sent: { id: string; ts: number }[] = [];
  const bySource: Record<string, number> = {};
  const cards = new Set<string>();
  let repeatsAtHead = 0;
  for (const r of rows) {
    const id = r.id ?? r.card;
    if (!id) continue;
    if (ACCEPTED_DONE.has(r.kind)) {
      if (r.head) head.set(id, r.head);
      if ((r.kind === 'auto-merge' && r.ok === false) || (r.kind === 'design-review' && r.state !== 'passed')) continue;
      if (!accepted.has(id)) accepted.set(id, []);
      accepted.get(id)!.push(r.ts);
    } else if (r.kind === 'rework') {
      const at = head.get(id);
      if (inSpan(r.ts, from, to)) {
        const source = NAMED_SOURCES.has(r.from ?? '') ? r.from! : 'reviewer';
        bySource[source] = (bySource[source] ?? 0) + 1;
        cards.add(id);
        sent.push({ id, ts: r.ts });
        if (at && sentBackHead.get(id) === at) repeatsAtHead++;
      }
      if (at) sentBackHead.set(id, at);
    }
  }
  const waits: number[] = [];
  for (const s of sent) {
    const done = accepted.get(s.id)?.find((ts) => ts > s.ts + ANSWER_AFTER_MS);
    if (done !== undefined) waits.push((done - s.ts) / MINUTE_MS);
  }
  const w = sorted(waits);
  return { sendBacks: sent.length, bySource, cards: cards.size, answered: w.length, medianMin: rank(w, 0.5), p90Min: rank(w, 0.9), repeatsAtHead };
}

export interface UnityRun {
  agent: string;
  reqId: string;
  start?: number;
  end: number;
  method: string;
  reason: string;
  durationSec: number;
}

/** Each finished Unity run with its start row. A run with no start row was refused before it began. */
export function unityRuns(rows: readonly SpeedRow[]): UnityRun[] {
  const open = new Map<string, SpeedRow>();
  const runs: UnityRun[] = [];
  for (const r of rows) {
    if (!r.kind.startsWith('unity-') || !r.reqId) continue;
    const agent = r.agentId ?? 'preflight';
    const key = `${agent}/${r.reqId}`;
    if (r.kind.endsWith('-start')) { open.set(key, r); continue; }
    const s = open.get(key);
    open.delete(key);
    const method = s?.executeMethod ?? (r.reqId.startsWith('gt-gate-') ? 'merge gate' : r.reqId.startsWith('pf-') ? 'compile preflight' : 'tests and other');
    runs.push({ agent, reqId: r.reqId, ...(s ? { start: s.ts } : {}), end: r.ts, method, reason: r.reason ?? '', durationSec: r.durationSec ?? 0 });
  }
  return runs;
}

/** The submit time a request id carries, for the ids the harness makes. */
export function submittedInId(reqId: string): number | undefined {
  const m = /^(?:gt-gate|pf)-(\d{13})/.exec(reqId);
  return m ? Number(m[1]) : undefined;
}

export interface UnityTiming { n: number; medianSec: number | null; p90Sec: number | null }

export interface UnityStats extends UnityTiming {
  requests: number;
  methods: (UnityTiming & { method: string; requests: number })[];
  ended: Record<'timed out' | 'stalled' | 'hung', { runs: number; slotHours: number }>;
}

/** A start this far before its submit time is clock noise; this long after it, the pair is not one request. */
const START_BEFORE_SUBMIT_MS = 5000;
const MAX_QUEUE_WAIT_MS = 8 * 3_600_000;

function timing(secs: number[]): UnityTiming {
  const s = sorted(secs);
  const n = s.length;
  return { n, medianSec: n ? (s[Math.floor((n - 1) / 2)] + s[Math.floor(n / 2)]) / 2 : null, p90Sec: n ? s[Math.floor(0.9 * (n - 1))] : null };
}

export function unityStats(runs: readonly UnityRun[], submittedAt: (run: UnityRun) => number | undefined, from: number, to: number, topMethods: number): UnityStats {
  const all: number[] = [];
  const byMethod = new Map<string, { requests: number; secs: number[] }>();
  const ended: UnityStats['ended'] = { 'timed out': { runs: 0, slotHours: 0 }, stalled: { runs: 0, slotHours: 0 }, hung: { runs: 0, slotHours: 0 } };
  let requests = 0;
  for (const run of runs) {
    if (!inSpan(run.end, from, to)) continue;
    requests++;
    let m = byMethod.get(run.method);
    if (!m) byMethod.set(run.method, m = { requests: 0, secs: [] });
    m.requests++;
    const bad = /^(timed out|stalled|hung)/.exec(run.reason)?.[1] as keyof UnityStats['ended'] | undefined;
    if (bad) { ended[bad].runs++; ended[bad].slotHours += run.durationSec / 3600; }
    const sub = submittedAt(run);
    if (sub === undefined || run.start === undefined) continue;
    const wait = run.start - sub;
    if (wait < -START_BEFORE_SUBMIT_MS || wait >= MAX_QUEUE_WAIT_MS) continue;
    const sec = (run.end - sub) / 1000;
    all.push(sec);
    m.secs.push(sec);
  }
  const methods = [...byMethod].map(([method, m]) => ({ method, requests: m.requests, ...timing(m.secs) }))
    .sort((a, b) => b.requests - a.requests || a.method.localeCompare(b.method)).slice(0, topMethods);
  return { ...timing(all), requests, methods, ended };
}

const num = (v: number | null, digits = 0): string => v === null ? '-' : v.toFixed(digits);
const table = (head: string[], body: string[][]): string =>
  [head, head.map(() => '---'), ...body].map((cells) => `| ${cells.join(' | ')} |`).join('\n');

export interface SpeedSummaryInput {
  rows: readonly SpeedRow[];
  submittedAt: (run: UnityRun) => number | undefined;
  nowMs: number;
  windows: readonly { label: string; ms: number }[];
  topMethods: number;
  rowsRead: number;
  rowsSkipped: number;
}

export function speedSummaryMarkdown(input: SpeedSummaryInput): string {
  const { rows, nowMs } = input;
  const runs = unityRuns(rows);
  const out = ['# Camp speed summary'];
  for (const { label, ms } of input.windows) {
    const from = nowMs - ms;
    const lanes = laneStats(rows, from, nowMs + 1);
    const lane = (name: string, cell: (s: LaneStats) => string): string[] => [name, ...LANES.map((l) => cell(lanes[l]))];
    const rework = reworkStats(rows, from, nowMs + 1);
    const unity = unityStats(runs, input.submittedAt, from, nowMs + 1, input.topMethods);
    out.push(
      `## Last ${label}`,
      '### Lanes',
      table(['', ...LANES], [
        lane('cards landed', (s) => String(s.landed)),
        lane('queued to landed, median min', (s) => num(s.medianMin, 1)),
        lane('queued to landed, p90 min', (s) => num(s.p90Min, 1)),
        lane('suite runs per landed card', (s) => num(s.runsPerCard, 2)),
        lane('red runs', (s) => String(s.redRuns)),
        ...LOST_CAUSES.map((c) => lane(`minutes lost: ${c}`, (s) => num(s.lostMin[c])))
      ]),
      '### Rework',
      table(['send-backs from', 'count'], [...Object.entries(rework.bySource).sort((a, b) => b[1] - a[1]).map(([s, n]) => [s, String(n)]), ['all', String(rework.sendBacks)]]),
      table(['', 'value'], [
        ['cards sent back', String(rework.cards)],
        ['send-backs answered by an accepted done', String(rework.answered)],
        ['send-back to accepted done, median min', num(rework.medianMin, 1)],
        ['send-back to accepted done, p90 min', num(rework.p90Min, 1)],
        ['repeat send-backs at the same head', String(rework.repeatsAtHead)]
      ]),
      '### Unity',
      table(['method', 'requests', 'timed', 'request to result, median s', 'p90 s'], [
        ...unity.methods.map((m) => [m.method, String(m.requests), String(m.n), num(m.medianSec), num(m.p90Sec)]),
        ['all methods', String(unity.requests), String(unity.n), num(unity.medianSec), num(unity.p90Sec)]
      ]),
      table(['ended', 'runs', 'slot-hours held'], Object.entries(unity.ended).map(([k, v]) => [k, String(v.runs), v.slotHours.toFixed(1)]))
    );
  }
  out.push(`Generated ${new Date(nowMs).toLocaleString('en-US')}. Windows: ${input.windows.map((w) => `last ${w.label}`).join(', ')}. Rows read (counted kinds): ${input.rowsRead}. Unparseable rows skipped: ${input.rowsSkipped}. Lost causes can overlap.`);
  return out.join('\n\n') + '\n';
}
