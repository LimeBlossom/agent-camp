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
/** `playerText` is the wording a player-text finding names; the Boss's keep of all of it on `cardId` resolves the finding. */
export interface MergeReviewFinding { id: string; repo: string; head: string; text: string; severity?: MergeReviewSeverity; author?: ReviewAuthor; noCodeChange?: true; playerText?: string[]; cardId?: string }
export type MergeReviewVerdicts = Record<string, { verdict?: string; missed?: boolean; card?: string }>;
const DIFF_CAP_CHARS = 400_000;
const RECENT_REVIEWS_KEPT = 40;
const FINDING_TEXT_CAP = 600;
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
/** The file kinds that hold shipped wording. Without this the search reads every asset in a Unity tree. */
const SOURCE_GLOBS = ['cs', 'rs', 'ts', 'js', 'json', 'csv', 'txt', 'prefab', 'unity'].map((ext) => `*.${ext}`);
const RECENT_LINES_REPORTED = 10;
/** A run Camp refused before it started (ledger spent, no key): creditsJob answers with this prefix. */
const REFUSED_PATTERN = /^\s*refused\b/i;
const INFRA_REASON_CAP = 200;
const BILLING_PATTERN = /billing_error|credit balance|insufficient[_ ]credit/i;

/** card: the card's brief (reviewCardBrief), so the reviewer can check each step against its tests. */
export interface MergeReviewJob { repo: string; head: string; base: string; diff: string; changedFiles: string[]; card?: string; cardId?: string }

const CARD_DESCRIPTION_CAP = 6000;
/** Card 655: written to CARD.md only when visualApprovalCovers says Lime approved this head from an embedded review image. */
export const VISUAL_APPROVAL_LINE = 'Lime approved the visual change from an embedded review image';

/** The card as the reviewer reads it (.merge-review/CARD.md): what each step asks for, so a test that does not prove its step is caught here and not in a Boss send-back. */
/** Card 655: a finding that only says no check shows the symptom on the parent. A real defect word keeps it blocking. */
const COVERAGE_ONLY = /\b(no (?:test|check|unit test|assertion)s?\b[^.]*(?:parent|symptom|covers?|exercis|prove|fails? )|red[- ]on[- ]the[- ]parent|red[- ]on[- ]parent|not exercised|tests? only (?:regex|check|assert)|untested|no coverage)/i;
const REAL_DEFECT = /\b(broken|compile|typecheck|syntax|crash|throws?|exception|wrong file|regression|bug|incorrect|fails? to|undefined|null deref|dead (?:code|feature)|never (?:runs|written|set))\b/i;
export const isCoverageOnlyFinding = (text: string): boolean => COVERAGE_ONLY.test(text) && !REAL_DEFECT.test(text);
/** On a head whose CARD.md carries the visual approval line, a coverage-only blocking finding becomes non-blocking. */
export function downgradeCoverageOnly<T extends { text: string; severity: MergeReviewSeverity }>(items: T[], card: string | undefined): T[] {
  if (!card || !card.includes(VISUAL_APPROVAL_LINE)) return items;
  return items.map((i) => (i.severity === 'blocking' && !(i as { malformed?: true }).malformed && isCoverageOnlyFinding(i.text) ? { ...i, severity: 'non-blocking' as const } : i));
}

export function reviewCardBrief(card: (StepsCard & { id?: unknown; title?: unknown; description?: unknown; result?: unknown }) | undefined, visualApproved?: boolean): string | undefined {
  if (!card || typeof card.id !== 'string') return undefined;
  const desc = typeof card.description === 'string' ? card.description.slice(0, CARD_DESCRIPTION_CAP) : '';
  const steps = cardSteps(card).map((s, i) => `${i + 1}. ${s.title}${s.kind ? ` (${s.kind})` : ''}`);
  const ready = card.testsReady as { uncovered?: Array<{ step?: unknown; why?: unknown }> } | undefined;
  const uncovered = Array.isArray(ready?.uncovered) ? ready.uncovered.map((u) => `- step ${String(u.step)}: ${String(u.why)}`) : [];
  const result = typeof card.result === 'string' ? card.result.slice(0, CARD_DESCRIPTION_CAP) : '';
  return [`# ${card.id}: ${typeof card.title === 'string' ? card.title : ''}`, '',
    ...(visualApproved === true ? [VISUAL_APPROVAL_LINE, ''] : []), '## Steps', ...steps,
    ...(uncovered.length ? ['', '## Steps the worker declared without a test', ...uncovered] : []),
    ...(desc ? ['', '## Description', desc] : []),
    ...(result ? ['', '## Result', result] : [])].join('\n');
}
import { addedPlayerText, checksPlayerText, PLAYER_TEXT_CONTEXT, playerTextFiles, playerTextFinding, reviewPlayerText, shippedSearchTerms, shippedText, type PlayerTextCommit } from './playerTextInspiration';
import { patchKey } from './writingSkillUse';

/** Card 827: what the caller knows about the card for the game-writing gate. loadOf reads the commit's own session. */
export interface WritingReviewInput { approved?: string[]; cut?: string[]; loadOf: (sha: string, commitMs: number, patchId?: () => string | undefined) => { state: PlayerTextCommit['load']; key: string } }
import { NO_ENGINE_REASON } from './reviewRoute';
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
  /** One commit's patch id (cleanRebase.commitPatchId); without it an accept covers only the accepted sha. */
  patchId?: (repo: string, rev: string) => string | undefined;
  /** Where the branch's own commits start (cardRange.ts), or null when git cannot say: the review then covers everything past the target. */
  cardBase?: (repo: string, target: string, head: string) => string | null;
  runReview: (job: MergeReviewJob) => Promise<{ ok: boolean; stdout: string; creditRefused?: boolean }>;
  /** Why the credit cannot pay for a review now (exhausted, reserved), or null. A refusal skips the review instead of failing it. */
  creditRefusal?: () => string | null;
  /** Card 5365: a subscription engine that reviews while the credit is refused. engine() is its name, or null when none is available. */
  fallback?: { engine: () => string | null; run: (job: MergeReviewJob, engine: string) => Promise<{ ok: boolean; stdout: string }> };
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
  /** The wording kept on a card (playerTextApproved). */
  approvedText?: (cardId: string) => readonly string[];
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
/** scenario: the design reviewer's state and wrong outcome (designReview.ts drops a blocking finding without one).
 *  malformed: the findings block did not parse; it blocks whatever the caller filters on. */
type ReviewItem = { text: string; severity: MergeReviewSeverity; scope?: ReviewScope; scenario?: string; malformed?: true; noCodeChange?: true; playerText?: string[] };
type RawFinding = { severity?: unknown; text?: unknown; scope?: unknown; scenario?: unknown; noCodeChange?: unknown };

function toItem(f: RawFinding): ReviewItem {
  return {
    text: typeof f?.text === 'string' && f.text.trim() ? f.text.trim() : JSON.stringify(f),
    severity: SEVERITIES.includes(f?.severity as MergeReviewSeverity) ? (f.severity as MergeReviewSeverity) : 'blocking',
    ...(SCOPES.includes(f?.scope as ReviewScope) ? { scope: f.scope as ReviewScope } : {}),
    ...(typeof f?.scenario === 'string' && f.scenario.trim() ? { scenario: f.scenario.trim() } : {}),
    ...(f?.noCodeChange === true ? { noCodeChange: true as const } : {}),
  };
}

/** The reviewer ends with a fenced json block {"findings":[{"severity":"blocking|non-blocking","text":"..."}]}.
 *  Fails closed: a finding with a missing or unknown severity or an unparseable block counts as blocking. A review with
 *  no block at all is a failed review (noBlock), never parsed from prose. */
const REVIEW_FINDINGS_PREFIX = 'REVIEW_FINDINGS ';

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

/** The last fenced json block's findings; undefined when the text has none. Prose is never parsed for findings: a
 *  numbered line is as likely to be the reviewer's own step summary ("1. Tests: done") as a defect, so a review with
 *  no block is a reviewer error (parseReview.noBlock), not a verdict. The block is authoritative, empty list included. */
function parseItems(text: string): ReviewItem[] | undefined {
  const blocks = [...text.matchAll(/```json\s*\n([\s\S]*?)\n\s*```/g)];
  const last = blocks[blocks.length - 1];
  if (!last) return undefined;
  try {
    const parsed = JSON.parse(last[1]) as { findings?: unknown };
    if (!Array.isArray(parsed?.findings)) throw new Error('no findings array');
    return parsed.findings.map(toItem);
  } catch {
    return [{ text: `Review findings block was not valid JSON: ${text.slice(0, 300)}`, severity: 'blocking', malformed: true }];
  }
}

/** noBlock: the reviewer wrote prose but no findings block. It carries no findings; callers record the review as failed. */
export function parseReview(stdout: string): { text: string; findings: number; items: ReviewItem[]; costUsd: number; turns: number; noBlock: boolean } {
  const m = stdout.match(/REVIEW_BEGIN\n([\s\S]*?)\nREVIEW_END/);
  const text = (m?.[1] ?? '').trim();
  const found = structuredItems(stdout) ?? parseItems(text);
  const noBlock = !found && text !== '';
  const items = found ?? [];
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
  return { text, findings, items, costUsd, turns, noBlock };
}

/** True when a verdict ends a finding's hold: false, fixed, or real, outside the card's scope (outOfScope) and tracked
 *  on its own follow-up card. A real finding inside the card's scope holds until it is fixed on the card (card 2409). */
export const resolvedVerdict = (x?: { verdict?: string; card?: string; outOfScope?: string }): boolean =>
  x?.verdict === 'false' || x?.verdict === 'fixed' || (x?.verdict === 'real' && !!x.card?.trim() && !!x.outOfScope?.trim());

function ledgerRow(rec: MergeReviewRecord, author?: ReviewAuthor): ReviewLedgerRow {
  return { repo: rec.repo, head: rec.head, at: rec.at, ok: rec.ok, findings: rec.findings, costUsd: rec.costUsd, ...(author ? { cardId: author.cardId, assignee: author.assignee } : {}) };
}

const usd = (n: number): string => `$${n.toFixed(2)}`;

/** What the reviewer knows of one head (see ReviewStatus in approvedMerge). */
export type HeadReviewStatus =
  | { state: 'clean' | 'pending' | 'none' | 'failed' | 'unavailable' }
  | { state: 'infra'; reason: string }
  | { state: 'blocking'; blocking: string[]; noCodeChange?: true };

/** True when every finding says no commit settles it: their send-back asks for no code change. */
export const needsNoCommit = (findings: ReadonlyArray<{ noCodeChange?: true }>): boolean => findings.length > 0 && findings.every((f) => f.noCodeChange === true);

export class MergeReviewer {
  private chain: Promise<void> = Promise.resolve();
  /** Branch-head reviews queued or running, keyed repo + head: a second ask for the same head shares the run. */
  private readonly inFlight = new Map<string, ReturnType<MergeReviewer['reviewBranchNow']>>();
  /** Heads whose review ended without a stored record (skipped), so a waiter is not left waiting for one. */
  private readonly skipped = new Set<string>();
  /** Heads whose last review could not run at all (credit exhausted, refused): no verdict, so never a failed review. */
  private readonly infra = new Map<string, string>();

  /** The review state of `head`: a run in flight is pending; a stored run is clean, failed, or blocking when a blocking
   *  finding of it is unresolved. A finding judged false or fixed, or real, out of scope and on a follow-up
   *  card, no longer blocks; a real one with no card or no outOfScope reason still does. */
  reviewStatus(repo: string, head: string): HeadReviewStatus {
    const key = `${repo}\0${head}`;
    if (this.inFlight.has(key)) return { state: 'pending' };
    const st = this.deps.loadState();
    const run = [...(st.reviews ?? [])].reverse().find((r) => r.repo === repo && r.head === head);
    const down = this.infra.get(key);
    if (down !== undefined) return { state: 'infra', reason: down };
    if (!run) return this.skipped.has(key) ? { state: 'unavailable' } : { state: 'none' };
    // A run that failed while the credit is refused cannot be retried, so it waits on nothing: same as a skip.
    if (!run.ok) return this.deps.creditRefusal?.() && !this.deps.fallback?.engine() ? { state: 'unavailable' } : { state: 'failed' };
    const open = this.openBlocking(repo, head);
    return open.length ? { state: 'blocking', blocking: open.map((f) => f.text), ...(needsNoCommit(open) ? { noCodeChange: true as const } : {}) } : { state: 'clean' };
  }

  /** The blocking findings of `head` no verdict has resolved. */
  openBlocking(repo: string, head: string): MergeReviewFinding[] {
    const v = this.deps.verdicts();
    return (this.deps.loadState().findingList ?? [])
      .filter((f) => f.repo === repo && f.head === head && f.severity === 'blocking' && !resolvedVerdict(v[f.id]) && !this.keptByBoss(f));
  }

  private keptByBoss(f: MergeReviewFinding): boolean {
    if (!f.playerText?.length || !f.cardId) return false;
    const approved = this.deps.approvedText?.(f.cardId) ?? [];
    return f.playerText.every((s) => approved.includes(s));
  }

  constructor(private readonly deps: MergeReviewDeps) {}

  /** Who reviews now: undefined when the credit pays, the fallback engine's name when it is refused, null when it is refused and no engine is available. */
  private engineFor(): string | null | undefined {
    if (!this.deps.creditRefusal?.()) return undefined;
    return (this.deps.fallback && this.deps.fallback.engine()) || null;
  }

  /** Queues a pre-merge review of a branch head; returns typed findings split by severity. Never throws. */
  reviewBranch(opts: { repo: string; branch: string; head: string; base?: string; card?: string; cardId?: string; writing?: WritingReviewInput }): ReturnType<MergeReviewer['reviewBranchNow']> {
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

  /** Where a pre-merge review's range starts, and the range its diff reads; `opts.base` names the target branch. The
   *  card's base is diffed with two dots (cardRange.ts); only the bare target needs three. */
  private reviewRange(opts: { repo: string; head: string; base?: string }): { base: string; range: string } {
    const own = opts.base ? this.deps.cardBase?.(opts.repo, opts.base, opts.head) : `${opts.head}~1`;
    const base = own ?? opts.base!;
    return { base, range: `${base}${own ? '..' : '...'}${opts.head}` };
  }

  private async reviewBranchNow(opts: { repo: string; branch: string; head: string; base?: string; card?: string; cardId?: string; writing?: WritingReviewInput }): Promise<{
    ok: boolean; skipped?: boolean; skipReason?: string; infra?: boolean | string; head: string;
    findings: MergeReviewFinding[]; blocking: MergeReviewFinding[]; nonBlocking: MergeReviewFinding[]; text: string;
    /** Card 827: unrequested wording for a Lime ask, and hold keys of commits whose skill load could not be read. */
    textAsk?: string[]; unknownLoads?: string[];
  }> {
    const d = this.deps;
    const skipReason = !d.enabled() ? 'disabled' : !d.repos().includes(opts.repo) ? 'repo-not-watched' : d.loadState().retired ? 'retired' : '';
    if (skipReason) {
      d.log({ kind: 'merge-review-skipped', reason: skipReason, repo: opts.repo, head: opts.head, preMerge: true });
      return { ok: true, skipped: true, skipReason, head: opts.head, findings: [], blocking: [], nonBlocking: [], text: '' };
    }
    const { base, range } = this.reviewRange(opts);
    let preDiff = '';
    let textDiff = '';
    let changedFiles: string[] = [];
    let gitFailed = false;
    try {
      changedFiles = d.git(opts.repo, ['diff', '--name-only', '-z', range]).split('\0').filter(Boolean);
      preDiff = d.git(opts.repo, ['diff', '--src-prefix=a/', '--dst-prefix=b/', range]);
      textDiff = this.playerTextDiff(opts.repo, range);
    } catch { gitFailed = true; }
    if (!gitFailed && !preDiff.trim()) {
      d.log({ kind: 'merge-review-skipped', reason: 'empty-diff', repo: opts.repo, head: opts.head, preMerge: true });
      return { ok: true, skipped: true, skipReason: 'empty-diff', head: opts.head, findings: [], blocking: [], nonBlocking: [], text: '' };
    }
    const rec: MergeReviewRecord = { repo: opts.repo, head: opts.head, at: d.now(), ok: false, findings: 0, costUsd: 0, turns: 0 };
    let text = '';
    let items: ReviewItem[] = [];
    let billing = false;
    let infraWhy = '';
    let commits = '';
    try { commits = d.git(opts.repo, ['log', '--format=%B', `${base}..${opts.head}`]); } catch { /* no commit text: the card alone is checked */ }
    const { writing, findings: textFindings, flagged } = gitFailed ? { writing: undefined, findings: [] as string[], flagged: undefined }
      : this.textCheck(opts.repo, base, opts.head, opts.base, textDiff, opts.card ?? '', commits, opts.writing);
    const onCard = (playerText?: string[]): { playerText?: string[]; cardId?: string } => playerText?.length ? { playerText, ...(opts.cardId ? { cardId: opts.cardId } : {}) } : {};
    const textFinding = textFindings.length > 0;
    const textAsk = writing?.ask.length ? { textAsk: writing.ask } : {};
    const textHold = writing?.unknownLoads?.length ? { unknownLoads: writing.unknownLoads } : {};
    const textExtra = { ...textAsk, ...textHold };
    let engine = this.engineFor();
    if (!gitFailed && engine === null) {
      // No credit and no subscription engine: nothing can judge the branch, so it is a loud skip, not a failed review.
      d.log({ kind: 'merge-review-skipped', level: 'error', reason: NO_ENGINE_REASON, repo: opts.repo, head: opts.head, preMerge: true });
      const found: MergeReviewFinding[] = textFindings.map((t, i) => ({ id: `${opts.head.slice(0, 9)}#${i + 1}`, repo: opts.repo, head: opts.head, text: t.slice(0, FINDING_TEXT_CAP), severity: 'blocking', ...onCard(flagged) }));
      if (found.length) return { ok: true, head: opts.head, findings: found, blocking: found, nonBlocking: [], text: '' };
      return { ok: true, skipped: true, skipReason: NO_ENGINE_REASON, head: opts.head, findings: [], blocking: [], nonBlocking: [], text: '', ...textExtra };
    }
    try {
      if (gitFailed) throw new Error('diff failed');
      const diff = preDiff.slice(0, DIFF_CAP_CHARS);
      const job: MergeReviewJob = { repo: opts.repo, head: opts.head, base, diff, changedFiles, ...(opts.card ? { card: opts.card } : {}), ...(opts.cardId ? { cardId: opts.cardId } : {}) };
      let out: { ok: boolean; stdout: string; creditRefused?: boolean } = engine ? await d.fallback!.run(job, engine) : await d.runReview(job);
      // Card 1480: the credit reply was a refusal (exit 0, is_error): run it once on the subscription engine.
      const alt = !engine && out.creditRefused ? d.fallback?.engine() : null;
      if (alt) { engine = alt; out = await d.fallback!.run(job, alt); }
      const p = parseReview(out.stdout);
      billing = !engine && !out.ok && BILLING_PATTERN.test(out.stdout.replace(/REVIEW_BEGIN\n[\s\S]*?\nREVIEW_END/, ''));
      const bare = out.stdout.replace(/REVIEW_BEGIN\n[\s\S]*?\nREVIEW_END/, '');
      if (!out.ok && p.turns === 0 && p.text === '') infraWhy = billing ? 'credit exhausted' : REFUSED_PATTERN.test(bare) ? bare.trim().slice(0, INFRA_REASON_CAP) : '';
      Object.assign(rec, { ok: out.ok && !billing && p.text !== '' && !p.noBlock, findings: p.findings, costUsd: p.costUsd, turns: p.turns });
      text = p.text;
      items = downgradeCoverageOnly(p.items, opts.card);
    } catch { /* recorded as a failed review below */ }
    const key = `${opts.repo}\0${opts.head}`;
    // Card 827: a text ask or load hold outranks the infra path, so unrequested wording never rides it to a merge.
    if (infraWhy && !textFinding && !textAsk.textAsk && !textHold.unknownLoads) {
      // No engine could run the review: that is no verdict on the branch. Nothing is stored as a failed run,
      // the reviews are not retired, and the caller holds the merge and asks again later.
      this.infra.set(key, infraWhy);
      d.log({ kind: 'merge-review-infra', repo: opts.repo, head: opts.head, reason: infraWhy, preMerge: true });
      return { ok: false, infra: infraWhy, head: opts.head, findings: [], blocking: [], nonBlocking: [], text: '' };
    }
    this.infra.delete(key);
    const author = this.authorFor({ head: opts.head, branch: opts.branch });
    // The text rule is deterministic, so it lands even when the model review failed. It counts in rec before
    // totals and the ledger row are built, so every count agrees.
    for (const t of textFindings) { items = [...items, { text: t, severity: 'blocking', ...(flagged ? { playerText: flagged } : {}) }]; rec.findings++; }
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
    const fresh: MergeReviewFinding[] = rec.ok || textFinding ? items.map((item, i) => ({ id: `${short}#${i + 1}`, repo: opts.repo, head: opts.head, text: item.text.slice(0, FINDING_TEXT_CAP), severity: item.severity, ...(item.noCodeChange ? { noCodeChange: true as const } : {}), ...(author ? { author } : {}), ...onCard(item.playerText) })) : [];
    next.findingList = [...(next.findingList ?? []), ...fresh].slice(-FINDINGS_KEPT);
    d.saveState(next);
    try { d.publishFindings(next.findingList ?? []); } catch { /* the scorecard is a convenience */ }
    d.log({ kind: 'merge-review', repo: opts.repo, head: opts.head, ok: rec.ok, findings: rec.findings, costUsd: rec.costUsd, turns: rec.turns, ...(engine ? { engine } : {}), ...authorFields(author) });
    return {
      ok: rec.ok,
      // No verdict (billing, a crash, a timeout, empty output): the review service failed, the branch was not judged.
      // A local git failure is not a service outage: it stays a plain failed review, so the hold text does not blame the service.
      ...(rec.ok || gitFailed ? {} : { infra: true }),
      head: opts.head,
      findings: fresh,
      blocking: fresh.filter((f) => f.severity === 'blocking'),
      nonBlocking: fresh.filter((f) => f.severity !== 'blocking'),
      text,
      ...textExtra
    };
  }

  /** Card 827: the writing gate alone, with no model run, for a head the reviewer already accepted. Its result has
   *  the reviewBranch shape: text findings are blocking, plus the Lime ask and the unknown-load hold keys. */
  writingCheck(opts: { repo: string; branch: string; head: string; base?: string; card?: string; writing?: WritingReviewInput }): Awaited<ReturnType<MergeReviewer['reviewBranchNow']>> {
    const d = this.deps;
    const none = { ok: true, skipped: true, skipReason: 'the reviewer accepted this head', head: opts.head, findings: [], blocking: [], nonBlocking: [], text: '' };
    if (!d.enabled() || !d.repos().includes(opts.repo)) return none;
    const { base, range } = this.reviewRange(opts);
    let diff = '';
    try { diff = this.playerTextDiff(opts.repo, range); } catch { return none; }
    if (!diff.trim()) return none;
    let commits = '';
    try { commits = d.git(opts.repo, ['log', '--format=%B', `${base}..${opts.head}`]); } catch { /* the card alone is checked */ }
    const { writing, findings: texts, flagged } = this.textCheck(opts.repo, base, opts.head, opts.base, diff, opts.card ?? '', commits, opts.writing);
    const found: MergeReviewFinding[] = texts.map((t, i) => ({ id: `${opts.head.slice(0, 9)}#w${i + 1}`, repo: opts.repo, head: opts.head, text: t.slice(0, FINDING_TEXT_CAP), severity: 'blocking', ...(flagged?.length ? { playerText: flagged } : {}) }));
    return {
      ...none, findings: found, blocking: found,
      ...(writing?.ask.length ? { textAsk: writing.ask } : {}),
      ...(writing?.unknownLoads?.length ? { unknownLoads: writing.unknownLoads } : {})
    };
  }

  /** The branch diff the text check reads, or '' for a repo it does not cover. Kept apart from the model review's diff,
   *  whose DIFF_CAP_CHARS budget the wider context would use up. */
  private playerTextDiff(repo: string, range: string): string {
    if (!checksPlayerText(repo)) return '';
    return this.deps.git(repo, ['diff', PLAYER_TEXT_CONTEXT, '--src-prefix=a/', '--dst-prefix=b/', range]);
  }

  /** The text check both review paths run: the writing gate when the caller knows the card, else the citation rule.
   *  `flagged` is the wording its findings name. */
  private textCheck(repo: string, base: string, head: string, target: string | undefined, diff: string, card: string, messages: string, w: WritingReviewInput | undefined): { writing?: ReturnType<typeof reviewPlayerText>; findings: string[]; flagged?: string[] } {
    const shipped = this.shippedAt(repo, base, head, diff);
    const writing = w ? this.writingReview(repo, base, head, target, diff, card, messages, w, shipped) : undefined;
    if (writing) return { writing, findings: writing.findings, flagged: writing.flagged };
    const kept = new Set(w?.approved ?? []);
    const flagged = addedPlayerText(repo, diff, shipped).filter((s) => !kept.has(s));
    const legacy = flagged.length ? playerTextFinding({ repo, diff, card, commits: messages, shipped }) : undefined;
    return { findings: legacy ? [legacy] : [], flagged: legacy ? flagged : undefined };
  }

  /** The player text the merge base already has, read only from the files that hold a line the diff adds to a table.
   *  Undefined when there is none or git cannot say, so the line stays new. */
  private shippedAt(repo: string, base: string, head: string, diff: string): Set<string> | undefined {
    const terms = shippedSearchTerms(repo, diff);
    if (!terms.length) return undefined;
    const d = this.deps;
    try {
      const at = d.git(repo, ['merge-base', base, head]).trim();
      // Exits 1, which throws, when no file holds any of them.
      const hits = d.git(repo, ['grep', '-l', '-z', '-I', '-F', ...terms.flatMap((t) => ['-e', t]), at, '--', ...SOURCE_GLOBS]).split('\0').filter(Boolean);
      const files = playerTextFiles(repo, hits.map((h) => h.slice(at.length + 1)));
      if (!files.length) return undefined;
      return shippedText(repo, d.git(repo, ['--literal-pathspecs', 'diff', '--src-prefix=a/', '--dst-prefix=b/', EMPTY_TREE, at, '--', ...files]));
    } catch { return undefined; }
  }

  /** Card 827: per-commit diffs and times, so each string is checked against its own commit's skill load. Only
   *  runs when the whole diff adds player text, so other repos pay one regex pass. Unknown loads come back as keys. */
  private writingReview(repo: string, base: string, head: string, target: string | undefined, diff: string, card: string, messages: string, w: WritingReviewInput, shipped: ReadonlySet<string> | undefined): ReturnType<typeof reviewPlayerText> | undefined {
    if (!addedPlayerText(repo, diff, shipped).length) return undefined;
    const d = this.deps;
    const keysOf = new Map<string, string[]>();
    const commits: PlayerTextCommit[] = [];
    try {
      const log = d.git(repo, ['log', '--reverse', '--no-merges', '--format=%H %ct', `${base}..${head}`, ...(target ? [`^${target}`] : [])]);
      for (const row of log.split('\n').filter(Boolean)) {
        const [sha, ct] = row.trim().split(' ');
        const at = Number(ct) * 1000;
        const one = d.git(repo, ['show', PLAYER_TEXT_CONTEXT, '--format=', '--src-prefix=a/', '--dst-prefix=b/', sha]);
        const patchId = (): string | undefined => d.patchId?.(repo, sha);
        const load = w.loadOf(sha, at, patchId);
        // Card 888: a held commit is named by its sha and its patch, so the Boss's accept outlives a rebase.
        const patch = load.state === 'unknown' ? patchId() : undefined;
        keysOf.set(sha, [load.key, ...(patch ? [patchKey(patch)] : [])]);
        commits.push({ sha, diff: one, load: load.state });
      }
    } catch { return undefined; }
    const r = reviewPlayerText({ repo, card, messages, commits, approved: w.approved, cut: w.cut, finalDiff: diff, shipped });
    return r.unknownLoads ? { ...r, unknownLoads: r.unknownLoads.flatMap((sha) => keysOf.get(sha) ?? [sha]) } : r;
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
    let engine = this.engineFor();
    if (engine === null) { d.log({ kind: 'merge-review-skipped', level: 'error', reason: NO_ENGINE_REASON, repo: m.repo, head: m.head }); return; }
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
    let items: ReviewItem[] = [];
    let billing = false;
    try {
      if (gitFailed) throw new Error('diff failed');
      const diff = preDiff.slice(0, DIFF_CAP_CHARS);
      const job: MergeReviewJob = { repo: m.repo, head: m.head, base, diff, changedFiles };
      let out: { ok: boolean; stdout: string; creditRefused?: boolean } = engine ? await d.fallback!.run(job, engine) : await d.runReview(job);
      // Card 1480: the credit reply was a refusal (exit 0, is_error): run it once on the subscription engine.
      const alt = !engine && out.creditRefused ? d.fallback?.engine() : null;
      if (alt) { engine = alt; out = await d.fallback!.run(job, alt); }
      const p = parseReview(out.stdout);
      // Only a failed run's own output (never the review prose between the markers) can be a billing error.
      billing = !engine && !out.ok && BILLING_PATTERN.test(out.stdout.replace(/REVIEW_BEGIN\n[\s\S]*?\nREVIEW_END/, ''));
      Object.assign(rec, { ok: out.ok && !billing && p.text !== '' && !p.noBlock, findings: p.findings, costUsd: p.costUsd, turns: p.turns });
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
    const fresh: MergeReviewFinding[] = rec.ok ? items.map((item, i) => ({ id: `${short}#${i + 1}`, repo: m.repo, head: m.head, text: item.text.slice(0, FINDING_TEXT_CAP), severity: item.severity, ...(item.noCodeChange ? { noCodeChange: true as const } : {}), ...(author ? { author } : {}) })) : [];
    next.findingList = [...(next.findingList ?? []), ...fresh].slice(-FINDINGS_KEPT);
    if (rec.ok) next.lastReviewed = { ...(next.lastReviewed ?? {}), [m.repo]: m.head };
    if (billing) next.retired = 'billing error: the promo credit looks spent or invalid';
    d.saveState(next);
    try { d.publishFindings(next.findingList ?? []); } catch { /* the scorecard is a convenience */ }
    let sentBack: readonly string[] = [];
    if (fresh.length) { try { sentBack = d.findingsLanded?.(fresh) ?? []; } catch { /* the card view is a convenience */ } }
    d.log({ kind: 'merge-review', repo: m.repo, head: m.head, ok: rec.ok, findings: rec.findings, costUsd: rec.costUsd, turns: rec.turns, ...(engine ? { engine } : {}), ...authorFields(author) });
    if (rec.ok) {
      d.notifyBoss(
        `merge review: ${rec.findings} finding(s) on ${m.head.slice(0, 9)} (${m.repo.split('/').pop()})`,
        `${text}\n\nFinding ids: ${fresh.map((f) => f.id).join(', ') || 'none'} (the reviewer sets a verdict with its review_verdict camp tool: finding, verdict real|false|fixed|unjudged). Cost ${usd(rec.costUsd)}, ${rec.turns} turns. Read-only second opinion; confirm before acting.${sentBack.length ? `\nCamp sent ${sentBack.join(', ')} back to its worker for the blocking finding(s): judge them "fixed" once re-reviewed, no follow-up card.` : ''}`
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
