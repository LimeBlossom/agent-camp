/**
 * A landed stepDone moved a card to its next step (shared/cardSteps.ts). When that step is
 * of another kind or requires a stronger engine, the session ends at the boundary
 * and the next one re-picks its engine. The
 * tests step's boundary is the tests checkpoint's (testsCheckpoint.ts). Pure over `StepBoundaryDeps`.
 */
import { stepLabel, type CurrentStep } from '../shared/cardSteps';
import type { SwitchResult } from './modelSwitch';

export interface StepAgentView { id: string; name: string; isGod: boolean; live: boolean }

/** Process claim (test/process-claims.test.cjs). Prompts and docs interpolate it. */
export const STEP_CLAIM = 'a next step of another kind, or one needing a stronger engine, starts in a fresh session with a harness handoff';

export interface StepBoundaryDeps {
  agent(id: string): StepAgentView | null;
  needsHardRepick?(id: string): boolean;
  /** The effort a step without its own runs at: the card's, else the setting. */
  baseEffort?(cardId: string): string;
  /** Write agents/<id>/handoff.md from the session that is ending. */
  writeHandoff(agentId: string, ctx: { cardId: string; from: CurrentStep; to: CurrentStep }): Promise<void>;
  /** Tell the agent its next session takes the new step. */
  announce(agentId: string, cardId: string, text: string): void;
  switcher: { freshRestart(agentId: string, reason: string, opts?: { repick?: boolean }): Promise<SwitchResult> };
  ledger(row: Record<string, unknown>): void;
}

export function createStepBoundary(deps: StepBoundaryDeps) {
  async function onStepAdvance(agentId: string, cardId: string, from: CurrentStep, to: CurrentStep): Promise<{ restarted: boolean }> {
    const a = deps.agent(agentId);
    if (!a || a.isGod || !a.live) return { restarted: false };
    const changedKind = to.kind !== undefined && to.kind !== from.kind;
    const hardRepick = to.difficulty === 'hard' && deps.needsHardRepick?.(agentId);
    const base = deps.baseEffort?.(cardId);
    const changedEffort = deps.baseEffort !== undefined && (from.effort ?? base) !== (to.effort ?? base);
    if (!changedKind && !hardRepick && !changedEffort) return { restarted: false };
    try { await deps.writeHandoff(agentId, { cardId, from, to }); } catch { /* a missing note must not hold the boundary */ }
    deps.announce(agentId, cardId, `${cardId} moved from ${stepLabel(from)} to ${stepLabel(to)}. Your next session starts on it; your handoff note holds the context.`);
    await deps.switcher.freshRestart(agentId, 'step', { repick: true });
    deps.ledger({ kind: 'step-boundary', agentId, cardId, from: stepLabel(from), to: stepLabel(to) });
    return { restarted: true };
  }

  return { onStepAdvance };
}

export type StepBoundary = ReturnType<typeof createStepBoundary>;
