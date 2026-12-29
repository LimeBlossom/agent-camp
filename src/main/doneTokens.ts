import { TOKENS_SHAPE, tokensError } from '../shared/closeFields';
import { campToolCall, type CampToolEngine } from '../shared/campToolCall';
import { resolveDoneCardCached } from './doneCard';

/** The worker-facing refusal for a done whose PokeCamp card has no valid typed tokens. */
export interface DoneTokensRefusal { id: string; reason: string }

/** The task-patch a worker sends before its done: the exact shape the refusal names. */
export const tokensPatchShape = (id: string, engine: CampToolEngine): string =>
  `${campToolCall('patch_my_card', engine)} {"id":"${id}","tokens":{...}} (or ${campToolCall('finish_card', engine)} with tokens)`;

/** A worker's done to the Boss on a PokeCamp card (not dropped, not already done) whose card carries no
 *  valid typed tokens: the refusal to send back at once, or undefined. The card is resolved the same way
 *  the done's auto-block and merge are, so an unresolved or assumed card is left to those paths. */
export function doneTokensRefusal(
  sender: string,
  msg: { act?: unknown; to?: unknown; subject?: unknown; body?: unknown; conversation?: unknown },
  tasks: readonly unknown[],
  isBossTarget: (to: string) => boolean,
  wakeCardIds: readonly string[],
  engine: CampToolEngine
): DoneTokensRefusal | undefined {
  if (msg.act !== 'done' || typeof msg.to !== 'string' || !isBossTarget(msg.to)) return undefined;
  const r = resolveDoneCardCached(sender, msg as Parameters<typeof resolveDoneCardCached>[1], tasks, wakeCardIds);
  if (!r.card) return undefined;
  const card = r.card;
  if (card.project !== 'PokeCamp' || card.merge === false || card.hotFile || card.status === 'done') return undefined;
  // A recorded passed review carries its own typed tokens, copied onto the card when the review closes.
  if (!tokensError((card.reviewPassed as { tokens?: unknown } | undefined)?.tokens)) return undefined;
  const err = tokensError(card.tokens);
  if (!err) return undefined;
  const id = String(card.id);
  return {
    id,
    reason: `card ${id} has no valid typed tokens, so this done is held: nothing was merged or parked and the Boss was not told yet. The harness derives the Token cost from your diff itself, except when the diff changes wake, mail or nudge code (or the branch cannot be measured): send payer and reason with the camp tool: ${tokensPatchShape(id, engine)}; the tokens field is ${TOKENS_SHAPE}. Refused because: ${err}`
  };
}
