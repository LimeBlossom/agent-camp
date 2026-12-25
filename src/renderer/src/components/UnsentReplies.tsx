import { useTranslation } from 'react-i18next';
import { useStore } from '@/store/store';
import { useRtl } from '@/i18n/useDirection';
import { type UnsentReply, askDraftKey, unsentReplies } from '@shared/askDrafts';
import { PixelButton } from './PixelButton';
import { type HiveTask, waitsOnHuman } from './TasksKanban';

/** Saved replies whose question has no reply box on this board any more, so a replaced ask never hides one. */
export function UnsentReplies({ tasks }: { tasks: HiveTask[] }) {
  const { t } = useTranslation();
  const rtl = useRtl();
  const drafts = useStore((s) => s.answerDrafts);
  const setAnswerDraft = useStore((s) => s.setAnswerDraft);
  // An empty list is a board that has not loaded yet: every draft would look orphaned.
  if (tasks.length === 0) return null;
  const replies = unsentReplies(drafts, tasks, waitsOnHuman);
  if (replies.length === 0) return null;

  const move = (reply: UnsentReply) => {
    if (!reply.current || reply.current.secret !== undefined) return;
    const to = askDraftKey(reply.cardId, reply.current);
    const there = useStore.getState().answerDrafts[to] ?? '';
    setAnswerDraft(to, there.trim() ? `${there}\n\n${reply.text}` : reply.text);
    setAnswerDraft(reply.key, '');
  };
  const discard = (reply: UnsentReply) => {
    if (window.confirm(t('askMe.unsentDiscardConfirm'))) setAnswerDraft(reply.key, '');
  };

  return (
    <div style={{ background: 'var(--cth-paper-100)', boxShadow: 'inset 0 0 0 1px var(--cth-coral)', padding: 9, display: 'flex', flexDirection: 'column', gap: 10 }}>
      <div style={{ fontSize: 14, color: 'var(--cth-ink-900)' }}>{t('askMe.unsentTitle')}</div>
      {replies.map((reply) => (
        <div key={reply.key} style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          <div dir={rtl ? 'auto' : undefined} style={{ fontSize: 12, color: 'var(--cth-ink-500)' }}>{reply.title}</div>
          <div dir={rtl ? 'auto' : undefined} style={{ fontSize: 12, color: 'var(--cth-ink-700)', maxHeight: 60, overflowY: 'auto', whiteSpace: 'pre-wrap' }}>{reply.q}</div>
          <div dir={rtl ? 'auto' : undefined} style={{ fontSize: 15, lineHeight: '19px', color: 'var(--cth-ink-900)', maxHeight: 240, overflowY: 'auto', whiteSpace: 'pre-wrap', userSelect: 'text' }}>{reply.text}</div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
            {reply.current && reply.current.secret === undefined && (
              <PixelButton variant="secondary" size="sm" onClick={() => move(reply)}>{t('askMe.unsentMove')}</PixelButton>
            )}
            <PixelButton variant="secondary" size="sm" onClick={() => discard(reply)}>{t('askMe.unsentDiscard')}</PixelButton>
          </div>
        </div>
      ))}
    </div>
  );
}
