import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { HiveMessage } from './hive';

/** Card 2284: the restart watchdog runs in its own process with no hive handle, so it leaves each
 *  outcome here and the running Camp turns it into a pool card (the card 2233 filer). */
export const CAMP_FAILURE_DIR = 'camp-failures';
const DROP_SUFFIX = '.json';
/** Widths that keep drop names sorting in the order they were written. */
const MS_WIDTH = 15;
const SEQ_WIDTH = 6;
/** An unreadable drop is filed with at most this much of its raw text. */
const UNREADABLE_TEXT_MAX = 4000;
const UNREADABLE_SUBJECT = 'Camp restart watchdog report unreadable';

type FileFailure = (subject: string, body: string) => void;

let dropSeq = 0;

function appendLog(root: string, event: Record<string, unknown>): void {
  appendFileSync(join(root, 'log.jsonl'), JSON.stringify({ ts: Date.now(), ...event }) + '\n');
}

function writeDrop(root: string, subject: string, body: string): void {
  const dir = join(root, CAMP_FAILURE_DIR);
  mkdirSync(dir, { recursive: true });
  const ms = Date.now();
  const name = `${String(ms).padStart(MS_WIDTH, '0')}-${String(++dropSeq).padStart(SEQ_WIDTH, '0')}-${randomUUID()}${DROP_SUFFIX}`;
  const path = join(dir, name);
  writeFileSync(`${path}.tmp`, JSON.stringify({ subject, body, createdAt: new Date(ms).toISOString() }), { flag: 'wx' });
  renameSync(`${path}.tmp`, path);
}

/** The fallback when the drop is refused: one inbox mail to the Boss, logged as delivered. */
function mailBoss(root: string, subject: string, body: string): void {
  const { godId } = JSON.parse(readFileSync(join(root, 'registry.json'), 'utf8')) as { godId?: unknown };
  if (typeof godId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(godId)) return;
  const createdAt = new Date().toISOString();
  const id = `${createdAt.replace(/[:.]/g, '-')}-${randomUUID()}`;
  const message: HiveMessage = {
    id, conversation: `conv-${randomUUID()}`, from: 'harness', to: 'boss', act: 'inform', subject, body,
    in_reply_to: null, hops: 0, created_at: createdAt, requires_reply: false, needs_human: false
  };
  const path = join(root, 'agents', godId, 'inbox', `${id}.json`);
  writeFileSync(`${path}.tmp`, JSON.stringify(message, null, 2), { flag: 'wx' });
  renameSync(`${path}.tmp`, path);
  appendLog(root, { kind: 'message', id, from: message.from, to: message.to, act: message.act, subject, delivered: [godId] });
}

/** Watchdog side: log the outcome, then drop it for Camp to file; mail the Boss only if the drop is refused. */
export function deliverWatchdogOutcome(root: string, subject: string, body: string): void {
  try { appendLog(root, { kind: 'camp-restart-watchdog', subject, body }); } catch { /* the drop still carries the outcome */ }
  try {
    writeDrop(root, subject, body);
  } catch {
    mailBoss(root, subject, body);
  }
}

function readDrop(name: string, raw: string): { subject: string; body: string } {
  try {
    const drop = JSON.parse(raw) as { subject?: unknown; body?: unknown } | null;
    if (typeof drop?.subject === 'string' && typeof drop.body === 'string') return { subject: drop.subject, body: drop.body };
  } catch { /* filed below with its raw text */ }
  return { subject: UNREADABLE_SUBJECT, body: `Drop ${name} could not be read:\n${raw.slice(0, UNREADABLE_TEXT_MAX)}` };
}

/** Camp side: file every finished drop once, oldest first. A drop is removed before it is filed, so a
 *  drop that cannot be removed is skipped rather than filed twice. Returns how many were filed. */
export function drainCampFailures(root: string, file: FileFailure): number {
  const dir = join(root, CAMP_FAILURE_DIR);
  let names: string[];
  try { names = readdirSync(dir); } catch { return 0; }
  let filed = 0;
  for (const name of names.filter((n) => n.endsWith(DROP_SUFFIX)).sort()) {
    const path = join(dir, name);
    let raw: string;
    try {
      raw = readFileSync(path, 'utf8');
      unlinkSync(path);
    } catch { continue; }
    const { subject, body } = readDrop(name, raw);
    file(subject, body);
    filed++;
  }
  return filed;
}
