import { useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useStore } from '@/store/store';
import { type AskReplyFailure, askDraftKey } from '@shared/askDrafts';
import { MERGE_ANSWER, sendAndSettle } from '@shared/mergeAsk';
import { AnswerBox } from './AnswerBox';
import { PixelButton } from './PixelButton';
import type { HiveTask, HumanQA } from './TasksKanban';

/** The notice over the box for a reply that is not on the card. */
export function failedReplyKey(reason: AskReplyFailure, merge?: boolean): string {
  if (merge) return reason === 'ask-closed' ? 'askMe.mergeAskClosed' : 'askMe.mergeNotRecorded';
  if (reason === 'ask-closed') return 'askMe.replyAskClosed';
  if (reason === 'interrupted') return 'askMe.replyInterrupted';
  return 'askMe.replyNotSent';
}

/**
 * The reply box for one open ask, shared by the ASK ME tab and the task card's
 * Human Q&A so both record an answer through the same path (main/answerAskIpc.ts).
 */
export function OpenAskAnswer({ task, open, onAnswered, merge, children }: {
  task: HiveTask;
  open: HumanQA;
  onAnswered?: (humanQA: HumanQA[]) => void;
  /** The question carries the card's approved-merge action: a Merge button records the merge answer. */
  merge?: boolean;
  children?: ReactNode;
}) {
  const { t } = useTranslation();
  const key = askDraftKey(task.id, open);
  const draft = useStore((s) => s.answerDrafts[key] ?? '');
  const failed = useStore((s) => s.askSends[key]?.failed);
  const failedMerge = useStore((s) => s.askSends[key]?.merge);
  const setAnswerDraft = useStore((s) => s.setAnswerDraft);
  const [sending, setSending] = useState(false);

  // One path for every answer: the typed reply and the Merge button both land here.
  const submit = async (text: string, mergePress?: boolean) => {
    if (!text.trim() || sending) return;
    const { beginAskSend, endAskSend, failAskSend } = useStore.getState();
    setSending(true);
    beginAskSend(key, text, mergePress);
    let refused: AskReplyFailure = 'not-saved';
    let qa: HumanQA[] | null = null;
    try {
      // Only the text that was sent leaves the draft; a Merge press must not wipe a reply being typed.
      qa = await sendAndSettle<HumanQA[]>(
        async () => {
          const result = await window.cth.hiveAnswerAsk(task.id, open.q, text, open.askedAt);
          if (result.ok) return result.humanQA;
          refused = result.reason;
          return null;
        },
        { read: () => useStore.getState().answerDrafts[key] ?? '', write: (d) => setAnswerDraft(key, d) },
        text
      );
      if (qa) endAskSend(key);
      else failAskSend(key, refused, true);
    } catch {
      // Main never answered, so it may not have logged this send either. Unlogged, it is reported at the next start.
      failAskSend(key, 'no-reply', false);
      window.cth.hiveAskReplyFailed({ cardId: task.id, length: text.trim().length, reason: 'no-reply' })
        .then((r) => { if (r.ok) failAskSend(key, 'no-reply', true); }, () => undefined);
    }
    setSending(false);
    if (!qa) return;
    try { onAnswered?.(qa); } catch (e) { console.error('[ask-reply] recorded, but the view did not refresh', e); }
  };
  const send = () => submit(draft);

  // A key ask never takes a typed answer here, so the key never sits in a draft or on the card.
  if (open.secret !== undefined) return <div className="askme-secret">{t('askMe.secretAnswer')}{children}</div>;

  return (
    <>
      {failed && (
        <div role="alert" style={{ fontSize: 13, lineHeight: '17px', color: 'var(--cth-coral)' }}>{t(failedReplyKey(failed, failedMerge))}</div>
      )}
      <AnswerBox
        value={draft}
        onChange={(text) => setAnswerDraft(key, text)}
        onSend={() => void send()}
        busy={sending}
        placeholder={t('askMe.answerPlaceholder')}
        sendLabel={t('askMe.respond')}
        busyLabel={t('askMe.sending')}
      >
        {merge && (
          <PixelButton variant="secondary" size="sm" disabled={sending} title={t('askMe.mergeTitle')} onClick={() => void submit(MERGE_ANSWER, true)}>
            {t('askMe.merge')}
          </PixelButton>
        )}
        {children}
      </AnswerBox>
    </>
  );
}

/** ASK ME draws one box, for a card's newest ask. An older open ask gets its own while it holds a reply. */
export function OlderAskAnswer(props: { task: HiveTask; open: HumanQA; onAnswered?: (humanQA: HumanQA[]) => void }) {
  const key = askDraftKey(props.task.id, props.open);
  const holds = useStore((s) => !!s.answerDrafts[key] || !!s.askSends[key]);
  // Latched, so emptying the box to retype does not take it away.
  const held = useRef(false);
  held.current ||= holds;
  return held.current ? <OpenAskAnswer {...props} /> : null;
}
