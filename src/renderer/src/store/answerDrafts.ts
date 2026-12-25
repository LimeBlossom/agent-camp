/**
 * The store slice for replies being typed and sent (ASK ME, Results, Opportunities). Every change is also written
 * to localStorage, so an unsent reply is still in its box after a restart. The desktop ASK ME window's localStorage
 * is in memory only (src/main/desktop.ts), so each change is also shared through main with the primary, which keeps it.
 */
import {
  type AnswerChange, type AnswerStorage, type AskReplyFailure, type AskReplyFailureReport, type AskSend, type SavedAnswers,
  changeAnswer, changeSavedAnswers, draftAfterFailedSend, loadAnswers, parseAskDraftKey, replyRecorded
} from '@shared/askDrafts';
import { type HiveHostView, whenHiveAnswers } from '@shared/whenHiveAnswers';

export interface AnswerDraftSlice {
  /** Unsent replies: an ask by askDraftKey (shared/askDrafts.ts), a result or opportunity by its own tab's key. */
  answerDrafts: Record<string, string>;
  /** Ask replies sent and not yet confirmed on the card, by the same key. */
  askSends: Record<string, AskSend>;
  setAnswerDraft: (key: string, text: string) => void;
  beginAskSend: (key: string, text: string, merge?: boolean) => void;
  /** Puts the sent text back in the draft and keeps the failure for the notice. */
  failAskSend: (key: string, reason: AskReplyFailure, logged: boolean) => void;
  endAskSend: (key: string) => void;
  /** A change made in another window: kept here, and not shared back. */
  applyAnswerChange: (change: AnswerChange) => void;
  /** Replaces every draft and send with main's copy. */
  adoptAnswers: (saved: SavedAnswers) => void;
}

const without = <T>(map: Record<string, T>, key: string): Record<string, T> => {
  const { [key]: _gone, ...rest } = map;
  return rest;
};

export function browserStorage(): AnswerStorage | undefined {
  try { return window.localStorage ?? undefined; } catch { return undefined; }
}

/** Hands a change to main, for the other window. */
export function shareAnswerChange(change: AnswerChange): void {
  try { window.cth?.desktopAnswerChange?.(change); } catch { /* not a Camp window (unit tests) */ }
}

const stateOf = (saved: SavedAnswers): Pick<AnswerDraftSlice, 'answerDrafts' | 'askSends'> =>
  ({ answerDrafts: saved.drafts, askSends: saved.sends });

export function answerDraftSlice(
  set: (change: (s: AnswerDraftSlice) => Partial<AnswerDraftSlice>) => void, storage: AnswerStorage | undefined,
  share: (change: AnswerChange) => void
): AnswerDraftSlice {
  const save = (change: AnswerChange): void => {
    changeSavedAnswers(storage, (saved) => changeAnswer(saved, change));
    share(change);
  };
  return {
    ...stateOf(loadAnswers(storage)),
    setAnswerDraft: (key, text) => set((s) => {
      // Emptying the box also dismisses the notice of a failed send; a send in flight stays tracked.
      const dismiss = !text && !!s.askSends[key]?.failed;
      save({ key, draft: text, ...(dismiss ? { send: null } : {}) });
      return { answerDrafts: { ...s.answerDrafts, [key]: text }, ...(dismiss ? { askSends: without(s.askSends, key) } : {}) };
    }),
    beginAskSend: (key, text, merge) => set((s) => {
      const send: AskSend = { text, at: new Date().toISOString(), ...(merge ? { merge } : {}) };
      save({ key, send });
      return { askSends: { ...s.askSends, [key]: send } };
    }),
    failAskSend: (key, reason, logged) => set((s) => {
      const sent = s.askSends[key];
      if (!sent) return {};
      const send: AskSend = { ...sent, failed: reason, logged };
      // Once per send: a second call (its log row landed) must not put back text Lime has since edited out.
      const typed = s.answerDrafts[key] ?? '';
      const draft = sent.failed || sent.merge ? typed : draftAfterFailedSend(typed, sent.text);
      save({ key, draft, send });
      return { askSends: { ...s.askSends, [key]: send }, answerDrafts: { ...s.answerDrafts, [key]: draft } };
    }),
    endAskSend: (key) => set((s) => {
      save({ key, send: null });
      return { askSends: without(s.askSends, key) };
    }),
    applyAnswerChange: (change) => set((s) => {
      changeSavedAnswers(storage, (saved) => changeAnswer(saved, change));
      const next: SavedAnswers = { drafts: { ...s.answerDrafts }, sends: { ...s.askSends } };
      changeAnswer(next, change);
      return stateOf(next);
    }),
    adoptAnswers: (saved) => set(() => {
      changeSavedAnswers(storage, (own) => { own.drafts = saved.drafts; own.sends = saved.sends; });
      return stateOf(saved);
    })
  };
}

/** The window.cth calls that join the primary's answers and the desktop ASK ME window's (src/main/desktop.ts). */
export interface AnswerLink {
  desktopAnswers: (saved: SavedAnswers) => Promise<SavedAnswers | null>;
  onDesktopAnswerChange: (cb: (change: AnswerChange) => void) => () => void;
}

/** Keeps this window's answers the same as the other window's. `ready` resolves once it holds main's copy. */
export function followAnswers(get: () => AnswerDraftSlice, link: AnswerLink): { ready: Promise<void>; off: () => void } {
  const off = link.onDesktopAnswerChange((change) => get().applyAnswerChange(change));
  const ready = link.desktopAnswers({ drafts: get().answerDrafts, sends: get().askSends }).then(
    (saved) => { if (saved) get().adoptAnswers(saved); },
    (e) => console.warn('[ask-reply] answers are not shared between windows', e instanceof Error ? e.name : '')
  );
  return { ready, off };
}

/**
 * Start-up: settles each send the last run left unconfirmed. One that is on the card is finished; any other goes
 * back to being a draft with a notice, and gets its log row. `leftOver` is askSends as loaded, before Lime could
 * send anything in this run.
 */
export async function settleAskSends(
  get: () => AnswerDraftSlice, leftOver: Record<string, AskSend>, tasks: unknown,
  report: (failure: AskReplyFailureReport) => Promise<{ ok: boolean }>
): Promise<void> {
  for (const [key, send] of Object.entries(leftOver)) {
    const unchanged = (): boolean => get().askSends[key]?.at === send.at;
    if (!unchanged()) continue;
    const ref = parseAskDraftKey(key);
    if (!ref) { get().endAskSend(key); continue; }
    if (replyRecorded(tasks, ref.cardId, ref.ask, send.text)) {
      if (get().answerDrafts[key] === send.text) get().setAnswerDraft(key, '');
      get().endAskSend(key);
      continue;
    }
    if (send.logged) continue;
    get().failAskSend(key, send.failed ?? 'interrupted', false);
    try {
      const r = await report({ cardId: ref.cardId, length: send.text.trim().length, reason: send.failed ? 'no-reply' : 'interrupted' });
      if (r.ok && unchanged()) get().failAskSend(key, send.failed ?? 'interrupted', true);
    } catch { /* the row is written at the next start */ }
  }
}

/** The App's start-up call: waits for the hive's cards, then settles what the last run left in flight. */
export async function settleSendsAtStart(
  get: () => AnswerDraftSlice,
  link: { hiveTasks: () => Promise<unknown>; hiveAskReplyFailed: (failure: AskReplyFailureReport) => Promise<{ ok: boolean }> },
  host: HiveHostView, cancelled: () => boolean
): Promise<void> {
  const leftOver = get().askSends;
  const tasks = await whenHiveAnswers(() => link.hiveTasks(), host, cancelled);
  if (cancelled() || !tasks) return;
  await settleAskSends(get, leftOver, tasks, (failure) => link.hiveAskReplyFailed(failure));
}
