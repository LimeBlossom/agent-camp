/**
 * Hive host status (card task-20261213-hive-utility-process). The hive backend runs in its own process; when it is
 * down (restarting after a crash or hang) or failed (crash loop, waiting for a manual restart) the hive is not
 * answering, so say so instead of letting hive calls look like a frozen app. Renders nothing while the host is up.
 */
import { useEffect, useState } from 'react';
import { Icon } from '@/components/Icon';

type HostStatus = { state: string; [k: string]: unknown };

export function HiveHostBanner(): JSX.Element | null {
  const [status, setStatus] = useState<HostStatus | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    void window.cth.hiveHostStatus().then((s) => { if (live) setStatus(s); }).catch(() => { /* older main */ });
    const off = window.cth.onHiveHostStatus((s) => setStatus(s));
    return () => { live = false; off(); };
  }, []);
  if (!status || (status.state !== 'down' && status.state !== 'failed')) return null;
  const failed = status.state === 'failed';
  const restart = (): void => {
    setBusy(true);
    void window.cth.hiveHostRestart().finally(() => setBusy(false));
  };
  const buttonStyle: React.CSSProperties = {
    padding: '3px 10px 1px',
    background: 'var(--cth-mint-light, #d0f0e0)',
    boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)',
    fontFamily: 'var(--cth-font-ui)', fontSize: 12,
    color: 'var(--cth-ink-900)', cursor: 'pointer', border: 'none'
  };
  return (
    <div role="status" style={{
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
        <span style={{ fontSize: 13, color: 'var(--cth-ink-900)', fontWeight: 600 }}>
          {failed ? 'The hive stopped' : 'The hive is restarting'}
        </span>
      </div>
      <span style={{ fontSize: 12, lineHeight: '16px', color: 'var(--cth-ink-700)' }}>
        {failed
          ? 'Its process kept crashing, so Camp stopped restarting it. Windows still work; agents and the board wait until it is back.'
          : 'Its process stopped answering. Camp is starting it again; windows keep working meanwhile.'}
      </span>
      {failed && (
        <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
          <button onClick={restart} disabled={busy} style={buttonStyle}>{busy ? 'starting...' : 'restart the hive'}</button>
        </div>
      )}
    </div>
  );
}
