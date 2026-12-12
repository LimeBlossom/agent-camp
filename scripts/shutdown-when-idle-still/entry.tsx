import { createRoot } from 'react-dom/client';
import { RestartPendingBanner, RestartWhenIdleButton, ShutdownWhenIdleButton } from '@/components/RestartPendingBanner';

// Mounts the real title-bar controls and banner with a stubbed preload bridge. ?mode=idle shows the
// two buttons; ?mode=pending shows the shutdown switch held on two workers, with its Cancel.
const mode = new URLSearchParams(location.search).get('mode') ?? 'idle';
const pending = mode === 'pending'
  ? {
    since: '2026-12-06T05:00:00.000Z', by: 'lime', kind: 'shutdown', inFlight: ['card-2013'],
    working: [
      { agentId: 'charmander', cards: ['card-2013'], why: 'doing card' },
      { agentId: 'bulbasaur-muek49ok', cards: [], why: 'mid-turn' }
    ]
  }
  : null;
(window as unknown as { cth: unknown }).cth = {
  restartPending: async () => pending,
  onRestartPending: () => () => {},
  setRestartPending: async () => ({ ok: true })
};
createRoot(document.getElementById('root')!).render(
  <div style={{ width: 960, background: 'var(--cth-paper-100)', padding: 12, display: 'flex', flexDirection: 'column', gap: 12 }}>
    <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
      <RestartWhenIdleButton />
      <ShutdownWhenIdleButton />
    </div>
    <RestartPendingBanner />
  </div>
);
