/**
 * close_ruling on the camp-propose MCP (cardProposals.ts): a session outside the hive records
 * Lime's answer to a Rulings card and closes it. The tool only queues a JSON file in
 * <hive>/ruling-closes/; main applies it through patchTask, so the harness stays the only
 * writer of tasks.json. Runs under plain node: no electron.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { answerOpenAsks } from '../shared/taskLedger';
import { RELAY_VIA, openQuestion } from './askRelay';
import { joinNote } from './taskPatch';

export const RULINGS_PROJECT = 'Rulings';
export const RULING_CLOSES_DIR = 'ruling-closes';

type Raw = Record<string, unknown>;
export interface RulingClose { cardId: string; answer: string; source: string; queuedAt: string }

export type CloseOutcome = 'closed' | 'held' | 'refused';

export interface ApplyCloseDeps {
  tasks: () => unknown;
  patchTask: (id: string, patch: Record<string, unknown>) => boolean;
  closeTask?: (id: string, patch: Record<string, unknown>) => CloseOutcome;
  log: (entry: Record<string, unknown>) => void;
  /** A queued close that can no longer land. */
  reject: (close: RulingClose, reason: string) => void;
}

const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
const isRaw = (v: unknown): v is Raw => !!v && typeof v === 'object' && !Array.isArray(v);

function cardsOf(raw: unknown): Raw[] {
  const list = isRaw(raw) && Array.isArray(raw.tasks) ? raw.tasks : [];
  return list.filter((t): t is Raw => isRaw(t) && typeof t.id === 'string');
}

let closeSeq = 0;

export function writeRulingClose(
  hiveRoot: string,
  args: Raw,
  source: string,
  now = new Date()
): { ok: boolean; cardId?: string; title?: string; path?: string; error?: string } {
  const cardId = str(args.cardId);
  const answer = str(args.answer);
  if (!cardId) return { ok: false, error: 'cardId is required' };
  if (!answer) return { ok: false, error: 'answer is required' };
  if (!hiveRoot || !fs.existsSync(hiveRoot)) return { ok: false, error: `hive root not found: ${hiveRoot || '(HIVE_ROOT unset)'}` };
  const card = cardsOf(JSON.parse(fs.readFileSync(path.join(hiveRoot, 'tasks.json'), 'utf8'))).find((t) => t.id === cardId);
  if (!card) return { ok: false, error: `unknown card id: ${cardId}` };
  if (card.project !== RULINGS_PROJECT) return { ok: false, error: `card ${cardId} is in project ${str(card.project) || '(none)'}, not ${RULINGS_PROJECT}; close_ruling only closes Rulings cards` };
  if (card.status === 'done') return { ok: false, error: `card ${cardId} is already done` };
  const close: RulingClose = { cardId, answer, source, queuedAt: now.toISOString() };
  const dir = path.join(hiveRoot, RULING_CLOSES_DIR);
  fs.mkdirSync(dir, { recursive: true });
  closeSeq = (closeSeq + 1) % 1_000_000;
  const file = path.join(dir, `${now.getTime()}-${process.pid}-${closeSeq}.json`);
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(close, null, 2), 'utf8');
  fs.renameSync(`${file}.tmp`, file);
  return { ok: true, cardId, title: str(card.title), path: file };
}

function moveTo(dir: string, sub: string, f: string): void {
  fs.mkdirSync(path.join(dir, sub), { recursive: true });
  fs.renameSync(path.join(dir, f), path.join(dir, sub, f));
}

/** Closes each queued ruling card; returns how many landed. A failed ledger write leaves the file for the next tick. */
export function applyRulingCloses(hiveRoot: string, deps: ApplyCloseDeps): number {
  const dir = path.join(hiveRoot, RULING_CLOSES_DIR);
  if (!hiveRoot || !fs.existsSync(dir)) return 0;
  let applied = 0;
  for (const f of fs.readdirSync(dir).filter((n) => n.endsWith('.json')).sort()) {
    let close: RulingClose;
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) as Raw;
      if (!str(raw.cardId) || !str(raw.answer)) throw new Error('malformed');
      close = { cardId: str(raw.cardId), answer: str(raw.answer), source: str(raw.source), queuedAt: str(raw.queuedAt) };
    } catch {
      moveTo(dir, '.failed', f);
      continue;
    }
    const card = cardsOf(deps.tasks()).find((t) => t.id === close.cardId);
    const reason = !card ? 'the card no longer exists'
      : card.status === 'done' ? 'the card is already done'
      : card.project !== RULINGS_PROJECT ? `the card is now in project ${str(card.project) || '(none)'}, not ${RULINGS_PROJECT}`
      : '';
    if (reason || !card) {
      moveTo(dir, '.failed', f);
      deps.reject(close, reason);
      continue;
    }
    const patch: Record<string, unknown> = {
      status: 'done',
      result: close.answer,
      merge: false
    };
    const joined = joinNote(card.notes, `Ruling closed by a session outside the hive (${close.source || 'unknown folder'}) via close_ruling.`);
    if (joined !== undefined) patch.notes = joined;
    const open = openQuestion(card);
    if (open) {
      patch.humanQA = answerOpenAsks(card.humanQA as never, open as never, { a: close.answer, answeredAt: new Date().toISOString(), via: RELAY_VIA, relayedFrom: close.source }, true);
    }
    const outcome: CloseOutcome = deps.closeTask
      ? deps.closeTask(close.cardId, patch)
      : (deps.patchTask(close.cardId, patch) ? 'closed' : 'refused');
    if (outcome === 'refused') continue;
    moveTo(dir, '.done', f);
    if (outcome === 'held') {
      deps.log({ kind: 'ruling-close-held', id: close.cardId, via: RELAY_VIA, source: close.source });
      continue;
    }
    deps.log({ kind: 'ruling-closed', id: close.cardId, via: RELAY_VIA, source: close.source });
    applied++;
  }
  return applied;
}

/** The Boss's notice for a queued close that could not land. */
export function closeRejectionMail(close: RulingClose, reason: string): { subject: string; body: string } {
  return {
    subject: `Ruling close not applied: ${close.cardId}`,
    body: `A session outside the hive (${close.source || 'unknown folder'}) tried to close ruling card ${close.cardId} with close_ruling, but ${reason}.\nA: ${close.answer}\nApply it by hand if it still holds.`
  };
}
