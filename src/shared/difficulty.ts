/** How hard a card is (Lime, 2026-10-12). Optional on a card and on a spawn-request;
 *  absent picks exactly as before the field existed. */
export const DIFFICULTIES = ['easy', 'normal', 'hard'] as const;
export type Difficulty = typeof DIFFICULTIES[number];

export function isDifficulty(v: unknown): v is Difficulty {
  return typeof v === 'string' && (DIFFICULTIES as readonly string[]).includes(v);
}

/** The card's difficulty as the board shows it, or undefined when the card has none or a value
 *  that is not a difficulty. Display only: nothing here sets difficulty. */
export function shownDifficulty(t: { difficulty?: unknown } | undefined): Difficulty | undefined {
  return isDifficulty(t?.difficulty) ? t.difficulty : undefined;
}

const RANK: Record<Difficulty, number> = { easy: 0, normal: 1, hard: 2 };

/** The hardest difficulty among the agent's open (todo or doing) cards that carry one.
 *  Cards without the field do not count, so an agent with none set picks as before. */
export function hardestOpenDifficulty(
  tasks: readonly { assignee?: string; status?: string; difficulty?: unknown }[],
  agentId: string
): Difficulty | undefined {
  let best: Difficulty | undefined;
  for (const t of tasks) {
    if (t.assignee !== agentId || (t.status !== 'todo' && t.status !== 'doing')) continue;
    if (!isDifficulty(t.difficulty)) continue;
    if (!best || RANK[t.difficulty] > RANK[best]) best = t.difficulty;
  }
  return best;
}

/** A spawn-request's `engines` list is in order of preference (Claude first for code work).
 *  Hard keeps that order but sends weak engines (`isWeak`, e.g. Flash) to the back, so
 *  they are taken only when nothing stronger has room. Easy and normal keep the order. */
export function engineOrderFor<T>(engines: readonly T[], d: Difficulty | undefined, isWeak: (e: T) => boolean = () => false): T[] {
  if (d !== 'hard') return [...engines];
  return [...engines.filter((e) => !isWeak(e)), ...engines.filter(isWeak)];
}
