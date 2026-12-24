import { useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { EMPTY_IDLE_REPORT, idleReasonText, type PoolIdleReport } from '@shared/poolIdle';

let report: PoolIdleReport = EMPTY_IDLE_REPORT;
let stop: (() => void) | undefined;
const listeners = new Set<() => void>();
const set = (next: PoolIdleReport): void => { report = next; for (const l of listeners) l(); };

/** One IPC subscription however many rows read it. */
function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (!stop) {
    stop = window.cth.onHivePoolIdle(set);
    void window.cth.hivePoolIdle().then(set).catch(() => {});
  }
  return () => {
    listeners.delete(listener);
    if (!listeners.size) { stop?.(); stop = undefined; }
  };
}

/** Statuses a card is idle under; a working, waiting or blocked agent keeps its usual line. */
const IDLE_STATUSES = new Set(['idle', 'dormant', 'ghost', 'success']);

export function usePoolIdle() {
  const { t, i18n } = useTranslation();
  const current = useSyncExternalStore(subscribe, () => report);
  const text = (reason: Parameters<typeof idleReasonText>[0]) => idleReasonText(reason, (key, vars) => t(key, vars ?? {}), i18n.language);
  return {
    lineFor: (agentId: string, status: string): string | undefined => {
      const reason = current.workers[agentId];
      return reason && IDLE_STATUSES.has(status) ? text(reason) : undefined;
    },
    headline: current.headline
      ? { title: t('poolIdle.waiting', { count: current.headline.count }), cause: text(current.headline.reason), who: current.headline.who ?? [] }
      : undefined
  };
}
