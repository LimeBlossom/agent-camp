/** Claude Code caches prompts for 1 hour by default, at twice the input price per write. Short sessions (workers,
 *  one-shot helpers) rarely pause 5 minutes, so the 5-minute cache (1.25x) costs less for the same reads. */
export const SHORT_CACHE_ENV: Readonly<Record<string, string>> = { FORCE_PROMPT_CACHING_5M: '1' };

/** The cache env a hive Claude session gets: the Boss idles between wakes and keeps the 1-hour cache. */
export function claudeSessionCacheEnv(isBoss: boolean): Record<string, string> {
  return isBoss ? {} : { ...SHORT_CACHE_ENV };
}
