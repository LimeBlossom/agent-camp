import { priorityLevel } from './taskPriority';

/** Card 658: the computed priority of an open ASK ME entry. Derived at read time from card data, never stored,
 *  so it cannot go stale. Inputs: timing (how soon the answer is needed), importance (card priority)
 *  and cards blocked. A merge ask only wins a tie inside its level. The age of the ask is NOT an input (Lime, 12-21). */

export const ASK_TIMING_MAX = 40;
/** Days out at or beyond which a date adds nothing. */
export const ASK_TIMING_HORIZON_DAYS = 40;
/** Timing tiers: a date within `days` days scores `points`. A past date scores ASK_TIMING_MAX. */
const TIMING_TIERS: readonly { days: number; points: number }[] = [
  { days: 3, points: 30 },
  { days: 7, points: 20 },
  { days: 14, points: 12 },
  { days: ASK_TIMING_HORIZON_DAYS, points: 6 },
];
const IMPORTANCE: Record<string, number> = { next: 40, high: 30, medium: 20, low: 10 };
export const ASK_BLOCKED_PER_CARD = 6;
export const ASK_BLOCKED_MAX = 36;
const DAY_MS = 24 * 60 * 60 * 1000;

interface AskCard {
  id: string;
  status?: string;
  priority?: unknown;
  dependsOn?: string[];
  deadline?: string;
  workerWait?: unknown;
  approveAction?: unknown;
}
interface AskEntry { q?: string; askedAt?: string }

export interface AskPriority {
  score: number;
  timing: number;
  importance: number;
  blocked: number;
  dependents: number;
  merge: boolean;
  /** The nearest date as ms, or null. */
  dueMs: number | null;
  breakdown: string;
}

function ms(iso: unknown): number | null {
  if (typeof iso !== 'string') return null;
  const v = Date.parse(iso);
  return Number.isNaN(v) ? null : v;
}

/** A card's own dates: its deadline and a date park. */
function ownDates(t: AskCard): number[] {
  const out: number[] = [];
  const d = ms(t.deadline);
  if (d !== null) out.push(d);
  const w = t.workerWait as { kind?: string; until?: string } | undefined;
  if (w && w.kind === 'date') {
    const u = ms(w.until);
    if (u !== null) out.push(u);
  }
  return out;
}

/** Open cards that wait on `id`, through dependsOn, transitively. */
function openDependents(id: string, tasks: readonly AskCard[]): AskCard[] {
  const seen = new Set<string>([id]);
  const out: AskCard[] = [];
  const queue = [id];
  while (queue.length) {
    const cur = queue.shift() as string;
    for (const t of tasks) {
      if (seen.has(t.id) || t.status === 'done' || !(t.dependsOn ?? []).includes(cur)) continue;
      seen.add(t.id);
      out.push(t);
      queue.push(t.id);
    }
  }
  return out;
}

function timingFor(dueMs: number | null, nowMs: number): number {
  if (dueMs === null) return 0;
  const days = (dueMs - nowMs) / DAY_MS;
  if (days <= 0) return ASK_TIMING_MAX;
  for (const tier of TIMING_TIERS) if (days < tier.days) return tier.points;
  return 0;
}

const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export function askPriority(card: AskCard, openAsk: AskEntry | undefined, tasks: readonly AskCard[], nowMs: number): AskPriority {
  const a = card.approveAction as AskEntry | undefined;
  const merge = !!(a && openAsk && a.askedAt === openAsk.askedAt && a.q === openAsk.q);
  const deps = openDependents(card.id, tasks);
  const dates = [...ownDates(card), ...deps.flatMap(ownDates)];
  const dueMs = dates.length ? Math.min(...dates) : null;
  const timing = timingFor(dueMs, nowMs);
  const level = priorityLevel(card.priority);
  const importance = IMPORTANCE[level];
  const blocked = Math.min(ASK_BLOCKED_MAX, ASK_BLOCKED_PER_CARD * (1 + deps.length));
  const parts: string[] = [];
  if (dueMs !== null) {
    const d = new Date(dueMs);
    parts.push(`due ${SHORT_MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}`);
  }
  parts.push(level);
  if (merge) parts.push('merge');
  parts.push(`blocks ${1 + deps.length}`);
  return { score: timing + importance + blocked, timing, importance, blocked, dependents: deps.length, merge, dueMs, breakdown: parts.join(' · ') };
}

/** Highest score first. Ties: higher priority level, then merge asks (they hold finished work), then newest askedAt, asks with
 *  no date last. The level comes before the merge so a merge ask never passes a card of a higher level. A copy; the input is untouched. */
export function sortAsksByPriority<T extends AskCard>(cards: readonly T[], tasks: readonly AskCard[], nowMs: number, getOpenAsk: (c: T) => AskEntry | undefined): T[] {
  const keyed = cards.map((c) => {
    const ask = getOpenAsk(c);
    const { score, importance, merge } = askPriority(c, ask, tasks, nowMs);
    return { c, score, importance, merge, at: ms(ask?.askedAt) };
  });
  keyed.sort((x, y) => {
    if (y.score !== x.score) return y.score - x.score;
    if (y.importance !== x.importance) return y.importance - x.importance;
    if (y.merge !== x.merge) return y.merge ? 1 : -1;
    if (x.at === null && y.at === null) return 0;
    if (x.at === null) return 1;
    if (y.at === null) return -1;
    return y.at - x.at;
  });
  return keyed.map((k) => k.c);
}
