/** Whether an unstarted pool card's owner is settled enough to release it (card 1864). A worker that is
 *  quota-blocked has no session and will not run the card: it is settled. Anything that can still run
 *  the card, or wake it, is named so the refusal says which one. */
export interface OwnerFacts {
  dormant: boolean;
  liveSession: boolean;
  wakeQueued: boolean;
  mailWakes: boolean;
}

/** true when the owner is settled; otherwise the first blocker, in words. */
export function poolOwnerBlocker(f: OwnerFacts): true | string {
  if (!f.dormant) return 'the owner is not dormant (it is still running or has been woken)';
  if (f.liveSession) return 'the owner has a live session';
  if (f.wakeQueued) return 'the owner has a queued wake request';
  if (f.mailWakes) return 'the owner has unread mail that wakes it';
  return true;
}
