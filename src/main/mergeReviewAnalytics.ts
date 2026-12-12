/**
 * Merge review analytics: every finding a review reported lands in exactly one bucket, so the
 * buckets always sum to the findings total. Built from the review ledger (one row per review,
 * never trimmed), not from the 200-entry finding list, which rolls over.
 */

export interface ReviewLedgerRow { repo: string; head: string; at: number; ok: boolean; findings: number; costUsd: number; cardId?: string; assignee?: string }
export type LedgerVerdicts = Record<string, { verdict?: string; missed?: boolean } | undefined>;
export interface LedgerCardInfo { status?: string; project?: string }

export const FINDING_BUCKETS = ['real', 'fixed', 'false', 'cardOpen', 'closedNoVerdict', 'superseded', 'noCard', 'reviewFailed'] as const;
export type FindingBucket = typeof FINDING_BUCKETS[number];
export type BucketCounts = Record<FindingBucket, number>;
const SHORT_SHA = 9;
const MS_PER_DAY = 86_400_000;
const MONDAY_OFFSET_DAYS = 3; // 1970-01-01 was a Thursday; +3 days aligns a Monday week start.
const WEEK_DAYS = 7;
const DONE_STATUS = 'done';

export interface Slice { reviews: number; failed: number; costUsd: number; findings: number; buckets: BucketCounts; missed: number; caught: number }
export interface Analytics { total: Slice; byWeek: Array<{ key: string } & Slice>; byProject: Array<{ key: string } & Slice> }

const emptyBuckets = (): BucketCounts => ({ real: 0, fixed: 0, false: 0, cardOpen: 0, closedNoVerdict: 0, superseded: 0, noCard: 0, reviewFailed: 0 });
const emptySlice = (): Slice => ({ reviews: 0, failed: 0, costUsd: 0, findings: 0, buckets: emptyBuckets(), missed: 0, caught: 0 });

export const bucketSum = (b: BucketCounts): number => FINDING_BUCKETS.reduce((n, k) => n + b[k], 0);

function weekKey(at: number): string {
  const day = Math.floor(at / MS_PER_DAY);
  const monday = day - ((day + MONDAY_OFFSET_DAYS) % WEEK_DAYS);
  return new Date(monday * MS_PER_DAY).toISOString().slice(0, 10);
}

export function analyzeMergeReviews(rows: ReviewLedgerRow[], verdicts: LedgerVerdicts, cardInfo?: (cardId: string) => LedgerCardInfo | undefined): Analytics {
  const total = emptySlice();
  const weeks = new Map<string, Slice>();
  const projects = new Map<string, Slice>();
  // The newest ok review per card: an unjudged finding on an older review of that card is superseded.
  const lastOkAt = new Map<string, number>();
  for (const r of rows) if (r.ok && r.cardId) lastOkAt.set(r.cardId, Math.max(lastOkAt.get(r.cardId) ?? 0, r.at));
  const slot = (m: Map<string, Slice>, k: string): Slice => { let s = m.get(k); if (!s) { s = emptySlice(); m.set(k, s); } return s; };
  for (const r of rows) {
    const info = r.cardId ? cardInfo?.(r.cardId) : undefined;
    const project = info?.project ?? r.repo.split('/').filter(Boolean).pop() ?? 'unknown';
    const targets = [total, slot(weeks, weekKey(r.at)), slot(projects, project)];
    for (const s of targets) { s.reviews++; if (!r.ok) s.failed++; s.costUsd += r.costUsd; s.findings += r.findings; }
    for (let i = 1; i <= r.findings; i++) {
      const v = verdicts[`${r.head.slice(0, SHORT_SHA)}#${i}`];
      let bucket: FindingBucket;
      if (!r.ok) bucket = 'reviewFailed';
      else if (v?.verdict === 'real' || v?.verdict === 'fixed' || v?.verdict === 'false') bucket = v.verdict;
      else if (!r.cardId) bucket = 'noCard';
      else if ((lastOkAt.get(r.cardId) ?? 0) > r.at) bucket = 'superseded';
      else bucket = info?.status === DONE_STATUS ? 'closedNoVerdict' : 'cardOpen';
      for (const s of targets) {
        s.buckets[bucket]++;
        if (bucket === 'real' || bucket === 'fixed') { if (v?.missed) s.missed++; else s.caught++; }
      }
    }
  }
  const sorted = (m: Map<string, Slice>): Array<{ key: string } & Slice> => [...m.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([key, s]) => ({ key, ...s }));
  return { total, byWeek: sorted(weeks), byProject: sorted(projects) };
}

const usd = (n: number): string => `$${n.toFixed(2)}`;
const pct = (n: number, d: number): string => (d ? `${Math.round((100 * n) / d)}%` : 'n/a');

/** One line per slice: judged findings are real+fixed+false; the rates are over those. */
function sliceLine(key: string, s: Slice): string {
  const b = s.buckets;
  const real = b.real + b.fixed;
  const judged = real + b.false;
  const per = real ? `${usd(s.costUsd / real)}/real` : 'no real';
  return `- ${key}: ${s.reviews} reviews, ${usd(s.costUsd)}, ${s.findings} findings, ${judged} judged (real ${pct(real, judged)}, false ${pct(b.false, judged)}), ${per}, missed ${s.missed} / caught ${s.caught}`;
}

export function formatAnalytics(a: Analytics): string[] {
  const b = a.total.buckets;
  const real = b.real + b.fixed;
  const per = real ? `${usd(a.total.costUsd / real)} per real finding` : 'no real findings yet';
  const unjudged = b.cardOpen + b.closedNoVerdict + b.superseded + b.noCard + b.reviewFailed;
  return [
    `Findings ${a.total.findings}: real ${b.real}, fixed ${b.fixed}, false ${b.false}, unjudged ${unjudged} (card still open ${b.cardOpen}, closed without verdict ${b.closedNoVerdict}, superseded by a later review of the card ${b.superseded}, no card attributed ${b.noCard}, review failed ${b.reviewFailed}); ${per}.`,
    `Missed by the reviewer of record: ${a.total.missed} of ${real} real findings (caught by it: ${a.total.caught}).`,
    'By week (Monday start, UTC):', ...a.byWeek.map((w) => sliceLine(w.key, w)),
    'By project:', ...a.byProject.map((p) => sliceLine(p.key, p))
  ];
}
