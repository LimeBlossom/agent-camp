import { useTranslation } from 'react-i18next';

/** A config ask's diff, one tap away: the question above it only summarises the change. */
export function AskCode({ open }: { open: { q: string; configChange?: { diff: string } } }) {
  const { t } = useTranslation();
  const diff = open.configChange?.diff;
  if (!diff || open.q.includes(diff.trimEnd())) return null;
  return (
    <details style={{ marginTop: 6 }}>
      <summary style={{ cursor: 'pointer', fontSize: 12, padding: '4px 0' }}>{t('askMe.showCode')}</summary>
      <pre dir="ltr" style={{ margin: 0, padding: 8, maxHeight: '60vh', overflow: 'auto', fontSize: 12, lineHeight: '16px', whiteSpace: 'pre-wrap', wordBreak: 'break-word', border: '1px solid var(--cth-ink-700)' }}>{diff}</pre>
    </details>
  );
}
