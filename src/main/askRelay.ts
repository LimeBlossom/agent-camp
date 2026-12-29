/**
 * ASK ME answers relayed by Claude sessions outside the hive (answer_ask on the camp-propose
 * MCP, cardProposals.ts) or by the Boss from its own chat (answer_ask on the camp MCP,
 * campTools.ts). Either checks the card and drops one JSON file into <hive>/ask-answers/;
 * main applies it with the same patchTask + routeHumanAnswer path the desktop ASK ME uses,
 * so the harness stays the only writer of tasks.json. Runs under plain node: no electron.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { answerOpenAsks } from '../shared/taskLedger';
import { approveAsked } from '../shared/approveAsked';
import { heldVisualAnswer } from '../shared/visualAsk';
import { classifyApproveAnswer, classifyAskAnswer } from './approvedMerge';
import { isQuestionAnswer } from '../shared/askAnswerClass';
import { readArchive } from '../shared/doneArchiveRead';
import { withoutConfigDiff } from './claudeConfigApply';

export const ASK_ANSWERS_DIR = 'ask-answers';
/** Provenance on a relayed humanQA entry, so the Boss can tell it from one Lime typed in the UI. */
export const RELAY_VIA = 'camp-propose';
/** Provenance on an answer Lime gave in the Boss chat, recorded by the Boss. */
export const BOSS_CHAT_VIA = 'boss-chat';
/** Provenance when the Boss records Lime's approving words against an ask that was already answered. */
export const BOSS_RECORDED_VIA = 'boss-recorded';
export type RelayVia = typeof RELAY_VIA | typeof BOSS_CHAT_VIA | typeof BOSS_RECORDED_VIA;
const toVia = (v: unknown): RelayVia => (v === BOSS_CHAT_VIA || v === BOSS_RECORDED_VIA ? v : RELAY_VIA);

type Raw = Record<string, unknown>;
interface QA { q: string; a?: unknown; dismissedAt?: unknown; askedAt?: unknown; approves?: unknown; [k: string]: unknown }

export interface OpenAsk { cardId: string; title: string; status: string; assignee: string; question: string; askedAt?: string }

/** `askedAt` names the one entry answer_ask targets; without it the answer is the card's open ASK ME and its identical copies. */
export interface RelayedAnswer { cardId: string; q: string; answer: string; via: RelayVia; source: string; relayedAt: string; askedAt?: string }

export interface ApplyDeps {
  tasks: () => unknown;
  patchTask: (id: string, patch: { humanQA: unknown[]; [k: string]: unknown }) => boolean;
  routeAnswer: (id: string, q: string, a: string) => void;
  /** A queued answer that can no longer land (its question was answered, dismissed or replaced). */
  reject: (relay: RelayedAnswer, reason: string) => void;
}

const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
const isRaw = (v: unknown): v is Raw => !!v && typeof v === 'object' && !Array.isArray(v);

function cardsOf(raw: unknown): Raw[] {
  const list = isRaw(raw) && Array.isArray(raw.tasks) ? raw.tasks : [];
  return list.filter((t): t is Raw => isRaw(t) && typeof t.id === 'string');
}

function readLedger(hiveRoot: string): Raw[] {
  return cardsOf(JSON.parse(fs.readFileSync(path.join(hiveRoot, 'tasks.json'), 'utf8')));
}

/** Card 5368: an ask answered from a stale view may name a card swept to tasks-archive.jsonl; patchTask restores it. */
function archivedCard(hiveRoot: string, id: string): Raw | undefined {
  return readArchive(hiveRoot).get(id);
}

/** The card's latest answered, undismissed entry. */
function lastAnswered(card: Raw): QA | undefined {
  const qa = Array.isArray(card.humanQA) ? card.humanQA : [];
  for (let i = qa.length - 1; i >= 0; i--) {
    const e = qa[i];
    if (isRaw(e) && typeof e.q === 'string' && e.a && !e.dismissedAt) return e as QA;
  }
  return undefined;
}

/** A recorded approval lands on the latest answered entry. When that one asked for no approval (a follow-up question), it lands
 *  on the visual ask still held. */
function recordTarget(card: Raw): QA | undefined {
  const last = lastAnswered(card);
  if (!last || approveAsked(card, last.q)) return last;
  return (heldVisualAnswer(card) as QA | undefined) ?? last;
}

const isOpenEntry = (e: unknown): e is QA => isRaw(e) && typeof e.q === 'string' && !e.a && !e.dismissedAt;

/** The ASK ME definition (TasksKanban.openQuestion): the latest entry neither answered nor dismissed. */
export function openQuestion(card: Raw): QA | undefined {
  const qa = Array.isArray(card.humanQA) ? card.humanQA : [];
  for (let i = qa.length - 1; i >= 0; i--) {
    if (isOpenEntry(qa[i])) return qa[i] as QA;
  }
  return undefined;
}

/** The open entry asked at `askedAt`, for an answer aimed at one copy of a question. */
function openAt(card: Raw, askedAt: string): QA | undefined {
  const qa = Array.isArray(card.humanQA) ? card.humanQA : [];
  return qa.find((e): e is QA => isOpenEntry(e) && e.askedAt === askedAt);
}

export function listOpenAsks(hiveRoot: string): OpenAsk[] {
  const out: OpenAsk[] = [];
  for (const card of readLedger(hiveRoot)) {
    const open = openQuestion(card);
    if (!open) continue;
    out.push({
      cardId: card.id as string, title: str(card.title), status: str(card.status), assignee: str(card.assignee),
      question: open.q, ...(typeof open.askedAt === 'string' ? { askedAt: open.askedAt } : {})
    });
  }
  return out;
}

let relaySeq = 0;

export function writeAskAnswer(
  hiveRoot: string,
  args: Raw,
  source: string,
  now = new Date(),
  via: RelayVia = RELAY_VIA
): { ok: boolean; cardId?: string; question?: string; path?: string; error?: string } {
  const cardId = str(args.cardId);
  const answer = str(args.answer);
  const askedAt = str(args.askedAt);
  if (!cardId) return { ok: false, error: 'cardId is required' };
  if (!answer) return { ok: false, error: 'answer is required' };
  if (!hiveRoot || !fs.existsSync(hiveRoot)) return { ok: false, error: `hive root not found: ${hiveRoot || '(HIVE_ROOT unset)'}` };
  const card = readLedger(hiveRoot).find((t) => t.id === cardId) ?? archivedCard(hiveRoot, cardId);
  if (!card) return { ok: false, error: `unknown card id: ${cardId}` };
  if (askedAt) {
    const target = openAt(card, askedAt);
    if (!target) return { ok: false, error: `card ${cardId} has no open ASK ME asked at ${askedAt} (list_open_asks shows the askedAt of each open ask)` };
  }
  const recorded = via === BOSS_RECORDED_VIA;
  const open = recorded ? recordTarget(card) : askedAt ? openAt(card, askedAt) : openQuestion(card);
  if (!open) return { ok: false, error: recorded ? `card ${cardId} has no answered ASK ME to record against` : `card ${cardId} has no open ASK ME` };
  if (recorded && classifyAskAnswer(open, answer) !== 'approve') return { ok: false, error: 'those words do not approve the merge: record one whole approve word from Lime (good, yes, ok, fine, it\'s fine, looks good, lgtm, ship it, ...) and put the rest of Lime\'s reply in your own note' };
  if (via === BOSS_CHAT_VIA && !approveAsked(card, open.q) && classifyApproveAnswer(answer) === 'approve') {
    return { ok: false, error: `card ${cardId}: its open ASK ME is not an approve or tokens ask, so an approval word records nothing; answer with the choice or text the question asked for` };
  }
  // Card 650: a claude-config diff is approved only by Lime on their own surface; relayed words never stand in for them.
  if (open.configChange !== undefined && (recorded || (via === RELAY_VIA && classifyAskAnswer(open, answer) === 'approve'))) {
    return { ok: false, error: `card ${cardId}: a claude-config ask is approved only by Lime on the ASK ME card, not by relayed or recorded words` };
  }
  const relay: RelayedAnswer = { cardId, q: open.q, answer, via, source, relayedAt: now.toISOString(), ...(askedAt ? { askedAt } : {}) };
  const dir = path.join(hiveRoot, ASK_ANSWERS_DIR);
  fs.mkdirSync(dir, { recursive: true });
  relaySeq = (relaySeq + 1) % 1_000_000;
  const file = path.join(dir, `${now.getTime()}-${process.pid}-${relaySeq}.json`);
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(relay, null, 2), 'utf8');
  fs.renameSync(`${file}.tmp`, file);
  return { ok: true, cardId, question: open.q, path: file };
}

function moveTo(dir: string, sub: string, f: string): void {
  fs.mkdirSync(path.join(dir, sub), { recursive: true });
  fs.renameSync(path.join(dir, f), path.join(dir, sub, f));
}

/** Applies each queued answer; returns how many landed. A failed ledger write leaves the file for the next tick. */
export function applyAskAnswers(hiveRoot: string, deps: ApplyDeps): number {
  const dir = path.join(hiveRoot, ASK_ANSWERS_DIR);
  if (!hiveRoot || !fs.existsSync(dir)) return 0;
  let applied = 0;
  for (const f of fs.readdirSync(dir).filter((n) => n.endsWith('.json')).sort()) {
    let relay: RelayedAnswer;
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) as Raw;
      if (!str(raw.cardId) || typeof raw.q !== 'string' || !str(raw.answer)) throw new Error('malformed');
      relay = { cardId: str(raw.cardId), q: raw.q, answer: str(raw.answer), via: toVia(raw.via), source: str(raw.source), relayedAt: str(raw.relayedAt), ...(str(raw.askedAt) ? { askedAt: str(raw.askedAt) } : {}) };
    } catch {
      moveTo(dir, '.failed', f);
      continue;
    }
    const card = cardsOf(deps.tasks()).find((t) => t.id === relay.cardId) ?? archivedCard(hiveRoot, relay.cardId);
    if (relay.via === BOSS_RECORDED_VIA) {
      const answered = card && recordTarget(card);
      if (!card || !answered || answered.q !== relay.q || classifyAskAnswer(answered, relay.answer) !== 'approve') {
        deps.reject(relay, 'the ask it was recorded against is gone or its words do not approve');
        moveTo(dir, '.failed', f);
        continue;
      }
      // Deduped on (ask, head): a repeat recorded call for the same merge head neither re-appends nor re-routes.
      const head = (isRaw(card.approveAction) ? card.approveAction : isRaw(card.spentApproveAction) ? card.spentApproveAction : undefined)?.head;
      const prior = Array.isArray(answered.recordedApprovals) ? answered.recordedApprovals as { head?: unknown }[] : [];
      if (prior.some((p) => isRaw(p) && p.head === head)) { moveTo(dir, '.done', f); continue; }
      const qa = (card.humanQA as QA[]).map((e) => e === answered ? { ...e, recordedApprovals: [...prior, { a: relay.answer, via: BOSS_RECORDED_VIA, head, recordedAt: new Date().toISOString() }] } : e);
      // A merge ask a change request already spent has no approveAction left: restore it so the routed approval merges and records limeApproval.
      const spent = isRaw(card.spentApproveAction) && card.spentApproveAction.q === relay.q ? card.spentApproveAction : undefined;
      const restore = spent && !isRaw(card.approveAction) ? { approveAction: spent, spentApproveAction: undefined } : {};
      if (!deps.patchTask(relay.cardId, { humanQA: qa, ...restore })) continue;
      moveTo(dir, '.done', f);
      deps.routeAnswer(relay.cardId, relay.q, relay.answer);
      applied++;
      continue;
    }
    const open = card && (relay.askedAt ? openAt(card, relay.askedAt) : openQuestion(card));
    // Re-located by text, as the phone and desktop do, so an answer never lands on a question swapped in since it was queued.
    if (!card || !open || open.q !== relay.q) {
      deps.reject(relay, card ? 'the question is no longer open (answered, dismissed or replaced since it was relayed)' : 'the card no longer exists');
      moveTo(dir, '.failed', f);
      continue;
    }
    // The write-time approval-word refusal, re-checked: approveAction may have cleared since the file was queued.
    if (relay.via === BOSS_CHAT_VIA && !approveAsked(card, open.q) && classifyApproveAnswer(relay.answer) === 'approve') {
      deps.reject(relay, 'its open ASK ME is no longer an approve or tokens ask, so the approval word records nothing');
      moveTo(dir, '.failed', f);
      continue;
    }
    // A question is not an answer (card 656): the ask stays open and the router mails it to the Boss.
    // The Boss already read Lime's words as the answer, so its own answer_ask is always recorded.
    if (relay.via === BOSS_CHAT_VIA || !isQuestionAnswer(open, relay.answer)) {
      const answeredAt = new Date().toISOString();
      // An untargeted answer settles identical open copies of the question; a targeted one answers only its entry.
      const qa = answerOpenAsks(card.humanQA as QA[], open, { a: relay.answer, answeredAt, via: relay.via, relayedFrom: relay.source }, !relay.askedAt);
      if (!deps.patchTask(relay.cardId, { humanQA: qa })) continue;
    }
    moveTo(dir, '.done', f);
    deps.routeAnswer(relay.cardId, relay.q, relay.answer);
    applied++;
  }
  return applied;
}

/** The Boss's notice for a queued answer that could not land. */
export function rejectionMail(relay: RelayedAnswer, reason: string): { subject: string; body: string } {
  const from = relay.via === BOSS_CHAT_VIA || relay.via === BOSS_RECORDED_VIA
    ? `You recorded Lime's chat answer with answer_ask`
    : `A session outside the hive (${relay.source || 'unknown folder'}) relayed Lime's answer through camp-propose answer_ask`;
  return {
    subject: `Relayed ASK ME answer not applied: ${relay.cardId}`,
    body: `${from}, but ${reason}.\nQ: ${withoutConfigDiff(relay.q)}\nA: ${relay.answer}\nApply it by hand if it still holds.`
  };
}
