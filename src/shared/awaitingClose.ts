import { computeWaitingOn, waitLabel } from './waitingOn';
import { handedOffWait } from './settleHandoff';
import { isBacklogged } from './backlog';

/** Card 3390 views: a handed-off card is stale once its hand-off is older than this. */
export const STALE_HANDOFF_MS = 24 * 3600 * 1000;

type Card = { status?: unknown; handedOff?: unknown; review?: unknown; verifying?: unknown; approveAction?: unknown; backloggedAt?: unknown };

export interface AwaitingClose { awaiting: number; stale: number }

/** Open cards whose done is with the Boss or Lime (handedOffWait), and how many were handed off over a day ago. */
export function awaitingCloseCounts(cards: readonly unknown[], nowMs: number): AwaitingClose {
  let awaiting = 0;
  let stale = 0;
  for (const c of cards as Card[]) {
    if (!c || c.status === 'done' || isBacklogged(c) || !handedOffWait(c)) continue;
    awaiting += 1;
    const at = Date.parse((c.handedOff as { at?: string } | undefined)?.at ?? '');
    if (Number.isFinite(at) && nowMs - at > STALE_HANDOFF_MS) stale += 1;
  }
  return { awaiting, stale };
}

/** The Blocked column's extra header text: "3 awaiting close (1 stale)", "" when none. */
export function awaitingCloseHeader(a: AwaitingClose): string {
  if (a.awaiting === 0) return '';
  return `${a.awaiting} awaiting close${a.stale > 0 ? ` (${a.stale} stale)` : ''}`;
}

/** The phone summary line: "Awaiting close 3". */
export function awaitingCloseSummary(a: AwaitingClose): string {
  return `Awaiting close ${a.awaiting}`;
}

/** What a handed-off card waits on, for the worker reply: the labels of its waits, else the Boss. */
export function handedOffWaitLabel(card: unknown, tasks: readonly unknown[]): string {
  const labels = computeWaitingOn(card, tasks).map(waitLabel);
  return labels.length ? labels.join(', ') : 'the Boss';
}
