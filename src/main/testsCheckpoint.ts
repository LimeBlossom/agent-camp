/**
 * Tests-to-implementation checkpoint. A senior that wrote the failing tests and will
 * implement the same card declares `testsReady` with then:"implement" (taskPatch.ts).
 * The harness writes the agent's handoff and restarts it fresh on the card, on its
 * current model, unless the step after the tests is of another kind (shared/cardSteps.ts):
 * then the fresh start re-picks, so an art step reaches the engine reserved for art.
 * Nothing asks Lime. Pure over `CheckpointDeps`.
 */
import type { AgentModelEntry } from '../shared/modelBalance';
import { cardSteps, currentStep, isCoverageCard, isTestsStep, stepLabel, type StepsCard } from '../shared/cardSteps';
import type { SwitchResult } from './modelSwitch';
import { isTestsOnlyRole } from '../shared/agentRole';

export type CheckpointOutcome = 'restart' | 'no-restart';

export interface TestsReady { branch: string; worktree: string; head: string; then: string; uncovered?: unknown }

/** Whether the declaration names every non-tests step of the card uncovered, so no failing test exists to implement against. */
export function coversNoStep(card: StepsCard, ready: TestsReady): boolean {
  if (!Array.isArray(ready.uncovered) || !ready.uncovered.length) return false;
  const named = new Set(ready.uncovered.map((e) => (e as { step?: unknown } | null)?.step));
  const work = cardSteps(card).filter((s) => !isTestsStep(s)).length;
  return work > 0 && Array.from({ length: work }, (_, i) => i + 1).every((n) => named.has(n));
}

export interface CheckpointAgentView {
  id: string;
  name: string;
  isGod: boolean;
  role?: string;
  current: AgentModelEntry;
  walk: AgentModelEntry[];
  live: boolean;
}

export interface CheckpointDeps {
  agent(id: string): CheckpointAgentView | null;
  card(id: string): ({ id: string; assignee?: string; testsCheckpoint?: unknown } & StepsCard) | null;
  /** Write agents/<id>/handoff.md from the session that is ending. */
  writeHandoff(agentId: string, ready: TestsReady): Promise<void>;
  /** Mark the card's checkpoint done and record `note` on it. Sends nothing. */
  /** outcome: 'restart' when the worker restarts for the implement step, else 'no-restart' (the done gate reads it). */
  settle(cardId: string, note: string, outcome: CheckpointOutcome): void;
  /** Keep the "implement now" mail back until `agentId`'s restart is carried out. */
  holdMail(agentId: string, cardId: string): void;
  /** Send the "implement now" mail held for `agentId` (no restart is coming, or it already happened). */
  releaseMail(agentId: string): void;
  /** Mail the worker: it declared testsReady expecting a fresh session, so without word it ends its turn and waits. */
  tell(agentId: string, cardId: string, body: string): void;
  /** Whether the testsReady head already holds the fix (see headHoldsFix: non-test source changed and the changed tests pass at the head). Optional; a throw means restart. */
  holdsFix?(ready: TestsReady): Promise<boolean>;
  switcher: {
    freshRestart(agentId: string, reason: string, opts?: { repick?: boolean }): Promise<SwitchResult>;
  };
  ledger(event: Record<string, unknown>): void;
}

const TEST_PATH = /(^|\/)([\w.-]*\.)?([Tt]ests?|test-support|__tests__)\/|\.(test|spec)\.[cm]?[jt]sx?$|(Tests?|Spec)\.cs$|_test\.(go|py)$|(^|\/)test_[^/]*\.py$|_tests?\.rs$/;

/** True when every changed file is a test file (also true for no files: nothing changed holds no fix). */
export function onlyTestFiles(files: readonly string[]): boolean {
  return files.every((f) => TEST_PATH.test(f));
}

/**
 * Card loojw1: the head holds the fix only when the branch changes non-test files AND its changed tests pass at the
 * head. A src diff alone is not enough (a carried commit from another card touches src while the tests stay red).
 * A run that cannot run (null) or throws holds no fix, so the checkpoint fails closed to the implement restart.
 */
export async function headHoldsFix(ready: TestsReady, deps: { changedFiles(ready: TestsReady): string[]; redAtHead(ready: TestsReady): Promise<{ red: boolean } | null> }): Promise<boolean> {
  try {
    if (onlyTestFiles(deps.changedFiles(ready))) return false;
    const run = await deps.redAtHead(ready);
    return run !== null && run.red === false;
  } catch {
    return false;
  }
}

/** Settled for this agent: a checkpoint settled for an earlier assignee does not settle a card reassigned since (card 1183). */
export function checkpointSettledFor(card: { testsCheckpoint?: { assignee?: string } | undefined }, agentId: string): boolean {
  const cp = card.testsCheckpoint;
  return cp !== undefined && (cp.assignee === undefined || cp.assignee === agentId);
}

export const ALL_UNCOVERED_CONTINUE = 'No restart is coming: your testsReady names every step uncovered, so there is no implement session. Continue the card in this session now, through to your done message.';

export const COVERAGE_CONTINUE = 'No restart is coming: this is a coverage step, its tests already pass on the base and there is no code to implement. Continue the card in this session now, through to your done message.';

export const FIX_IN_HEAD_CONTINUE = 'No restart is coming: your testsReady head already holds the fix, so there is no implement session. Continue the card in this session now, through to your done message.';

export const NOT_LIVE_CONTINUE = 'No restart is coming: your testsReady landed while your session was not live, so there is no implement session. Continue the card in this session now, through to your done message.';

export function createTestsCheckpoint(deps: CheckpointDeps) {
  /** Whether a testsReady declaration from `agentId` on `cardId` starts the checkpoint. */
  function eligible(agentId: string, cardId: string, ready: TestsReady) {
    if (ready.then !== 'implement') return null;
    const a = deps.agent(agentId);
    if (!a || a.isGod || isTestsOnlyRole(a.role)) return null;
    const card = deps.card(cardId);
    if (!card || card.assignee !== agentId || checkpointSettledFor(card as { testsCheckpoint?: { assignee?: string } }, agentId)) return null;
    return { a, card };
  }

  /** Whether the card is still the one this signal started on: open, same assignee, same testsReady head, checkpoint unsettled. Rechecked after every await. */
  function stillCurrent(agentId: string, cardId: string, ready: TestsReady): boolean {
    const card = deps.card(cardId) as ({ status?: string; testsReady?: { head?: string } } & ReturnType<CheckpointDeps['card']>) | null;
    if (!card || card.assignee !== agentId || checkpointSettledFor(card as { testsCheckpoint?: { assignee?: string } }, agentId)) return false;
    if (card.status !== undefined && card.status !== 'todo' && card.status !== 'doing' && card.status !== 'blocked') return false;
    if (card.testsReady?.head !== undefined && card.testsReady.head !== ready.head) return false;
    return true;
  }

  /** card+head signals still running: a repeat testsReady for the same head, including re-armed signals (card 1183), must not run the checkpoint twice. Removed when the signal ends, however it ends. */
  const inFlight = new Set<string>();
  /** Which card+head signal currently holds each agent's implement mail. */
  const holder = new Map<string, string>();

  async function onSignal(agentId: string, cardId: string, ready: TestsReady): Promise<{ fired: boolean }> {
    const key = `${cardId}\u0000${ready.head}`;
    if (inFlight.has(key)) return { fired: false };
    inFlight.add(key);
    try { return await run(agentId, cardId, ready); } finally { inFlight.delete(key); }
  }

  async function run(agentId: string, cardId: string, ready: TestsReady): Promise<{ fired: boolean }> {
    const hit = eligible(agentId, cardId, ready);
    if (!hit) return { fired: false };
    const { a, card } = hit;
    if (!a.live) {
      // Mid-restart (stall restart): no session to end, and a silent skip left the checkpoint pending forever (card 863). Settle with no restart and tell the worker.
      deps.settle(cardId, `Checkpoint: testsReady head ${ready.head.slice(0, 8)} arrived while ${a.name} was not live; no implement session. The worker continues on the card.`, 'no-restart');
      deps.ledger({ kind: 'tests-checkpoint', phase: 'not-live', agentId, cardId, branch: ready.branch, head: ready.head });
      deps.tell(agentId, cardId, NOT_LIVE_CONTINUE);
      return { fired: false };
    }
    if (isCoverageCard(card)) {
      // Coverage tests describe shipped behaviour and pass on the base: there is nothing to implement, so no restart.
      deps.settle(cardId, `Checkpoint: testsReady head ${ready.head.slice(0, 8)} is a coverage step (tests for shipped behaviour); no implement session. The worker continues on the card.`, 'no-restart');
      deps.ledger({ kind: 'tests-checkpoint', phase: 'coverage', agentId, cardId, branch: ready.branch, head: ready.head });
      deps.tell(agentId, cardId, COVERAGE_CONTINUE);
      return { fired: false };
    }
    if (coversNoStep(card, ready)) {
      deps.settle(cardId, `Checkpoint: testsReady head ${ready.head.slice(0, 8)} declares every step uncovered; no implement session. The worker continues on the card.`, 'no-restart');
      deps.ledger({ kind: 'tests-checkpoint', phase: 'all-uncovered', agentId, cardId, branch: ready.branch, head: ready.head });
      deps.tell(agentId, cardId, ALL_UNCOVERED_CONTINUE);
      return { fired: false };
    }
    // Tests and fix in one commit: the work is finished. Settle so it never repeats; no restart or handoff, but tell
    // the worker to carry on, since it ended its turn expecting one.
    let fixed = false;
    try { fixed = (await deps.holdsFix?.(ready)) === true; } catch { /* unknown: restart as before */ }
    if (!stillCurrent(agentId, cardId, ready)) return { fired: false };
    if (fixed) {
      deps.settle(cardId, `Checkpoint: testsReady head ${ready.head.slice(0, 8)} already holds the fix; no implement session. The card goes to review on the worker's done.`, 'no-restart');
      deps.ledger({ kind: 'tests-checkpoint', phase: 'fix-in-head', agentId, cardId, branch: ready.branch, head: ready.head });
      deps.tell(agentId, cardId, FIX_IN_HEAD_CONTINUE);
      return { fired: false };
    }
    const before = currentStep({ ...card, testsReady: undefined });
    const after = currentStep({ ...card, testsReady: ready });
    const repick = after.kind !== undefined && after.kind !== before.kind;
    try { await deps.writeHandoff(agentId, ready); } catch { /* a missing note must not stop the checkpoint */ }
    if (!stillCurrent(agentId, cardId, ready)) return { fired: false };
    const note = repick
      ? `Checkpoint: failing tests committed; ${stepLabel(after)} starts in a fresh session on the engine its kind picks.`
      : `Checkpoint: failing tests committed; implementing on ${a.name}'s current model in a fresh session.`;
    deps.settle(cardId, note, 'restart');
    // The mail goes to the fresh session only: held until the restart runs, never read by this one.
    try { deps.holdMail(agentId, cardId); } catch (e) {
      // holdMail may have applied part of the hold before throwing; no signal holds the mail here, so free it unless another signal's hold is live.
      if (!holder.has(agentId)) { try { deps.releaseMail(agentId); } catch { /* best effort */ } }
      throw e;
    }
    const key = `${cardId}\u0000${ready.head}`;
    holder.set(agentId, key);
    // Only the signal that holds the mail may lift it: a stale old-head signal ending late must not free the new head's hold.
    const release = () => { if (holder.get(agentId) === key) { holder.delete(agentId); deps.releaseMail(agentId); } };
    let r: Awaited<ReturnType<typeof deps.switcher.freshRestart>>;
    try { r = await deps.switcher.freshRestart(agentId, 'checkpoint', repick ? { repick: true } : undefined); } catch (e) { release(); throw e; }
    if (!r.ok || r.state === 'applied') release();
    deps.ledger({ kind: 'tests-checkpoint', phase: 'restarted', agentId, cardId, branch: ready.branch, head: ready.head });
    return { fired: true };
  }

  /** Fire-and-forget entry for the testsReady observer: a restart that throws is logged, never an unhandled rejection (card 1183). */
  async function observe(agentId: string, cardId: string, ready: TestsReady): Promise<void> {
    try { await onSignal(agentId, cardId, ready); } catch (e) {
      try { deps.ledger({ kind: 'tests-checkpoint', phase: 'signal-failed', agentId, cardId, branch: ready.branch, head: ready.head, error: String((e as Error)?.message ?? e) }); } catch { /* log unavailable */ }
    }
  }

  return { onSignal, observe };
}

export type TestsCheckpoint = ReturnType<typeof createTestsCheckpoint>;
