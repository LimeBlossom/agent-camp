// Card 5370: an approved merge that fails for an infrastructure cause keeps Lime's approval and retries.
// The pure parts live here: the cause taxonomy, the retry backoff and cap, and the recurrence file that
// mails the Boss once when one cause holds two or more cards within a day.
import * as fs from 'node:fs';
import * as path from 'node:path';

export const INFRA_CAUSES = ['review-service', 'target-repo', 'fetch', 'git-race', 'worktree', 'test-run', 'host-limit'] as const;
export type InfraCause = typeof INFRA_CAUSES[number];

/** What the held merge is waiting on: a retry after a failure, a merge review, or a held scoped test run. */
export type InfraHoldKind = 'exception' | 'review-wait' | 'tests-pending';

/** Kept on approveAction while the approved merge waits for its infrastructure cause to clear. */
export interface InfraHold {
  cause: InfraCause;
  kind: InfraHoldKind;
  reason: string;
  /** The branch tip the hold was taken on; a different tip is re-checked against limeApproval before a retry. */
  head: string;
  firstAt: string;
  lastAt: string;
  attempts: number;
  /** The scan retries no sooner than this. */
  nextAt: string;
}

/** Host resource limits: they override whatever step hit them. */
const HOST_ERRNO = /\b(?:EMFILE|ENFILE|ENOSPC|ENOMEM|EAGAIN)\b/;

/** The host-limit cause when `detail` names a host errno, else undefined. */
export function errnoCause(detail: string | undefined): InfraCause | undefined {
  return detail && HOST_ERRNO.test(detail) ? 'host-limit' : undefined;
}

/** The infra cause of a failure tagged with `source` (the step that failed); untagged failures are not infra. */
export function classifyInfra(source: InfraCause | undefined, detail?: string): InfraCause | undefined {
  if (!source) return undefined;
  return errnoCause(detail) ?? source;
}

const MIN = 60_000;
const BACKOFF_MIN = [5, 15, 30, 60];
/** Wait before retry number `attempts` + 1: 5, 15, 30, then 60 min. */
export function backoffMs(attempts: number): number {
  return BACKOFF_MIN[Math.min(Math.max(attempts, 1), BACKOFF_MIN.length) - 1] * MIN;
}

/** A held merge's failed review is rerun only while its attempts are within one pass of the backoff ladder. */
export const REVIEW_RERUN_ATTEMPTS = BACKOFF_MIN.length;

export const CAP_ATTEMPTS = 48;
export const CAP_AGE_MS = 48 * 60 * MIN;
/** A hold stops retrying after 48 attempts or 48 h from its first failure; the Boss gets the exception. */
export function capReached(h: { attempts: number; firstAt: string }, now: number): boolean {
  const first = Date.parse(h.firstAt);
  return h.attempts >= CAP_ATTEMPTS || (Number.isFinite(first) && now - first >= CAP_AGE_MS);
}

export const CAUSES_FILE = 'merge-infra-causes.json';
const WINDOW_MS = 24 * 60 * MIN;

type CauseRow = { holds: { id: string; at: string }[]; mailedAt?: string };
export type CausesFile = Partial<Record<InfraCause, CauseRow>>;

/** The recurrence file, or {} when it is missing or unreadable (tracking fails open, the hold still stands). */
export function readCauses(dir: string): CausesFile {
  try {
    const v = JSON.parse(fs.readFileSync(path.join(dir, CAUSES_FILE), 'utf8')) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? v as CausesFile : {};
  } catch {
    return {};
  }
}

/** Records a new hold of card `id` on `cause`. Two or more distinct cards on one cause within 24 h mail the Boss
 *  once (mailedAt), again only 24 h after that mail. Holds older than 24 h are pruned on write. Never throws. */
export function recordHold(dir: string, cause: InfraCause, id: string, now: number): { mail: null | { cause: InfraCause; ids: string[] } } {
  try {
    const all = readCauses(dir);
    const prev = all[cause];
    const holds = (Array.isArray(prev?.holds) ? prev.holds : []).filter((h) => h && typeof h.id === 'string' && now - Date.parse(h.at) < WINDOW_MS);
    if (!holds.some((h) => h.id === id)) holds.push({ id, at: new Date(now).toISOString() });
    const mailedAt = typeof prev?.mailedAt === 'string' && now - Date.parse(prev.mailedAt) < WINDOW_MS ? prev.mailedAt : undefined;
    const mail = holds.length >= 2 && !mailedAt ? { cause, ids: holds.map((h) => h.id) } : null;
    all[cause] = { holds, ...(mail ? { mailedAt: new Date(now).toISOString() } : mailedAt ? { mailedAt } : {}) };
    try {
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, CAUSES_FILE);
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(all, null, 2));
      fs.renameSync(tmp, file);
    } catch {
      return { mail: null };
    }
    return { mail };
  } catch {
    return { mail: null };
  }
}
