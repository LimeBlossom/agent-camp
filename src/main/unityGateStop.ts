/** Stopping agent runs for a merge gate that has waited too long for memory, and requeueing what was stopped.
 *  UnityMemory picks the runs; this holds which are being stopped and which went back to their queue. */
import { join } from 'node:path';

const GATE_STOP_REASON = 'stopped for the merge gate';
/** How a run ends when the gate's stop is what ended it. */
export const GATE_STOP_CANCEL = `${GATE_STOP_REASON}; the process group was killed`;
/** A shell or bwrap reports death by signal N as exit 128+N. */
const SIGNAL_EXIT_BASE = 128;

/** Whether a child told to stop exited by itself instead, so its own result stands. */
export function exitedByItself(code: number | null, signal: string | null): boolean {
  return signal === null && code !== null && code < SIGNAL_EXIT_BASE;
}

export interface GateStopDeps {
  pick: (gatePath: string, spared: (runId: string) => boolean) => { runIds: string[]; waitedMin: number } | null;
  /** Counts the run as gone, keeps Unity from starting for it and cancels the one that is up. */
  stop: (runId: string) => void;
  log: (row: Record<string, unknown>) => void;
  exists: (path: string) => boolean;
  rename: (from: string, to: string) => void;
  notify: (agentId: string, subject: string, body: string, opts: { progress: boolean }) => void;
  /** Why the card a claimed request names no longer takes its result, or null. */
  cardRefusal: (claimed: string, agentId: string) => string | null;
  /** A requeued run is not held by its agent's cooldown. */
  clearCooldown: (agentId: string) => void;
}

export class GateStops {
  private readonly stopping = new Set<string>();
  /** Runs stopped for a gate and requeued, with their queue and claimed paths: they go first and are not stopped again. */
  private readonly requeued = new Map<string, { queued: string; claimed: string }>();

  constructor(private readonly deps: GateStopDeps) {}

  isStopping(runId: string): boolean {
    return this.stopping.has(runId);
  }

  isRequeued(runId: string): boolean {
    return this.requeued.has(runId);
  }

  /** The run ended, however it ended. */
  ended(runId: string): void {
    this.stopping.delete(runId);
  }

  /** The request was reported: a later one of the same name is an ordinary one. */
  reported(runId: string): void {
    this.requeued.delete(runId);
  }

  /** Stops the agent runs a long-waiting gate needs gone. Each is requeued when it ends. */
  stopFor(gatePath: string, gateReqId: string): void {
    const pick = this.deps.pick(gatePath, (runId) => this.requeued.has(runId));
    for (const runId of pick?.runIds ?? []) {
      const slash = runId.indexOf('/');
      this.stopping.add(runId);
      this.deps.log({ kind: 'unity-gate-preempt', agentId: runId.slice(0, slash), reqId: runId.slice(slash + 1), runId, gateReqId, waitedMin: pick!.waitedMin });
      this.deps.stop(runId);
    }
  }

  /** Stopped requests first, the rest in the order given. */
  first<T>(queued: T[], runIdOf: (q: T) => string): T[] {
    for (const [runId, p] of this.requeued) if (!this.deps.exists(p.queued) && !this.deps.exists(p.claimed)) this.requeued.delete(runId);
    const rank = (q: T): number => (this.requeued.has(runIdOf(q)) ? 0 : 1);
    return [...queued].sort((a, b) => rank(a) - rank(b));
  }

  /** Puts a stopped run back in its queue with no result and returns the deferral; returns why not when nothing would take one. */
  requeue(agentId: string, reqId: string, queued: string, claimed: string, dropResults: () => void): { deferred: string } | { refused: string } {
    const gone = !this.deps.exists(claimed) ? 'the request was withdrawn' : this.deps.cardRefusal(claimed, agentId);
    if (gone) return { refused: `${GATE_STOP_REASON}, not requeued: ${gone}` };
    const reason = `${GATE_STOP_REASON}, retry queued`;
    dropResults();
    this.deps.rename(claimed, queued);
    this.requeued.set(`${agentId}/${reqId}`, { queued, claimed });
    this.deps.clearCooldown(agentId);
    try {
      this.deps.notify(agentId, `[unity] ${reqId} ${reason}`,
        `A merge gate was waiting for memory, so request ${reqId} was stopped and requeued ahead of other agent runs. Do not resubmit it.`, { progress: true });
    } catch (e) { console.error('[unity] notify failed:', e); }
    return { deferred: reason };
  }
}
