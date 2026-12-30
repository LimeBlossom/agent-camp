/**
 * Card 2393: focused clock time per card, split by model. Focused time is wall-clock time while an
 * agent is mid-turn (UserPromptSubmit to Stop) on the card its session was started on. Idle gaps
 * between turns, stalls and quota holds are left out. The card keeps segments plus a total as
 * `focus`; a log backfill marks its result `estimated`.
 */
import { DIFFICULTIES } from './difficulty';

export interface FocusSegment {
  agent: string;
  model: string;
  effort?: string;
  difficulty?: string;
  step?: number;
  ms: number;
  /** Epoch ms the first turn in this segment began and the last one ended (absent on segments from before 12-15). */
  from?: number;
  to?: number;
}

export interface CardFocus {
  segments: FocusSegment[];
  totalMs: number;
  /** Rebuilt from log.jsonl turn events rather than measured live. */
  estimated?: boolean;
}

/** How far back a closed card still gets a log backfill. */
export const RECENT_CLOSED_MS = 7 * 86_400_000;

const MINUTE_MS = 60_000;
const MINUTES_PER_HOUR = 60;

const sameKind = (a: FocusSegment, b: FocusSegment): boolean =>
  a.agent === b.agent && a.model === b.model && a.effort === b.effort && a.difficulty === b.difficulty && a.step === b.step;

/** Adds one turn's time: merges into the last segment when it is the same agent, model, effort, difficulty and step. */
export function addFocusSegment(focus: CardFocus | undefined, seg: FocusSegment & { end?: number }): CardFocus | undefined {
  if (!(seg.ms > 0)) return focus;
  const timed = typeof seg.end === 'number' && Number.isFinite(seg.end);
  const clean: FocusSegment = {
    agent: seg.agent, model: seg.model,
    ...(seg.effort ? { effort: seg.effort } : {}),
    ...(seg.difficulty ? { difficulty: seg.difficulty } : {}),
    ...(typeof seg.step === 'number' ? { step: seg.step } : {}),
    ms: seg.ms,
    ...(timed ? { from: (seg.end as number) - seg.ms, to: seg.end as number } : {})
  };
  const segments = [...(focus?.segments ?? [])];
  const last = segments[segments.length - 1];
  if (last && sameKind(last, clean)) {
    const span = typeof last.from === 'number' && timed ? { from: Math.min(last.from, clean.from as number), to: Math.max(last.to ?? 0, clean.to as number) } : {};
    segments[segments.length - 1] = { ...last, ms: last.ms + clean.ms, ...span };
  }
  else segments.push(clean);
  return { segments, totalMs: segments.reduce((n, s) => n + s.ms, 0), ...(focus?.estimated ? { estimated: true } : {}) };
}

export interface TurnPick { card: string; model: string; effort?: string; difficulty?: string; step?: number; sessionId?: string }
export interface Turn { agentId: string; start: number; end: number; pick?: TurnPick }

interface AgentTurnState { pending?: TurnPick; context?: TurnPick; openAt?: number; lastHook?: number }

const tsOf = (row: Record<string, unknown>): number =>
  typeof row.ts === 'number' ? row.ts : typeof row.ts === 'string' ? Date.parse(row.ts) : NaN;

function pickOf(row: Record<string, unknown>): TurnPick | undefined {
  if (typeof row.card !== 'string' || typeof row.chosen !== 'string' || !row.chosen) return undefined;
  const slash = row.chosen.indexOf('/');
  const model = slash >= 0 ? row.chosen.slice(slash + 1) : row.chosen;
  const step = (row.step && typeof row.step === 'object' ? row.step : {}) as { number?: unknown; difficulty?: unknown };
  const difficulty = typeof step.difficulty === 'string' ? step.difficulty : typeof row.difficulty === 'string' ? row.difficulty : undefined;
  return {
    card: row.card, model,
    ...(typeof row.effort === 'string' && row.effort ? { effort: row.effort } : {}),
    ...(difficulty ? { difficulty } : {}),
    ...(typeof step.number === 'number' ? { step: step.number } : {}),
    ...(typeof row.sessionId === 'string' ? { sessionId: row.sessionId } : {})
  };
}

/** Turns from log rows, one agent at a time: a model-pick names the card the next spawn works on,
 *  UserPromptSubmit opens a turn and Stop closes it. A spawn or stall-ladder row while a turn is
 *  open closes it at that agent's last hook event. */
export class TurnTracker {
  private agents = new Map<string, AgentTurnState>();

  feed(row: Record<string, unknown> | null | undefined): Turn | null {
    if (!row || typeof row !== 'object' || typeof row.agentId !== 'string' || !row.agentId) return null;
    const ts = tsOf(row);
    if (!Number.isFinite(ts)) return null;
    const agentId = row.agentId;
    const st = this.agents.get(agentId) ?? {};
    this.agents.set(agentId, st);
    const close = (end: number): Turn | null => {
      if (st.openAt === undefined) return null;
      const turn: Turn = { agentId, start: st.openAt, end: Math.max(st.openAt, end), ...(st.context ? { pick: st.context } : {}) };
      st.openAt = undefined;
      return turn;
    };
    switch (row.kind) {
      case 'model-pick':
        st.pending = pickOf(row);
        return null;
      case 'spawn': {
        const turn = close(st.lastHook ?? ts);
        st.context = st.pending;
        st.pending = undefined;
        return turn;
      }
      case 'stall-ladder':
        return close(st.lastHook ?? ts);
      case 'hook-event':
        st.lastHook = ts;
        if (row.event === 'UserPromptSubmit') {
          if (st.openAt === undefined) st.openAt = ts;
          return null;
        }
        if (row.event === 'Stop') return close(ts);
        return null;
      default:
        return null;
    }
  }
}

interface FocusCard { id?: unknown; status?: unknown; doneAt?: unknown }

/** Whether a card is open, or closed recently enough to backfill. */
function recentCard(t: FocusCard, nowMs: number): boolean {
  if (t.status !== 'done') return true;
  const done = typeof t.doneAt === 'string' ? Date.parse(t.doneAt) : NaN;
  return Number.isFinite(done) && nowMs - done <= RECENT_CLOSED_MS;
}

/** Focused time rebuilt from log.jsonl for open and recently closed cards, marked estimated. */
export function backfillFocus(logText: string, tasks: readonly FocusCard[], nowMs: number): Record<string, CardFocus> {
  const wanted = new Set(tasks.filter((t) => t && typeof t.id === 'string' && recentCard(t, nowMs)).map((t) => t.id as string));
  const out: Record<string, CardFocus> = {};
  const tracker = new TurnTracker();
  for (const line of logText.split('\n')) {
    if (!line.trim()) continue;
    let row: Record<string, unknown>;
    try { row = JSON.parse(line); } catch { continue; }
    const turn = tracker.feed(row);
    if (!turn?.pick || !wanted.has(turn.pick.card)) continue;
    const p = turn.pick;
    const next = addFocusSegment(out[p.card], { agent: turn.agentId, model: p.model, effort: p.effort, difficulty: p.difficulty, step: p.step, ms: turn.end - turn.start, end: turn.end });
    if (next) out[p.card] = { ...next, estimated: true };
  }
  return out;
}

/** "<1m", "42m", "1h 05m". */
export function formatFocusMs(ms: number): string {
  const minutes = Math.floor(ms / MINUTE_MS);
  if (minutes < 1) return '<1m';
  if (minutes < MINUTES_PER_HOUR) return `${minutes}m`;
  return `${Math.floor(minutes / MINUTES_PER_HOUR)}h ${String(minutes % MINUTES_PER_HOUR).padStart(2, '0')}m`;
}

const isFocus = (f: unknown): f is CardFocus =>
  !!f && typeof f === 'object' && typeof (f as CardFocus).totalMs === 'number' && Array.isArray((f as CardFocus).segments);

/** The card's total, "~" first when estimated; '' when none was recorded. */
export function focusLabel(focus: unknown): string {
  if (!isFocus(focus) || !(focus.totalMs > 0)) return '';
  return (focus.estimated ? '~' : '') + formatFocusMs(focus.totalMs);
}

/** Time per model, most first. */
export function focusByModel(focus: unknown): Array<{ model: string; ms: number }> {
  if (!isFocus(focus)) return [];
  const by = new Map<string, number>();
  for (const s of focus.segments) if (s && typeof s.model === 'string' && typeof s.ms === 'number') by.set(s.model, (by.get(s.model) ?? 0) + s.ms);
  return [...by].map(([model, ms]) => ({ model, ms })).sort((a, b) => b.ms - a.ms);
}

/** The per-model breakdown for a hover: "model: 35m" lines. */
export function focusTitle(focus: unknown): string {
  return focusByModel(focus).map((r) => `${r.model}: ${formatFocusMs(r.ms)}`).join('\n');
}

interface TableCard extends FocusCard { difficulty?: unknown; focus?: unknown; models?: unknown; createdAt?: unknown }

const dateMs = (v: unknown): number => (typeof v === 'string' ? Date.parse(v) : NaN);

/** The difficulty a segment's time is shown under; tokens use the same so both land in one row. */
const segDifficulty = (s: FocusSegment, c: TableCard): string => s.difficulty ?? (typeof c.difficulty === 'string' ? c.difficulty : 'unrated');

/** The segment of this agent in force at ts: the latest timed one begun by then, else its last segment. */
function segmentAt(c: TableCard, agent: string, ts: number): FocusSegment | undefined {
  if (!isFocus(c.focus)) return undefined;
  const all = c.focus.segments.filter((s) => s && typeof s === 'object');
  // A helper's sample names a card it holds no segments on: the card's segment in force then still applies.
  const own = all.some((s) => s.agent === agent) ? all.filter((s) => s.agent === agent) : all;
  const timed = own.filter((s) => typeof s.from === 'number' && s.from <= ts).sort((a, b) => (b.from as number) - (a.from as number));
  return timed[0] ?? own[own.length - 1];
}

/** The share of a segment's time inside the window. A timed segment counts the part of its span after sinceMs
 *  (pro rata, as merged turns keep one span); an untimed one counts whole when its card closed inside the window,
 *  or, still open, began inside it, else not at all. */
function windowMs(s: FocusSegment, c: TableCard, sinceMs: number): number {
  if (typeof s.from === 'number' && typeof s.to === 'number') {
    if (s.to <= sinceMs) return 0;
    if (s.from >= sinceMs || s.to <= s.from) return s.ms;
    return Math.round(s.ms * (s.to - sinceMs) / (s.to - s.from));
  }
  const done = dateMs(c.doneAt);
  if (Number.isFinite(done)) return done >= sinceMs ? s.ms : 0;
  if (c.status === 'done') return 0;
  const created = dateMs(c.createdAt);
  return Number.isFinite(created) && created >= sinceMs ? s.ms : 0;
}

/** Model calls the card's runs made, per model (card.models rows carry calls once their run closes). */
function callsByModel(models: unknown): Map<string, number> {
  const out = new Map<string, number>();
  if (!Array.isArray(models)) return out;
  for (const r of models) {
    if (!r || typeof r !== 'object') continue;
    const { model, calls } = r as { model?: unknown; calls?: unknown };
    if (typeof model === 'string' && typeof calls === 'number' && calls > 0) out.set(model, (out.get(model) ?? 0) + calls);
  }
  return out;
}

/** Tokens by difficulty and model since `sinceMs`, from cost-ledger.jsonl text. Its rows are cumulative per
 *  session, so each row's growth over the session's previous row is what it spent. That growth goes to the card
 *  the row names (a helper's) or else the card whose model run for that agent covers its time (an open run, end
 *  equal to start, covers everything after it), at the card's difficulty. */
export function focusTokens(cards: readonly TableCard[], costLedgerText: string, sinceMs: number, mapId: (id: string) => string = (id) => id): Array<{ difficulty: string; model: string; tokens: number }> {
  const byId = new Map<string, TableCard>();
  const runs = new Map<string, Array<{ start: number; end: number; model: string; card: TableCard }>>();
  for (const c of cards) {
    if (!c) continue;
    byId.set(String(c.id), c);
    if (!Array.isArray(c.models)) continue;
    for (const r of c.models as Array<{ agent?: unknown; model?: unknown; start?: unknown; end?: unknown }>) {
      if (!r || typeof r.agent !== 'string' || typeof r.model !== 'string' || typeof r.start !== 'string') continue;
      const start = Date.parse(r.start);
      if (!Number.isFinite(start)) continue;
      const end = typeof r.end === 'string' && r.end && r.end !== r.start ? Date.parse(r.end) : Infinity;
      const list = runs.get(r.agent) ?? [];
      list.push({ start, end: Number.isFinite(end) || end === Infinity ? end : Infinity, model: r.model, card: c });
      runs.set(r.agent, list);
    }
  }
  const n = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  const prev = new Map<string, number>();
  const sums = new Map<string, { difficulty: string; model: string; tokens: number }>();
  for (const line of costLedgerText.split('\n')) {
    if (!line.trim()) continue;
    let l: Record<string, unknown>;
    try { l = JSON.parse(line); } catch { continue; }
    if (!l || typeof l.agent_id !== 'string' || typeof l.ts !== 'number') continue;
    const agent = mapId(l.agent_id);
    const key = `${agent}\u0000${typeof l.session_id === 'string' ? l.session_id : ''}`;
    const total = n(l.input) + n(l.output) + n(l.cache_read) + n(l.cache_creation);
    const spent = total - (prev.get(key) ?? 0);
    prev.set(key, total);
    if (l.ts < sinceMs || spent <= 0) continue;
    let card: TableCard | undefined;
    let runModel: string | undefined;
    if (typeof l.card === 'string') card = byId.get(l.card);
    else {
      const ts = l.ts;
      const run = (runs.get(agent) ?? []).filter((r) => r.start <= ts && ts <= r.end).sort((a, b) => b.start - a.start)[0];
      card = run?.card;
      runModel = run?.model;
    }
    const model = typeof l.model === 'string' && l.model ? l.model : runModel;
    if (!card || !model) continue;
    const seg = segmentAt(card, agent, l.ts);
    const difficulty = seg ? segDifficulty(seg, card) : typeof card.difficulty === 'string' ? card.difficulty : 'unrated';
    const row = sums.get(`${difficulty}|${model}`) ?? { difficulty, model, tokens: 0 };
    row.tokens += spent;
    sums.set(`${difficulty}|${model}`, row);
  }
  return [...sums.values()];
}

/** Markdown for the weekly model ask: per difficulty, focused time, cards and tokens by model. */
export function focusTimeTable(cards: readonly TableCard[], opts: { sinceMs: number; tokens?: ReadonlyArray<{ difficulty: string; model: string; tokens: number }> }): string {
  const rows = new Map<string, { difficulty: string; model: string; ms: number; cards: Set<string>; calls: number | null }>();
  for (const c of cards) {
    if (!c || !isFocus(c.focus)) continue;
    const calls = callsByModel(c.models);
    for (const s of c.focus.segments) {
      if (!s || typeof s.model !== 'string' || !(s.ms > 0)) continue;
      const ms = windowMs(s, c, opts.sinceMs);
      if (!(ms > 0)) continue;
      const difficulty = segDifficulty(s, c);
      const key = `${difficulty}|${s.model}`;
      const row = rows.get(key) ?? { difficulty, model: s.model, ms: 0, cards: new Set<string>(), calls: null };
      row.ms += ms;
      const id = String(c.id);
      // A card's calls count once per row, however many segments it has there.
      if (!row.cards.has(id) && calls.has(s.model)) row.calls = (row.calls ?? 0) + (calls.get(s.model) ?? 0);
      row.cards.add(id);
      rows.set(key, row);
    }
  }
  if (!rows.size) return 'No focused time recorded.';
  const rank = (d: string): number => { const i = (DIFFICULTIES as readonly string[]).indexOf(d); return i < 0 ? DIFFICULTIES.length : i; };
  const sorted = [...rows.values()].sort((a, b) => rank(a.difficulty) - rank(b.difficulty) || b.ms - a.ms);
  const tokenOf = (d: string, m: string): string => {
    const t = opts.tokens?.find((x) => x.difficulty === d && x.model === m);
    return t ? String(t.tokens) : '-';
  };
  const withTokens = !!opts.tokens?.length;
  return [
    `| Difficulty | Model | Focused time | Cards | Model calls |${withTokens ? ' Tokens |' : ''}`,
    `|---|---|---|---|---|${withTokens ? '---|' : ''}`,
    ...sorted.map((r) => `| ${r.difficulty} | ${r.model} | ${formatFocusMs(r.ms)} | ${r.cards.size} | ${r.calls ?? '-'} |${withTokens ? ` ${tokenOf(r.difficulty, r.model)} |` : ''}`)
  ].join('\n');
}
