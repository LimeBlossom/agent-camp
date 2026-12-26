/** Claude Code auto-compacts this many tokens below CLAUDE_CODE_AUTO_COMPACT_WINDOW: the
 *  "Autocompact buffer" `/context` shows on 2.1.339 (workers on 250000 compact at ~217k). */
export const CLAUDE_AUTOCOMPACT_BUFFER_TOKENS = 33_000;
/** Claude Code treats a smaller CLAUDE_CODE_AUTO_COMPACT_WINDOW as this minimum (and warns). */
export const CLAUDE_MIN_AUTO_COMPACT_WINDOW = 100_000;
/** Bounds of a per-agent auto-compact point (tokens at which the CLI compacts): the floor is the point whose
 *  window is Claude's minimum window, so a point below it would be silently raised by Claude Code. */
export const MIN_AUTO_COMPACT_AT = CLAUDE_MIN_AUTO_COMPACT_WINDOW - CLAUDE_AUTOCOMPACT_BUFFER_TOKENS;
export const MAX_AUTO_COMPACT_AT = 1_000_000;
/** Where a Claude worker compacts when nothing is configured: the 250000 window less the buffer. */
export const DEFAULT_WORKER_COMPACT_AT = 217_000;
/** The configured class defaults (config.contextLimits), in tokens at which the CLI compacts. Pikachu's
 *  is not here: it stays contextTrigger.compact.bossMinContextTokens, which the compact trigger reads too. */
export interface ContextLimits { pichu?: number; workers?: number }
export const CONTEXT_LIMIT_KEYS = ['pikachu', 'pichu', 'workers'] as const;
export type ContextLimitKey = typeof CONTEXT_LIMIT_KEYS[number];
/** Providers whose launch takes a compaction point; any other CLI ignores the setting. */
export const honorsCompactAt = (provider: string): boolean => provider === 'claude' || provider === 'codex';
/** The per-agent rows: the floor, the dormant ones (a worker between cards has no terminal), then an override
 *  left by anyone else, so it can still be cleared. An agent that already has a class row (hasClassRow) is
 *  listed only while it holds an override. Listed by name, so a row does not move when its agent sleeps. */
export function limitRows<A extends { id: string; name: string }>(floor: readonly A[], dormant: readonly A[],
  overrides: Readonly<Record<string, number>>, hasClassRow: (a: A) => boolean): Array<A | { id: string; name: string }> {
  const rows = new Map<string, A | { id: string; name: string }>();
  for (const a of [...floor, ...dormant]) {
    if (!rows.has(a.id) && (overrides[a.id] !== undefined || !hasClassRow(a))) rows.set(a.id, a);
  }
  for (const id of Object.keys(overrides)) if (!rows.has(id)) rows.set(id, { id, name: id });
  return [...rows.values()].sort((a, b) => a.name.localeCompare(b.name));
}
export const isValidCompactAt = (v: unknown): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= MIN_AUTO_COMPACT_AT && v <= MAX_AUTO_COMPACT_AT;
