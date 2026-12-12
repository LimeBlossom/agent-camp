import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useStore } from '@/store/store';
import { answerAsk } from '@shared/answerAsk';
import { MERGE_ANSWER, sendAndSettle } from '@shared/mergeAsk';
import { AnswerBox } from './AnswerBox';
import { PixelButton } from './PixelButton';
import { type HiveTask, type HumanQA, openQuestion } from './TasksKanban';

/** Draft key: the newest open ask keeps the card id (the ASK ME draft), an older one is keyed by its text. */
function draftKey(task: HiveTask, open: HumanQA): string {
  return open === openQuestion(task) ? task.id : `${task.id}::${open.q}`;
}

/**
 * The reply box for one open ask, shared by the ASK ME tab and the task card's
 * Human Q&A so both record an answer through the same path (shared/answerAsk.ts).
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
  const key = draftKey(task, open);
  const draft = useStore((s) => s.answerDrafts[key] ?? '');
  const setAnswerDraft = useStore((s) => s.setAnswerDraft);
  const [sending, setSending] = useState(false);

  // One path for every answer: the typed reply and the Merge button both land here.
  const submit = async (text: string) => {
    if (!text.trim() || sending) return;
    setSending(true);
    try {
      // Only the text that was sent leaves the draft; a Merge press must not wipe a reply being typed.
      const qa = await sendAndSettle(
        () => answerAsk(
          { patchTask: (id, patch) => window.cth.hivePatchTask(id, patch), humanAnswer: (id, q, a) => window.cth.hiveHumanAnswer(id, q, a) },
          task, open, text
        ),
        { read: () => useStore.getState().answerDrafts[key] ?? '', write: (d) => setAnswerDraft(key, d) },
        text
      );
      if (qa) onAnswered?.(qa as HumanQA[]);
    } catch { /* A failed send keeps the draft for a retry. A throw from onAnswered also lands here, after the draft was already cleared. */ }
    setSending(false);
  };
  const send = () => submit(draft);

  // A key ask never takes a typed answer here, so the key never sits in a draft or on the card.
  if (open.secret) return <div className="askme-secret">{t('askMe.secretAnswer')}{children}</div>;

  return (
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
        <PixelButton variant="secondary" size="sm" disabled={sending} title={t('askMe.mergeTitle')} onClick={() => void submit(MERGE_ANSWER)}>
          {t('askMe.merge')}
        </PixelButton>
      )}
      {children}
    </AnswerBox>
  );
}
