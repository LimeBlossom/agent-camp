/**
 * Card 2227: where a card came from, derived by Camp from the proposal it was made from (nobody types it).
 * A proposal from a session whose working dir sits under ~/.local/state/daily-review/<date> is a daily review;
 * any other session's proposal records that session's project (the dir's last segment).
 */

export const DAILY_REVIEW_LABEL = 'Daily review';
export const DAILY_REVIEW_KIND = 'daily-review';
export const SESSION_KIND = 'session';

export type CardOrigin =
  | { kind: typeof DAILY_REVIEW_KIND; date: string; proposal?: string }
  | { kind: typeof SESSION_KIND; project: string; proposal?: string };

/** What happened to a card, for the review counts: still open, shipped, or closed without a merge. */
export type OriginOutcome = 'open' | 'done' | 'dropped';

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const DAILY_REVIEW_DIR = /\/\.local\/state\/daily-review\/(\d{4}-\d{2}-\d{2})(?:\/|$)/;

/** The origin a proposer's session dir implies, or undefined when there is no dir. */
export function originFromSource(source: string | undefined): CardOrigin | undefined {
  const dir = typeof source === 'string' ? source.trim().replace(/\/+$/, '') : '';
  if (!dir) return undefined;
  const review = DAILY_REVIEW_DIR.exec(dir);
  if (review) return { kind: DAILY_REVIEW_KIND, date: review[1] };
  const project = dir.split('/').filter(Boolean).pop();
  return project ? { kind: SESSION_KIND, project } : undefined;
}

/** The short line a proposal mail shows for its source: "daily-review 2026-12-06" or the project. */
export function originLabel(origin: CardOrigin | undefined): string {
  if (!origin) return '';
  return origin.kind === DAILY_REVIEW_KIND ? `${DAILY_REVIEW_KIND} ${origin.date}` : origin.project;
}

const optionalProposal = (o: Record<string, unknown>): boolean => o.proposal === undefined || (typeof o.proposal === 'string' && o.proposal.trim() !== '');

/** True for one of the two typed origins and nothing hand-made. */
export function isCardOrigin(v: unknown): v is CardOrigin {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  if (!optionalProposal(o)) return false;
  if (o.kind === DAILY_REVIEW_KIND) return typeof o.date === 'string' && ISO_DATE.test(o.date);
  if (o.kind === SESSION_KIND) return typeof o.project === 'string' && o.project.trim() !== '';
  return false;
}

export function isDailyReview(card: { origin?: unknown }): boolean {
  return isCardOrigin(card.origin) && card.origin.kind === DAILY_REVIEW_KIND;
}

/** Done with merge false is a dropped card; any other done shipped; everything else is open. */
export function originOutcome(card: { status?: unknown; merge?: unknown }): OriginOutcome {
  if (card.status !== 'done') return 'open';
  return card.merge === false ? 'dropped' : 'done';
}

/** How the daily-review cards fared, for the board's filter. */
export function dailyReviewCounts(cards: readonly { origin?: unknown; status?: unknown; merge?: unknown }[]): Record<OriginOutcome, number> {
  const counts: Record<OriginOutcome, number> = { open: 0, done: 0, dropped: 0 };
  for (const c of cards) if (isDailyReview(c)) counts[originOutcome(c)] += 1;
  return counts;
}


/** Card 2227 step 4: cards made from a daily-review proposal before Camp derived the origin, by id, with the
 *  review's date. A one-off: migrateDailyReviewOrigins stamps the ones still without an origin on startup. */
export const DAILY_REVIEW_BACKFILL: Readonly<Record<string, string>> = {
  'claude-private-guard-false-root-scan': '2026-11-28',
  'claude-git-add-u-pathspec': '2026-11-29',
  'camp-boss-reviewed-push-guard': '2026-11-30',
  'ruling-20261202-askme-tradeoffs': '2026-12-01',
  'camp-unity-run-failure-cause': '2026-12-02',
  'camp-test-scope-any-engine': '2026-12-03',
  'task-20261205123731-1886': '2026-12-04',
  'task-20261206123809-2088': '2026-12-05',
  'task-20261207124212-2219': '2026-12-06',
  'task-20261208125947-2402': '2026-12-07'
};

/** The backfill as a pure step: each listed card without an origin gains {kind: daily-review, date}; others untouched. */
export function backfillDailyReviewOrigins<T extends { id?: unknown; origin?: unknown }>(tasks: readonly T[]): { next: T[]; stamped: string[] } {
  const stamped: string[] = [];
  const next = tasks.map((t) => {
    const date = t && typeof t.id === 'string' && Object.prototype.hasOwnProperty.call(DAILY_REVIEW_BACKFILL, t.id) ? DAILY_REVIEW_BACKFILL[t.id] : undefined;
    if (!date || t.origin !== undefined) return t;
    stamped.push(t.id as string);
    return { ...t, origin: { kind: DAILY_REVIEW_KIND, date } };
  });
  return { next, stamped };
}
