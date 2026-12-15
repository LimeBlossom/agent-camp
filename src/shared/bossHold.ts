/**
 * Boss holds (card.bossTriage) by cause. A hold is for a ruling only the Boss can give; the three causes below
 * have a next step Camp can take itself, so they are routed there instead of waiting for a mail nobody repeats.
 */

export type BossHoldCause = 'approval' | 'tests-head' | 'stale-branch';
export type BossHoldClass = BossHoldCause | 'boss';

interface HeldCard { bossTriage?: { reason?: unknown } | null }

const APPROVAL = /needs Lime'?s approval/i;
const TESTS_HEAD = /tests-only head|tests-ready checkpoint|tests-step head/i;
const STALE_BRANCH = /fast-forward was refused|merge-base is \S+ and \S+ is now|not an ancestor of the branch|needs a rebase/i;

/** The class a hold belongs to. A writer that knows its cause passes it; the prose regexes are only for a reviewer's
 *  free-text reason and for holds written before the cause existed. */
export function classifyBossHold(card: HeldCard, cause?: BossHoldCause): BossHoldClass {
  if (cause) return cause;
  const reason = card.bossTriage && typeof card.bossTriage.reason === 'string' ? card.bossTriage.reason : '';
  if (APPROVAL.test(reason)) return 'approval';
  if (TESTS_HEAD.test(reason)) return 'tests-head';
  if (STALE_BRANCH.test(reason)) return 'stale-branch';
  return 'boss';
}

export interface BossHoldLine { id: string; at: string; title: string; reason: string }

/** Open cards held for the Boss, oldest first. */
export function openBossHolds(tasks: readonly unknown[]): BossHoldLine[] {
  const out: BossHoldLine[] = [];
  for (const t of tasks) {
    const c = t as { id?: unknown; status?: unknown; title?: unknown; bossTriage?: { at?: unknown; reason?: unknown } | null } | null;
    if (!c || typeof c.id !== 'string' || c.status === 'done' || !c.bossTriage || typeof c.bossTriage !== 'object') continue;
    out.push({
      id: c.id,
      at: typeof c.bossTriage.at === 'string' ? c.bossTriage.at : '',
      title: typeof c.title === 'string' ? c.title : '',
      reason: typeof c.bossTriage.reason === 'string' && c.bossTriage.reason.trim() ? c.bossTriage.reason.trim() : 'no reason recorded'
    });
  }
  return out.sort((a, b) => (a.at || '~').localeCompare(b.at || '~') || a.id.localeCompare(b.id));
}

function ageOf(at: string, nowMs: number): string {
  const ms = nowMs - Date.parse(at);
  if (!Number.isFinite(ms) || ms < 0) return 'age unknown';
  const hours = Math.floor(ms / 3_600_000);
  return hours >= 48 ? `${Math.floor(hours / 24)}d` : `${hours}h`;
}

/** The post-compact list of holds, or '' when there are none. */
export function bossHoldsSection(holds: readonly BossHoldLine[], nowMs: number): string {
  if (!holds.length) return '';
  const lines = holds.map((h) => `- ${h.id} (${ageOf(h.at, nowMs)}) ${h.title.replace(/\s+/g, ' ').slice(0, 100)}: ${h.reason.replace(/\s+/g, ' ').slice(0, 220)}`);
  return `\n\nCards held for you (boss-triage), oldest first; each waits on your ruling:\n${lines.join('\n')}`;
}
