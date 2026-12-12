/**
 * Merge review: after each merge into a watched repo, a read-only review of the merged range
 * runs as a credits job (Agent SDK, Read/Grep/Glob only) on Lime's promotional API credit.
 * Findings go to the Boss; every review is tallied for the card's reports. Lime kept the reviews
 * past the promo credit (2026-12-08); they retire only on a billing error.
 */

import type { ReviewAuthor, ReviewAuthorQuery } from './reviewAuthor';
import { analyzeMergeReviews, formatAnalytics, type LedgerCardInfo, type ReviewLedgerRow } from './mergeReviewAnalytics';
import { cardSteps, type StepsCard } from '../shared/cardSteps';

/** The card whose Results tab carries the reports. */
export const MERGE_REVIEW_CARD = 'camp-credits-per-merge-review';
/** Report days (06:00Z), every 2 days. */
export const MERGE_REVIEW_REPORT_DATES = ['2026-12-03', '2026-12-05', '2026-12-07', '2026-12-09'];
const REPORT_HOUR_UTC = 'T06:00:00Z';
const FINDINGS_KEPT = 200;
export const MERGE_REVIEW_VERDICTS = ['real', 'false', 'fixed', 'unjudged'] as const;
export type MergeReviewVerdict = typeof MERGE_REVIEW_VERDICTS[number];
export type MergeReviewSeverity = 'blocking' | 'non-blocking';
export interface MergeReviewFinding { id: string; repo: string; head: string; text: string; severity?: MergeReviewSeverity; author?: ReviewAuthor }
export type MergeReviewVerdicts = Record<string, { verdict?: string; missed?: boolean; card?: string }>;
const DIFF_CAP_CHARS = 400_000;
const RECENT_REVIEWS_KEPT = 40;
const FINDING_TEXT_CAP = 600;
const RECENT_LINES_REPORTED = 10;
const BILLING_PATTERN = /billing_error|credit balance|insufficient[_ ]credit/i;

/** card: the card's brief (reviewCardBrief), so the reviewer can check each step against its tests. */
export interface MergeReviewJob { repo: string; head: string; base: string; diff: string; changedFiles: string[]; card?: string; cardId?: string }

const CARD_DESCRIPTION_CAP = 6000;

/** The card as the reviewer reads it (.merge-review/CARD.md): what each step asks for, so a test that does not prove its step is caught here and not in a Boss send-back. */
export function reviewCardBrief(card: (StepsCard & { id?: unknown; title?: unknown; description?: unknown; result?: unknown }) | undefined): string | undefined {
  if (!card || typeof card.id !== 'string') return undefined;
  const desc = typeof card.description === 'string' ? card.description.slice(0, CARD_DESCRIPTION_CAP) : '';
  const steps = cardSteps(card).map((s, i) => `${i + 1}. ${s.title}${s.kind ? ` (${s.kind})` : ''}`);
  const ready = card.testsReady as { uncovered?: Array<{ step?: unknown; why?: unknown }> } | undefined;
  const uncovered = Array.isArray(ready?.uncovered) ? ready.uncovered.map((u) => `- step ${String(u.step)}: ${String(u.why)}`) : [];
  const result = typeof card.result === 'string' ? card.result.slice(0, CARD_DESCRIPTION_CAP) : '';
  return [`# ${card.id}: ${typeof card.title === 'string' ? card.title : ''}`, '', '## Steps', ...steps,
    ...(uncovered.length ? ['', '## Steps the worker declared without a test', ...uncovered] : []),
    ...(desc ? ['', '## Description', desc] : []),
    ...(result ? ['', '## Result', result] : [])].join('\n');
}
import { playerTextFinding } from './playerTextInspiration';
export interface MergeReviewRecord { repo: string; head: string; at: number; ok: boolean; findings: number; costUsd: number; turns: number }
export interface MergeReviewState {
  lastReviewed?: Record<string, string>;
  reviews?: MergeReviewRecord[];
  totals?: { reviews: number; failed: number; findings: number; costUsd: number };
  retired?: string;
  findingList?: MergeReviewFinding[];
  /** Every review ever run, one row each and never trimmed: the report's source (findingList rolls over at 200). */
  ledger?: ReviewLedgerRow[];
  reported?: string[];
  finalReported?: boolean;
}

export interface MergeReviewDeps {
  /** Repo paths whose merges are reviewed. */
  repos: () => string[];
  enabled: () => boolean;
  now: () => number;
  git: (cwd: string, args: string[]) => string;
  runReview: (job: MergeReviewJob) => Promise<{ ok: boolean; stdout: string }>;
  /** Why the credit cannot pay for a review now (exhausted, reserved), or null. A refusal skips the review instead of failing it. */
  creditRefusal?: () => string | null;
  /** Boss mail: each review's findings and the retirement notice. */
  notifyBoss: (subject: string, body: string) => void;
  /** Appends a report to the card's Results tab, where Lime reads it directly. */
  postResult: (text: string) => void;
  /** Adds the keep-or-drop question to the card's ASK ME. */
  /** Verdicts the Boss set in the scorecard, by finding id. */
  verdicts: () => MergeReviewVerdicts;
  /** The card, assignee, model and difficulty behind a merged change; recorded on the log event and the findings. */
  authorOf?: (q: ReviewAuthorQuery) => ReviewAuthor | undefined;
  /** Mirrors the findings so the scorecard tool can list them. */
  publishFindings: (findings: MergeReviewFinding[]) => void;
  /** Called with the findings a post-merge review just published, so the merged card shows the ids it owes a verdict on. */
  /** Returns the ids of the cards Camp sent back to their workers for blocking findings (card 2409). */
  findingsLanded?: (findings: MergeReviewFinding[]) => readonly string[] | void;
  /** Reviews logged before the ledger existed, read once from the hive log. */
  reviewHistory?: () => ReviewLedgerRow[];
  /** The card's status and project, for sorting unjudged findings into buckets. */
  cardInfo?: (cardId: string) => LedgerCardInfo | undefined;
  /** Console credit left, when Camp can estimate it. */
  creditLeft?: () => string | undefined;
  log: (event: Record<string, unknown>) => void;
  loadState: () => MergeReviewState;
  saveState: (s: MergeReviewState) => void;
}

/** `before` is the target's tip just before this merge: the review range is exactly before..head. */
export interface MergedBranch { repo: string; branch: string; target: string; head: string; before?: string }

/** The flat fields a merge-review log event carries for its author. */
function authorFields(a?: ReviewAuthor): Record<string, unknown> {
  return a ? { cardId: a.cardId, assignee: a.assignee, model: a.model, models: a.models, difficulty: a.difficulty } : {};
}

const SEVERITIES: readonly MergeReviewSeverity[] = ['blocking', 'non-blocking'];
/** Card 3437: the design reviewer tags a finding's scope; an item with none counts as 'fix'. */
export type ReviewScope = 'fix' | 'new' | 'outside';
const SCOPES: readonly ReviewScope[] = ['fix', 'new', 'outside'];
type ReviewItem = { text: string; severity: MergeReviewSeverity; scope?: ReviewScope };
type RawFinding = { severity?: unknown; text?: unknown; scope?: unknown };

function toItem(f: RawFinding): ReviewItem {
  return {
    text: typeof f?.text === 'string' && f.text.trim() ? f.text.trim() : JSON.stringify(f),
    severity: SEVERITIES.includes(f?.severity as MergeReviewSeverity) ? (f.severity as MergeReviewSeverity) : 'blocking',
    ...(SCOPES.includes(f?.scope as ReviewScope) ? { scope: f.scope as ReviewScope } : {}),
  };
}

/** The reviewer ends with a fenced json block {"findings":[{"severity":"blocking|non-blocking","text":"..."}]}.
 *  Fails closed: a finding with a missing or unknown severity, an unparseable block, or numbered prose with no
 *  block at all counts as blocking, so a reviewer that drops the field cannot let a defect merge. */
const REVIEW_FINDINGS_PREFIX = 'REVIEW_FINDINGS ';
const NO_DEFECTS_ITEM = /^\d+[.)]\s+no\s+(?:\w+\s+)?(?:defects?|issues?|findings?|bugs?|problems?)\b/i;

/** The SDK's schema-validated findings, a REVIEW_FINDINGS line beside the prose. Authoritative when well formed,
 *  empty list included: the prose then cannot add findings. Undefined (fall back to the prose) when absent or malformed. */
function structuredItems(stdout: string): ReviewItem[] | undefined {
  const line = stdout.split('\n').find((l) => l.startsWith(REVIEW_FINDINGS_PREFIX));
  if (!line) return undefined;
  try {
    const parsed = JSON.parse(line.slice(REVIEW_FINDINGS_PREFIX.length)) as { findings?: unknown };
    if (!Array.isArray(parsed?.findings)) return undefined;
    return parsed.findings.map(toItem);
  } catch { return undefined; }
}

function parseItems(text: string): ReviewItem[] {
  const blocks = [...text.matchAll(/```json\s*\n([\s\S]*?)\n\s*```/g)];
  const last = blocks[blocks.length - 1];
  if (last) {
    try {
      const parsed = JSON.parse(last[1]) as { findings?: unknown };
      if (!Array.isArray(parsed?.findings)) throw new Error('no findings array');
      const fromBlock: ReviewItem[] = parsed.findings.map(toItem);
      if (fromBlock.length === 0) {
        // An empty block beside numbered prose findings is a contradiction: believe the prose.
        const prose = proseItems(text.slice(0, last.index));
        if (prose.length > 0) return prose;
      }
      return fromBlock;
    } catch {
      return [{ text: `Review findings block was not valid JSON: ${text.slice(0, 300)}`, severity: 'blocking' }];
    }
  }
  return proseItems(text);
}

function proseItems(text: string): ReviewItem[] {
  const raw: string[] = [];
  for (const line of text.split('\n')) {
    if (/^\s*\d+[.)]\s/.test(line)) raw.push(line.trim());
    else if (raw.length && line.trim() && !/^verdict/i.test(line.trim())) raw[raw.length - 1] += ` ${line.trim()}`;
  }
  return raw.filter((t) => !NO_DEFECTS_ITEM.test(t)).map((t) => ({ text: t, severity: 'blocking' as const }));
}

export function parseReview(stdout: string): { text: string; findings: number; items: ReviewItem[]; costUsd: number; turns: number } {
  const m = stdout.match(/REVIEW_BEGIN\n([\s\S]*?)\nREVIEW_END/);
  const text = (m?.[1] ?? '').trim();
  const items = structuredItems(stdout) ?? parseItems(text);
  const findings = items.length;
  let costUsd = 0, turns = 0;
  for (const line of stdout.split('\n')) {
    if (!line.startsWith('CREDITS_USAGE ')) continue;
    try {
      const u = JSON.parse(line.slice('CREDITS_USAGE '.length));
      if (typeof u?.cost_usd === 'number') costUsd += u.cost_usd;
      if (typeof u?.num_turns === 'number') turns += u.num_turns;
    } catch { /* not usage */ }
  }
  return { text, findings, items, costUsd, turns };
}

/** True when a verdict ends a finding's hold: false, fixed, or real, outside the card's scope (outOfScope) and tracked
 *  on its own follow-up card. A real finding inside the card's scope holds until it is fixed on the card (card 2409). */
const resolvedVerdict = (x?: { verdict?: string; card?: string; outOfScope?: string }): boolean =>
  x?.verdict === 'false' || x?.verdict === 'fixed' || (x?.verdict === 'real' && !!x.card?.trim() && !!x.outOfScope?.trim());

function ledgerRow(rec: MergeReviewRecord, author?: ReviewAuthor): ReviewLedgerRow {
  return { repo: rec.repo, head: rec.head, at: rec.at, ok: rec.ok, findings: rec.findings, costUsd: rec.costUsd, ...(author ? { cardId: author.cardId, assignee: author.assignee } : {}) };
}

const usd = (n: number): string => `$${n.toFixed(2)}`;

/** What the reviewer knows of one head (see ReviewStatus in approvedMerge). */
export type HeadReviewStatus =
  | { state: 'clean' | 'pending' | 'none' | 'failed' | 'unavailable' }
  | { state: 'blocking'; blocking: string[] };

export class MergeReviewer {
  private chain: Promise<void> = Promise.resolve();
  /** Branch-head reviews queued or running, keyed repo + head: a second ask for the same head shares the run. */
  private readonly inFlight = new Map<string, ReturnType<MergeReviewer['reviewBranchNow']>>();
  /** Heads whose review ended without a stored record (skipped), so a waiter is not left waiting for one. */
  private readonly skipped = new Set<string>();

  /** The review state of `head`: a run in flight is pending; a stored run is clean, failed, or blocking when a blocking
   *  finding of it is unresolved. A finding judged false or fixed, or real, out of scope and on a follow-up
   *  card, no longer blocks; a real one with no card or no outOfScope reason still does. */
  reviewStatus(repo: string, head: string): HeadReviewStatus {
    const key = `${repo}\0${head}`;
    if (this.inFlight.has(key)) return { state: 'pending' };
    const st = this.deps.loadState();
    const run = [...(st.reviews ?? [])].reverse().find((r) => r.repo === repo && r.head === head);
    if (!run) return this.skipped.has(key) ? { state: 'unavailable' } : { state: 'none' };
    // A run that failed while the credit is refused cannot be retried, so it waits on nothing: same as a skip.
    if (!run.ok) return this.deps.creditRefusal?.() ? { state: 'unavailable' } : { state: 'failed' };
    const v = this.deps.verdicts();
    const blocking = (st.findingList ?? [])
      .filter((f) => f.repo === repo && f.head === head && f.severity === 'blocking' && !resolvedVerdict(v[f.id]))
      .map((f) => f.text);
    return blocking.length ? { state: 'blocking', blocking } : { state: 'clean' };
  }

  constructor(private readonly deps: MergeReviewDeps) {}

  /** Queues a pre-merge review of a branch head; returns typed findings split by severity. Never throws. */
  reviewBranch(opts: { repo: string; branch: string; head: string; base?: string; card?: string; cardId?: string }): ReturnType<MergeReviewer['reviewBranchNow']> {
    // Same chain as onMerged: state loads and saves never interleave across two reviews.
    const key = `${opts.repo}\0${opts.head}`;
    const shared = this.inFlight.get(key);
    if (shared) return shared;
    // The record and the inFlight clear happen before the promise the caller holds resolves, so a caller that
    // re-reads reviewStatus on resume never sees its own finished review as pending.
    const settle = (): void => { this.inFlight.delete(key); };
    const run = this.chain.then(() => this.reviewBranchNow(opts)).then(
      (r) => { if (r.skipped) this.skipped.add(key); settle(); return r; },
      (e) => { settle(); throw e; }
    );
    this.inFlight.set(key, run);
    this.chain = run.then(() => undefined, () => undefined);
    return run;
  }

  private async reviewBranchNow(opts: { repo: string; branch: string; head: string; base?: string; card?: string; cardId?: string }): Promise<{
    ok: boolean; skipped?: boolean; skipReason?: string; infra?: boolean; head: string;
    findings: MergeReviewFinding[]; blocking: MergeReviewFinding[]; nonBlocking: MergeReviewFinding[]; text: string;
  }> {
    const d = this.deps;
    const skipReason = !d.enabled() ? 'disabled' : !d.repos().includes(opts.repo) ? 'repo-not-watched' : d.loadState().retired ? 'retired' : '';
    if (skipReason) {
      d.log({ kind: 'merge-review-skipped', reason: skipReason, repo: opts.repo, head: opts.head, preMerge: true });
      return { ok: true, skipped: true, skipReason, head: opts.head, findings: [], blocking: [], nonBlocking: [], text: '' };
    }
    const base = opts.base ?? `${opts.head}~1`;
    let preDiff = '';
    let changedFiles: string[] = [];
    let gitFailed = false;
    try {
      changedFiles = d.git(opts.repo, ['diff', '--name-only', '-z', `${base}...${opts.head}`]).split('\0').filter(Boolean);
      preDiff = d.git(opts.repo, ['diff', '--src-prefix=a/', '--dst-prefix=b/', `${base}...${opts.head}`]);
    } catch { gitFailed = true; }
    if (!gitFailed && !preDiff.trim()) {
      d.log({ kind: 'merge-review-skipped', reason: 'empty-diff', repo: opts.repo, head: opts.head, preMerge: true });
      return { ok: true, skipped: true, skipReason: 'empty-diff', head: opts.head, findings: [], blocking: [], nonBlocking: [], text: '' };
    }
    const rec: MergeReviewRecord = { repo: opts.repo, head: opts.head, at: d.now(), ok: false, findings: 0, costUsd: 0, turns: 0 };
    let text = '';
    let items: Array<{ text: string; severity: MergeReviewSeverity }> = [];
    let billing = false;
    let commits = '';
    try { commits = d.git(opts.repo, ['log', '--format=%B', `${base}..${opts.head}`]); } catch { /* no commit text: the card alone is checked */ }
    const textFinding = gitFailed ? undefined : playerTextFinding({ repo: opts.repo, diff: preDiff, card: opts.card, commits });
    if (!gitFailed && d.creditRefusal?.()) {
      // A failed review holds a non-reviewer card for a hand merge; with no credit there is nothing to judge, so it is a skip.
      d.log({ kind: 'merge-review-skipped', reason: 'no-credit', repo: opts.repo, head: opts.head, preMerge: true });
      const found: MergeReviewFinding[] = textFinding ? [{ id: `${opts.head.slice(0, 9)}#1`, repo: opts.repo, head: opts.head, text: textFinding.slice(0, FINDING_TEXT_CAP), severity: 'blocking' }] : [];
      if (found.length) return { ok: true, head: opts.head, findings: found, blocking: found, nonBlocking: [], text: '' };
      return { ok: true, skipped: true, skipReason: 'no-credit', head: opts.head, findings: [], blocking: [], nonBlocking: [], text: '' };
    }
    try {
      if (gitFailed) throw new Error('diff failed');
      const diff = preDiff.slice(0, DIFF_CAP_CHARS);
      const out = await d.runReview({ repo: opts.repo, head: opts.head, base, diff, changedFiles, ...(opts.card ? { card: opts.card } : {}), ...(opts.cardId ? { cardId: opts.cardId } : {}) });
      const p = parseReview(out.stdout);
      billing = !out.ok && BILLING_PATTERN.test(out.stdout.replace(/REVIEW_BEGIN\n[\s\S]*?\nREVIEW_END/, ''));
      Object.assign(rec, { ok: out.ok && !billing && p.text !== '', findings: p.findings, costUsd: p.costUsd, turns: p.turns });
      text = p.text;
      items = p.items;
    } catch { /* recorded as a failed review below */ }
    const author = this.authorFor({ head: opts.head, branch: opts.branch });
    const next = d.loadState();
    next.reviews = [...(next.reviews ?? []), rec].slice(-RECENT_REVIEWS_KEPT);
    const t = next.totals ?? { reviews: 0, failed: 0, findings: 0, costUsd: 0 };
    t.reviews++;
    if (!rec.ok) t.failed++;
    t.findings += rec.findings;
    t.costUsd += rec.costUsd;
    next.totals = t;
    next.ledger = [...(next.ledger ?? this.history()), ledgerRow(rec, author)];
    const short = opts.head.slice(0, 9);
    // The text rule is deterministic, so it lands even when the model review failed.
    if (textFinding) { items = [...items, { text: textFinding, severity: 'blocking' }]; rec.findings++; t.findings++; }
    const fresh: MergeReviewFinding[] = rec.ok || textFinding ? items.map((item, i) => ({ id: `${short}#${i + 1}`, repo: opts.repo, head: opts.head, text: item.text.slice(0, FINDING_TEXT_CAP), severity: item.severity, ...(author ? { author } : {}) })) : [];
    next.findingList = [...(next.findingList ?? []), ...fresh].slice(-FINDINGS_KEPT);
    if (billing) next.retired = 'billing error: the promo credit looks spent or invalid';
    d.saveState(next);
    try { d.publishFindings(next.findingList ?? []); } catch { /* the scorecard is a convenience */ }
    d.log({ kind: 'merge-review', repo: opts.repo, head: opts.head, ok: rec.ok, findings: rec.findings, costUsd: rec.costUsd, turns: rec.turns, ...authorFields(author) });
    if (billing) d.notifyBoss('merge review retired: billing error', `The credits review stopped itself: ${next.retired}. No more reviews will run.`);
    return {
      ok: rec.ok,
      // No verdict (billing, a crash, a timeout, empty output): the review service failed, the branch was not judged.
      // A local git failure is not a service outage: it stays a plain failed review, so the hold text does not blame the service.
      ...(rec.ok || gitFailed ? {} : { infra: true }),
      head: opts.head,
      findings: fresh,
      blocking: fresh.filter((f) => f.severity === 'blocking'),
      nonBlocking: fresh.filter((f) => f.severity !== 'blocking'),
      text
    };
  }

  /** Queues a review of the range this merge added; resolves when it is done. Never throws. */
  onMerged(m: MergedBranch): Promise<void> {
    this.chain = this.chain.then(() => this.review(m)).catch(() => undefined);
    return this.chain;
  }

  /** True when the head is already contained in the last reviewed tip. `merge-base --is-ancestor` exits 1 for
   *  "not an ancestor"; any other failure (exit 128 for a missing tip, a spawn error) is logged and treated
   *  as not-ancestor so the review proceeds. */
  private insideReviewedTip(repo: string, head: string, tip: string | undefined): boolean {
    if (!tip) return false;
    try { this.deps.git(repo, ['merge-base', '--is-ancestor', head, tip]); return true; } catch (e) {
      if ((e as { status?: number } | null)?.status !== 1) this.deps.log({ kind: 'merge-review-ancestry-failed', repo, head, error: String((e as Error)?.message ?? e) });
      return false;
    }
  }

  private async review(m: MergedBranch): Promise<void> {
    const d = this.deps;
    if (!d.enabled() || !d.repos().includes(m.repo)) return;
    if (d.loadState().retired) return;
    if (d.creditRefusal?.()) { d.log({ kind: 'merge-review-skipped', reason: 'no-credit', repo: m.repo, head: m.head }); return; }
    // The range is this merge only: old target head to new head. The last reviewed tip is not a base; it can
    // belong to an earlier merge and would widen this review to commits it never added.
    const base = m.before ?? `${m.head}~1`;
    const skip = (reason: string): void => d.log({ kind: 'merge-review-skipped', reason, repo: m.repo, head: m.head });
    const st = d.loadState();
    const reviewedBefore = st.lastReviewed?.[m.repo] === m.head || (st.reviews ?? []).some((r) => r.ok && r.repo === m.repo && r.head === m.head);
    if (reviewedBefore || this.insideReviewedTip(m.repo, m.head, st.lastReviewed?.[m.repo])) return skip('already-reviewed');
    let preDiff = '';
    let changedFiles: string[] = [];
    let gitFailed = false;
    try {
      changedFiles = d.git(m.repo, ['diff', '--name-only', '-z', `${base}..${m.head}`]).split('\0').filter(Boolean);
      preDiff = d.git(m.repo, ['diff', '--src-prefix=a/', '--dst-prefix=b/', `${base}..${m.head}`]);
    } catch { gitFailed = true; }
    if (!gitFailed && !preDiff.trim()) return skip('empty-diff');
    const rec: MergeReviewRecord = { repo: m.repo, head: m.head, at: d.now(), ok: false, findings: 0, costUsd: 0, turns: 0 };
    let text = '';
    let items: Array<{ text: string; severity: MergeReviewSeverity }> = [];
    let billing = false;
    try {
      if (gitFailed) throw new Error('diff failed');
      const diff = preDiff.slice(0, DIFF_CAP_CHARS);
      const out = await d.runReview({ repo: m.repo, head: m.head, base, diff, changedFiles });
      const p = parseReview(out.stdout);
      // Only a failed run's own output (never the review prose between the markers) can be a billing error.
      billing = !out.ok && BILLING_PATTERN.test(out.stdout.replace(/REVIEW_BEGIN\n[\s\S]*?\nREVIEW_END/, ''));
      Object.assign(rec, { ok: out.ok && !billing && p.text !== '', findings: p.findings, costUsd: p.costUsd, turns: p.turns });
      text = p.text;
      items = p.items;
    } catch { /* recorded as a failed review below */ }
    const author = this.authorFor({ head: m.head, branch: m.branch });
    const next = d.loadState();
    next.reviews = [...(next.reviews ?? []), rec].slice(-RECENT_REVIEWS_KEPT);
    const t = next.totals ?? { reviews: 0, failed: 0, findings: 0, costUsd: 0 };
    t.reviews++;
    if (!rec.ok) t.failed++;
    t.findings += rec.findings;
    t.costUsd += rec.costUsd;
    next.totals = t;
    next.ledger = [...(next.ledger ?? this.history()), ledgerRow(rec, author)];
    const short = m.head.slice(0, 9);
    const fresh: MergeReviewFinding[] = rec.ok ? items.map((item, i) => ({ id: `${short}#${i + 1}`, repo: m.repo, head: m.head, text: item.text.slice(0, FINDING_TEXT_CAP), severity: item.severity, ...(author ? { author } : {}) })) : [];
    next.findingList = [...(next.findingList ?? []), ...fresh].slice(-FINDINGS_KEPT);
    if (rec.ok) next.lastReviewed = { ...(next.lastReviewed ?? {}), [m.repo]: m.head };
    if (billing) next.retired = 'billing error: the promo credit looks spent or invalid';
    d.saveState(next);
    try { d.publishFindings(next.findingList ?? []); } catch { /* the scorecard is a convenience */ }
    let sentBack: readonly string[] = [];
    if (fresh.length) { try { sentBack = d.findingsLanded?.(fresh) ?? []; } catch { /* the card view is a convenience */ } }
    d.log({ kind: 'merge-review', repo: m.repo, head: m.head, ok: rec.ok, findings: rec.findings, costUsd: rec.costUsd, turns: rec.turns, ...authorFields(author) });
    if (rec.ok) {
      d.notifyBoss(
        `merge review: ${rec.findings} finding(s) on ${m.head.slice(0, 9)} (${m.repo.split('/').pop()})`,
        `${text}\n\nFinding ids: ${fresh.map((f) => f.id).join(', ') || 'none'} (set a verdict with tools/merge-review-score.cjs). Cost ${usd(rec.costUsd)}, ${rec.turns} turns. Read-only second opinion; confirm before acting.${sentBack.length ? `\nCamp sent ${sentBack.join(', ')} back to its worker for the blocking finding(s): judge them "fixed" once re-reviewed, no follow-up card.` : ''}`
      );
    }
    if (billing) d.notifyBoss('merge review retired: billing error', `The credits review stopped itself: ${next.retired}. No more reviews will run.`);
  }

  private history(): ReviewLedgerRow[] {
    try { return this.deps.reviewHistory?.() ?? []; } catch { return []; }
  }

  /** Never throws: a failed lookup only leaves the review unattributed. */
  private authorFor(q: ReviewAuthorQuery): ReviewAuthor | undefined {
    try { return this.deps.authorOf?.(q); } catch { return undefined; }
  }

  private reportBody(s: MergeReviewState, kind: 'periodic' | 'final'): string {
    const d = this.deps;
    const t = s.totals ?? { reviews: 0, failed: 0, findings: 0, costUsd: 0 };
    const rows = s.ledger ?? this.history();
    const a = analyzeMergeReviews(rows, d.verdicts(), d.cardInfo);
    const left = d.creditLeft?.();
    return [
      `Merge review ${kind === 'final' ? 'final report' : 'report'}: ${rows.length ? a.total.reviews : t.reviews} reviews (${rows.length ? a.total.failed : t.failed} failed), ${usd(rows.length ? a.total.costUsd : t.costUsd)} spent${left ? `, credit left ${left}` : ''}.`,
      ...formatAnalytics(a),
      ...(s.retired ? [`Retired: ${s.retired}.`] : [])
    ].join('\n');
  }

  /** Posts the 2-day reports to the card, and one final report once a billing error retires the reviews. */
  async tickReport(): Promise<void> {
    const d = this.deps;
    const s = d.loadState();
    if (!d.enabled() || !s.totals) return;
    const now = d.now();
    const when = (date: string): number => Date.parse(`${date}${REPORT_HOUR_UTC}`);
    if (s.retired) {
      if (s.finalReported) return;
      s.finalReported = true;
      d.saveState(s);
      d.postResult(this.reportBody(s, 'final'));
      return;
    }
    const done = new Set(s.reported ?? []);
    const due = MERGE_REVIEW_REPORT_DATES.filter((date) => now >= when(date) && !done.has(date));
    if (due.length) {
      s.reported = [...done, ...due];
      d.saveState(s);
      d.postResult(this.reportBody(s, 'periodic'));
    }
  }
}
