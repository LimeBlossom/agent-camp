/** Why each pool worker is idle, as the pool pass publishes it to the window (card camp-idle-reason-in-window). */

export const IDLE_REASON_CODES = [
  'notInPool', 'pinned', 'keptRunning', 'quota', 'limit', 'hardWait', 'cardWait', 'switching', 'agySignedOut', 'pacer',
  'onHold', 'paused', 'halted', 'delivery', 'breaker', 'wakeMode', 'wakeRefused', 'reserve',
  'ownCard', 'mail', 'starting', 'closing', 'restart', 'noCards', 'noReady', 'projects', 'kinds', 'needs', 'noFit',
  'cardRefused', 'projectBroken', 'otherEngine', 'noModel', 'notFree', 'unknown', 'cause'
] as const;

export type IdleReasonCode = (typeof IDLE_REASON_CODES)[number];

export interface IdleReason {
  code: IdleReasonCode;
  provider?: string;
  untilMs?: number;
  text?: string;
  count?: number;
  need?: string;
  project?: string;
}

export interface PoolIdleReport {
  workers: Record<string, IdleReason>;
  /** Set only while cards wait and none is being picked up. */
  headline?: { count: number; reason: IdleReason; who?: string[] };
}

export const EMPTY_IDLE_REPORT: PoolIdleReport = { workers: {} };

const PROVIDER_NAMES: Record<string, string> = { claude: 'Claude', codex: 'Codex', antigravity: 'agy', agy: 'agy', 'agy-claude': 'agy' };
const NEED_NAMES: Record<string, string> = { unity: 'Unity', network: 'network', chrome: 'Chrome' };

/** The one plain line for a reason. `t` is the i18n translate function; times print in the machine's local time. */
export function idleReasonText(reason: IdleReason, t: (key: string, vars?: Record<string, unknown>) => string, lang: string): string {
  const vars = {
    provider: PROVIDER_NAMES[reason.provider ?? ''] ?? reason.provider ?? '',
    need: NEED_NAMES[reason.need ?? ''] ?? reason.need ?? '',
    when: reason.untilMs === undefined ? '' : new Date(reason.untilMs).toLocaleString(lang, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }),
    count: reason.count ?? 0, project: reason.project ?? '', text: reason.text ?? ''
  };
  if (reason.code === 'cause') return vars.text;
  return t(`poolIdle.${reason.code === 'quota' && reason.untilMs === undefined ? 'quotaNoTime' : reason.code}`, vars);
}
