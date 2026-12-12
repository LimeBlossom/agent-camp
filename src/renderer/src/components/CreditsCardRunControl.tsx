import { useEffect, useState } from 'react';
import {
  CREDITS_CARD_MODELS,
  CREDITS_CARD_MODES,
  defaultCreditsCardFormState,
  formatCreditsCardStatus,
  type CreditsCardMode,
  type CreditsCardRunStatus
} from '@shared/creditsCardRun';
import { PixelButton } from './PixelButton';

const fieldStyle: React.CSSProperties = {
  padding: '3px 6px',
  background: 'var(--cth-paper-100)',
  border: 'none',
  boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)',
  fontFamily: 'var(--cth-font-ui)',
  fontSize: 11,
  color: 'var(--cth-ink-900)',
  boxSizing: 'border-box'
};

export function CreditsCardRunControl({ cardId }: { cardId: string }) {
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState(defaultCreditsCardFormState);
  const [status, setStatus] = useState<CreditsCardRunStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    let alive = true;
    setStatus(null);
    setError(null);
    setOpen(false);
    const api = typeof window !== 'undefined' ? window.cth : undefined;
    if (!api?.creditsCardStatus) return;
    void api.creditsCardStatus(cardId).then((s) => {
      if (!alive) return;
      if (s && typeof (s as CreditsCardRunStatus).cardId === 'string' && (s as CreditsCardRunStatus).cardId === cardId) {
        setStatus(s as CreditsCardRunStatus);
      } else {
        setStatus(null);
      }
    }).catch(() => undefined);
    const unsub = api.onCreditsCardStatus?.((next) => {
      if (alive && next.cardId === cardId) setStatus(next);
    });
    return () => {
      alive = false;
      unsub?.();
    };
  }, [cardId]);

  const running = submitting || status?.state === 'running';
  const statusLine = formatCreditsCardStatus(status);

  const handleStart = async (): Promise<void> => {
    setError(null);
    const parsedBudget = Number(form.maxBudgetUsd);
    if (!Number.isFinite(parsedBudget) || parsedBudget <= 0) {
      setError('Budget must be a positive USD amount');
      return;
    }
    setSubmitting(true);
    try {
      const res = await window.cth.creditsCardRun({
        cardId,
        mode: form.mode,
        model: form.model,
        maxBudgetUsd: parsedBudget,
        ...(form.cwd.trim() ? { cwd: form.cwd.trim() } : {})
      });
      if (res.run) setStatus(res.run);
      if (!res.ok) {
        setError(res.error);
      } else {
        setOpen(false);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
        <PixelButton
          variant="secondary"
          size="sm"
          disabled={running}
          onClick={() => { setError(null); setOpen((v) => !v); }}
        >
          {running ? 'Running on promo credits...' : 'Run on promo credits'}
        </PixelButton>
        {statusLine && (
          <span
            style={{
              fontSize: 11,
              color: status?.state === 'failed' ? 'var(--cth-coral)' : 'var(--cth-ink-700)',
              fontFamily: 'var(--cth-font-mono)'
            }}
          >
            {statusLine}
          </span>
        )}
      </div>

      {open && (
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 6,
            padding: 8,
            background: 'var(--cth-cream-200)',
            boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)'
          }}
        >
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11, color: 'var(--cth-ink-700)' }}>
              Mode
              <select
                value={form.mode}
                onChange={(e) => setForm((f) => ({ ...f, mode: e.target.value as CreditsCardMode }))}
                style={fieldStyle}
              >
                {CREDITS_CARD_MODES.map((m) => (
                  <option key={m} value={m}>{m}</option>
                ))}
              </select>
            </label>

            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11, color: 'var(--cth-ink-700)' }}>
              Model
              <select
                value={form.model}
                onChange={(e) => setForm((f) => ({ ...f, model: e.target.value }))}
                style={fieldStyle}
              >
                {CREDITS_CARD_MODELS.map((m) => (
                  <option key={m} value={m}>{m}</option>
                ))}
              </select>
            </label>

            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11, color: 'var(--cth-ink-700)' }}>
              Max $
              <input
                type="number"
                min="0.05"
                max="25"
                step="0.25"
                value={form.maxBudgetUsd}
                onChange={(e) => setForm((f) => ({ ...f, maxBudgetUsd: e.target.value }))}
                style={{ ...fieldStyle, width: 64 }}
              />
            </label>
          </div>

          <input
            type="text"
            placeholder="Working directory (optional; defaults to assignee workspace / project repo)"
            value={form.cwd}
            onChange={(e) => setForm((f) => ({ ...f, cwd: e.target.value }))}
            style={{ ...fieldStyle, width: '100%' }}
          />

          {error && (
            <div style={{ fontSize: 11, color: 'var(--cth-coral)' }}>
              {error}
            </div>
          )}

          <div style={{ display: 'flex', gap: 6, justifyContent: 'flex-end' }}>
            <PixelButton variant="ghost" size="sm" onClick={() => setOpen(false)}>Cancel</PixelButton>
            <PixelButton variant="primary" size="sm" disabled={running} onClick={() => void handleStart()}>
              Start
            </PixelButton>
          </div>
        </div>
      )}
    </div>
  );
}
