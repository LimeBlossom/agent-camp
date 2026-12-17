import { useEffect, useState } from 'react';
import { PixelButton } from './PixelButton';

function useMergeOnly(): boolean {
  const [on, setOn] = useState(false);
  useEffect(() => {
    let live = true;
    void window.cth.mergeOnly?.().then((v) => { if (live) setOn(v); });
    const off = window.cth.onMergeOnly?.((v) => setOn(v));
    return () => { live = false; off?.(); };
  }, []);
  return on;
}

/** Shown under the title bar while merge-only holds every fresh todo card. */
export function MergeOnlyBanner() {
  const on = useMergeOnly();
  if (!on) return null;
  return (
    <div role="status" data-testid="merge-only-banner" style={{
      background: 'var(--cth-peach)',
      boxShadow: 'inset 0 0 0 1.5px var(--cth-ink-500), inset 0 0 0 4px var(--cth-coral)',
      padding: '8px 12px',
      display: 'flex', alignItems: 'center', gap: 12,
      color: 'var(--cth-ink-900)'
    }}>
      <span style={{ fontFamily: 'var(--cth-font-display)', fontSize: 8, lineHeight: '12px', textTransform: 'uppercase', whiteSpace: 'nowrap' }}>Merge only</span>
      <span style={{ fontFamily: 'var(--cth-font-ui)', fontSize: 13, lineHeight: '18px', flex: 1, minWidth: 0 }}>
        New work is paused. Cards with a branch, review or send-back still run so the merge queue can clear.
      </span>
      <PixelButton variant="secondary" size="sm" onClick={() => { void window.cth.setMergeOnly(false); }}>Resume new work</PixelButton>
    </div>
  );
}

/** Title-bar control: pause new work and only clear the merge queue. Hidden while the banner is up. */
export function MergeOnlyButton() {
  const on = useMergeOnly();
  const label = 'Merge only';
  if (on) return null;
  return (
    <button
      className="cth-titlebar-nodrag cth-tip"
      onClick={() => { void window.cth.setMergeOnly(true); }}
      data-tip="Pause new work: no fresh todo card starts until you resume; the merge queue keeps clearing"
      aria-label={label}
      style={{
        display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
        height: 28, padding: '0 8px',
        background: 'var(--cth-paper-100)',
        boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)',
        border: 'none', borderRadius: 2, cursor: 'pointer',
        color: 'var(--cth-ink-900)', fontFamily: 'var(--cth-font-ui)', fontSize: 13, lineHeight: 1
      }}
    >{label}</button>
  );
}
