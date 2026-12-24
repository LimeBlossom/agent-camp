/** How long a request may sit unclaimed (the broker's slots, memory or the project held) before its requester gives up. */
export const BROKER_CLAIM_WAIT_MS = 45 * 60_000;

export interface QueueWait { claimed: boolean; overdue: boolean }

/** A requester's deadline for one broker request, made when it is filed: the queue has its own bound, and the result's
 *  counts from the claim, so time spent queued never eats into the run. */
export function brokerQueueWait(
  now: () => number, claimWaitMs: number, resultWaitMs: number
): (waiting: () => boolean) => QueueWait {
  const queuedAt = now();
  let claimedAt: number | null = null;
  return (waiting) => {
    if (claimedAt === null && !waiting()) claimedAt = now();
    return claimedAt === null
      ? { claimed: false, overdue: now() - queuedAt > claimWaitMs }
      : { claimed: true, overdue: now() - claimedAt > resultWaitMs };
  };
}
