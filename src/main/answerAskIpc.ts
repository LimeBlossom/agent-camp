import type { HiveTask } from './hive';
import { answerAsk, type AskCard, type AskEntry } from '../shared/answerAsk';
import { askReplyRow, ledgerCards, type AnswerAskResult, type AskReplyRow } from '../shared/askDrafts';

type TaskPatch = Partial<Omit<HiveTask, 'id'>>;
type LedgerAsk = AskEntry & { askedAt?: string };

export interface AnswerAskHive {
  enabled(): boolean;
  tasks(): unknown;
  patchTask(id: string, patch: TaskPatch, opts: { actor: string }): boolean;
  routeHumanAnswer(taskId: string, q: string, a: string): unknown;
  appendLog(event: Record<string, unknown>): void;
}

/**
 * The hive:answerAsk IPC handler: records and routes a reply in one call, against the ledger as it is now. The
 * window sends the ask's text and askedAt, never its own humanQA, so a stale view cannot overwrite a newer ask.
 */
export async function answerAskFromUi(
  hive: AnswerAskHive, taskId: unknown, q: unknown, text: unknown, askedAt: unknown
): Promise<AnswerAskResult> {
  if (typeof taskId !== 'string' || !taskId || typeof q !== 'string' || typeof text !== 'string' || !text.trim()) {
    return { ok: false, reason: 'invalid' };
  }
  if (!hive.enabled()) return { ok: false, reason: 'hive-off' };
  const answer = text.trim();
  const card = ledgerCards(hive.tasks()).find((c) => c.id === taskId) as AskCard | undefined;
  const asked = ((Array.isArray(card?.humanQA) ? card.humanQA : []) as LedgerAsk[]).filter((e) => e?.q === q);
  // Before any log row: a key pasted as a reply leaves no trace, its length included.
  if (asked.some((e) => e.secret !== undefined)) return { ok: false, reason: 'secret' };
  const log = (stage: AskReplyRow['stage'], reason?: AskReplyRow['reason']): void => {
    try { hive.appendLog({ ...askReplyRow(stage, taskId, answer, 'desktop', reason) }); } catch { /* a log row never fails a reply */ }
  };
  log('sent');
  const same = asked.filter((e) => (e.askedAt ?? '') === (typeof askedAt === 'string' ? askedAt : ''));
  const open = same.find((e) => !e.a && !e.dismissedAt);
  if (!card || !open) {
    // A retry of a reply that did land, whose confirmation the window never got.
    if (card && same.some((e) => e.a === answer)) { log('recorded'); return { ok: true, humanQA: card.humanQA ?? [] }; }
    log('failed', 'ask-closed');
    return { ok: false, reason: 'ask-closed' };
  }
  let saved = undefined as AskEntry[] | undefined;
  try {
    const humanQA = await answerAsk({
      patchTask: async (id, patch) => {
        const ok = hive.patchTask(id, patch as TaskPatch, { actor: 'lime' });
        if (ok) saved = patch.humanQA;
        return { ok };
      },
      humanAnswer: async (id, question, a) => hive.routeHumanAnswer(id, question, a)
    }, card, open, answer);
    if (!humanQA) { log('failed', 'not-saved'); return { ok: false, reason: 'not-saved' }; }
    log('recorded');
    return { ok: true, humanQA };
  } catch (e) {
    console.error(`[ask-reply] ${taskId}: ${saved ? 'recorded, not routed' : 'not recorded'}`, e);
    // Recorded is recorded: asking for a resend would only be refused as already answered.
    if (saved) { log('failed', 'not-routed'); return { ok: true, humanQA: saved }; }
    log('failed', 'error');
    return { ok: false, reason: 'error' };
  }
}
