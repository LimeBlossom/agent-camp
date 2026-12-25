/**
 * Replies Lime has typed and not yet recorded on a card: where they are kept across a restart, which ask each
 * one belongs to, and the log.jsonl rows of a send. A row carries the card id and the text length, never the text.
 * A secret ask takes no typed reply (OpenAskAnswer, phonePage secretField), so no key reaches this store.
 */
import type { AskEntry } from './answerAsk';
import { isQuestionAnswer } from './askAnswerClass';

export interface AskRef { q: string; askedAt?: string }

const ASK_PREFIX = 'ask:';

/** Names one ask, not "the newest ask of this card": a draft never moves to the ask that replaced its own. */
export function askDraftKey(cardId: string, ask: { q: string; askedAt?: unknown }): string {
  return ASK_PREFIX + JSON.stringify([cardId, typeof ask.askedAt === 'string' ? ask.askedAt : '', ask.q]);
}

/** The card and ask a draft key names; null for a draft of another kind (Results, Opportunities). */
export function parseAskDraftKey(key: string): { cardId: string; ask: AskRef } | null {
  if (!key.startsWith(ASK_PREFIX)) return null;
  try {
    const parts: unknown = JSON.parse(key.slice(ASK_PREFIX.length));
    if (!Array.isArray(parts) || parts.length !== 3 || !parts.every((p) => typeof p === 'string')) return null;
    const [cardId, askedAt, q] = parts as string[];
    return { cardId, ask: { q, ...(askedAt ? { askedAt } : {}) } };
  } catch { return null; }
}

// ─── Storage ─────────────────────────────────────────────────────────────────

export const ANSWERS_KEY = 'cth.answerDrafts';

/** Why a reply is not on the card. The first six come from main, the last two only this window can see. */
export type AskReplyFailure =
  | 'invalid' | 'hive-off' | 'secret' | 'ask-closed' | 'not-saved' | 'error'
  | 'no-reply' | 'interrupted';

/** What main answers to one send. */
export type AnswerAskResult = { ok: true; humanQA: AskEntry[] } | { ok: false; reason: AskReplyFailure };

/** One send, kept until the reply is on the card. Without `failed` it is in flight, or Camp closed during it. */
export interface AskSend {
  text: string;
  at: string;
  /** A Merge button press: nothing was typed, so a failure has no saved reply to point at. */
  merge?: boolean;
  failed?: AskReplyFailure;
  /** The failure has its log.jsonl row. */
  logged?: boolean;
}

export interface SavedAnswers { drafts: Record<string, string>; sends: Record<string, AskSend> }

export interface AnswerStorage { getItem(key: string): string | null; setItem(key: string, value: string): void }

/** One reply's new state, as the windows tell each other. An absent field is unchanged; '' or null removes it. */
export interface AnswerChange { key: string; draft?: string; send?: AskSend | null }

function isAskSend(raw: unknown): raw is AskSend {
  const s = raw as AskSend | null | undefined;
  return typeof s?.text === 'string' && typeof s.at === 'string';
}

/** Saved answers from storage or another window, without anything malformed. */
export function readAnswers(raw: unknown): SavedAnswers {
  const out: SavedAnswers = { drafts: {}, sends: {} };
  const from = raw as { drafts?: unknown; sends?: unknown } | null | undefined;
  for (const [key, text] of Object.entries(from?.drafts ?? {})) if (typeof text === 'string' && text) out.drafts[key] = text;
  for (const [key, send] of Object.entries(from?.sends ?? {})) if (isAskSend(send)) out.sends[key] = send;
  return out;
}

/** A change sent by another window, or null when it is junk. */
export function readAnswerChange(raw: unknown): AnswerChange | null {
  const c = (raw && typeof raw === 'object' ? raw : {}) as Partial<Record<keyof AnswerChange, unknown>>;
  if (typeof c.key !== 'string' || !c.key) return null;
  if (c.draft !== undefined && typeof c.draft !== 'string') return null;
  if (c.send !== undefined && c.send !== null && !isAskSend(c.send)) return null;
  return { key: c.key, ...(c.draft !== undefined ? { draft: c.draft } : {}), ...(c.send !== undefined ? { send: c.send } : {}) };
}

/** Applies one change in place. */
export function changeAnswer(saved: SavedAnswers, change: AnswerChange): void {
  const { key, draft, send } = change;
  if (draft) saved.drafts[key] = draft; else if (draft !== undefined) delete saved.drafts[key];
  if (send) saved.sends[key] = send; else if (send === null) delete saved.sends[key];
}

export function loadAnswers(storage: AnswerStorage | undefined): SavedAnswers {
  try { return readAnswers(JSON.parse(storage?.getItem(ANSWERS_KEY) ?? 'null')); }
  catch { return { drafts: {}, sends: {} }; /* unreadable storage: start with no saved drafts */ }
}

/** Changes the saved copy itself, so an entry this window has not loaded is kept. */
export function changeSavedAnswers(storage: AnswerStorage | undefined, change: (saved: SavedAnswers) => void): void {
  if (!storage) return;
  try {
    const saved = loadAnswers(storage);
    change(saved);
    storage.setItem(ANSWERS_KEY, JSON.stringify(saved));
  } catch (e) { console.warn('[ask-reply] drafts are not being saved', e instanceof Error ? e.name : ''); }
}

// ─── Settling a send ─────────────────────────────────────────────────────────

/** The draft after a typed send failed: the sent text is always in it. */
export function draftAfterFailedSend(draft: string, sent: string): string {
  if (draft.includes(sent)) return draft;
  return draft.trim() ? `${sent}\n\n${draft}` : sent;
}

interface LedgerEntry { q?: unknown; a?: unknown; askedAt?: unknown }
interface LedgerCard { id?: unknown; notes?: unknown; humanQA?: unknown }

export function ledgerCards(raw: unknown): LedgerCard[] {
  const list = (raw as { tasks?: unknown } | null)?.tasks;
  return Array.isArray(list) ? list.filter((c): c is LedgerCard => !!c && typeof c === 'object') : [];
}

/** True when `text` is on the card: as the ask's answer, or in the notes, where a question is recorded (card 656). */
export function replyRecorded(raw: unknown, cardId: string, ask: AskRef, text: string): boolean {
  const card = ledgerCards(raw).find((c) => c.id === cardId);
  const entries = (Array.isArray(card?.humanQA) ? card.humanQA : []) as (LedgerEntry | null)[];
  const entry = entries.find((e) => !!e && typeof e.q === 'string' && askDraftKey(cardId, { q: e.q, askedAt: e.askedAt }) === askDraftKey(cardId, ask));
  if (!card || !entry) return false;
  const sent = text.trim();
  if (entry.a === sent) return true;
  if (!isQuestionAnswer(entry, sent)) return false;
  const notes = Array.isArray(card.notes) ? card.notes.join('\n') : card.notes;
  return typeof notes === 'string' && notes.includes(sent);
}

// ─── Finding a draft whose ask was replaced ──────────────────────────────────

type OpenEntry = AskRef & { a?: string; dismissedAt?: string; secret?: string };

export interface UnsentReply { key: string; cardId: string; title: string; q: string; text: string; current?: AskRef & { secret?: string } }

/**
 * Saved replies with no reply box on ASK ME: the ask was replaced or dismissed, or its card is done, shelved or gone.
 * Every open ask of a waiting card has a box, so only `current`, the newest of them, can be offered a lost reply.
 */
export function unsentReplies<C extends { id: string; title: string; humanQA?: OpenEntry[] }>(
  drafts: Record<string, string>, cards: C[], waits: (card: C) => boolean
): UnsentReply[] {
  const out: UnsentReply[] = [];
  for (const [key, text] of Object.entries(drafts)) {
    const ref = text.trim() ? parseAskDraftKey(key) : null;
    if (!ref) continue;
    const card = cards.find((c) => c.id === ref.cardId);
    const asks = card && waits(card) ? (card.humanQA ?? []).filter((e) => !e.a && !e.dismissedAt) : [];
    if (asks.some((ask) => askDraftKey(ref.cardId, ask) === key)) continue;
    const current = asks[asks.length - 1];
    out.push({ key, cardId: ref.cardId, title: card?.title ?? ref.cardId, q: ref.ask.q, text, ...(current ? { current } : {}) });
  }
  return out;
}

// ─── log.jsonl rows ──────────────────────────────────────────────────────────

export interface AskReplyRow {
  kind: 'ask-reply';
  /** `sent` with no later row for the card means Camp stopped during the send. */
  stage: 'sent' | 'recorded' | 'failed';
  cardId: string;
  length: number;
  surface: 'desktop' | 'phone';
  reason?: AskReplyFailure | 'not-routed';
}

export function askReplyRow(
  stage: AskReplyRow['stage'], cardId: string, text: string, surface: AskReplyRow['surface'], reason?: AskReplyRow['reason']
): AskReplyRow {
  return { kind: 'ask-reply', stage, cardId, length: text.trim().length, surface, ...(reason ? { reason } : {}) };
}

export interface AskReplyFailureReport { cardId: string; length: number; reason: 'no-reply' | 'interrupted' }

/** The row for a failure only the window saw, or null when the renderer sent junk. */
export function askReplyFailureRow(report: unknown): AskReplyRow | null {
  const r = (report && typeof report === 'object' ? report : {}) as Partial<Record<keyof AskReplyFailureReport, unknown>>;
  if (typeof r.cardId !== 'string' || !r.cardId) return null;
  if (typeof r.length !== 'number' || !Number.isInteger(r.length) || r.length < 0) return null;
  if (r.reason !== 'no-reply' && r.reason !== 'interrupted') return null;
  return { kind: 'ask-reply', stage: 'failed', cardId: r.cardId, length: r.length, surface: 'desktop', reason: r.reason };
}
