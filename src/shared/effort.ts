/** Effort is one saved Camp setting with card and step overrides (Lime, 2026-12-22, replacing the
 *  2026-12-08 constant 'medium'). Difficulty picks the model tier, never the effort. */
export const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type EffortLevel = typeof EFFORT_LEVELS[number];
export const DEFAULT_EFFORT: EffortLevel = 'high';

export function isEffortLevel(v: unknown): v is EffortLevel {
  return (EFFORT_LEVELS as readonly unknown[]).includes(v);
}

export const effortLevelsError = (v: unknown): string =>
  `effort is one of ${EFFORT_LEVELS.join(', ')}; got ${JSON.stringify(v)}`;

/** The effort passed to a `provider` launch: Claude and Codex take it as a setting; other
 *  providers (agy) carry any effort in their model slug, so there is none to pass. */
export function launchEffort(provider: string, level: EffortLevel): EffortLevel | undefined {
  return provider === 'claude' || provider === 'codex' ? level : undefined;
}

/** What the engine ledger records for a launch: the level passed to the CLI, else the agy
 *  slug's own effort, else "default". */
export function ledgerEffort(provider: string, level: EffortLevel, model?: string): string {
  const slug = provider === 'antigravity' ? /-(xhigh|high|medium|low)(\[1m\])?$/.exec(model ?? '')?.[1] : undefined;
  return launchEffort(provider, level) ?? slug ?? 'default';
}
