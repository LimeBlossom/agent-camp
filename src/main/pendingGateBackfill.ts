// One-time startup migration: the pending-gate check now reads the typed card.pendingGate, written only for new worker
// notes. Open cards whose worker note already declared a gate get it stamped here, so they are not auto-merged.
import { existsSync, writeFileSync } from 'fs';
import { join } from 'path';
import { PENDING_GATE_RE, gateRound, type PendingGate } from './taskPatchShared';
import type { HiveManager } from './hive';
import type { HiveTask } from './hiveTypes';

const NOTE_STAMP = '(?:\\d{4}-\\d\\d-\\d\\d[ T]\\d\\d:\\d\\d(?::\\d\\d)?(?:\\s*[A-Z]{2,4})?\\s+)?';
const SEND_BACK_NOTE_RE = new RegExp(`^${NOTE_STAMP}rework from `, 'i');
const NON_WORKER_NOTE_RE = new RegExp(`^${NOTE_STAMP}(?:rework from|lime asked|human answered|harness|boss)\\b`, 'i');

const NOTE_START_RE = new RegExp(`^${NOTE_STAMP}(?:rework from|lime asked|human answered|harness|boss)\\b|^\\d{4}-\\d\\d-\\d\\d[ T]\\d\\d:\\d\\d`, 'i');
const GATE_LINE_RE = new RegExp(`^(?:${PENDING_GATE_RE.source})`, 'i');

/** Notes kept as one \n-joined string: a new entry starts at a stamped or known-prefix line, or at a line that opens with a
 *  gate declaration; other lines continue the entry above (a harness note quoting a finding keeps its quote). */
function splitNoteString(s: string): string[] {
  const out: string[] = [];
  for (const line of s.split('\n')) {
    if (!out.length || NOTE_START_RE.test(line.trim()) || GATE_LINE_RE.test(line.trim())) out.push(line);
    else out[out.length - 1] += '\n' + line;
  }
  return out;
}

/** The card notes a worker wrote since the last send-back: harness, reviewer and Boss lines and anything before the last
 *  "rework from" line (which quotes review findings) never declare the worker's own pending gate. */
function workerNotesSinceSendBack(notes: unknown): string {
  const raw = Array.isArray(notes) ? notes : typeof notes === 'string' ? splitNoteString(notes) : [];
  // Classify whole entries: a multi-line harness or Boss note quotes findings on its continuation lines too.
  const entries = raw.filter((n): n is string => typeof n === 'string').map((n) => n.trim());
  const last = entries.map((e) => SEND_BACK_NOTE_RE.test(e)).lastIndexOf(true);
  return entries.slice(last + 1).filter((e) => !NON_WORKER_NOTE_RE.test(e)).join('\n');
}

export function migratePendingGates(this: HiveManager, nowIso = new Date().toISOString()): string[] {
  const root = this.root();
  const ledger = this.readLedger() as HiveTask[] | null;
  if (!root || !ledger) return [];
  const marker = join(root, '.migrated-pending-gate');
  if (existsSync(marker)) return [];
  const migrated: string[] = [];
  const next = ledger.map((t) => {
    if (!t || t.status === 'done' || (t as { pendingGate?: unknown }).pendingGate) return t;
    const note = workerNotesSinceSendBack((t as { notes?: unknown }).notes);
    if (!PENDING_GATE_RE.test(note)) return t;
    migrated.push(t.id);
    const pendingGate: PendingGate = { at: nowIso, by: String(t.assignee ?? ''), note: note.slice(0, 500), round: gateRound(t as unknown as Record<string, unknown>) };
    return { ...t, pendingGate };
  });
  if (migrated.length && !this.writeTasks(next as HiveTask[])) return [];
  writeFileSync(marker, nowIso);
  if (migrated.length) this.appendLog({ kind: 'migrate-pending-gate', migrated });
  return migrated;
}
