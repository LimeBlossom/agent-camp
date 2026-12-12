/**
 * ControlRegistry — operator control over running agents (#7C.1–7C.3).
 *
 * Holds per-agent control state that the HookServer reads when deciding what to
 * return from a hook. This is how the floor exerts control WITHOUT typing into
 * the PTY: the decision rides Claude Code's own hook-return protocol.
 *
 *   - pause / gateTool (#7C.1) → PreToolUse returns permissionDecision:'deny'
 *     (race-free, immediate — no renderer round-trip, so it can't hit the shim
 *     timeout). Slow human APPROVAL deliberately rides Claude's native prompt
 *     instead, per the spec's latency mitigation.
 *   - steer (#7C.2) → the next UserPromptSubmit/PostToolUse returns
 *     additionalContext, injecting guidance into the agent's context once.
 *   - halt (#7C.3) → the next hook boundary returns { continue:false } so the
 *     agent stops CLEANLY (vs killing the PTY). Overrides the inbox-drain.
 *
 * Runs in the Electron main process; no electron import (unit-testable).
 */

/** Max steer notes queued per agent before the OLDEST is dropped. Each note
 *  rides the next hook's additionalContext; a stalled/halted agent never drains
 *  the queue, so without a cap a burst of steers (closing-time loop, a stuck
 *  caller) would grow memory forever. The latest instruction wins: when full we
 *  drop from the front (FIFO) so a busy agent still hears the most recent note. */
const MAX_PENDING_STEERS = 20;

export interface AgentControlSnapshot {
  paused: boolean;
  halted: boolean;
  autoDeliveryPaused: boolean;
  gatedTools: string[];
  pendingSteers: number;
  /** A Boss interrupt is typing its prompt: queued mail and the inbox wake wait. */
  interruptPending: boolean;
  /** The registry-wide change count when this was read: a reader keeps the newer of a snapshot and a control:changed event. */
  version: number;
}

/** The flags a tile shows, for every agent asked about, read at one version. */
export interface ControlFlagsSnapshot {
  version: number;
  agents: Record<string, { paused: boolean; halted: boolean }>;
}

/** The card a session runs, and its pool claim. A halt remembers the work it was pressed on. */
export interface ControlWork {
  cardId?: string;
  claimId?: string;
}

interface AgentControl {
  paused: boolean;
  halted: boolean;
  /** The work the halt was pressed on; a session start on other work ends the halt. */
  haltedOn: ControlWork;
  autoDeliveryPaused: boolean;
  gatedTools: Set<string>;
  steerQueue: string[];
  interruptPending: boolean;
}

export type ControlLogEvent = {
  /** control-halt-held: a session restarted on the halted work, so the halt stands. */
  kind: 'control-halt' | 'control-unhalt' | 'control-halt-held';
  agentId: string;
  reason: string;
  cardId?: string;
};

/** New work is a session on another card, or on the same card under a new pool claim. A start that names no card is not. */
function isNewWork(haltedOn: ControlWork, started: ControlWork): boolean {
  return !!started.cardId && (started.cardId !== haltedOn.cardId || started.claimId !== haltedOn.claimId);
}

const cardOf = (work: ControlWork): { cardId?: string } => (work.cardId ? { cardId: work.cardId } : {});

export class ControlRegistry {
  private readonly map = new Map<string, AgentControl>();
  private listener?: (id: string, snap: AgentControlSnapshot) => void;
  private version = 0;
  private readonly log?: (event: ControlLogEvent) => void;

  constructor(log?: (event: ControlLogEvent) => void) {
    this.log = log;
  }

  /** Told after every pause/halt change, so the floor's badges can show them. */
  onChange(fn: (id: string, snap: AgentControlSnapshot) => void): void { this.listener = fn; }
  private changed(id: string): void { this.version++; this.listener?.(id, this.snapshot(id)); }

  private ensure(id: string): AgentControl {
    let c = this.map.get(id);
    if (!c) {
      c = {
        paused: false,
        halted: false,
        haltedOn: {},
        autoDeliveryPaused: false,
        gatedTools: new Set(),
        steerQueue: [],
        interruptPending: false
      };
      this.map.set(id, c);
    }
    return c;
  }

  // ─── Operator actions (wired to IPC) ───────────────────────────────────────

  pause(id: string, on: boolean): void { this.ensure(id).paused = on; this.changed(id); }
  pauseAutoDelivery(id: string, on: boolean): void {
    this.ensure(id).autoDeliveryPaused = on;
  }
  replaceAutoDeliveryPauses(ids: Iterable<string>): void {
    const paused = new Set(ids);
    for (const [id, control] of this.map) {
      control.autoDeliveryPaused = paused.has(id);
    }
    for (const id of paused) this.ensure(id).autoDeliveryPaused = true;
  }
  gateTool(id: string, tool: string, on: boolean): void {
    const c = this.ensure(id);
    if (on) c.gatedTools.add(tool); else c.gatedTools.delete(tool);
  }
  steer(id: string, text: string): void {
    const t = text.trim();
    if (!t) return;
    const q = this.ensure(id).steerQueue;
    if (q.length >= MAX_PENDING_STEERS) {
      // Drop the oldest so the newest instruction still reaches the next hook
      // boundary. Log a breadcrumb so a note silently falling off the front is
      // diagnosable — a full queue means the agent has been unreachable for a long time.
      console.warn(`[control] ${id}: steer queue full (${MAX_PENDING_STEERS}) — dropping oldest note`);
      q.shift(); // keep the newest note, drop the oldest
    }
    q.push(t.slice(0, 10000)); // hook additionalContext cap
  }
  /** Hold (on) or release (off) delivery to an agent while an interrupt types its prompt. */
  holdForInterrupt(id: string, on: boolean): void { this.ensure(id).interruptPending = on; this.changed(id); }
  /** Request a graceful stop at the next hook boundary. `work` is the card the agent is on: the halt lasts until
   *  a session starts on other work (see sessionStarted). */
  halt(id: string, reason = 'operator', work: ControlWork = {}): void {
    const c = this.ensure(id);
    if (c.halted) return;
    c.halted = true;
    c.haltedOn = { ...work };
    this.log?.({ kind: 'control-halt', agentId: id, reason, ...cardOf(work) });
    this.changed(id);
  }
  /** Drop all queued-but-undelivered steer notes (e.g. closing time cancelled
   *  before a busy agent's next hook boundary consumed the instruction). */
  clearSteers(id: string): void { const c = this.map.get(id); if (c) c.steerQueue.length = 0; }
  /** Clear only the halt, leaving a tool pause as the operator set it. */
  unhalt(id: string, reason = 'operator', work: ControlWork = {}): void {
    const c = this.map.get(id);
    if (c?.halted) {
      c.halted = false;
      c.haltedOn = {};
      this.log?.({ kind: 'control-unhalt', agentId: id, reason, ...cardOf(work) });
      this.changed(id);
    }
  }
  /** Clear pause + halt (lets a paused/halted agent run again). Keeps gates. */
  resume(id: string, reason = 'operator-resume'): void {
    const c = this.ensure(id);
    const wasHalted = c.halted;
    c.paused = false;
    c.halted = false;
    c.haltedOn = {};
    if (wasHalted) this.log?.({ kind: 'control-unhalt', agentId: id, reason });
    this.changed(id);
  }

  // ─── Reads (used by HookServer) ────────────────────────────────────────────

  shouldHalt(id: string): boolean { return this.map.get(id)?.halted ?? false; }
  /** A session started on `work`. New work (another card or a new pool claim) ends the halt; a restart on the halted
   *  work keeps it and logs `control-halt-held`. Returns true if a halt was cleared. */
  sessionStarted(id: string, work: ControlWork = {}): boolean {
    const c = this.map.get(id);
    if (!c?.halted) return false;
    if (isNewWork(c.haltedOn, work)) {
      this.unhalt(id, 'session-start', work);
      return true;
    }
    this.log?.({ kind: 'control-halt-held', agentId: id, reason: 'same-work', ...cardOf(work) });
    return false;
  }
  isAutoDeliveryPaused(id: string): boolean {
    return this.map.get(id)?.autoDeliveryPaused ?? false;
  }

  /** Whether a tool call should be denied (paused agent, or this tool gated). */
  toolDecision(id: string, tool: string): { deny: boolean; reason?: string } {
    const c = this.map.get(id);
    if (!c) return { deny: false };
    if (c.paused) return { deny: true, reason: 'Paused by operator — resume from the floor to continue.' };
    if (tool && c.gatedTools.has(tool)) return { deny: true, reason: `Tool ${tool} is gated by the operator.` };
    return { deny: false };
  }

  /** Dequeue one pending steer note for delivery, or undefined. */
  takeSteer(id: string): string | undefined { return this.map.get(id)?.steerQueue.shift(); }

  snapshot(id: string): AgentControlSnapshot {
    const c = this.map.get(id);
    return {
      paused: c?.paused ?? false,
      halted: c?.halted ?? false,
      autoDeliveryPaused: c?.autoDeliveryPaused ?? false,
      gatedTools: c ? Array.from(c.gatedTools) : [],
      pendingSteers: c?.steerQueue.length ?? 0,
      interruptPending: c?.interruptPending ?? false,
      version: this.version
    };
  }

  /** One read of the tile flags for many agents, so a reconcile is one IPC, not one per agent. */
  flagsSnapshot(ids: readonly string[]): ControlFlagsSnapshot {
    const agents: ControlFlagsSnapshot['agents'] = {};
    for (const id of ids) {
      const c = this.map.get(id);
      agents[id] = { paused: c?.paused ?? false, halted: c?.halted ?? false };
    }
    return { version: this.version, agents };
  }
}
