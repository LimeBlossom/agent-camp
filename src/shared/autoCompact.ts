/** Claude Code auto-compacts this many tokens below CLAUDE_CODE_AUTO_COMPACT_WINDOW: the
 *  "Autocompact buffer" `/context` shows on 2.1.339 (workers on 250000 compact at ~217k). */
export const CLAUDE_AUTOCOMPACT_BUFFER_TOKENS = 33_000;
/** Claude Code treats a smaller CLAUDE_CODE_AUTO_COMPACT_WINDOW as this minimum (and warns). */
export const CLAUDE_MIN_AUTO_COMPACT_WINDOW = 100_000;
/** Bounds of a per-agent auto-compact point (tokens at which the CLI compacts): the floor is the point whose
 *  window is Claude's minimum window, so a point below it would be silently raised by Claude Code. */
export const MIN_AUTO_COMPACT_AT = CLAUDE_MIN_AUTO_COMPACT_WINDOW - CLAUDE_AUTOCOMPACT_BUFFER_TOKENS;
export const MAX_AUTO_COMPACT_AT = 1_000_000;
