/**
 * restart_agent's wait for the fresh session (card task-20261216124041-803). The verdict comes from the
 * spawn and session state, not the wait alone: a spawn recorded after the wake that is still starting when
 * the window ends is "pending", never "did not start" (live 2026-12-16: spawn at +0s, SessionStart at +42s).
 */
export interface RestartWaitDeps {
  now(): number;
  sleep(ms: number): Promise<void>;
  timeoutMs: number;
  pollMs: number;
  /** The agent has a live PTY. */
  live(): boolean;
  /** Reason of a spawn refused since `sinceMs`, else null. */
  refusal(sinceMs: number): string | null;
  /** A spawn was accepted at or after `sinceMs`. */
  spawnedSince(sinceMs: number): boolean;
  /** A spawn is inside the spawn door now (no PTY yet); a refusal ends it as an error. */
  spawnInFlight(): boolean;
}

export type FreshStartVerdict = true | { error: string } | { pending: string };

export async function waitForFreshStart(deps: RestartWaitDeps): Promise<FreshStartVerdict> {
  const since = deps.now();
  const deadline = since + deps.timeoutMs;
  while (deps.now() < deadline) {
    if (deps.live()) return true;
    const refusal = deps.refusal(since);
    if (refusal) return { error: refusal };
    await deps.sleep(deps.pollMs);
  }
  if (deps.live()) return true;
  const refusal = deps.refusal(since);
  if (refusal) return { error: refusal };
  if (deps.spawnedSince(since) || deps.spawnInFlight()) {
    return { pending: `a spawn was recorded but the session was not up within ${deps.timeoutMs / 1000}s; it is still starting, do not restart again` };
  }
  return { error: `no session appeared within ${deps.timeoutMs / 1000}s and no spawn was recorded; the wake may not have reached the floor` };
}
