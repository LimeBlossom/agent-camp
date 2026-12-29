/** Title-bar switch per project: Camp starts and resumes nothing on a card of a project that is off. */
import { useEffect, useRef, useState } from 'react';
import { switchSummary, type ProjectSwitchChange, type ProjectSwitchState } from '../../../shared/projectSwitches';

const POLL_MS = 5_000;
/** Buttons need their own face: the browser's stays light on the dark theme. */
const BUTTON = { background: 'var(--cth-cream-200)', border: '1px solid var(--cth-ink-300)', borderRadius: 4, padding: '2px 8px', fontSize: 13, cursor: 'pointer' } as const;

/** The list itself, apart from how it is loaded and opened. */
export function ProjectSwitchList({ state, error, onChange }: { state: ProjectSwitchState; error: string; onChange: (c: ProjectSwitchChange) => void }) {
  const fault = error || state.fault;
  return (
    <div style={{ minWidth: 260, maxHeight: '70vh', overflowY: 'auto', padding: 8, background: 'var(--cth-paper-100)', color: 'var(--cth-ink-900)', border: '1px solid var(--cth-ink-300)', borderRadius: 6, display: 'flex', flexDirection: 'column', gap: 4 }}>
      {fault && <span role="alert" style={{ color: 'var(--cth-warn)', maxWidth: 320 }}>{fault}</span>}
      <button type="button" onClick={() => onChange({ allOn: true })} style={{ ...BUTTON, alignSelf: 'flex-start' }}>All on</button>
      {state.projects.map((p) => (
        <div key={p} style={{ display: 'flex', gap: 12, justifyContent: 'space-between', alignItems: 'center' }}>
          <label style={{ display: 'inline-flex', gap: 6, alignItems: 'center' }}>
            <input type="checkbox" role="switch" checked={!state.holdAll && !state.off.includes(p)} disabled={state.holdAll} onChange={(e) => onChange({ project: p, on: e.target.checked })} />
            {p}
          </label>
          <button type="button" onClick={() => onChange({ only: p })} style={BUTTON}>Only this one</button>
        </div>
      ))}
    </div>
  );
}

export function ProjectSwitchMenu() {
  const [state, setState] = useState<ProjectSwitchState | null>(null);
  const [open, setOpen] = useState(false);
  const [error, setError] = useState('');
  const boxRef = useRef<HTMLSpanElement>(null);
  const pullRef = useRef<() => void>(() => {});

  useEffect(() => {
    let alive = true;
    const pull = (): void => {
      void window.cth.projectSwitches().then((next) => { if (alive && next) setState(next); }).catch(() => { /* keep the last reading */ });
    };
    pullRef.current = pull;
    pull();
    const t = setInterval(pull, POLL_MS);
    return () => { alive = false; clearInterval(t); };
  }, []);

  useEffect(() => {
    if (!open) return;
    const away = (e: Event): void => { if (!boxRef.current?.contains(e.target as Node)) setOpen(false); };
    const key = (e: KeyboardEvent): void => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('pointerdown', away);
    document.addEventListener('keydown', key);
    return () => { document.removeEventListener('pointerdown', away); document.removeEventListener('keydown', key); };
  }, [open]);

  const change = (c: ProjectSwitchChange): void => {
    setError('');
    void window.cth.setProjectSwitch(c)
      .then((r) => { if (!r.ok) setError(r.error ?? 'Switch not changed'); })
      .catch(() => setError('Switch not changed'))
      .finally(() => pullRef.current());
  };

  const summary = state ? switchSummary(state) : '';
  const warn = !!(summary || state?.fault);
  return (
    <span ref={boxRef} className="cth-titlebar-nodrag" style={{ position: 'relative', fontFamily: 'var(--cth-font-ui)', fontSize: 13 }}>
      <button type="button" aria-expanded={open} disabled={!state} onClick={() => setOpen(!open)} style={{ ...BUTTON, color: warn ? 'var(--cth-warn)' : 'var(--cth-ink-500)' }}>
        {summary || (state?.fault ? 'projects: fault' : 'projects')}
      </button>
      {open && state && (
        <div style={{ position: 'absolute', top: '100%', left: 0, marginTop: 4, zIndex: 1000 }}>
          <ProjectSwitchList state={state} error={error} onChange={change} />
        </div>
      )}
    </span>
  );
}
