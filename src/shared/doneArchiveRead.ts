/**
 * Card 5368: the fs-only reader of hive/tasks-archive.jsonl, shared by processes outside Camp (the standup child,
 * tools) and by Camp's own readers. No Camp state. A card in tasks.json always beats its archive line (live wins);
 * within the archive the last line per id wins, and an unparseable line (a torn tail) is skipped.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { cardClock, mergeLiveAndArchive } from './doneArchivePlan';

export const ARCHIVE_FILE = 'tasks-archive.jsonl';

/** Reads a file as text, throwing when missing; tests pass a memory reader. */
export type ReadText = (p: string) => string;
const readDisk: ReadText = (p) => fs.readFileSync(p, 'utf8');

type Card = Record<string, unknown>;
const isCard = (v: unknown): v is Card => !!v && typeof v === 'object' && !Array.isArray(v);

/** Every archived card by id, the last line per id winning. Empty when the file is absent. */
export function readArchive(root: string, readText: ReadText = readDisk): Map<string, Card> {
  const out = new Map<string, Card>();
  let text: string;
  try { text = readText(path.join(root, ARCHIVE_FILE)); } catch { return out; }
  for (const line of text.split('\n')) {
    if (!line) continue;
    let card: unknown;
    try { card = JSON.parse(line); } catch { continue; }
    if (isCard(card) && typeof card.id === 'string') { out.delete(card.id); out.set(card.id, card); }
  }
  return out;
}

function readLive(root: string, readText: ReadText = readDisk): Card[] {
  try {
    const v = JSON.parse(readText(path.join(root, 'tasks.json'))) as { tasks?: unknown };
    return Array.isArray(v?.tasks) ? v.tasks.filter(isCard) : [];
  } catch { return []; }
}

/** The live card, else the archived one, else undefined. */
export function findCardById(root: string, id: string, readText: ReadText = readDisk): Card | undefined {
  return readLive(root, readText).find((c) => c.id === id) ?? readArchive(root, readText).get(id);
}

/** Done cards, live and archived, whose clock is after sinceMs, each id once (live wins). */
export function doneCardsSince(root: string, sinceMs: number, readText: ReadText = readDisk): Card[] {
  return mergeLiveAndArchive(readLive(root, readText), readArchive(root, readText).values())
    .filter((c) => c.status === 'done' && cardClock(c) > sinceMs);
}

interface SlackRef { channel?: unknown; thread_ts?: unknown }

/** The Slack done poll's pick: Slack-origin cards newly done since the baseline and not yet notified. A card leaving the
 *  ledger for the archive is no transition, and a restored done card (restoredAt at or after its doneAt) is no new done. */
export function newlyDoneSlackCards<T extends { id: string; status?: unknown }>(tasks: readonly T[], baseline: ReadonlySet<string>, notified: ReadonlySet<string>): T[] {
  return tasks.filter((t) => {
    if (!t || t.status !== 'done' || baseline.has(t.id) || notified.has(t.id)) return false;
    const c = t as unknown as Card;
    const slack = c.slack as SlackRef | undefined;
    if (!slack || !slack.channel || !slack.thread_ts) return false;
    if (typeof c.restoredAt === 'string') {
      const doneAt = typeof c.doneAt === 'string' ? Date.parse(c.doneAt) : NaN;
      if (Number.isNaN(doneAt) || doneAt <= Date.parse(c.restoredAt)) return false;
    }
    return true;
  });
}
