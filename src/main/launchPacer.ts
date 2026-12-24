/**
 * Spaces agent launches. A Camp restart used to start every session within 2 s; each one launches a CLI and
 * its MCP servers at once, and on a busy disk all of them missed the MCP limit (card 580, 2026-12-22/23).
 * At most `slots` sessions are starting at a time. The slot belongs to the launch, not to the agent, and `busy`
 * alone decides whether it is still in use, from the live session: no exit path has to give it back.
 * Pure over `LaunchPacerDeps`; mainSpawn.ts wires it.
 */
import { MCP_STARTUP_TIMEOUT_MS } from './hiveTypes';

/** One slot would make every boot wait on the slowest session; the failures were bursts of 8 and more. */
export const LAUNCH_SLOTS = 2;
export const LAUNCH_POLL_MS = 500;

export interface LaunchPacerDeps {
  now(): number;
  /** The live session on this pty id, a new object for each spawn, or undefined when there is none. */
  sessionRef(ptyId: string): object | undefined;
  /** Whether this agent's camp server has listed its tools since `sinceMs`. */
  toolsUpSince(agentId: string, sinceMs: number): boolean;
  schedule(fn: () => void, ms: number): void;
  log(row: Record<string, unknown>): void;
  slots?: number;
  holdMs?: number;
}

interface Waiting { agentId: string; ptyId: string; queuedAt: number; start: (slot: Slot | null) => void }
/** One launch: its spawn call runs until `session` is set, then that session is starting. `since` dates the current part. */
interface Slot { agentId: string; ptyId: string; since: number; session?: object }

export class LaunchPacer {
  private starting = new Set<Slot>();
  private waiting: Waiting[] = [];
  private polling = false;
  constructor(private deps: LaunchPacerDeps) {}

  /** Run `spawn` when a slot is free. Resolves null when the launch was cancelled while it waited. */
  async run<T extends { ok: boolean }>(agentId: string, ptyId: string, spawn: () => Promise<T>): Promise<T | null> {
    const slot = await new Promise<Slot | null>((start) => {
      this.waiting.push({ agentId, ptyId, queuedAt: this.deps.now(), start });
      this.pump();
    });
    if (!slot) return null;
    let session: object | undefined;
    try {
      const result = await spawn();
      // A refused spawn may name a pty id where an older session is still live: that one is not ours.
      if (result.ok) session = this.deps.sessionRef(ptyId);
      return result;
    } finally {
      if (session) { slot.session = session; slot.since = this.deps.now(); }
      else this.starting.delete(slot);
      this.pump();
    }
  }

  /** Drop a launch still waiting for a slot, by agent or pty id (kill, archive, dismiss). */
  cancel(id: string): boolean {
    const i = this.waiting.findIndex((w) => w.agentId === id || w.ptyId === id);
    if (i < 0) return false;
    const [gone] = this.waiting.splice(i, 1);
    this.deps.log({ kind: 'launch-cancelled', agentId: gone.agentId });
    gone.start(null);
    return true;
  }

  /** In use while the spawn call runs, then while its own session is live without its tools; `holdMs` bounds each part. */
  private busy(slot: Slot, now: number): boolean {
    if (now - slot.since >= (this.deps.holdMs ?? MCP_STARTUP_TIMEOUT_MS)) return false;
    if (!slot.session) return true;
    return this.deps.sessionRef(slot.ptyId) === slot.session && !this.deps.toolsUpSince(slot.agentId, slot.since);
  }

  private pump(): void {
    const now = this.deps.now();
    for (const slot of this.starting) if (!this.busy(slot, now)) this.starting.delete(slot);
    while (this.waiting.length && this.starting.size < (this.deps.slots ?? LAUNCH_SLOTS)) {
      const next = this.waiting.shift()!;
      const slot: Slot = { agentId: next.agentId, ptyId: next.ptyId, since: now };
      this.starting.add(slot);
      if (now > next.queuedAt) this.deps.log({ kind: 'launch-paced', agentId: next.agentId, waitedMs: now - next.queuedAt });
      next.start(slot);
    }
    if (this.waiting.length && !this.polling) {
      this.polling = true;
      this.deps.schedule(() => { this.polling = false; this.pump(); }, LAUNCH_POLL_MS);
    }
  }
}
