import { basename } from 'node:path';

// Card 853: a file the outbox router leaves in place logs one outbox-skip row naming it and the reason,
// again only when the reason changes, so a done that waits (a long suite queue, a git read) is never silent.
type SkipLog = { appendLog(entry: Record<string, unknown>): void; store: { exists(path: string): boolean } };

const seen = new WeakMap<object, Map<string, string>>();

export function noteOutboxSkip(mgr: SkipLog, full: string, from: string, reason: string, extra?: Record<string, unknown>): void {
  let rows = seen.get(mgr);
  if (!rows) { rows = new Map(); seen.set(mgr, rows); }
  if (rows.get(full) === reason) return;
  rows.set(full, reason);
  mgr.appendLog({ kind: 'outbox-skip', from, file: basename(full), reason, ...(extra ?? {}) });
}

/** Forgets files that left the outbox, so a later file at the same path logs afresh. */
export function pruneOutboxSkips(mgr: SkipLog): void {
  const rows = seen.get(mgr);
  if (!rows) return;
  for (const full of [...rows.keys()]) if (!mgr.store.exists(full)) rows.delete(full);
}

const DONE_FILE = /^\d+-\d+-done-(.+)\.json$/;

/** Card 853: the older done files of a card that has a newer done in the same outbox. The router archives them, so a
 *  done a worker re-sent (or the Boss renamed) does not leave its earlier copies queued or sitting in the outbox. */
export function supersededDones(files: string[]): Map<string, string> {
  const newest = new Map<string, string>();
  for (const f of files) {
    const card = DONE_FILE.exec(f)?.[1];
    if (card && (!newest.has(card) || f > (newest.get(card) as string))) newest.set(card, f);
  }
  const out = new Map<string, string>();
  for (const f of files) {
    const card = DONE_FILE.exec(f)?.[1];
    const latest = card ? newest.get(card) : undefined;
    if (latest && latest !== f) out.set(f, latest);
  }
  return out;
}

type NoteCard = { cardRecord(id: string): unknown; appendCardNote(id: string, note: string): unknown };

/** Card 853: a done waiting in the Camp suite queue tells its card once per head, so the worker does not take the
 *  missing review for a lost done and resend it or park on a restart. */
export function noteDoneQueued(mgr: NoteCard, cardId: string, head: string, target: string, place: number): void {
  const card = mgr.cardRecord(cardId) as { status?: string; notes?: unknown } | null;
  if (!card || card.status === 'done') return;
  const head7 = (head || '').slice(0, 9);
  const key = `Done at ${head7} is queued for the Camp suite`;
  if (String(card.notes ?? '').includes(key)) return;
  try {
    mgr.appendCardNote(cardId, `${key} on ${target} (place ${place}). The done stays in the outbox until the run ends, then lands or comes back with the result; do not resend it or park on a restart.`);
  } catch { /* the suite-queued row says it */ }
}
