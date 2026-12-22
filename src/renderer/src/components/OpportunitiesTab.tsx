import { useCallback, useEffect, useState, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import { useStore } from '@/store/store';
import { useRtl } from '@/i18n/useDirection';
import { isComposingKey } from '@shared/imeGuard';
import type { OpportunityChange, OpportunityRisk, OpportunityView, StepOwner, StepView } from '@shared/opportunities';
import { AnswerBox } from './AnswerBox';
import { PixelButton } from './PixelButton';

const POLL_MS = 5000;

type Box = 'submitted' | 'skipped';
type Save = (change: OpportunityChange) => Promise<boolean>;

const RISK_COLOR: Record<OpportunityRisk, string> = { onTrack: 'var(--cth-mint)', atRisk: 'var(--cth-lemon)', late: 'var(--cth-coral)' };
const chip = (background: string): CSSProperties => ({ padding: '0 6px', fontSize: 11, lineHeight: '16px', whiteSpace: 'nowrap', flexShrink: 0, background, color: 'var(--cth-on-accent)' });
const linkButton: CSSProperties = { border: 'none', background: 'transparent', cursor: 'pointer', padding: 0, fontSize: 12, color: 'var(--cth-ink-700)', fontFamily: 'var(--cth-font-ui)', textDecoration: 'underline', textAlign: 'start' };
const field: CSSProperties = { boxSizing: 'border-box', padding: '4px 6px', border: 'none', outline: 'none', background: 'var(--cth-paper-100)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)', color: 'var(--cth-ink-900)', fontFamily: 'var(--cth-font-ui)', fontSize: 13, minWidth: 0 };
const quiet: CSSProperties = { fontSize: 12, color: 'var(--cth-ink-500)' };

function useWords() {
  const { t, i18n } = useTranslation();
  return {
    left: (days: number) => days < 0 ? t('opportunities.daysAgo', { days: -days }) : days === 0 ? t('opportunities.today') : days === 1 ? t('opportunities.tomorrow') : t('opportunities.inDays', { days }),
    // A calendar day has no time zone; UTC keeps it from sliding to the day before.
    day: (day: string) => new Date(`${day}T00:00:00Z`).toLocaleDateString(i18n.language, { timeZone: 'UTC', month: 'short', day: 'numeric' }),
    holder: (h: StepOwner) => t(`opportunities.holder.${h}`)
  };
}

/** Things lost for good after a closing date, soonest first, each with its steps. */
export function OpportunitiesTab() {
  const { t } = useTranslation();
  const [views, setViews] = useState<OpportunityView[] | null>(null);
  const [error, setError] = useState('');
  const [openId, setOpenId] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const res = await window.cth.hiveOpportunities();
      if (!res.ok || !res.views) throw new Error(res.error);
      setViews(res.views);
      setError('');
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
  }, []);
  useEffect(() => {
    void refresh();
    const timer = setInterval(refresh, POLL_MS);
    return () => clearInterval(timer);
  }, [refresh]);

  const open = views?.filter((v) => v.phase === 'open') ?? [];
  const ended = views?.filter((v) => v.phase !== 'open') ?? [];
  const row = (v: OpportunityView) => (
    <OpportunityRow key={v.id} view={v} open={openId === v.id} onToggle={() => setOpenId(openId === v.id ? null : v.id)} onSaved={refresh} />
  );
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8, padding: 8, overflowY: 'auto', height: '100%', fontFamily: 'var(--cth-font-ui)', color: 'var(--cth-ink-900)' }}>
      {adding
        ? <AddForm onClose={() => setAdding(false)} onSaved={refresh} />
        : <div><PixelButton size="sm" onClick={() => setAdding(true)}>{t('opportunities.add')}</PixelButton></div>}
      {error && <div role="alert" style={{ fontSize: 12, color: 'var(--cth-danger, #b42318)' }}>{t('opportunities.loadError', { error })}</div>}
      {views && !open.length && <div style={{ ...quiet, padding: '16px 4px' }}>{t('opportunities.empty')}</div>}
      {open.map(row)}
      {ended.length > 0 && <div style={{ ...quiet, marginTop: 8 }}>{t('opportunities.ended')}</div>}
      {ended.map(row)}
    </div>
  );
}

/** Sends one change; keeps the refusal to show beside the control that caused it. */
function useSave(onSaved: () => Promise<void>) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const save: Save = async (change) => {
    if (busy) return false;
    setBusy(true);
    setError('');
    let ok = false;
    try {
      const res = await window.cth.hiveSaveOpportunity(change);
      ok = res.ok;
      if (!res.ok) setError(res.error ?? '');
      else await onSaved();
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    setBusy(false);
    return ok;
  };
  const alert = error ? <div role="alert" style={{ fontSize: 12, color: 'var(--cth-danger, #b42318)' }}>{error}</div> : null;
  return { save, busy, alert };
}

function OpportunityRow({ view: v, open, onToggle, onSaved }: { view: OpportunityView; open: boolean; onToggle: () => void; onSaved: () => Promise<void> }) {
  const { t } = useTranslation();
  const rtl = useRtl();
  const words = useWords();
  const live = v.phase === 'open';
  const missed = v.phase === 'missed';
  const status = live ? t(`opportunities.risk.${v.risk}`) : t(`opportunities.phase.${v.phase}`);
  const color = live ? RISK_COLOR[v.risk] : missed ? 'var(--cth-coral)' : v.phase === 'submitted' ? 'var(--cth-mint)' : 'var(--cth-ink-300)';
  const line = !live ? '' : v.next
    ? t('opportunities.next', { step: v.next.title, holder: words.holder(v.next.holder) })
    : t(v.problem === 'noSteps' ? 'opportunities.problem.noSteps' : 'opportunities.readyToSubmit');
  return (
    <div data-testid="opportunity" style={{ background: 'var(--cth-cream-100)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)' }}>
      <button onClick={onToggle} aria-expanded={open} style={{ width: '100%', display: 'flex', alignItems: 'center', gap: 8, padding: '7px 9px', border: 'none', background: 'transparent', cursor: 'pointer', textAlign: 'start', fontFamily: 'inherit', color: 'inherit' }}>
        <span style={chip(color)}>{status}</span>
        <span style={{ flex: 1, minWidth: 0 }}>
          <span dir={rtl ? 'auto' : undefined} style={{ display: 'block', fontSize: 14, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{v.title}</span>
          {line && <span style={{ ...quiet, color: 'var(--cth-ink-700)', display: 'block', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{line}</span>}
        </span>
        <span style={{ textAlign: 'end', whiteSpace: 'nowrap', flexShrink: 0 }}>
          <span style={{ display: 'block', fontSize: 14 }}>{live ? words.left(v.daysLeft) : words.day(v.closes)}</span>
          {live && <span style={{ ...quiet, display: 'block' }}>{t('opportunities.closes', { day: words.day(v.closes) })}</span>}
        </span>
      </button>
      {open && <Details view={v} onSaved={onSaved} />}
    </div>
  );
}

function Details({ view: v, onSaved }: { view: OpportunityView; onSaved: () => Promise<void> }) {
  const { t } = useTranslation();
  const { save, busy, alert } = useSave(onSaved);
  const [box, setBox] = useState<Box | null>(null);
  const drafts = useStore((s) => s.answerDrafts);
  const setDraft = useStore((s) => s.setAnswerDraft);
  const live = v.phase === 'open';
  const editable = live || v.phase === 'missed';
  const draftKey = `opportunity:${v.id}:${box}`;
  const send = async () => {
    const text = (drafts[draftKey] ?? '').trim();
    if (!box || !text) return;
    if (await save({ id: v.id, [box]: text })) { setDraft(draftKey, ''); setBox(null); }
  };
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8, padding: '8px 9px', boxShadow: 'inset 0 1px 0 var(--cth-ink-100)' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap', fontSize: 12 }}>
        {editable && <label style={{ display: 'flex', alignItems: 'center', gap: 6 }}>{t('opportunities.closesLabel')}<DayInput value={v.closes} disabled={busy} onCommit={(closes) => save({ id: v.id, closes })} /></label>}
        {v.kind && <span>{v.kind}</span>}
        {v.project && <span>{v.project}</span>}
        {v.url && <button style={linkButton} title={v.url} onClick={() => void window.cth.openExternal(v.url!)}>{t('opportunities.openLink')}</button>}
      </div>
      {v.notes && <div dir="auto" style={{ fontSize: 13, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{v.notes}</div>}
      {v.outcome && <div dir="auto" style={{ fontSize: 13, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{v.outcome.kind === 'submitted' ? v.outcome.proof : v.outcome.reason}</div>}
      {v.steps.map((s) => <StepRow key={s.id} step={s} opportunityId={v.id} live={live} busy={busy} save={save} />)}
      {live && <AddStep opportunityId={v.id} closes={v.closes} busy={busy} save={save} />}
      {alert}
      {box ? (
        <AnswerBox
          key={box}
          value={drafts[draftKey] ?? ''}
          onChange={(text) => setDraft(draftKey, text)}
          onSend={() => void send()}
          onCancel={() => setBox(null)}
          busy={busy}
          placeholder={t(`opportunities.${box}Placeholder`)}
          sendLabel={t(`opportunities.${box}Send`)}
          busyLabel={t('opportunities.saving')}
          autoFocus
        >
          <button style={linkButton} onClick={() => setBox(null)}>{t('opportunities.cancel')}</button>
        </AnswerBox>
      ) : (
        <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
          {editable && <PixelButton variant="primary" size="sm" onClick={() => setBox('submitted')}>{t('opportunities.markSubmitted')}</PixelButton>}
          {live && <button style={linkButton} onClick={() => setBox('skipped')}>{t('opportunities.skip')}</button>}
          {!editable && <button style={linkButton} disabled={busy} onClick={() => void save({ id: v.id, reopen: true })}>{t('opportunities.reopen')}</button>}
        </div>
      )}
    </div>
  );
}

function StepRow({ step: s, opportunityId, live, busy, save }: { step: StepView; opportunityId: string; live: boolean; busy: boolean; save: Save }) {
  const { t } = useTranslation();
  const words = useWords();
  const openTaskDetail = useStore((st) => st.openTaskDetail);
  const change = (fields: { done?: boolean; due?: string; remove?: boolean }) => save({ id: opportunityId, steps: [{ id: s.id, ...fields }] });
  const title: CSSProperties = { fontSize: 13, overflowWrap: 'anywhere', textDecoration: s.done ? 'line-through' : undefined, color: s.done ? 'var(--cth-ink-500)' : 'var(--cth-ink-900)' };
  return (
    <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8 }}>
      <input
        type="checkbox"
        aria-label={s.title}
        checked={s.done}
        // A step with a card is done when the card closes.
        disabled={!live || busy || !!s.cardId}
        onChange={(e) => void change({ done: e.target.checked })}
        style={{ margin: '3px 0 0' }}
      />
      <div style={{ flex: 1, minWidth: 0 }}>
        {s.cardId
          ? <button onClick={() => openTaskDetail(s.cardId!)} style={{ ...linkButton, ...title, textDecoration: s.done ? 'underline line-through' : 'underline' }}>{s.title}</button>
          : <span style={title}>{s.title}</span>}
        <div style={{ ...quiet, display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <span>{words.holder(s.holder)}</span>
          {!s.done && <span>{words.left(s.daysLeft)}</span>}
          {live && s.problem && <span style={chip(s.problem === 'late' ? RISK_COLOR.late : RISK_COLOR.atRisk)}>{t(`opportunities.problem.${s.problem}`)}</span>}
          {s.sharedWith.length > 0 && <span>{t('opportunities.sharedWith', { titles: s.sharedWith.join(', ') })}</span>}
        </div>
      </div>
      {live && !s.done
        ? <DayInput value={s.due} label={t('opportunities.stepDue')} disabled={busy} onCommit={(due) => change({ due })} />
        : <span style={quiet}>{words.day(s.due)}</span>}
      {live && !s.done && <button style={linkButton} disabled={busy} aria-label={t('opportunities.removeStep', { step: s.title })} title={t('opportunities.removeStep', { step: s.title })} onClick={() => void change({ remove: true })}>×</button>}
    </div>
  );
}

/** Commits on blur or Enter: a date typed digit by digit passes through valid wrong years. */
function DayInput({ value, label, disabled, onCommit }: { value: string; label?: string; disabled: boolean; onCommit: (day: string) => Promise<boolean> }) {
  const [draft, setDraft] = useState<string | null>(null);
  const commit = async () => {
    if (draft && draft !== value) await onCommit(draft);
    setDraft(null);
  };
  return (
    <input
      type="date"
      aria-label={label}
      value={draft ?? value}
      disabled={disabled}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={() => void commit()}
      onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }}
      style={{ ...field, fontSize: 12, padding: '2px 4px', flexShrink: 0 }}
    />
  );
}

function AddStep({ opportunityId, closes, busy, save }: { opportunityId: string; closes: string; busy: boolean; save: Save }) {
  const { t } = useTranslation();
  const words = useWords();
  const rtl = useRtl();
  const [title, setTitle] = useState('');
  const [owner, setOwner] = useState<StepOwner>('human');
  const [due, setDue] = useState('');
  const add = async () => {
    if (!title.trim()) return;
    if (await save({ id: opportunityId, steps: [{ title, owner, ...(due ? { due } : {}) }] })) { setTitle(''); setDue(''); }
  };
  return (
    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
      <input
        dir={rtl ? 'auto' : undefined}
        value={title}
        placeholder={t('opportunities.stepPlaceholder')}
        onChange={(e) => setTitle(e.target.value)}
        onKeyDown={(e) => { if (!isComposingKey(e) && e.key === 'Enter') void add(); }}
        style={{ ...field, flex: '1 1 160px' }}
      />
      <select aria-label={t('opportunities.stepOwner')} value={owner} onChange={(e) => setOwner(e.target.value as StepOwner)} style={field}>
        <option value="human">{words.holder('human')}</option>
        <option value="camp">{words.holder('camp')}</option>
      </select>
      <input type="date" aria-label={t('opportunities.stepDue')} max={closes} value={due} onChange={(e) => setDue(e.target.value)} style={field} />
      <PixelButton size="sm" disabled={busy || !title.trim()} onClick={() => void add()}>{t('opportunities.addStep')}</PixelButton>
    </div>
  );
}

function AddForm({ onClose, onSaved }: { onClose: () => void; onSaved: () => Promise<void> }) {
  const { t } = useTranslation();
  const rtl = useRtl();
  const { save, busy, alert } = useSave(onSaved);
  const [title, setTitle] = useState('');
  const [closes, setCloses] = useState('');
  const [url, setUrl] = useState('');
  const ready = !!title.trim() && !!closes;
  const add = async () => {
    if (ready && await save({ title, closes, ...(url.trim() ? { url } : {}) })) onClose();
  };
  return (
    <div
      style={{ display: 'flex', flexDirection: 'column', gap: 8, padding: 9, background: 'var(--cth-paper-100)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)' }}
      onKeyDown={(e) => { if (!isComposingKey(e) && e.key === 'Escape') onClose(); }}
    >
      <input autoFocus dir={rtl ? 'auto' : undefined} value={title} placeholder={t('opportunities.titlePlaceholder')} onChange={(e) => setTitle(e.target.value)} style={field} />
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12 }}>{t('opportunities.closesLabel')}<input type="date" value={closes} onChange={(e) => setCloses(e.target.value)} style={field} /></label>
        <input value={url} placeholder={t('opportunities.linkPlaceholder')} onChange={(e) => setUrl(e.target.value)} style={{ ...field, flex: '1 1 160px' }} />
      </div>
      {alert}
      <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
        <PixelButton variant="primary" size="sm" disabled={!ready || busy} onClick={() => void add()}>{busy ? t('opportunities.saving') : t('opportunities.save')}</PixelButton>
        <button style={linkButton} onClick={onClose}>{t('opportunities.cancel')}</button>
      </div>
    </div>
  );
}
