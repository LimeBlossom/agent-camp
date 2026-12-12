/** Title-bar project focus: the pool starts this project's cards first; other projects still run when no focus card fits. */
import { useEffect, useState } from 'react';

const POLL_MS = 5_000;
const NO_FOCUS = '';

export function ProjectFocusSelect() {
  const [state, setState] = useState<{ focus: string | null; projects: string[] } | null>(null);

  useEffect(() => {
    let alive = true;
    const pull = (): void => {
      void window.cth.projectFocus().then((next) => { if (alive) setState(next); }).catch(() => { /* keep the last reading */ });
    };
    pull();
    const t = setInterval(pull, POLL_MS);
    return () => { alive = false; clearInterval(t); };
  }, []);

  if (!state) return null;
  const choose = (value: string): void => {
    const project = value === NO_FOCUS ? null : value;
    setState({ ...state, focus: project });
    void window.cth.setProjectFocus(project).catch(() => { /* the next poll shows the real value */ });
  };
  return (
    <label
      className="cth-titlebar-nodrag cth-tip"
      title="Project focus: the pool starts this project's cards first. Other projects still run when no focus card fits an idle worker."
      style={{ fontFamily: 'var(--cth-font-ui)', fontSize: 13, color: 'var(--cth-ink-500)', display: 'inline-flex', gap: 6, alignItems: 'center' }}
    >
      focus
      <select value={state.focus ?? NO_FOCUS} onChange={(e) => choose(e.target.value)} style={{ fontSize: 13 }}>
        <option value={NO_FOCUS}>No focus</option>
        {state.projects.map((p) => <option key={p} value={p}>{p}</option>)}
      </select>
    </label>
  );
}
