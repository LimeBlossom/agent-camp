import * as fs from 'node:fs';
import * as path from 'node:path';
import type { HiveStore } from './hiveSeams';
import { reviewVerdictOf, reviewVerdictsError } from '../shared/closeFields';

/** The disk calls the verdict files need; HiveManager passes its store so a test can swap in memory. */
export type VerdictStore = Pick<HiveStore, 'readText' | 'writeText' | 'rename'>;
const fsStore: VerdictStore = { readText: (p) => fs.readFileSync(p, 'utf8'), writeText: (p, t) => fs.writeFileSync(p, t), rename: (a, b) => fs.renameSync(a, b) };

/** `source`: the reviewed worker head the merge was made from; `sha` is another commit after a rebase or cherry-pick. */
export interface MergeLink { sha: string; repo: string; target: string; source?: string }

/** The harness act a worker's scorer sends to record verdicts; the harness writes the verdicts file. */
export const REVIEW_VERDICTS_ACT = 'review-verdicts';

/** The shortest commit prefix that counts as the same commit (git's default short sha). */
const MIN_SHA_PREFIX = 7;

/** The typed merge links on a card (card.merges, appended by every merge path). */
export function mergesOf(card: Record<string, unknown>): MergeLink[] {
  const m = card.merges;
  if (!Array.isArray(m)) return [];
  return m.filter((x): x is MergeLink => !!x && typeof x.sha === 'string' && typeof x.repo === 'string');
}

/** The task-patch body that records one merge on its card; every merge path sends this. */
export function mergeLinkPatch(cardId: string, link: MergeLink): Record<string, unknown> {
  return { id: cardId, mergesAppend: { sha: link.sha, repo: link.repo, target: link.target, ...(link.source ? { source: link.source } : {}) } };
}

/** The card's merges with `link` recorded once: a merge first linked without its source head gains it from a later link. */
export function withMergeLink(prior: MergeLink[], link: MergeLink): MergeLink[] {
  const next = { sha: link.sha.toLowerCase(), repo: link.repo, target: link.target, ...(link.source ? { source: link.source.toLowerCase() } : {}) };
  const at = prior.findIndex((m) => m.sha === next.sha && m.repo === next.repo);
  if (at < 0) return [...prior, next];
  // A source that is the landed commit itself says nothing the sha does not, so a repeated closeout writes no ledger.
  if (prior[at].source || !next.source || next.source === next.sha) return prior;
  return prior.map((m, i) => (i === at ? { ...m, source: next.source } : m));
}

/** Whether recording this merge would change nothing on the card. */
export function holdsMergeLink(card: Record<string, unknown>, link: MergeLink): boolean {
  const prior = mergesOf(card);
  return withMergeLink(prior, link) === prior;
}

/** Whether two commit ids name the same commit: one must be a prefix of the other, at least MIN_SHA_PREFIX long. */
export function sameCommit(a: string, b: string): boolean {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  const short = x.length <= y.length ? x : y;
  const long = short === x ? y : x;
  return short.length >= MIN_SHA_PREFIX && long.startsWith(short);
}

/** Whether the recorded merge was made from `head`. A conflict the gate resolved lands commits with other patches, so only this ties them to `head`. */
export function madeFrom(link: MergeLink, head: string): boolean {
  return !!link.source && sameCommit(link.source, head);
}

/** Ids of the merge-review findings on the commits the card's typed merges recorded: the published ones, and the ones
 *  the card itself holds, since the published scorecard keeps only the newest findings of the whole floor. */
export function findingIdsForCard(root: string | undefined, card: Record<string, unknown>, store: VerdictStore = fsStore): string[] {
  if (!root) return [];
  const links = mergesOf(card);
  if (!links.length) return [];
  const own = owedFindingsOf(card).map((f) => f.id).filter((id) => links.some((l) => sameCommit(id.split('#')[0], l.sha)));
  let list: Array<{ id?: unknown; head?: unknown; repo?: unknown }>;
  try { list = JSON.parse(store.readText(path.join(root, 'merge-review-scorecard.json'))); } catch { return own; }
  if (!Array.isArray(list)) return own;
  const published = list
    .filter((f) => typeof f?.id === 'string' && typeof f.head === 'string' && f.head.length > 0
      && links.some((l) => (f.repo === undefined || f.repo === l.repo) && sameCommit(f.head as string, l.sha)))
    .map((f) => f.id as string);
  return [...new Set([...published, ...own])];
}

/** Every finding id a verdict may name: the published scorecard's, and those the cards hold after the scorecard dropped them. */
export function judgeableFindingIds(root: string | undefined, cards: readonly unknown[], store: VerdictStore = fsStore): string[] {
  return [...new Set([...scorecardFindingIds(root, store), ...cards.filter(isRecord).flatMap((c) => owedFindingsOf(c).map((f) => f.id))])];
}

/** Every finding id on the published scorecard. */
export function scorecardFindingIds(root: string | undefined, store: VerdictStore = fsStore): string[] {
  if (!root) return [];
  try {
    const list = JSON.parse(store.readText(path.join(root, 'merge-review-scorecard.json')));
    return Array.isArray(list) ? list.map((f) => f?.id).filter((id): id is string => typeof id === 'string') : [];
  } catch { return []; }
}

export type ReviewVerdictsRequest = { ok: true; verdicts: Record<string, unknown> } | { ok: false; error: string };

import * as rulesModule from './reviewVerdictRules.cjs';

type ReviewRules = {
  isRecord: (v: unknown) => v is Record<string, unknown>;
  reviewVerdictsRequest: (body: unknown, findingIds: readonly string[]) => ReviewVerdictsRequest;
  mayScoreReviewVerdicts: (sender: string, godId: string | null, cards: readonly unknown[]) => boolean;
};
const rules = rulesModule as unknown as ReviewRules;
const { isRecord } = rules;

/** The rules a worker's `review-verdicts` body must pass (src/main/reviewVerdictRules.cjs, shared with the scorer CLI). */
export const reviewVerdictsRequest: (body: unknown, findingIds: readonly string[]) => ReviewVerdictsRequest = rules.reviewVerdictsRequest;

/** Whether a sender may record verdicts: the Boss, or an agent holding an open merge-review card. */
export const mayScoreReviewVerdicts: (sender: string, godId: string | null, cards: readonly unknown[]) => boolean = rules.mayScoreReviewVerdicts;

/** Why a card patch may not carry these verdicts on a floor with a reviewer. The Boss records one kind, a scope ruling:
 *  real, outside the card's scope, tracked on an existing follow-up card. Anything else would sit on the card while the
 *  merge review ignores it. */
export function patchVerdictsError(given: unknown, o: { cardId: string; seats: readonly string[]; findingIds: readonly string[]; cardExists: (id: string) => boolean }): string | undefined {
  const reviewer = o.seats.join(' or ');
  const ruling = '{"verdict": "real", "card": "<existing follow-up card id>", "outOfScope": "<why it is outside this card>"}';
  for (const [id, v] of Object.entries(isRecord(given) ? given : {})) {
    const e = reviewVerdictOf(v);
    const scoped = e?.verdict === 'real' && !!e.outOfScope && !!e.card && e.card !== o.cardId && o.cardExists(e.card);
    if (!scoped) return `${id}: a card patch records only a scope ruling, ${ruling}. "false", "fixed" and in-scope "real" are the reviewer's (${reviewer}). Nothing was changed`;
    if (!o.findingIds.includes(id)) return `${id} is not a merge-review finding id (copy it from the finding, <sha>#<n>). Nothing was changed`;
  }
  return undefined;
}

/** The harness records the Boss's verdicts itself, in the file the scoring script also writes.
 *  A rewrite drops the card the verdict no longer names and keeps the scorer's missed flag; "unjudged" removes the entry.
 *  A verdicts file that exists but cannot be parsed is an error: it is never overwritten. */
export function writeReviewVerdicts(root: string, verdicts: Record<string, unknown>, store: VerdictStore = fsStore): void {
  const file = path.join(root, 'merge-review-verdicts.json');
  let cur: Record<string, Record<string, unknown>> = {};
  let raw: string | undefined;
  try { raw = store.readText(file); } catch { raw = undefined; }
  if (raw !== undefined) {
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch (e) { throw new Error(`merge-review-verdicts.json is unreadable (${(e as Error).message}); not overwritten`); }
    if (!isRecord(parsed)) throw new Error('merge-review-verdicts.json is unreadable (not an object); not overwritten');
    cur = parsed as Record<string, Record<string, unknown>>;
  }
  for (const [id, v] of Object.entries(verdicts)) {
    if (v === 'unjudged' || (isRecord(v) && v.verdict === 'unjudged')) { delete cur[id]; continue; }
    const e = reviewVerdictOf(v);
    if (!e) continue;
    const priorMissed = isRecord(cur[id]) && cur[id].missed === true;
    const missed = priorMissed || (isRecord(v) && v.missed === true);
    cur[id] = { verdict: e.verdict, ...(missed ? { missed: true } : {}), ...(e.card ? { card: e.card } : {}), ...(e.outOfScope ? { outOfScope: e.outOfScope } : {}) };
  }
  const tmp = `${file}.tmp`;
  store.writeText(tmp, JSON.stringify(cur, null, 1));
  store.rename(tmp, file);
}

const verdictWord = (v: unknown): unknown => (isRecord(v) ? v.verdict : v);

/** Ids of the findings the card's recorded verdicts (card.reviewVerdicts) call real, at whatever head they were found. */
export function realFindingIds(card: object): string[] {
  const v = (card as { reviewVerdicts?: unknown }).reviewVerdicts;
  return isRecord(v) ? Object.entries(v).filter(([, x]) => verdictWord(x) === 'real').map(([id]) => id) : [];
}

/** Later verdicts laid over earlier ones. "unjudged" never clears a real one: that would drop the finding with no judgment. */
export function withVerdicts(prior: unknown, next: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = isRecord(prior) ? { ...prior } : {};
  for (const [id, v] of Object.entries(isRecord(next) ? next : {})) {
    if (verdictWord(v) === 'unjudged' && verdictWord(out[id]) === 'real') continue;
    out[id] = v;
  }
  return out;
}

/** The findings still real once `given` is laid over the card's verdicts, with no existing follow-up card and outOfScope
 *  reason. missed:true is a score of the review, so it settles nothing here. */
export function unsettledRealFindings(card: object, given: unknown, cardExists: (id: string) => boolean): string[] {
  const reviewVerdicts = withVerdicts((card as { reviewVerdicts?: unknown }).reviewVerdicts, given);
  return realFindingIds({ reviewVerdicts }).filter((id) => reviewVerdictsError(reviewVerdicts, [id], cardExists) !== undefined);
}

/** A merge-review finding on a card's merged commits, as the Boss is shown it (card.mergeReview.findings). */
export interface OwedFinding { id: string; file?: string; line?: number; text: string }

/** A `path.ext:line` location the reviewer wrote at the start of a finding's text. */
const FILE_LINE = /([\w][\w./-]*\.[A-Za-z]{1,5}):(\d+)/;

/** The findings as a card holds them: id, the file:line the text names when it names one, and the text. */
export function owedFindings(findings: ReadonlyArray<{ id: string; text: string }>): OwedFinding[] {
  return findings.map((f) => {
    const m = FILE_LINE.exec(f.text);
    return m ? { id: f.id, file: m[1], line: Number(m[2]), text: f.text } : { id: f.id, text: f.text };
  });
}

/** The findings a card's merge reviews recorded (card.mergeReview.findings), in the order they landed. */
export function owedFindingsOf(card: object): OwedFinding[] {
  const mr = (card as { mergeReview?: unknown }).mergeReview;
  const list = isRecord(mr) && Array.isArray(mr.findings) ? mr.findings : [];
  return list.filter((f): f is OwedFinding => isRecord(f) && typeof f.id === 'string' && typeof f.text === 'string');
}

/** Adds incoming findings to the prior list by id; a finding that comes again replaces its earlier text. */
export function withOwedFindings(prior: readonly OwedFinding[], incoming: readonly OwedFinding[]): OwedFinding[] {
  const byId = new Map<string, OwedFinding>();
  for (const f of [...prior, ...incoming]) byId.set(f.id, f);
  return [...byId.values()];
}

/** The card's recorded findings that have no verdict in the verdicts file yet: the ones the Boss still owes. */
export function owedVerdictFindings(card: object, judged: ReadonlySet<string>): OwedFinding[] {
  return owedFindingsOf(card).filter((f) => !judged.has(f.id));
}

/** The one line that names the verdicts still owed, or '' when none are. */
export function verdictsOwedLine(ids: readonly string[]): string {
  return ids.length ? `review verdicts owed: ${ids.join(', ')}` : '';
}

/** Mail and my-tasks lines for findings: the id, the location when known, then the text. */
export function ownedFindingLines(findings: readonly OwedFinding[]): string {
  return findings.map((f) => `  ${f.id}${f.file ? ` ${f.file}:${f.line}` : ''} ${f.text}`).join('\n');
}

/** Ids of the verdicts already written to merge-review-verdicts.json. */
export function judgedFindingIds(root: string | undefined, store: VerdictStore = fsStore): Set<string> {
  if (!root) return new Set();
  try {
    const v: unknown = JSON.parse(store.readText(path.join(root, 'merge-review-verdicts.json')));
    return new Set(isRecord(v) ? Object.keys(v) : []);
  } catch { return new Set(); }
}
