/**
 * Boss interrupt (card task-20261207-boss-interrupt): stop an agent mid-turn and put a
 * message in front of it now, instead of mail it reads only when its turn ends (which
 * can be hours behind a render or a Unity batch run). Esc ends the turn, killRunning
 * also signals the commands the agent started, and the message is typed as its next
 * prompt while queued mail is held. Freeze orders reuse the same path: a Boss or Lime
 * edit that takes a doing card off doing interrupts its assignee with the reason.
 *
 * Validated twice with the same function, like agentRestart: where the Boss queues it
 * (camp MCP tool) and where the harness receives it. Pure over `InterruptDeps`.
 */

/** The harness act a queued interrupt carries. */
export const INTERRUPT_AGENT_ACT = 'interrupt-agent';

/** Ids that are one path segment; anything else cannot name an agent folder. */
const AGENT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
/** A typed prompt, not a brief: longer detail belongs in mail. */
export const INTERRUPT_MESSAGE_MAX = 2000;
/** Esc ends the turn; the TUI needs a moment to return to its input box before typing. */
export const INTERRUPT_SETTLE_MS = 1_000;
/** Between SIGTERM and the SIGKILL of survivors. */
export const INTERRUPT_KILL_GRACE_MS = 2_000;
const ESC = '\x1b';
/** Who a freeze order comes from in the log and the prompt. */
export const FREEZE_ACTOR = 'camp';

export interface InterruptRequest {
  agentId: string;
  message: string;
  killRunning: boolean;
}

export type InterruptCheck = { ok: true; request: InterruptRequest } | { ok: false; error: string };

export interface InterruptRoster {
  godId: string | null;
  known(id: string): boolean;
  isGod(id: string): boolean;
  /** True for Pichu, the Dispatcher: it may interrupt workers too. */
  isDispatcher?(id: string): boolean;
}

/** Whether `sender` may interrupt `body.agentId`, and the request normalised. No side effects. */
export function validateInterruptRequest(sender: string, body: unknown, roster: InterruptRoster): InterruptCheck {
  if (!sender || (sender !== roster.godId && !roster.isGod(sender) && !roster.isDispatcher?.(sender))) return { ok: false, error: 'only the Boss may interrupt an agent (forbidden)' };
  const b = body && typeof body === 'object' ? body as Record<string, unknown> : {};
  const agentId = typeof b.agentId === 'string' ? b.agentId.trim() : '';
  if (!AGENT_ID.test(agentId)) return { ok: false, error: `invalid agentId "${String(b.agentId ?? '')}"` };
  if (agentId === sender || agentId === roster.godId || roster.isGod(agentId)) return { ok: false, error: 'the Boss cannot interrupt itself' };
  if (!roster.known(agentId)) return { ok: false, error: `unknown agent "${agentId}" (not found on the floor)` };
  const message = typeof b.message === 'string' ? b.message.trim() : '';
  if (!message) return { ok: false, error: 'message is required: say what the agent should do now' };
  if (message.length > INTERRUPT_MESSAGE_MAX) return { ok: false, error: `message is over ${INTERRUPT_MESSAGE_MAX} characters: keep the interrupt short and mail the detail` };
  if (b.killRunning !== undefined && typeof b.killRunning !== 'boolean') return { ok: false, error: 'killRunning must be a boolean' };
  return { ok: true, request: { agentId, message, killRunning: b.killRunning === true } };
}

/** Control characters typed raw into a TUI submit early (newline) or cancel (Esc). */
const oneLine = (s: string): string => s.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').replace(/\s+/g, ' ').trim();

/** The prompt the agent sees: one line, who sent it, and which of its commands were killed. */
export function interruptPromptText(info: { by: string; message: string; killedPids: readonly number[] }): string {
  const killed = info.killedPids.length ? ` Camp killed your running commands (pids ${info.killedPids.join(', ')}).` : '';
  return oneLine(`Interrupt from ${info.by}: ${info.message}${killed}`);
}

export interface ProcRow { pid: number; ppid: number; pgid: number }

/** One /proc/<pid>/stat line as a ProcRow. The command name can hold spaces and ')', so fields are read after the last ')': state, ppid, pgrp. */
export function parseProcStat(pid: number, stat: string): ProcRow | null {
  const close = stat.lastIndexOf(')');
  if (close < 0) return null;
  const [, ppid, pgid] = stat.slice(close + 1).trim().split(/\s+/);
  const row = { pid, ppid: Number(ppid), pgid: Number(pgid) };
  return Number.isInteger(row.ppid) && Number.isInteger(row.pgid) ? row : null;
}

/**
 * The agent's own running commands: every process under `rootPid` (its PTY) that sits in
 * a process group other than the PTY session's, with its whole subtree. Claude Code starts
 * Bash tool commands and hooks in their own group; the CLI and its MCP servers stay in the
 * session's group, so they are never in the list, and nothing outside the PTY's tree is.
 */
export function commandPids(procs: readonly ProcRow[], rootPid: number): number[] {
  const root = procs.find((p) => p.pid === rootPid);
  if (!root) return [];
  const children = new Map<number, ProcRow[]>();
  for (const p of procs) {
    if (p.pid === p.ppid) continue;
    const list = children.get(p.ppid);
    if (list) list.push(p); else children.set(p.ppid, [p]);
  }
  const out = new Set<number>();
  const seen = new Set<number>([root.pid]);
  const take = (p: ProcRow): void => {
    out.add(p.pid);
    for (const c of children.get(p.pid) ?? []) if (!seen.has(c.pid)) { seen.add(c.pid); take(c); }
  };
  const walk = (p: ProcRow): void => {
    for (const c of children.get(p.pid) ?? []) {
      if (seen.has(c.pid)) continue;
      seen.add(c.pid);
      if (c.pgid !== root.pgid) take(c); else walk(c);
    }
  };
  walk(root);
  return [...out].sort((a, b) => a - b);
}

export interface FreezeCard { id: string; status?: string; assignee?: string; dependsOn?: readonly string[] }
export interface FreezeOrder { agentId: string; cardId: string; reason: string }

/**
 * A stop order for the agent working `before`: the card was doing and now is not (and is
 * not done), or it gained a dependency that is not done. Never for the agent's own move,
 * and never without an actor (the harness's own bookkeeping moves are not stop orders).
 */
export function freezeOrder(before: FreezeCard | undefined, after: FreezeCard | undefined, tasks: readonly FreezeCard[], opts: { actor?: string; note?: string }): FreezeOrder | null {
  if (!before || !after || before.status !== 'doing' || !before.assignee) return null;
  if (!opts.actor || opts.actor === before.assignee) return null;
  if (after.status === 'done') return null;
  const had = new Set(before.dependsOn ?? []);
  const unmet = (after.dependsOn ?? []).filter((d) => !had.has(d)).map((d) => ({ id: d, status: tasks.find((t) => t?.id === d)?.status }))
    .filter((d) => d.status !== 'done');
  const moved = after.status !== 'doing';
  if (!unmet.length && !moved) return null;
  const parts = [
    ...(unmet.length ? [`now waits on ${unmet.map((d) => `${d.id} (${d.status ?? 'missing'})`).join(', ')}`] : []),
    ...(moved ? [`was moved from doing to ${after.status ?? 'no status'}`] : [])
  ];
  const note = opts.note?.trim();
  return { agentId: before.assignee, cardId: before.id, reason: `Card ${before.id} ${parts.join(' and ')} (by ${opts.actor}).${note ? ` ${note}` : ''}` };
}

/** The freeze prompt: the reason, then what a frozen agent does. */
export function freezeMessage(order: FreezeOrder): string {
  return `${order.reason} Stop work on card ${order.cardId} now: commit work in progress, note where it stands in memory.md, and end your turn.`;
}

export type InterruptOutcome = 'interrupted' | 'nothing running' | 'dormant';

export interface InterruptSession {
  ptyId: string;
  /** The PTY's root pid: the tree commandPids walks. */
  pid: number;
  /** In a turn now; an idle agent gets no Esc (a second Esc opens Claude's rewind menu). */
  midTurn: boolean;
}

export interface InterruptInfo { by: string; at: number; outcome: InterruptOutcome; killedPids: number[] }

export interface InterruptDeps {
  now(): number;
  bossId(): string | null;
  agent(id: string): { id: string; isGod: boolean; provider?: string } | null;
  /** The agent's live terminal session, or null when it has none. */
  session(id: string): InterruptSession | null;
  /** Headless Agent SDK wakes: a running one is stopped, the message mailed for the next. */
  sdk?: { isRunning(id: string): boolean; stop(id: string): unknown };
  writePty(ptyId: string, data: string): boolean;
  /** Type `text` and press Enter; true once the engine confirms the prompt went in. */
  submitPrompt(agentId: string, ptyId: string, text: string): Promise<boolean>;
  procs(): readonly ProcRow[];
  kill(pid: number, signal: 'SIGTERM' | 'SIGKILL'): void;
  isAlive(pid: number): boolean;
  sleep(ms: number): Promise<void>;
  /** Hold (on) or release (off) queued mail and the inbox wake while the prompt is typed. */
  holdDelivery(agentId: string, on: boolean): void;
  deliverMail(agentId: string, subject: string, body: string): void;
  appendLog(event: Record<string, unknown>): void;
  /** The agent tile's interrupt line. */
  notify(agentId: string, info: InterruptInfo): void;
}

export interface InterruptResult {
  ok: boolean;
  error?: string;
  outcome?: InterruptOutcome;
  /** How the message reached the agent: typed as its next prompt, mailed, or not at all (a freeze on an idle agent). */
  delivered?: 'prompt' | 'mail' | 'none';
  killedPids?: number[];
  detail?: string;
}

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export function createAgentInterrupter(deps: InterruptDeps) {
  const inFlight = new Set<string>();

  const safe = (what: () => void): void => { try { what(); } catch { /* the result still says what happened */ } };

  async function killCommands(rootPid: number): Promise<number[]> {
    let pids: number[];
    try { pids = commandPids(deps.procs(), rootPid); } catch { return []; }
    if (!pids.length) return [];
    for (const pid of pids) safe(() => deps.kill(pid, 'SIGTERM'));
    await deps.sleep(INTERRUPT_KILL_GRACE_MS);
    for (const pid of pids) if (deps.isAlive(pid)) safe(() => deps.kill(pid, 'SIGKILL'));
    return pids;
  }

  async function run(agentId: string, message: string, killRunning: boolean, by: string, cardId?: string): Promise<InterruptResult> {
    const subject = `Interrupt from ${by}`;
    const session = deps.session(agentId);
    let outcome: InterruptOutcome;
    let delivered: 'prompt' | 'mail';
    let killedPids: number[] = [];
    let detail: string;
    if (!session) {
      const text = interruptPromptText({ by, message, killedPids });
      if (deps.sdk?.isRunning(agentId)) {
        safe(() => deps.sdk!.stop(agentId));
        deps.deliverMail(agentId, subject, text);
        outcome = 'interrupted';
        delivered = 'mail';
        detail = `${agentId}'s headless wake was stopped; the message is mailed for its next wake`;
      } else {
        deps.deliverMail(agentId, subject, text);
        outcome = 'dormant';
        delivered = 'mail';
        detail = `${agentId} is dormant (no live session): the message is mailed to its inbox`;
      }
    } else {
      deps.holdDelivery(agentId, true);
      try {
        if (session.midTurn) {
          deps.writePty(session.ptyId, ESC);
          await deps.sleep(INTERRUPT_SETTLE_MS);
        }
        if (killRunning) killedPids = await killCommands(session.pid);
        const text = interruptPromptText({ by, message, killedPids });
        let typed = false;
        try { typed = await deps.submitPrompt(agentId, session.ptyId, text); } catch { typed = false; }
        if (!typed) deps.deliverMail(agentId, subject, text);
        delivered = typed ? 'prompt' : 'mail';
      } finally {
        deps.holdDelivery(agentId, false);
      }
      outcome = session.midTurn || killedPids.length ? 'interrupted' : 'nothing running';
      const steps = [
        session.midTurn ? `${agentId} was mid-turn: Esc sent` : `${agentId} was idle: no turn to stop`,
        ...(killRunning ? [killedPids.length ? `${killedPids.length} command process(es) killed (pids ${killedPids.join(', ')})` : 'no running commands to kill'] : []),
        delivered === 'prompt' ? 'message typed as its next prompt' : 'the prompt was not confirmed, so the message is mailed to its inbox'
      ];
      detail = steps.join(', ');
    }
    safe(() => deps.appendLog({ kind: 'agent-interrupt', who: by, agentId, outcome, delivered, killedPids, ...(cardId ? { cardId } : {}) }));
    safe(() => deps.notify(agentId, { by, at: deps.now(), outcome, killedPids }));
    return { ok: true, outcome, delivered, killedPids, detail };
  }

  async function guarded(agentId: string, go: () => Promise<InterruptResult>): Promise<InterruptResult> {
    if (inFlight.has(agentId)) return { ok: false, error: `an interrupt of ${agentId} is already in progress` };
    inFlight.add(agentId);
    try {
      return await go();
    } catch (e) {
      return { ok: false, error: `interrupt of ${agentId} failed: ${errText(e)}` };
    } finally {
      inFlight.delete(agentId);
    }
  }

  /** A Boss request, re-validated here; the result says what actually happened. */
  async function interrupt(sender: string, body: unknown): Promise<InterruptResult> {
    const check = validateInterruptRequest(sender, body, {
      godId: deps.bossId(),
      known: (id) => deps.agent(id) !== null,
      isGod: (id) => deps.agent(id)?.isGod === true
    });
    if (!check.ok) {
      safe(() => deps.appendLog({ kind: 'agent-interrupt', who: sender, ok: false, reason: check.error }));
      return { ok: false, error: check.error };
    }
    const { agentId, message, killRunning } = check.request;
    const result = await guarded(agentId, () => run(agentId, message, killRunning, sender));
    if (!result.ok) safe(() => deps.appendLog({ kind: 'agent-interrupt', who: sender, agentId, ok: false, reason: result.error }));
    return result;
  }

  /** A freeze order: interrupt only an agent mid-turn; an idle or dormant one reads its card news the normal way. */
  async function freeze(order: FreezeOrder): Promise<InterruptResult> {
    const session = deps.session(order.agentId);
    if (!session || !session.midTurn) {
      return { ok: true, outcome: session ? 'nothing running' : 'dormant', delivered: 'none', killedPids: [], detail: `${order.agentId} is not mid-turn: left alone` };
    }
    return guarded(order.agentId, () => run(order.agentId, freezeMessage(order), false, FREEZE_ACTOR, order.cardId));
  }

  return { interrupt, freeze };
}

export type AgentInterrupter = ReturnType<typeof createAgentInterrupter>;
