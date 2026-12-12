import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { SdkTranscriptEntry } from '../../../shared/sdkTranscript';

const POLL_MS = 2000;

/** The latest wake of a headless (Agent SDK) worker: reply text, tool calls and their results, as main buffers them. */
export function SdkTranscriptView({ agentId, active }: { agentId: string; active: boolean }) {
  const { t } = useTranslation();
  const [entries, setEntries] = useState<SdkTranscriptEntry[]>([]);
  const boxRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    let alive = true;
    const pull = () => { void window.cth.agentSdkTranscript(agentId).then((e) => { if (alive) setEntries(e); }).catch(() => {}); };
    pull();
    const timer = active ? setInterval(pull, POLL_MS) : undefined;
    return () => { alive = false; if (timer) clearInterval(timer); };
  }, [agentId, active]);
  // Keyed on the newest entry's sequence number (the count stops rising at the buffer cap); scrolls only this box, never the panel around it.
  const newest = entries.at(-1)?.seq;
  useEffect(() => { const box = boxRef.current; if (box) box.scrollTop = box.scrollHeight; }, [newest]);
  return (
    <div aria-label={t('sdkAgent.transcriptTitle')}>
      <div style={{ fontFamily: 'var(--cth-font-display)', fontSize: 10, lineHeight: '14px', color: 'var(--cth-ink-500)' }}>{t('sdkAgent.transcriptTitle').toUpperCase()}</div>
      {entries.length === 0 ? (
        <p style={{ margin: '6px 0 0', fontSize: 13, color: 'var(--cth-ink-500)' }}>{t('sdkAgent.transcriptEmpty')}</p>
      ) : (
        <div ref={boxRef} style={{ marginTop: 6, maxHeight: 360, overflowY: 'auto', background: 'var(--cth-cream-200)', boxShadow: 'inset 0 0 0 2px var(--cth-ink-900)', padding: 8, fontFamily: 'var(--cth-font-mono)', fontSize: 12, display: 'flex', flexDirection: 'column', gap: 6 }}>
          {entries.map((e, i) => (
            <div key={e.seq} style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word', color: e.kind === 'result' ? (e.isError ? 'var(--cth-coral)' : 'var(--cth-ink-500)') : 'var(--cth-ink-900)', ...(e.kind === 'result' ? { paddingLeft: 12 } : {}) }}>
              {e.kind === 'tool' ? <strong>{e.name}{e.text ? ': ' : ''}</strong> : null}{e.text}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
