/**
 * Two guards around a pending fresh/limit/model restart (index.ts hive:limitSwitch).
 * `restartVerdict` decides when the restart comes due; `createCheckpointMail` holds the
 * checkpoint's "implement now" mail until the fresh session exists. Pure.
 */

export type RestartVerdict =
  | { run: true }
  | { run: false; reason: string; logRow: Record<string, unknown> };

/** An agent whose cards all finished while its restart waited for a quiet point has nothing to restart for: it goes dormant, no wake. */
export function restartVerdict(agentId: string, pending: { from: string; to: string }, openCardId: string | undefined, godId?: string | null): RestartVerdict {
  // The Boss often holds only blocked cards yet must still wake after a limit switch.
  if (openCardId || agentId === godId) return { run: true };
  const reason = 'no todo or doing card left for the restart';
  return { run: false, reason, logRow: { kind: 'restart-cancelled', agentId, from: pending.from, to: pending.to, reason } };
}

/** Checkpoint mails held back until the agent's restart has been carried out. */
export function createCheckpointMail(send: (cardId: string) => void) {
  const held = new Map<string, string>();
  return {
    /** Hold the mail for `agentId` until `release`. */
    hold(agentId: string, cardId: string): void { held.set(agentId, cardId); },
    /** The fresh session exists: deliver the mail to it. */
    release(agentId: string): void {
      const cardId = held.get(agentId);
      if (cardId === undefined) return;
      held.delete(agentId);
      send(cardId);
    },
    /** The restart was cancelled: nobody is waiting for the mail. */
    drop(agentId: string): void { held.delete(agentId); },
    has(agentId: string): boolean { return held.has(agentId); }
  };
}
