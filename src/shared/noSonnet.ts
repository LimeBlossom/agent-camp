/**
 * Work that never runs on a Sonnet model: game design (Lime 2026-12-21, "Sonnet should
 * never be used for game design work") and writing (Lime 2026-12-21, "sonnet is not to
 * be given writing tasks"; Neon is the writing model, Lime 2026-11-28). The model pick
 * derives from the typed facts here; nothing has to remember the rule.
 */
import type { AgentModelEntry } from './modelEntry';

export type NoSonnetWork = 'game design' | 'writing';

/** The hive projects that are games. */
export const GAME_PROJECTS = ['WWR', 'HoverboardHostile', 'ChillSeekers', 'DoggosInDungeon', 'ChillSeekersDemake', 'LitRPGEngine'] as const;
/** Step kinds that propose or weigh mechanics when the project is a game. */
const WEIGHS_A_GAME: readonly string[] = ['research', 'design'];
const GAME_DESIGNER_ROLE = /\bgame\s+designer\b/i;

/** Where writing starts while agy is on. */
export const WRITING_ENTRY: AgentModelEntry = { provider: 'antigravity', model: 'gemini-4-neon-medium' };

/** agy is on while some tier lists an antigravity entry; Lime turns it off by removing them all
 *  (2026-12-22), and then nothing but image work may be moved onto it. */
export function agyOn(tiers: Record<string, ReadonlyArray<{ provider?: string }> | undefined>): boolean {
  return Object.values(tiers).some((list) => list?.some((e) => e.provider === 'antigravity'));
}

/** Which ruling keeps Sonnet off a session on this step, or undefined. */
export function noSonnetWork(w: { kind?: unknown; project?: unknown; role?: unknown }): NoSonnetWork | undefined {
  if (w.kind === 'writing') return 'writing';
  if (w.kind === 'game-design' || (typeof w.role === 'string' && GAME_DESIGNER_ROLE.test(w.role))) return 'game design';
  const onGame = (GAME_PROJECTS as readonly unknown[]).includes(w.project);
  return onGame && typeof w.kind === 'string' && WEIGHS_A_GAME.includes(w.kind) ? 'game design' : undefined;
}

/** Sonnet or Haiku by name on any engine; a Claude entry with no model counts, since Camp's worker default is Sonnet. */
export function isSonnetOrBelow(e: { provider?: string; model?: string | null }): boolean {
  return e.model ? /sonnet|haiku/i.test(e.model) : e.provider === 'claude';
}

export const sonnetRefusal = (work: NoSonnetWork): string => `Sonnet never runs ${work} work, nor does a smaller model`;
