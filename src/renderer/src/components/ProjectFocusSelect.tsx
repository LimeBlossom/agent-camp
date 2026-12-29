/** Title-bar project focus: the pool starts this project's cards first; other projects still run when no focus card fits. */
import { useEffect, useRef, useState } from 'react';

const POLL_MS = 5_000;
const NO_FOCUS = '';

export function ProjectFocusSelect() {
  /** Null until the saved focus has been read, which is shown as loading, never as "No focus". */
  const [state, setState] = useState<{ focus: string | null; projects: string[]; note?: string } | null>(null);
  const [error, setError] = useState('');
  const pullRef = useRef<() => void>(() => {});

  useEffect(() => {
    let alive = true;
    const pull = (): void => {
      void window.cth.projectFocus().then((next) => { if (alive && next) setState(next); }).catch(() => { /* keep the last reading */ });
    };
    pullRef.current = pull;
    pull();
    const t = setInterval(pull, POLL_MS);
    return () => { alive = false; clearInterval(t); };
  }, []);

  const choose = (value: string): void => {
    if (!state) return;
    const project = value === NO_FOCUS ? null : value;
    const failed = (why: string): void => { setError(why); pullRef.current(); };
    setState({ ...state, focus: project, note: undefined });
    setError('');
    void window.cth.setProjectFocus(project)
      .then((r) => { if (!r.ok) failed(r.error ?? 'Focus not changed'); else pullRef.current(); })
      .catch(() => failed('Focus not changed'));
  };
  return (
    <label
      className="cth-titlebar-nodrag cth-tip"
      title="Project focus: the pool starts this project's cards first. Other projects still run when no focus card fits an idle worker."
      style={{ fontFamily: 'var(--cth-font-ui)', fontSize: 13, color: 'var(--cth-ink-500)', display: 'inline-flex', gap: 6, alignItems: 'center' }}
    >
      focus
      <select value={state?.focus ?? NO_FOCUS} disabled={!state} onChange={(e) => choose(e.target.value)} style={{ fontSize: 13 }}>
        <option value={NO_FOCUS}>{state ? 'No focus' : 'Loading...'}</option>
        {state?.projects.map((p) => <option key={p} value={p}>{p}</option>)}
      </select>
      {(error || state?.note) && <span role="alert" style={{ color: 'var(--cth-warn)' }}>{error || state?.note}</span>}
    </label>
  );
}
