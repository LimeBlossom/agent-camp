/**
 * Why a queued message is not being typed into its agent right now. useHive's drain
 * records the gate that held the head message; the queue composer shows its label.
 */
export const QUEUE_HOLDS = [
  'busy', 'paused', 'limit', 'boot', 'draft', 'picker', 'exited', 'settling', 'cooldown', 'bossBatch', 'interrupt', 'turn'
] as const;

export type QueueHold = typeof QUEUE_HOLDS[number];

const KEYS: Record<QueueHold, string> = {
  busy: 'queueComposer.heldBusy',
  paused: 'queueComposer.heldFloor',
  limit: 'queueComposer.heldLimit',
  boot: 'queueComposer.heldBoot',
  draft: 'queueComposer.heldDraft',
  picker: 'queueComposer.heldPicker',
  exited: 'queueComposer.heldExited',
  settling: 'queueComposer.heldSettling',
  cooldown: 'queueComposer.heldCooldown',
  bossBatch: 'queueComposer.heldBossBatch',
  interrupt: 'queueComposer.heldInterrupt',
  turn: 'queueComposer.heldTurn'
};

export function queueHoldKey(hold: QueueHold): string {
  return KEYS[hold];
}

export function isQueueHold(value: unknown): value is QueueHold {
  return typeof value === 'string' && (QUEUE_HOLDS as readonly string[]).includes(value);
}

/** Agents whose hold differs between two snapshots; `null` means released. */
export function queueHoldChanges(
  prev: Record<string, QueueHold>,
  next: Record<string, QueueHold>
): Array<{ agentId: string; hold: QueueHold | null }> {
  const out: Array<{ agentId: string; hold: QueueHold | null }> = [];
  for (const id of new Set([...Object.keys(prev), ...Object.keys(next)])) {
    if (prev[id] !== next[id]) out.push({ agentId: id, hold: next[id] ?? null });
  }
  return out;
}

export interface QueueHoldDetail { status?: string; quietMs?: number; queued?: number }

/** The log.jsonl row for a hold transition, or null when the renderer sent junk. */
export function queueHoldLogEntry(agentId: unknown, hold: unknown, detail: unknown): Record<string, unknown> | null {
  if (typeof agentId !== 'string' || !agentId) return null;
  if (hold !== null && !isQueueHold(hold)) return null;
  const d = (detail && typeof detail === 'object' ? detail : {}) as Record<string, unknown>;
  const entry: Record<string, unknown> = { kind: 'queue-hold', agentId, hold };
  if (typeof d.status === 'string') entry.status = d.status;
  if (typeof d.quietMs === 'number' && Number.isFinite(d.quietMs)) entry.quietMs = Math.round(d.quietMs);
  if (typeof d.queued === 'number' && Number.isFinite(d.queued)) entry.queued = d.queued;
  return entry;
}
