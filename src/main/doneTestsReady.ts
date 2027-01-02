import { isTestsStep, stepsView, type StepsCard } from '../shared/cardSteps';
import { campToolCall, type CampToolEngine } from '../shared/campToolCall';
import { resolveDoneCardCached } from './doneCard';
import { isClaudeConfigFence } from './claudeConfigFence';
import { claudeChangeShapeError, type ClaudeChangeArg } from './claudeProposal';
import type { HiveTask } from './hiveTypes';

/** The worker-facing refusal for a done whose code card never sent testsReady for its tests step. */
export interface DoneTestsReadyRefusal { id: string; reason: string }

/** The testsReady a worker sends before its done: the exact shape the refusal names. */
export const testsReadyPatchShape = (id: string, engine: CampToolEngine): string =>
  `${campToolCall('finish_card', engine)} {"cardId":"${id}","uncovered":[{"step":<n>,"why":"<text>"}] (one per step not covered; [] if none),"brief":...,"summary":...,"nothingToImplement":true if nothing is left to implement} (it records the testsReady branch, worktree and head itself)`;

/** Card 2345: the sha a done claims its fix already landed at ("landed at <sha>" in its subject or body), or undefined. */
export function landedClaim(msg: { subject?: unknown; body?: unknown }): string | undefined {
  const text = `${typeof msg.subject === 'string' ? msg.subject : ''}\n${typeof msg.body === 'string' ? msg.body : ''}`;
  return /\blanded at\s+([0-9a-f]{7,40})\b/i.exec(text)?.[1];
}

/** A worker's done to the Boss on a card with a tests step (not dropped, not already done) whose card has no
 *  testsReady yet: the refusal to send back at once, or undefined. The tests-first checkpoint is what the card's own
 *  steps say runs first, so a done that skipped it is refused rather than merged or parked. The card is resolved
 *  the same way the done's auto-block and merge are, so an unresolved or assumed card is left to those paths. */
export function doneTestsReadyRefusal(
  sender: string,
  msg: { act?: unknown; to?: unknown; subject?: unknown; body?: unknown; conversation?: unknown },
  tasks: readonly unknown[],
  isBossTarget: (to: string) => boolean,
  wakeCardIds: readonly string[],
  engine: CampToolEngine,
  /** `claudeChange` as the done's file was written (the router's normalized message drops it), and whether the card's
   *  repo holds unmerged branch work for it. Without that read nothing is excused. */
  sent: { claudeChange?: unknown; repoBranch?: (card: HiveTask) => boolean } = {}
): DoneTestsReadyRefusal | undefined {
  if (msg.act !== 'done' || typeof msg.to !== 'string' || !isBossTarget(msg.to)) return undefined;
  const r = resolveDoneCardCached(sender, msg as Parameters<typeof resolveDoneCardCached>[1], tasks, wakeCardIds);
  if (!r.card) return undefined;
  const card = r.card;
  if (card.merge === false || card.status === 'done') return undefined;
  if (card.testsReady) return undefined;
  const tests = stepsView(card as StepsCard).find(isTestsStep);
  if (!tests || tests.state === 'done') return undefined;
  // A done that brings a ~/.claude change to a card with no unmerged branch work has no branch to declare tests on:
  // they travel in the change and the reviewer runs them. A card fenced to ~/.claude can declare them in its copy.
  if (!isClaudeConfigFence((card as { fence?: unknown }).fence) && !claudeChangeShapeError(sent.claudeChange) && (sent.claudeChange as ClaudeChangeArg).paths.length
    && sent.repoBranch && !sent.repoBranch(card as unknown as HiveTask)) return undefined;
  const id = String(card.id);
  return {
    id,
    reason: `card ${id} has a tests step and no testsReady, so this done is held: the tests-first checkpoint was skipped; nothing was merged or parked and the Boss was not told yet. Commit the failing tests on your branch, then call the camp tool: ${testsReadyPatchShape(id, engine)}`
  };
}
