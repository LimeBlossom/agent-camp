/** Every Camp agent launches at this effort (Lime, 2026-12-08: "Effort should always be
 *  medium"). Difficulty picks the model tier, never the effort. */
export const CAMP_EFFORT = 'medium' as const;
export type EffortLevel = typeof CAMP_EFFORT;

/** The effort a session of `provider` launches at: Claude and Codex take it as a setting;
 *  other providers (agy) carry any effort in their model slug, so there is none to pass. */
export function launchEffort(provider: string): EffortLevel | undefined {
  return provider === 'claude' || provider === 'codex' ? CAMP_EFFORT : undefined;
}

/** What the engine ledger records for a launch: the level passed to the CLI, or "default". */
export function ledgerEffort(provider: string): string {
  return launchEffort(provider) ?? 'default';
}
