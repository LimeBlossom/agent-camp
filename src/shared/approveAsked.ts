/**
 * Whether a card's question `q` asked for an approval: an approveAction ask (ask_lime on_approve)
 * or a tokens ask, both matched on the exact question text. One predicate for routeHumanAnswer
 * (which records Lime's approval) and askRelay (which refuses an approval word that would record
 * nothing), so the two gates cannot drift. Structural types: no electron, no hive imports.
 */

interface AskedCard {
  approveAction?: unknown;
  humanQA?: unknown;
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** The card's approveAction when it was asked with exactly this question text. */
export function askedApproveAction<T extends { q?: unknown }>(card: { approveAction?: T } | undefined, q: string): T | undefined {
  const action = card?.approveAction;
  return isObj(action) && action.q === q ? action as T : undefined;
}

/** True when a humanQA entry with this question text was a tokens ask. */
export function askedTokens(card: AskedCard | undefined, q: string): boolean {
  const qa = Array.isArray(card?.humanQA) ? card!.humanQA as unknown[] : [];
  return qa.some((e) => isObj(e) && e.q === q && e.tokensAsk === true);
}

export function approveAsked(card: AskedCard | undefined, q: string): boolean {
  return !!askedApproveAction(card as { approveAction?: { q?: unknown } } | undefined, q) || askedTokens(card, q);
}
