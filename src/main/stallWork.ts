import { noProgressPendingWork } from './quotaWatch';
import { ladderPendingAfterHold } from './stuckEscalation';
import { ladderWorkForSession } from './stallLadder';
import { cardSetKey } from './todoNudge';
import { activeLimitHold, type LimitWait } from '../shared/limitHold';

/** Why a doing card gave the stall ladder no work. There is no pool reason: the ladder covers any agent holding a doing card. */
export type StallSkip = 'paused' | 'unity-run' | 'camp-hold' | 'base-check' | 'stuck-hold';

export interface StallWorkInput {
  agentId: string;
  paused: boolean;
  /** The agent's entry in main's limit hold table, if any. */
  limitWait: LimitWait | undefined;
  now: number;
  tasks: readonly any[];
  inbox: readonly any[];
  waitingOnRun: ReadonlySet<string>;
  campHeld: ReadonlySet<string>;
  stuckHeld: boolean;
  nameable: readonly string[];
  /** A session respawned after a restart: it is read like any other, so the quiet ladder nudges it. */
  resumed?: boolean;
}

type Pending = NonNullable<ReturnType<typeof noProgressPendingWork>>;

export interface StallWork {
  pending: Pending | null;
  skip: StallSkip | null;
  /** The pending set's ids; empty when nothing is pending. */
  pendingKey: string;
  /** The pending set plus its cards' states: it changes when a pending card does. */
  waitKey: string;
}

/** The stall ladder's work for one agent, its keys, and the filter that dropped its doing card when it got none. */
export function stallWorkFor(i: StallWorkInput): StallWork {
  const { pending, skip } = filteredWork(i);
  if (!pending) return { pending, skip, pendingKey: '', waitKey: '' };
  const pendingKey = [...pending.taskIds, ...pending.messageIds].join(',');
  const waitKey = `${pendingKey}|${cardSetKey(i.tasks.filter((t) => pending.taskIds.includes(String(t?.id))))}`;
  return { pending, skip, pendingKey, waitKey };
}

function filteredWork(i: StallWorkInput): Pick<StallWork, 'pending' | 'skip'> {
  const doing = i.tasks.filter((t) => t.assignee === i.agentId && t.status === 'doing').map((t) => String(t.id));
  const hasDoing = doing.length > 0;
  if (i.paused) return { pending: null, skip: hasDoing ? 'paused' : null };
  // No skip reason: the limit-hold log row already records why the agent is silent.
  if (activeLimitHold(i.limitWait, i.now)) return { pending: null, skip: null };
  const found = noProgressPendingWork(i.agentId, i.tasks, i.inbox, i.waitingOnRun, i.campHeld);
  if (!found) {
    if (!hasDoing) return { pending: null, skip: null };
    if (doing.some((id) => i.waitingOnRun.has(id))) return { pending: null, skip: 'unity-run' };
    if (doing.some((id) => i.campHeld.has(id))) return { pending: null, skip: 'camp-hold' };
    if (doing.some((id) => i.tasks.find((t) => String(t.id) === id)?.baseCheck)) return { pending: null, skip: 'base-check' };
    return { pending: null, skip: null };
  }
  const held = ladderPendingAfterHold(found, i.stuckHeld);
  if (!held) return { pending: null, skip: 'stuck-hold' };
  const pending = ladderWorkForSession(held, { open: doing, nameable: i.nameable });
  return { pending, skip: null };
}

export interface StallSkipRow { agentId: string; cardId: string; why: StallSkip }

/** One row per change: the same reason for the same card logs once; a null reason clears it. */
export class StallSkipLog {
  private last = new Map<string, string>();
  note(agentId: string, cardId: string, why: StallSkip | null): StallSkipRow | null {
    if (!why) { this.last.delete(agentId); return null; }
    const key = `${cardId}:${why}`;
    if (this.last.get(agentId) === key) return null;
    this.last.set(agentId, key);
    return { agentId, cardId, why };
  }
}
