import { useEffect, useState, type ReactNode } from 'react';
import { PixelButton } from './PixelButton';
import type { CampWrapUp, RestartPendingState } from '../../../preload';
import { wrapUpBanner } from '../../../shared/campWrapUp';
import { restartHoldText, restartPendingStatus } from '../../../shared/restartPendingStatus';

function useRestartPending(): RestartPendingState | null {
  const [state, setState] = useState<RestartPendingState | null>(null);
  useEffect(() => {
    let live = true;
    void window.cth.restartPending?.().then((s) => { if (live) setState(s); });
    const off = window.cth.onRestartPending?.((s) => setState(s));
    return () => { live = false; off?.(); };
  }, []);
  return state;
}

function useCampWrapUp(): CampWrapUp | null {
  const [state, setState] = useState<CampWrapUp | null>(null);
  useEffect(() => {
    let live = true;
    void window.cth.campWrapUp?.().then((s) => { if (live) setState(s); });
    const off = window.cth.onCampWrapUp?.((s) => setState(s));
    return () => { live = false; off?.(); };
  }, []);
  return state;
}

function BannerFrame({ title, text, children }: { title: string; text: string; children?: ReactNode }) {
  return (
    <div role="status" data-testid="restart-banner" style={{
      background: 'var(--cth-coral-light)',
      boxShadow: 'inset 0 0 0 1.5px var(--cth-ink-500), inset 0 0 0 4px var(--cth-coral)',
      padding: '8px 12px',
      display: 'flex', alignItems: 'center', gap: 12,
      color: 'var(--cth-ink-900)'
    }}>
      <span style={{ fontFamily: 'var(--cth-font-display)', fontSize: 8, lineHeight: '12px', textTransform: 'uppercase', whiteSpace: 'nowrap' }}>
        {title}
      </span>
      <span style={{ fontFamily: 'var(--cth-font-ui)', fontSize: 13, lineHeight: '18px', flex: 1, minWidth: 0 }}>
        {text}
      </span>
      {children}
    </div>
  );
}

/** Shown under the title bar while a Camp restart or shutdown waits: for the floor to go idle (pending), or on a wrap-up. */
export function RestartPendingBanner() {
  const state = useRestartPending();
  const campWrapUp = useCampWrapUp();
  const wrapUp = wrapUpBanner(campWrapUp);
  const [error, setError] = useState<string | null>(null);
  const wrapUpFrame = wrapUp && (
    <BannerFrame title={wrapUp.title} text={wrapUp.text}>
      {wrapUp.cancelLabel && (
        <PixelButton variant="secondary" size="sm" onClick={() => { void window.cth.cancelClosingTime(); }}>
          {wrapUp.cancelLabel}
        </PixelButton>
      )}
    </BannerFrame>
  );
  // A fired switch is its own wrap-up, and a shutdown wrapping up is the one still waiting: one banner each.
  if (!state || (!state.firedAt && state.kind === 'shutdown' && campWrapUp?.kind === 'shutdown')) return wrapUpFrame;
  const shutdown = state.kind === 'shutdown';
  const status = restartPendingStatus(state);
  const pendingFrame = (
    <BannerFrame title={shutdown ? 'Shutdown pending' : 'Restart pending'} text={`${restartHoldText(state.phase)} ${status}${error ? ` ${error}` : ''}`}>
      {!state.firedAt && (
        <PixelButton variant="secondary" size="sm" onClick={() => {
          void window.cth.setRestartPending(false).then((r) => setError(r.ok ? null : r.error ?? 'Cancel failed.'));
        }}>
          {shutdown ? 'Cancel shutdown' : 'Cancel restart'}
        </PixelButton>
      )}
      {shutdown && !state.firedAt && !wrapUp && (
        <PixelButton variant="secondary" size="sm" onClick={() => {
          if (!window.confirm(SHUTDOWN_NOW_CONFIRM)) return;
          void window.cth.shutdownCampNow().then((r) => setError(r.ok ? null : r.error ?? 'Shutdown failed.'));
        }}>
          Shutdown now
        </PixelButton>
      )}
    </BannerFrame>
  );
  if (state.firedAt) return pendingFrame;
  return <>{wrapUpFrame}{pendingFrame}</>;
}

/** Title-bar control: restart Camp now (drain, then resume in place), the same path as restart_camp when:now. Asks first. */
export function RestartNowButton() {
  const state = useRestartPending();
  const idleTip = 'Restart Camp now: agents wrap up, then resume in place';
  const [tip, setTip] = useState(idleTip);
  const [busy, setBusy] = useState(false);
  const wrapUp = useCampWrapUp();
  // A cancelled wrap-up brings the button back ready to press again.
  useEffect(() => { if (!wrapUp) setBusy(false); }, [wrapUp]);
  if (state || wrapUp) return null;
  return (
    <button
      className="cth-titlebar-nodrag cth-tip"
      disabled={busy}
      onClick={() => {
        if (!window.confirm(RESTART_CONFIRM)) return;
        setBusy(true);
        void window.cth.restartCampNow().then((r) => { if (!r.ok) { setTip(r.error ?? 'Unavailable'); setBusy(false); } });
      }}
      onMouseLeave={() => setTip(idleTip)}
      data-tip={tip}
      aria-label="Restart"
      style={{
        display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
        height: 28, padding: '0 8px',
        background: 'var(--cth-paper-100)',
        boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)',
        border: 'none', borderRadius: 2, cursor: busy ? 'default' : 'pointer',
        color: 'var(--cth-ink-900)', fontFamily: 'var(--cth-font-ui)', fontSize: 13, lineHeight: 1
      }}
    >{busy ? 'Restarting…' : 'Restart'}</button>
  );
}

const RESTART_CONFIRM = 'Restart Camp now? Agents wrap up their step, then resume in place after the restart.';

/** Title-bar control: hold new work and shut Camp down once every agent is at a stop. Asks first. */
export function ShutdownWhenIdleButton() {
  const state = useRestartPending();
  const label = 'Shut down when idle';
  const idleTip = 'Shut Camp down once no agent is working';
  const [tip, setTip] = useState(idleTip);
  const wrapUp = useCampWrapUp();
  if (state || wrapUp) return null;
  return (
    <button
      className="cth-titlebar-nodrag cth-tip"
      onClick={() => {
        if (!window.confirm(SHUTDOWN_CONFIRM)) return;
        void window.cth.setRestartPending(true, 'shutdown').then((r) => { if (!r.ok) setTip(r.error ?? 'Unavailable'); });
      }}
      onMouseLeave={() => setTip(idleTip)}
      data-tip={tip}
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

const SHUTDOWN_CONFIRM = 'Shut Camp down once no agent is working? A running merge test ends first, then new work is held. Camp quits instead of restarting.';
const SHUTDOWN_NOW_CONFIRM = 'Shut Camp down now? Agents wrap up their step, then Camp quits. Nothing restarts.';
