/**
 * The small lane (card 2195): a card with lane "small" holds one objective with no design
 * choice. It has no tests step and runs in one session. Card 2478: it is claimed alone, like
 * every card, and gets its own fresh session; nothing holds it back for a batch.
 */

export const SMALL_LANE = 'small';

export const isSmallCard = (card: { lane?: unknown }): boolean => card.lane === SMALL_LANE;

/** The pin lane: a card whose work is only a test of behaviour that already works. Its tests step wants the tests GREEN on the merge base. */
export const PIN_LANE = 'pin';

export const isPinCard = (card: { lane?: unknown }): boolean => card.lane === PIN_LANE;

/** A reviewer leftover titled "Test: ..." asks for a test of existing behaviour. */
export const isPinTitle = (title: string): boolean => /^test\s*:/i.test(title.trim());

/** Why `lane` is not a valid value, or undefined. null clears it. */
export function laneError(v: unknown): string | undefined {
  return v === null || v === SMALL_LANE || v === PIN_LANE ? undefined : `lane must be "${SMALL_LANE}", "${PIN_LANE}" or null`;
}

export interface SmallMergeFacts {
  preflightGreen: boolean;
  redOnBasePassed: boolean;
  /** The card's tokens.net, or undefined when none was sent. */
  tokensNet?: string;
}

/** Whether a done small card merges and closes with no Boss turn, or the reason it goes to the Boss. */
export function smallAutoMerge(card: { lane?: unknown }, f: SmallMergeFacts): { merge: true } | { merge: false; reason: string } {
  if (!isSmallCard(card)) return { merge: false, reason: 'not a small card' };
  if (!f.preflightGreen) return { merge: false, reason: 'merge preflight is not green' };
  if (!f.redOnBasePassed) return { merge: false, reason: 'its test is not red on base' };
  if (f.tokensNet !== 'lower' && f.tokensNet !== 'same') return { merge: false, reason: f.tokensNet === 'higher' ? 'token net is higher' : 'no valid token net' };
  return { merge: true };
}
