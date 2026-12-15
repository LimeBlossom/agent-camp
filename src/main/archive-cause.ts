/**
 * Card 5570: every write that archives or unarchives an agent names its caller and a reason,
 * and a stale writer (renderer roster, leftover PTY teardown, dormancy beat) cannot undo a
 * newer unarchive. This module holds the caller table, the gate, and the IPC verdict.
 */

export type ArchiveKind = 'archive' | 'unarchive';

export interface ArchiveCause {
  caller: string;
  reason: string;
  /** Set by a PTY teardown whose agent already has another live PTY: this PTY was superseded. */
  supersededBy?: string;
  /** The PTY id that triggered the write, when there is one. */
  ptyId?: string;
}

/** Every caller allowed to archive or unarchive. `explicit` callers are deliberate acts, so the
 *  recent-unarchive window does not hold them back. */
export const ARCHIVE_CALLERS: Record<string, { kind: ArchiveKind; explicit: boolean }> = {
  'ipc:hive:setArchived': { kind: 'archive', explicit: false },
  'pty:kill': { kind: 'archive', explicit: false },
  'breaker:stop': { kind: 'archive', explicit: false },
  'pty-exit': { kind: 'archive', explicit: false },
  'beat:dormancy-plan': { kind: 'archive', explicit: false },
  'worker-reap:done': { kind: 'archive', explicit: false },
  'worker-reap:token-cap': { kind: 'archive', explicit: false },
  'worker-reap:idle': { kind: 'archive', explicit: false },
  'worker-reap:manual-stop': { kind: 'archive', explicit: false },
  'card-close': { kind: 'archive', explicit: true },
  'done-release': { kind: 'archive', explicit: true },
  'act:archive-agent': { kind: 'archive', explicit: true },
  'act:unarchive-agent': { kind: 'unarchive', explicit: false },
  'ipc:hive:unarchive': { kind: 'unarchive', explicit: false },
  'sdk-worker:dormant': { kind: 'unarchive', explicit: false },
  'spawn-refused:restore': { kind: 'unarchive', explicit: false },
  'teardown-dormant:unknown': { kind: 'unarchive', explicit: false },
  'teardown-dormant:external-restart': { kind: 'unarchive', explicit: false },
  'teardown-dormant:external-restart-exit': { kind: 'unarchive', explicit: false },
  'teardown-dormant:limit-switch': { kind: 'unarchive', explicit: false },
  'teardown-dormant:engine-switch': { kind: 'unarchive', explicit: false },
  'teardown-dormant:card-close-park': { kind: 'unarchive', explicit: false },
  'teardown-dormant:model-close-park': { kind: 'unarchive', explicit: false },
  'teardown-dormant:pool-teardown': { kind: 'unarchive', explicit: false },
  'teardown-dormant:idle-park': { kind: 'unarchive', explicit: false },
  'teardown-dormant:pool-reclaim': { kind: 'unarchive', explicit: false }
};

/** A non-explicit archive this soon after an unarchive is a stale writer, not a decision. */
export const UNARCHIVE_WINDOW_MS = 60_000;

/** Why a cause cannot be used, or null. kind 'any' accepts both table kinds (the dormant branch). */
export function causeProblem(cause: unknown, kind: ArchiveKind | 'any'): string | null {
  const c = cause as { caller?: unknown; reason?: unknown } | null | undefined;
  if (!c || typeof c !== 'object') return 'no-cause';
  if (typeof c.caller !== 'string' || !c.caller.trim()) return 'no-cause';
  if (typeof c.reason !== 'string' || !c.reason.trim()) return 'no-cause';
  if (!Object.prototype.hasOwnProperty.call(ARCHIVE_CALLERS, c.caller)) return 'unknown-caller';
  if (kind !== 'any' && ARCHIVE_CALLERS[c.caller].kind !== kind) return 'wrong-kind';
  return null;
}

/** Why an archive must not be written now (superseded PTY, or inside the unarchive window), or null. */
export function archiveRefusal(agent: { unarchivedAt?: number } | undefined, cause: ArchiveCause, now: number, hasLivePty = false): string | null {
  if (cause.supersededBy) return 'superseded-pty';
  if (ARCHIVE_CALLERS[cause.caller]?.explicit) return null;
  // No ptyId means no PTY identity to supersede: a non-explicit caller must not retire an agent that has a live PTY.
  if (hasLivePty && !cause.ptyId) return 'live-pty';
  const at = agent?.unarchivedAt;
  if (typeof at === 'number' && now - at < UNARCHIVE_WINDOW_MS) return 'stale-after-unarchive';
  return null;
}

/** The log fields a refusal or write carries. */
export function causeFields(cause: unknown): Record<string, unknown> {
  const c = (cause && typeof cause === 'object' ? cause : {}) as Partial<ArchiveCause>;
  return {
    caller: c.caller,
    reason: c.reason,
    ...(c.ptyId ? { ptyId: c.ptyId } : {}),
    ...(c.supersededBy ? { livePtyId: c.supersededBy } : {})
  };
}

/** Source scan: every archive/unarchive call needs a known caller literal and a non-blank reason,
 *  or a `cause` variable. Returns one string per bad call. */
export function scanCauseSites(src: string): string[] {
  const bad: string[] = [];
  for (const m of src.matchAll(/\b(?:hive|this)\.(setArchived|archiveOnExit|setDormancy)\(([^;\n]*)/g)) {
    const args = m[2];
    const lit = /caller:\s*'([^']*)'/.exec(args);
    if (lit) {
      if (!Object.prototype.hasOwnProperty.call(ARCHIVE_CALLERS, lit[1])) { bad.push(m[0] + ' (unknown caller)'); continue; }
      const reason = /reason:\s*(?:'([^']*)'|`([^`]*)`)/.exec(args);
      if (reason && !(reason[1] ?? reason[2] ?? 'x').trim()) bad.push(m[0] + ' (blank reason)');
      continue;
    }
    if (!/\b(cause|opts\.cause)\b/.test(args)) bad.push(m[0] + ' (no cause)');
  }
  return bad;
}

interface VerdictHive {
  registry(): { agents: Record<string, { archived?: boolean; unarchivedAt?: number } | undefined> };
  setArchived(id: string, archived: boolean, cause: ArchiveCause): boolean;
  appendLog(event: Record<string, unknown>): void;
}

const IPC_RETIRE: ArchiveCause = { caller: 'ipc:hive:setArchived', reason: 'user retire' };

/** The hive:setArchived(id, true) answer. A renderer roster can be stale: an agent with a live PTY
 *  is never retired from here, and one unarchived moments ago is held by setArchived's own gate. */
export function ipcRetireVerdict(hive: VerdictHive, id: string, opts: { hasLivePty: boolean }): { ok: true } | { ok: false; error: 'stale-roster' } {
  if (opts.hasLivePty) {
    hive.appendLog({ kind: 'archive-refused', agentId: id, ...causeFields(IPC_RETIRE), why: 'stale-roster-live-pty' });
    return { ok: false, error: 'stale-roster' };
  }
  if (hive.setArchived(id, true, { ...IPC_RETIRE })) return { ok: true };
  const agent = hive.registry().agents[id];
  return agent && !agent.archived ? { ok: false, error: 'stale-roster' } : { ok: true };
}
