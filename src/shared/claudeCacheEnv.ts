/** Claude Code caches prompts for 1 hour by default, at twice the input price per write. Short sessions (workers,
 *  one-shot helpers) rarely pause 5 minutes, so the 5-minute cache (1.25x) costs less for the same reads. */
export const SHORT_CACHE_ENV: Readonly<Record<string, string>> = { FORCE_PROMPT_CACHING_5M: '1' };

/** The part of the hive that says which sessions are the Boss's two standing ones. */
export interface StandingSessionRoster {
  isGod(id: string): boolean;
  dispatcherId(): string | null;
}

/** The cache env a hive Claude session gets. Pikachu and Pichu wait on mail for longer than 5 minutes, and on the
 *  5-minute cache every such wake rewrites the whole context, so both keep the 1-hour cache. */
export function claudeSessionCacheEnv(agentId: string, roster: StandingSessionRoster): Record<string, string> {
  const standing = roster.isGod(agentId) || roster.dispatcherId() === agentId;
  return standing ? {} : { ...SHORT_CACHE_ENV };
}
