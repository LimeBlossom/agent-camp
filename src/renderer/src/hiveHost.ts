import type { HiveHostView } from '@shared/whenHiveAnswers';

const HIVE_RETRY_PAUSE_MS = 1000;

/** The hive host as this window sees it, for calls that wait for it. */
export const hiveHost: HiveHostView = {
  status: () => window.cth.hiveHostStatus(),
  onStatus: (cb) => window.cth.onHiveHostStatus(cb),
  pause: () => new Promise((resolve) => { setTimeout(resolve, HIVE_RETRY_PAUSE_MS); })
};
