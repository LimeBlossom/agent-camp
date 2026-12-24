/** Says once that the theme pack named in config did not load (card 692). */
import { useStore } from '@/store/store';
import { Icon } from '@/components/Icon';

export function ThemePackBanner(): JSX.Element | null {
  const id = useStore((s) => s.themePackProblem);
  const dismiss = useStore((s) => s.setThemePackProblem);
  // Kept, not cleared, on a theme switch: recovery gives up once per id, so switching back must show it again.
  const current = useStore((s) => s.officeTheme);
  if (!id || id !== current) return null;
  return (
    <div role="alert" style={{
      position: 'fixed', left: 16, bottom: 16, zIndex: 400,
      maxWidth: 340,
      background: 'var(--cth-cream-50)',
      boxShadow: '0 0 0 2px var(--cth-ink-900), 4px 5px 0 0 rgba(26,19,32,0.25)',
      padding: '10px 12px',
      display: 'flex', flexDirection: 'column', gap: 8,
      fontFamily: 'var(--cth-font-ui)'
    }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
        <Icon name="sparkle" />
        <span style={{ fontSize: 13, color: 'var(--cth-ink-900)', fontWeight: 600 }}>Theme pack did not load</span>
      </div>
      <span style={{ fontSize: 12, lineHeight: '16px', color: 'var(--cth-ink-700)' }}>
        &quot;{id}&quot; could not be loaded, so this is the office floor. The reason is in log.jsonl or renderer.log.
      </span>
      <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
        <button onClick={() => dismiss(null)} style={{
          padding: '3px 10px 1px', border: 'none', cursor: 'pointer',
          background: 'var(--cth-cream-200)', boxShadow: '0 0 0 2px var(--cth-ink-900)',
          fontFamily: 'var(--cth-font-ui)', fontSize: 12, color: 'var(--cth-ink-900)'
        }}>dismiss</button>
      </div>
    </div>
  );
}
