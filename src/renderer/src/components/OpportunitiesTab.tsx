import { useCallback, useEffect, useState, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import { useStore } from '@/store/store';
import { useRtl } from '@/i18n/useDirection';
import { isComposingKey } from '@shared/imeGuard';
import { STEP_OWNERS, UNKNOWN_CLOSES, type OpportunityChange, type OpportunityRisk, type OpportunityTaskRequest, type OpportunityView, type StepChange, type StepOwner, type StepView } from '@shared/opportunities';
import { AnswerBox } from './AnswerBox';
import { PixelButton } from './PixelButton';

const POLL_MS = 5000;

type Box = 'submitted' | 'skipped' | 'related';
type Save = (change: OpportunityChange) => Promise<boolean>;
type Start = (request: OpportunityTaskRequest) => Promise<boolean>;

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
        ? <EntryForm onClose={() => setAdding(false)} onSaved={refresh} />
        : <div><PixelButton size="sm" onClick={() => setAdding(true)}>{t('opportunities.add')}</PixelButton></div>}
      {error && <div role="alert" style={{ fontSize: 12, color: 'var(--cth-danger, #b42318)' }}>{t('opportunities.loadError', { error })}</div>}
      {views && !open.length && <div style={{ ...quiet, padding: '16px 4px' }}>{t('opportunities.empty')}</div>}
      {open.map(row)}
      {ended.length > 0 && <div style={{ ...quiet, marginTop: 8 }}>{t('opportunities.ended')}</div>}
      {ended.map(row)}
    </div>
  );
}

/** Sends one change or task start at a time; keeps the refusal to show beside the control that caused it. */
function useSave(onSaved: () => Promise<void>) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const send = async (call: () => Promise<{ ok: boolean; error?: string }>) => {
    if (busy) return false;
    setBusy(true);
    setError('');
    let ok = false;
    try {
      const res = await call();
      ok = res.ok;
      if (!res.ok) setError(res.error ?? '');
      else await onSaved();
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    setBusy(false);
    return ok;
  };
  const save: Save = (change) => send(() => window.cth.hiveSaveOpportunity(change));
  const start: Start = (request) => send(() => window.cth.hiveStartOpportunityTask(request));
  const alert = error ? <div role="alert" style={{ fontSize: 12, color: 'var(--cth-danger, #b42318)' }}>{error}</div> : null;
  return { save, start, busy, alert };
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
          <span style={{ display: 'block', fontSize: 14 }}>{live ? words.left(v.daysLeft) : words.day(v.day)}</span>
          {(live || !v.closes) && <span style={{ ...quiet, display: 'block' }}>{t(v.closes ? 'opportunities.closes' : 'opportunities.target', { day: words.day(v.day) })}</span>}
        </span>
      </button>
      {open && <Details view={v} onSaved={onSaved} />}
    </div>
  );
}

function Details({ view: v, onSaved }: { view: OpportunityView; onSaved: () => Promise<void> }) {
  const { t } = useTranslation();
  const { save, start, busy, alert } = useSave(onSaved);
  const [box, setBox] = useState<Box | null>(null);
  const drafts = useStore((s) => s.answerDrafts);
  const [editing, setEditing] = useState(false);
  const setDraft = useStore((s) => s.setAnswerDraft);
  const live = v.phase === 'open';
  const editable = live || v.phase === 'missed';
  const unfinished = v.steps.filter((s) => !s.done);
  const draftKey = `opportunity:${v.id}:${box}`;
  const noteOptional = box === 'submitted';
  const outcomeText = v.outcome?.kind === 'submitted' ? v.outcome.proof : v.outcome?.reason;
  const send = async () => {
    const text = (drafts[draftKey] ?? '').trim();
    if (!box || (!text && !noteOptional)) return;
    if (await (box === 'related' ? start({ opportunityId: v.id, note: text }) : save({ id: v.id, [box]: text }))) { setDraft(draftKey, ''); setBox(null); }
  };
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8, padding: '8px 9px', boxShadow: 'inset 0 1px 0 var(--cth-ink-100)' }}>
      {editing ? <EntryForm view={v} onClose={() => setEditing(false)} onSaved={onSaved} /> : <>
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap', fontSize: 12 }}>
          {editable && !v.closes && <label style={{ display: 'flex', alignItems: 'center', gap: 6 }}>{t('opportunities.targetLabel')}<DayInput value={v.day} disabled={busy} onCommit={(decideBy) => save({ id: v.id, decideBy })} /></label>}
          {editable && <label style={{ display: 'flex', alignItems: 'center', gap: 6 }}>{t('opportunities.closesLabel')}<DayInput value={v.closes ?? ''} disabled={busy} onCommit={(closes) => save({ id: v.id, closes })} /></label>}
          {v.kind && <span>{v.kind}</span>}
          {v.project && <span>{v.project}</span>}
          {v.url && <button style={linkButton} title={v.url} onClick={() => void window.cth.openExternal(v.url!)}>{t('opportunities.openLink')}</button>}
        </div>
        {v.notes && <div dir="auto" style={{ fontSize: 13, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{v.notes}</div>}
      </>}
      {outcomeText && <div dir="auto" style={{ fontSize: 13, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{outcomeText}</div>}
      {v.steps.map((s) => <StepRow key={s.id} step={s} opportunityId={v.id} live={live} editable={editable} busy={busy} save={save} start={start} />)}
      {live && <AddStep opportunityId={v.id} lastDay={v.day} busy={busy} save={save} />}
      {alert}
      {box === 'submitted' && unfinished.length > 0 && <div role="status" style={{ fontSize: 12, color: 'var(--cth-ink-900)' }}><span style={chip(RISK_COLOR.atRisk)}>{t('opportunities.stillOpen')}</span> {unfinished.map((s) => s.title).join(', ')}</div>}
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
          allowEmpty={noteOptional}
          busyLabel={t('opportunities.saving')}
          autoFocus
        >
          <button style={linkButton} onClick={() => setBox(null)}>{t('opportunities.cancel')}</button>
        </AnswerBox>
      ) : (
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
          {editable && <PixelButton variant="primary" size="sm" onClick={() => setBox('submitted')}>{t('opportunities.markSubmitted')}</PixelButton>}
          {live && <PixelButton variant="secondary" size="sm" onClick={() => setBox('related')}>{t('opportunities.startRelated')}</PixelButton>}
          {live && <button style={linkButton} onClick={() => setBox('skipped')}>{t('opportunities.skip')}</button>}
          {editable && !editing && <button style={linkButton} onClick={() => setEditing(true)}>{t('opportunities.edit')}</button>}
          {!editable && <button style={linkButton} disabled={busy} onClick={() => void save({ id: v.id, reopen: true })}>{t('opportunities.reopen')}</button>}
        </div>
      )}
    </div>
  );
}

function StepRow({ step: s, opportunityId, live, editable, busy, save, start }: { step: StepView; opportunityId: string; live: boolean; editable: boolean; busy: boolean; save: Save; start: Start }) {
  const { t } = useTranslation();
  const words = useWords();
  const openTaskDetail = useStore((st) => st.openTaskDetail);
  const [editing, setEditing] = useState(false);
  const change = (fields: Omit<StepChange, 'id'>) => save({ id: opportunityId, steps: [{ id: s.id, ...fields }] });
  const title: CSSProperties = { fontSize: 13, overflowWrap: 'anywhere', textDecoration: s.done ? 'line-through' : undefined, color: s.done ? 'var(--cth-ink-500)' : 'var(--cth-ink-900)' };
  if (editing) return <StepForm step={s} busy={busy} change={change} onClose={() => setEditing(false)} />;
  return (
    <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8 }}>
      <input
        type="checkbox"
        aria-label={s.title}
        checked={s.done}
        // A step with a card is done when the card closes. Unticking it unlinks that card.
        disabled={!live || busy || (!!s.cardId && !s.done)}
        title={s.cardId && s.done ? t('opportunities.untickHint') : undefined}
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
          {live && s.startable && <button style={linkButton} disabled={busy} aria-label={t('opportunities.startStep', { step: s.title })} title={t('opportunities.startStep', { step: s.title })} onClick={() => void start({ opportunityId, stepId: s.id })}>{t('opportunities.startTask')}</button>}
        </div>
      </div>
      {live && !s.done
        ? <DayInput value={s.due} label={t('opportunities.stepDue')} disabled={busy} onCommit={(due) => change({ due })} />
        : <span style={quiet}>{words.day(s.due)}</span>}
      {editable && <button style={{ ...linkButton, textDecoration: 'none', fontSize: 15, padding: '0 4px' }} disabled={busy} aria-label={t('opportunities.editStep', { step: s.title })} title={t('opportunities.editStep', { step: s.title })} onClick={() => setEditing(true)}>✎</button>}
    </div>
  );
}

/** Every field of one step. Sends only what changed; the old card's tick goes with the old card. */
function StepForm({ step: s, busy, change, onClose }: { step: StepView; busy: boolean; change: (fields: Omit<StepChange, 'id'>) => Promise<boolean>; onClose: () => void }) {
  const { t } = useTranslation();
  const words = useWords();
  const rtl = useRtl();
  // The values the form opened with: a poll that moves `s` underneath must not count as Lime's edit.
  const [was] = useState(s);
  const [title, setTitle] = useState(s.title);
  const [owner, setOwner] = useState<StepOwner>(s.owner);
  const [due, setDue] = useState(s.due);
  const [cardId, setCardId] = useState(s.cardId ?? '');
  const done = async (ok: Promise<boolean>) => { if (await ok) onClose(); };
  const send = () => {
    const fields = {
      ...(title.trim() !== was.title ? { title } : {}),
      ...(owner !== was.owner ? { owner } : {}),
      ...(due !== was.due ? { due } : {}),
      ...(cardId.trim() !== (was.cardId ?? '') ? { cardId: cardId.trim() } : {})
    };
    if (Object.keys(fields).length) void done(change(fields));
    else onClose();
  };
  return (
    <div
      style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center', padding: 6, background: 'var(--cth-paper-100)' }}
      onKeyDown={(e) => {
        if (isComposingKey(e)) return;
        if (e.key === 'Escape') onClose();
        if (e.key === 'Enter' && e.target instanceof HTMLInputElement) send();
      }}
    >
      <input autoFocus dir={rtl ? 'auto' : undefined} value={title} aria-label={t('opportunities.stepPlaceholder')} onChange={(e) => setTitle(e.target.value)} style={{ ...field, flex: '1 1 100%' }} />
      <select value={owner} aria-label={t('opportunities.stepOwner')} onChange={(e) => setOwner(e.target.value as StepOwner)} style={field}>
        {STEP_OWNERS.map((o) => <option key={o} value={o}>{words.holder(o)}</option>)}
      </select>
      <input type="date" value={due} aria-label={t('opportunities.stepDue')} onChange={(e) => setDue(e.target.value)} style={field} />
      <input value={cardId} dir="ltr" placeholder={t('opportunities.cardPlaceholder')} aria-label={t('opportunities.cardPlaceholder')} onChange={(e) => setCardId(e.target.value)} style={{ ...field, flex: '1 1 180px' }} />
      <PixelButton size="sm" disabled={!title.trim() || busy} onClick={send}>{t('opportunities.saveEdit')}</PixelButton>
      <button style={linkButton} onClick={onClose}>{t('opportunities.cancel')}</button>
      <button style={{ ...linkButton, marginInlineStart: 'auto' }} disabled={busy} aria-label={t('opportunities.removeStep', { step: s.title })} onClick={() => void done(change({ remove: true }))}>{t('opportunities.remove')}</button>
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

function AddStep({ opportunityId, lastDay, busy, save }: { opportunityId: string; lastDay: string; busy: boolean; save: Save }) {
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
      <input type="date" aria-label={t('opportunities.stepDue')} max={lastDay} value={due} onChange={(e) => setDue(e.target.value)} style={field} />
      <PixelButton size="sm" disabled={busy || !title.trim()} onClick={() => void add()}>{t('opportunities.addStep')}</PixelButton>
    </div>
  );
}

/** Adds an entry, or edits `view`. Editing sends only what changed; an emptied link, project or note is removed. */
function EntryForm({ view: v, onClose, onSaved }: { view?: OpportunityView; onClose: () => void; onSaved: () => Promise<void> }) {
  const { t } = useTranslation();
  const rtl = useRtl();
  const { save, busy, alert } = useSave(onSaved);
  // Frozen at open, as in StepForm. `day` is the closing day, or Camp's target when none is published.
  const [was] = useState({ title: v?.title ?? '', day: v?.day ?? '', url: v?.url ?? '', project: v?.project ?? '', notes: v?.notes ?? '' });
  const [draft, setDraft] = useState(was);
  const wasUndated = !!v && !v.closes;
  const [undated, setUndated] = useState(wasUndated);
  const set = (key: keyof typeof was) => (e: { target: { value: string } }) => setDraft((d) => ({ ...d, [key]: e.target.value }));
  const ready = !!draft.title.trim() && !!draft.day;
  const send = async () => {
    if (!ready) return;
    const { day, ...texts } = Object.fromEntries(Object.entries(draft).filter(([k, value]) => value.trim() !== was[k as keyof typeof was]));
    const dated = day !== undefined || undated !== wasUndated
      ? (undated ? { closes: UNKNOWN_CLOSES, decideBy: draft.day } : { closes: draft.day })
      : {};
    const changed = { ...texts, ...dated };
    if (!Object.keys(changed).length || await save({ ...(v ? { id: v.id } : {}), ...changed })) onClose();
  };
  return (
    <div
      style={{ display: 'flex', flexDirection: 'column', gap: 8, padding: 9, background: 'var(--cth-paper-100)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)' }}
      onKeyDown={(e) => { if (!isComposingKey(e) && e.key === 'Escape') onClose(); }}
    >
      <input autoFocus dir={rtl ? 'auto' : undefined} value={draft.title} placeholder={t('opportunities.titlePlaceholder')} aria-label={t('opportunities.titlePlaceholder')} onChange={set('title')} style={field} />
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12 }}>{t(undated ? 'opportunities.targetLabel' : 'opportunities.closesLabel')}<input type="date" value={draft.day} onChange={set('day')} style={field} /></label>
        <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12 }}><input type="checkbox" checked={undated} onChange={(e) => setUndated(e.target.checked)} style={{ margin: 0 }} />{t('opportunities.noClosingDate')}</label>
        <input value={draft.url} placeholder={t('opportunities.linkPlaceholder')} aria-label={t('opportunities.linkPlaceholder')} onChange={set('url')} style={{ ...field, flex: '1 1 160px' }} />
        {v && <input dir={rtl ? 'auto' : undefined} value={draft.project} placeholder={t('opportunities.projectPlaceholder')} aria-label={t('opportunities.projectPlaceholder')} onChange={set('project')} style={{ ...field, flex: '1 1 120px' }} />}
      </div>
      {v && <textarea dir="auto" rows={3} value={draft.notes} placeholder={t('opportunities.notesPlaceholder')} aria-label={t('opportunities.notesPlaceholder')} onChange={set('notes')} style={{ ...field, resize: 'vertical' }} />}
      {alert}
      <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
        <PixelButton variant="primary" size="sm" disabled={!ready || busy} onClick={() => void send()}>{busy ? t('opportunities.saving') : t(v ? 'opportunities.saveEdit' : 'opportunities.save')}</PixelButton>
        <button style={linkButton} onClick={onClose}>{t('opportunities.cancel')}</button>
      </div>
    </div>
  );
}
