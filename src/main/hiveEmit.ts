// HiveManager: message emit, terminal handoff and the router start/stop timers.
// Each function is a HiveManager method moved verbatim (card 920); the class keeps a one-line delegate, so call it as this.name().
import { dirname } from 'node:path';
import { observeIdentities } from './agentIdentities';
import type { HiveManager } from './hive';
import { pruneApprovedScratch } from './approvedMerge';
import { observeMemory } from './memoryGuard';
import { HELD_ASK_SWEEP_MS, MEMORY_OBSERVE_MS, type HiveMessage } from './hiveTypes';

/** Tell the renderer a message was routed, with its resolved recipients, so
 *  the floor can fly an envelope from the sender to each one. Best-effort. */
export function emitMessage(this: HiveManager, msg: HiveMessage, targets: string[]): void {
  this.emit?.('hive:message', {
    id: msg.id,
    from: msg.from,
    to: msg.to,
    act: msg.act,
    subject: msg.subject,
    targets,
    // Coral-tints the floor envelope for a message the agent flagged for the
    // human (now routed to the god proxy). Cosmetic only — no queue behind it.
    needsHuman: msg.to === 'human'
  });
}

/** Non-Claude providers cannot drain hive inbox; hand direct mail to the
 *  renderer so it can queue a terminal work order for the target PTY. */
export function emitTerminalHandoff(this: HiveManager, msg: HiveMessage, targetId: string): boolean {
  const delivered = this.emit?.('hive:terminalHandoff', {
    id: msg.id,
    from: msg.from,
    to: targetId,
    act: msg.act,
    subject: msg.subject,
    body: msg.body,
    requiresReply: msg.requires_reply,
    createdAt: msg.created_at
  }) === true;
  this.appendLog({
    kind: 'terminal-handoff',
    from: msg.from,
    to: targetId,
    act: msg.act,
    subject: msg.subject,
    id: msg.id,
    delivered
  });
  return delivered;
}

// — router: drain outboxes → inboxes —

/** Poll-based router. Cheap and robust vs fs.watch quirks on macOS. */
export function startRouter(this: HiveManager, intervalMs = 1500): void {
  if (this.routerTimer || !this.enabled()) return;
  try { this.autoUnblockDependents(); } catch { /* best-effort at startup */ }
  try { this.flushDeferredAsks(); } catch { /* asks a quit left behind */ }
  try { this.resumeApprovedRebaseTimers(); } catch { /* best-effort at startup */ }
  try { pruneApprovedScratch(); } catch { /* best-effort at startup */ }
  this.routerTimer = setInterval(() => {
    try { this.routeOnce(); } catch { /* keep the loop alive */ }
    try { this.observeMemoryFiles(); } catch { /* best-effort backstop */ }
    try { this.observeAgentIdentities(); } catch { /* best-effort backstop */ }
    void this.sweepHeldAsks().catch(() => undefined);
    void this.sweepPlayerTextHolds(HELD_ASK_SWEEP_MS).catch(() => undefined);
  }, intervalMs);
  this.startDoneArchive();
}

/** Backstop for card 2196: every few seconds compare each agent's memory.md to its last-good copy
 *  and restore the copy when the file was wiped (memoryGuard.observeMemory). */
export function observeMemoryFiles(this: HiveManager, now = Date.now()): void {
  if (now - this.memoryObservedAt < MEMORY_OBSERVE_MS) return;
  this.memoryObservedAt = now;
  for (const id of Object.keys(this.registry().agents)) {
    // Per agent: one agent's unreadable folder must not skip the agents after it.
    try {
      const shrunk = observeMemory(this.agentDir(id), now);
      if (shrunk) this.appendLog({ kind: 'memory-shrunk', agentId: id, from: shrunk.from, to: shrunk.to, restored: true });
      this.memoryObserveFailed.delete(id);
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      if (this.memoryObserveFailed.get(id) === error) continue;
      this.memoryObserveFailed.set(id, error);
      this.appendLog({ kind: 'memory-observe-failed', agentId: id, error });
    }
  }
}

/** Puts back an agent's name, id or character that something other than Camp changed (agentIdentities.ts). */
export function observeAgentIdentities(this: HiveManager, now = Date.now()): void {
  const root = this.root();
  if (!root || now - this.identitiesObservedAt < MEMORY_OBSERVE_MS) return;
  this.identitiesObservedAt = now;
  observeIdentities({ harnessHome: dirname(root) });
}

export function stopRouter(this: HiveManager): void {
  if (this.routerTimer) { clearInterval(this.routerTimer); this.routerTimer = null; }
  if (this.archiveTimer) { clearInterval(this.archiveTimer); this.archiveTimer = null; }
  for (const timer of this.rebaseTimers.values()) clearTimeout(timer);
  this.rebaseTimers.clear();
}
