/** The outbox router's rule for the merge reviewer (card 2446). Its file writes are held by
 *  the read-only reviewer jail (agentJail.ts, card 2932); a jail cannot say who it mails. */

/** A reviewer mails only the Boss and the harness. */
export function reviewerMailError(to: unknown, isBossOrHarness: (id: string) => boolean): string | null {
  if (typeof to === 'string' && (to === 'boss' || to === 'god' || to === 'harness' || isBossOrHarness(to))) return null;
  return `reviewer-mail-boss-only: the reviewer's mail goes only to the Boss or the harness, not ${typeof to === 'string' ? to : 'an unnamed recipient'}`;
}
