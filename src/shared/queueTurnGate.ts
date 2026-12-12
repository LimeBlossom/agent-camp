/**
 * Card snip-20261207-142632: a human message queued behind an automated nudge must not be
 * typed in the same idle window as the nudge. Two rules, both pure so tests can run them:
 *  - ORDER: a human message goes ahead of any automated message still waiting.
 *  - TURN GATE: once an automated message is typed, nothing else is typed until the agent
 *    has been seen working since (its turn started, and is now idle again), or the wait cap passes.
 */

/** Longest an agent may stay quiet after an automated message before the queue moves on anyway. */
export const AUTOMATED_TURN_WAIT_MS = 60_000;

export interface QueueItemLike { text: string }

/** Index at which a new message joins the queue: automated ones append, human ones jump automated ones. */
export function insertIndexFor<T extends QueueItemLike>(
  queue: readonly T[],
  text: string,
  isAutomated: (text: string) => boolean
): number {
  if (isAutomated(text)) return queue.length;
  const firstAutomated = queue.findIndex((m) => isAutomated(m.text));
  return firstAutomated < 0 ? queue.length : firstAutomated;
}

export interface TurnGateState {
  /** When the last automated message was typed into this agent; undefined when none is outstanding. */
  automatedSentAt?: number;
  /** The last time the agent was seen working. */
  workingSeenAt?: number;
  now: number;
}

/** True while the queue must wait for the turn an automated message started. */
export function holdForAutomatedTurn(s: TurnGateState): boolean {
  if (s.automatedSentAt === undefined) return false;
  if (s.workingSeenAt !== undefined && s.workingSeenAt >= s.automatedSentAt) return false;
  return s.now - s.automatedSentAt < AUTOMATED_TURN_WAIT_MS;
}

/** Per-agent bookkeeping behind the gate, so the drain and its test share one implementation. */
export interface TurnGateTracker {
  /** Record that the agent was seen working at `now`. */
  noteWorking(agentId: string, now: number): void;
  /** Record a typed message: an automated one opens the gate hold, a human one clears it. */
  noteSent(agentId: string, automated: boolean, now: number): void;
  /** True while the queue for this agent must wait for the turn an automated message started. */
  holds(agentId: string, now: number): boolean;
}

export function createTurnGateTracker(): TurnGateTracker {
  const automatedSentAt: Record<string, number> = {};
  const workingSeenAt: Record<string, number> = {};
  return {
    noteWorking(agentId, now) { workingSeenAt[agentId] = now; },
    noteSent(agentId, automated, now) {
      if (automated) automatedSentAt[agentId] = now;
      else delete automatedSentAt[agentId];
    },
    holds(agentId, now) {
      return holdForAutomatedTurn({ automatedSentAt: automatedSentAt[agentId], workingSeenAt: workingSeenAt[agentId], now });
    }
  };
}

/** The drain's side of the gate: what dispatch and flush call, so a test can run the same calls. */
export interface DrainTurnGate {
  /** Sample an agent's status; a working one counts as the turn having started. */
  sample(agent: { id: string; status: string }, now: number): void;
  /** 'turn' while the queue must wait behind a nudge's turn, else undefined. */
  holdFor(agentId: string, now: number): 'turn' | undefined;
  /** Record a delivered message; automated texts (nudge, work start) open the hold. */
  delivered(agentId: string, text: string, now: number): void;
}

export function createDrainTurnGate(isAutomated: (text: string) => boolean): DrainTurnGate {
  const tracker = createTurnGateTracker();
  return {
    sample(agent, now) { if (agent.status === 'working') tracker.noteWorking(agent.id, now); },
    holdFor(agentId, now) { return tracker.holds(agentId, now) ? 'turn' : undefined; },
    delivered(agentId, text, now) { tracker.noteSent(agentId, isAutomated(text), now); }
  };
}