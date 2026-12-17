import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { MergeLaneSnapshot, MergeProgressSnapshot } from '@shared/mergeProgress';

const POLL_MS = 5000;
/** With no run history the bar is striped across the whole track, so it cannot read as a fraction done. */
const INDETERMINATE_STRIPES = 'repeating-linear-gradient(135deg, var(--cth-peach) 0 4px, transparent 4px 8px)';
const PERCENT = 100;
const BAR_HEIGHT_PX = 6;

/** The merge queue column's header: per lane, a progress bar for the batch running now and chips for the jobs waiting behind it. */
export function MergeProgressStrip() {
  const [snapshot, setSnapshot] = useState<MergeProgressSnapshot>({ lanes: [] });

  useEffect(() => {
    let live = true;
    const refresh = async (): Promise<void> => {
      try { const next = await window.cth.hiveMergeProgress(); if (live) setSnapshot(next); } catch { /* keep the last good snapshot */ }
    };
    void refresh();
    const timer = setInterval(refresh, POLL_MS);
    return () => { live = false; clearInterval(timer); };
  }, []);

  if (!snapshot.lanes.length) return null;
  return (
    <div data-testid="merge-progress" style={{ display: 'flex', flexDirection: 'column', gap: 6, padding: '6px 6px 2px', flexShrink: 0, maxHeight: '40%', overflowY: 'auto' }}>
      {snapshot.lanes.map((lane) => <LaneRow key={lane.lane} lane={lane} />)}
    </div>
  );
}

function LaneRow({ lane }: { lane: MergeLaneSnapshot }) {
  const { t } = useTranslation();
  const indeterminate = lane.running && lane.fraction === null;
  const fill = lane.fraction === null ? 0 : lane.fraction * PERCENT;
  const done = lane.runElapsedMin ?? lane.elapsedMin;
  const times = !lane.running ? t('kanban.mergeIdle')
    : lane.expectedMin === null ? t('kanban.mergeElapsed', { done })
    : t('kanban.mergeTimeOf', { done, total: lane.expectedMin });
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 3, fontFamily: 'var(--cth-font-ui)', fontSize: 11, color: 'var(--cth-ink-900)' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
        <span style={{ fontFamily: 'var(--cth-font-display)', fontSize: 8, minWidth: 28 }}>{t(lane.lane === 'gt' ? 'kanban.mergeLaneGt' : 'kanban.mergeLaneCamp')}</span>
        <div
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={PERCENT}
          aria-valuenow={indeterminate ? undefined : Math.round(fill)}
          style={{ flex: 1, height: BAR_HEIGHT_PX, position: 'relative', overflow: 'hidden', background: 'var(--cth-cream-100)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)' }}
        >
          {lane.running && (
            <div style={{
              position: 'absolute', top: 0, bottom: 0,
              left: 0, width: indeterminate ? '100%' : `${fill}%`,
              background: indeterminate ? INDETERMINATE_STRIPES : lane.overrun ? 'var(--cth-coral)' : 'var(--cth-peach)'
            }} />
          )}
        </div>
      </div>
      <div style={{ display: 'flex', flexWrap: 'wrap', columnGap: 4, color: lane.overrun ? 'var(--cth-coral)' : undefined }}>
        {[
          lane.running ? t('kanban.mergeCards', { count: lane.cards }) : null,
          lane.run !== null ? t('kanban.mergeRunOf', { run: lane.run, max: lane.runsMax }) : null,
          times,
          lane.run !== null ? t('kanban.mergeTotal', { total: lane.elapsedMin }) : null
        ].filter((part): part is string => part !== null).map((part, i, parts) => (
          <span key={part} style={{ whiteSpace: 'nowrap' }}>{part}{i < parts.length - 1 && ' ·'}</span>
        ))}
      </div>
      {lane.queue.length > 0 && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
          {lane.queue.map((chip) => (
            <span
              key={chip.branch}
              style={{
                padding: '0 5px', fontSize: 10,
                boxShadow: `inset 0 0 0 1px ${chip.nearStarved ? 'var(--cth-coral)' : 'var(--cth-ink-300)'}`,
                background: chip.nearStarved ? 'var(--cth-coral)' : 'transparent',
                color: chip.nearStarved ? 'var(--cth-cream-100)' : 'var(--cth-ink-900)'
              }}
            >{chip.nearStarved ? '! ' : ''}{chip.id}</span>
          ))}
        </div>
      )}
    </div>
  );
}
