/**
 * A card's priority. tasks.json stores only these words: openCards ranks by them, and a
 * number on disk used to rank as medium whatever it meant. "next" outranks high and is
 * set only at Lime's request; no number ever reads as it.
 */
export const TASK_PRIORITIES = ['next', 'high', 'medium', 'low'] as const;
export type TaskPriority = (typeof TASK_PRIORITIES)[number];

export const DEFAULT_PRIORITY: TaskPriority = 'medium';

/** The levels a worker may name. */
export const AGENT_PRIORITIES: readonly TaskPriority[] = TASK_PRIORITIES.filter((p) => p !== 'next');

export const NEXT_PRIORITY_REFUSAL = `priority "next" is set only at Lime's request, by Lime, the Boss or a card proposal; use ${AGENT_PRIORITIES.join(', ')}`;

export function isNextPriority(p: unknown): boolean {
  return typeof p === 'string' && p.trim().toLowerCase() === 'next';
}

/** The level a card the harness files from another card takes: next does not carry over. */
export function inheritedPriority(p: unknown): TaskPriority {
  const level = priorityLevel(p);
  return level === 'next' ? 'high' : level;
}

const HIGH_FROM = 4;
const LOW_UP_TO = 2;

export function isTaskPriority(p: unknown): p is TaskPriority {
  return typeof p === 'string' && (TASK_PRIORITIES as readonly string[]).includes(p);
}

/** A patched priority as tasks.json stores it: a known word, trimmed and lowercased, or
 *  null when the value is not one (the caller refuses the patch). */
export function readPriority(p: unknown): TaskPriority | null {
  const word = typeof p === 'string' ? p.trim().toLowerCase() : p;
  return isTaskPriority(word) ? word : null;
}

export function priorityError(): string {
  return `priority must be one of ${TASK_PRIORITIES.join(', ')}`;
}

/** The level of any stored or incoming priority. A number is read on the kanban's
 *  1 (lowest) to 5 (highest) dot scale; anything unreadable is medium. */
export function priorityLevel(p: unknown): TaskPriority {
  if (typeof p === 'string') {
    const word = p.trim().toLowerCase();
    return isTaskPriority(word) ? word : DEFAULT_PRIORITY;
  }
  if (typeof p === 'number' && Number.isFinite(p)) return p >= HIGH_FROM ? 'high' : p <= LOW_UP_TO ? 'low' : 'medium';
  return DEFAULT_PRIORITY;
}

/** Sort key: next first, then high. */
export function priorityRank(p: unknown): number {
  return TASK_PRIORITIES.indexOf(priorityLevel(p));
}

const MIN_DOTS = 1;
const MAX_DOTS = 5;
/** One dot past the 1-5 scale: only the word "next" reaches it. */
export const NEXT_DOTS = MAX_DOTS + 1;
const DOTS: Record<TaskPriority, number> = { next: NEXT_DOTS, high: MAX_DOTS, medium: 3, low: MIN_DOTS };

/** The level a dot count on the kanban stands for. */
export function priorityOfDots(dots: number): TaskPriority {
  return dots >= NEXT_DOTS ? 'next' : priorityLevel(dots);
}

/** Dots on the kanban's 1 (lowest) to 5 (highest) scale, 6 for next. A number keeps its own count. */
export function priorityDots(p: unknown): number {
  if (typeof p === 'number' && Number.isFinite(p)) return Math.max(MIN_DOTS, Math.min(MAX_DOTS, Math.round(p)));
  return DOTS[priorityLevel(p)];
}
