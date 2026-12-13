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

/** Words that say the test is of behaviour already shipped. */
const SHIPPED = /\b(?:existing|current|already|shipped|unchanged)\b/i;
/** "Add/Write [a pin|missing|regression ...] test(s) ...": the verb's object is the test itself. A pin, test-only or coverage-only test needs no more; any other test must name shipped behaviour after it. */
const ADD_TEST = /^(?:add|write)\s+((?:(?:a|an|the|some|more|missing|unit|regression|pin|pinning|coverage[- ]only|test[- ]only)\s+)*)(?:tests?|coverage)\b(.*)$/i;
const PIN_MODIFIER = /\b(?:pin|pinning|coverage[- ]only|test[- ]only)\b/i;
/** "Cover X with tests" or "Cover the existing X". */
const COVER = /^cover\s+(?:(?:the\s+)?(?:existing|current|shipped)\b|.*\b(?:with|by)\s+(?:(?:a|an|the|pin|pinning|unit|regression)\s+)*tests?\b)/i;
/** "Pin" is a verb only before an object ("Pin the/a/down ..."); "Pin tests pass ..." is a noun subject. */
const PIN_VERB = /^pin\s+(?:down\s+)?(?:the|a|an|this|that|its|each|every|current|existing)\b/i;
/** A refactor verb opening the title; followed by a preposition or a linking verb it is a noun subject ("Refactor with no behaviour change flips output"). */
const REFACTOR_VERB = /^(?:refactor|extract|rename|move|split|inline)\b(?!\s+(?:with|without|of|in|on|to|by|from|for|that|which|is|was|has)\b)/i;
/** "... with no behaviour change" closing the title, so it qualifies the request rather than a clause after it. */
const ENDS_NO_BEHAVIOUR_CHANGE = /(?:\bwith\s+|[,;:(-]\s*)no\s+behaviou?r\s+changes?\)?\.?$/i;

const asksForTest = (t: string): boolean => {
  const m = ADD_TEST.exec(t);
  if (m) return PIN_MODIFIER.test(m[1]) || SHIPPED.test(m[2]);
  return COVER.test(t) || PIN_VERB.test(t);
};

/**
 * A reviewer leftover whose title asks for a test of shipped behaviour (or a refactor with no behaviour
 * change) files in the pin lane. Only the title counts: the scenario is a repro, often imperative
 * ("Write a test-only diff and run the gate"), so its words never pick the lane.
 */
export const isPinLeftover = (title: string, _scenario: string): boolean => {
  if (isPinTitle(title)) return true;
  const t = title.trim();
  return asksForTest(t) || (REFACTOR_VERB.test(t) && ENDS_NO_BEHAVIOUR_CHANGE.test(t));
};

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
