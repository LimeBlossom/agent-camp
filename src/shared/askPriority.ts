import { cardNickname } from './cardNickname';
import { DEFAULT_TIME_ZONE } from './localTime';
import { priorityLevel, type TaskPriority } from './taskPriority';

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
  title?: string;
  nickname?: string;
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
  /** What both ASK ME screens show: the score, then each reason with its points, biggest first. */
  line: string;
}

function ms(iso: unknown): number | null {
  if (typeof iso !== 'string') return null;
  const v = Date.parse(iso);
  return Number.isNaN(v) ? null : v;
}

/** A deadline or a date park, with the text it was stored as. */
interface AskDate { ms: number; iso: string; park: boolean; card: AskCard }

/** A card's own dates: its deadline and a date park. */
function ownDates(t: AskCard): AskDate[] {
  const w = t.workerWait as { kind?: string; until?: string } | undefined;
  return [{ iso: t.deadline, park: false }, { iso: w?.kind === 'date' ? w.until : undefined, park: true }]
    .flatMap(({ iso, park }) => {
      const at = ms(iso);
      return at === null ? [] : [{ ms: at, iso: iso as string, park, card: t }];
    });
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

const IMPORTANCE_WORDS: Record<TaskPriority, string> = { next: 'marked Next', high: 'high importance', medium: 'medium importance', low: 'low importance' };

/** A date stored without a time: a day, not an instant. */
const isDay = (date: AskDate): boolean => /^\d{4}-\d{2}-\d{2}$/.test(date.iso);

/** Whether the words say "was". A bare day is over when Lime's day has moved past it. */
function isPast(date: AskDate, nowMs: number): boolean {
  if (!isDay(date)) return date.ms <= nowMs;
  return date.iso < new Intl.DateTimeFormat('en-CA', { timeZone: DEFAULT_TIME_ZONE }).format(nowMs);
}

/** "Jan 7" in Lime's zone. A bare day is shown as written, so no zone moves it. */
function dayWords(date: AskDate): string {
  const timeZone = isDay(date) ? 'UTC' : DEFAULT_TIME_ZONE;
  return new Intl.DateTimeFormat('en-US', { timeZone, month: 'short', day: 'numeric' }).format(date.ms);
}

function dateWords(date: AskDate, askCard: AskCard, nowMs: number): string {
  const past = isPast(date, nowMs);
  const day = dayWords(date);
  if (date.card === askCard) {
    if (date.park) return `${past ? 'was parked' : 'parked'} until ${day}`;
    return `answer ${past ? 'was ' : ''}needed by ${day}`;
  }
  const name = `waiting card “${cardNickname(date.card) || date.card.id}”`;
  if (date.park) return `${name} ${past ? 'was' : 'is'} parked until ${day}`;
  return `${name} ${past ? 'was' : 'is'} due ${day}`;
}

export function askPriority(card: AskCard, openAsk: AskEntry | undefined, tasks: readonly AskCard[], nowMs: number): AskPriority {
  const a = card.approveAction as AskEntry | undefined;
  const merge = !!(a && openAsk && a.askedAt === openAsk.askedAt && a.q === openAsk.q);
  const deps = openDependents(card.id, tasks);
  // The nearest date; the card's own comes first, so it is the one named on a tie.
  const date = [card, ...deps].flatMap(ownDates).reduce<AskDate | null>((best, d) => (!best || d.ms < best.ms ? d : best), null);
  const dueMs = date?.ms ?? null;
  const timing = timingFor(dueMs, nowMs);
  const level = priorityLevel(card.priority);
  const importance = IMPORTANCE[level];
  const uncapped = ASK_BLOCKED_PER_CARD * (1 + deps.length);
  const blocked = Math.min(ASK_BLOCKED_MAX, uncapped);
  const score = timing + importance + blocked;
  // The blocked points in two reasons: this card itself, then the others, which take whatever the cap leaves.
  const others = blocked - ASK_BLOCKED_PER_CARD;
  const reasons: [words: string, points: number, note?: string][] = [[IMPORTANCE_WORDS[level], importance]];
  if (date && timing) reasons.push([dateWords(date, card, nowMs), timing]);
  reasons.push(['this card is waiting on you', ASK_BLOCKED_PER_CARD]);
  if (deps.length) {
    const held = `holds up ${deps.length} other card${deps.length === 1 ? '' : 's'}`;
    reasons.push([held, others, uncapped > ASK_BLOCKED_MAX ? ' (the most this adds)' : '']);
  }
  const line = `Priority ${score}: ` + reasons
    .sort((x, y) => y[1] - x[1])
    .map(([words, points, note = '']) => `${words} +${points}${note}`)
    .join(', ');
  return { score, timing, importance, blocked, dependents: deps.length, merge, dueMs, line };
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
