type StoredDone = { from: string; subject: string; body: string };
type Review = { by: string; stage?: 'merge-review' | 'reviewer' | 'no-reviewer' | 'boss-held'; requestedAt: string; done?: StoredDone; doneAt?: number };

/** The review to stamp when a done goes to merge review, or null to leave the card's stamp as it is.
 *  A done waiting on its merge stays in the outbox and is routed again on every router pass, and one card can
 *  have several such dones at once. Only a done written after the stamped one restamps, so the newest wins and
 *  a pass that changes nothing writes nothing. */
export function mergeReviewStamp(current: Partial<Review> | undefined, reviewer: string, done: StoredDone, doneAt: number, now: string): Review | null {
  if (current?.stage === 'merge-review' && current.by === reviewer) {
    if (current.done?.from === done.from && current.done?.subject === done.subject && current.done?.body === done.body) return null;
    if (typeof current.doneAt === 'number' && doneAt <= current.doneAt) return null;
  }
  return { by: reviewer, requestedAt: now, stage: 'merge-review', done, doneAt };
}
