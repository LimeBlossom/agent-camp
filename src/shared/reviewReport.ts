/**
 * The reviewer agent and its typed close-out report (card 2441; card 2446 imports it for the reviewer's own side).
 * One place decides who reviews (the live registry agent whose role is Code Reviewer) and what a report must carry,
 * so the harness can act on a verdict with no Boss turn.
 */

import { campToolCall, type CampToolEngine } from './campToolCall';
import { OWED_QUESTION_SHAPE, type OwedQuestion, parseOwedQuestion } from './owedQuestion';
import { CARD_HARMS, harmFieldsOf, harmShapeError, type CardHarmFields } from './campCardBar';
import { coverageStepsOf, tokensError } from './closeFields';

/** A reviewer's role may name the projects it reviews first: "Code Reviewer (PokeCamp)" or "Code Reviewer (WWR, Vault)". */
const REVIEWER_ROLE_PATTERN = /^Code Reviewer(?:\s*\(([^)]*)\))?$/;

/** How many more open review cards a reviewer's home projects may queue before the other reviewers take them too. */
export const OFF_HOME_REVIEW_LOAD = 3;

/** The projects a reviewer role names, [] for a plain "Code Reviewer" (no home projects), or null for a role that is not a reviewer. */
export function reviewerProjectsOf(role: unknown): string[] | null {
  const m = typeof role === 'string' ? REVIEWER_ROLE_PATTERN.exec(role.trim()) : null;
  if (!m) return null;
  return (m[1] ?? '').split(',').map((p) => p.trim()).filter(Boolean);
}

export function isReviewerRole(role: unknown): boolean {
  return reviewerProjectsOf(role) !== null;
}

export type ReviewVerdict = 'accept' | 'send_back';
export interface ReviewFix { where: string; scenario: string; expected: string }
/** An out-of-scope defect in shipped behaviour: the title and the input or state that gives a wrong result today. */
export interface ReviewLeftover extends CardHarmFields { title: string; scenario: string }
export interface ReviewReport {
  card: string;
  head: string;
  verdict: ReviewVerdict;
  fixes: ReviewFix[];
  escalate: false | { reason: string };
  /** On a send_back: no commit is asked for, so the next done may name the same head. */
  noCodeChange?: boolean;
  coverage: Array<{ step: number; evidence: string }>;
  tokens?: unknown;
  leftovers: ReviewLeftover[];
  needs_boss?: { reason: string };
  owedQuestion?: OwedQuestion;
  reviewVerdicts?: Record<string, unknown>;
}

type Raw = Record<string, unknown>;
/** A title that says there is nothing to file. */
const NO_LEFTOVER = /^(none|n\/a|na|nil|no leftovers?|nothing)\.?$/i;
const isObj = (v: unknown): v is Raw => !!v && typeof v === 'object' && !Array.isArray(v);
const text = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;

interface AgentLike { id?: unknown; role?: unknown; archived?: unknown; lastSeen?: unknown }

/** The id of the live agent whose role is Code Reviewer, or undefined (never a fallback to the Boss). Takes the
 *  registry's agents as a list or as the registry's id-keyed object. */
export function reviewerIdOf(agents: readonly AgentLike[] | Record<string, AgentLike> | undefined): string | undefined {
  const list = Array.isArray(agents) ? agents : Object.entries(agents ?? {}).map(([id, a]) => ({ ...a, id: a?.id ?? id }));
  const hit = list.find((a) => a && isReviewerRole(a.role) && a.archived !== true && typeof a.id === 'string');
  return hit ? String(hit.id) : undefined;
}

const agentList = (agents: readonly AgentLike[] | Record<string, AgentLike> | undefined): AgentLike[] =>
  Array.isArray(agents) ? [...agents] : Object.entries(agents ?? {}).map(([id, a]) => ({ ...a, id: a?.id ?? id }));

/** Every agent with the Code Reviewer role, archived or not: the seats whose merge-review verdicts a close counts. */
export function reviewerSeatIdsOf(agents: readonly AgentLike[] | Record<string, AgentLike> | undefined): string[] {
  return agentList(agents).filter((a) => a && isReviewerRole(a.role) && typeof a.id === 'string').map((a) => String(a.id));
}

/** The live reviewer a new review card goes to: a Code Reviewer, neither archived nor `off`, with the fewest open
 *  review cards (`load`); a tie goes to the one seen longest ago. Undefined when no reviewer is live.
 *  With a `project`, its home reviewers (those whose role names it; with none, those whose role names no project)
 *  are ahead of the rest by OFF_HOME_REVIEW_LOAD cards. */
export function pickReviewer(
  agents: readonly AgentLike[] | Record<string, AgentLike> | undefined,
  opts: { load: (id: string) => number; off?: (id: string) => boolean; project?: string }
): string | undefined {
  const live = agentList(agents).filter((a) => a && isReviewerRole(a.role) && a.archived !== true && typeof a.id === 'string' && opts.off?.(String(a.id)) !== true);
  const projectsOf = (a: AgentLike): string[] => reviewerProjectsOf(a.role) ?? [];
  const named = !!opts.project && live.some((a) => projectsOf(a).includes(opts.project as string));
  const home = (a: AgentLike): boolean => !opts.project || (named ? projectsOf(a).includes(opts.project) : projectsOf(a).length === 0);
  const anyHome = live.some(home);
  const cost = (a: AgentLike): number => opts.load(String(a.id)) + (anyHome && !home(a) ? OFF_HOME_REVIEW_LOAD : 0);
  const seen = (a: AgentLike): number => (typeof a.lastSeen === 'number' ? a.lastSeen : 0);
  live.sort((a, b) => cost(a) - cost(b) || seen(a) - seen(b));
  return live.length ? String(live[0].id) : undefined;
}

/** Every reviewVerdicts value a report may carry, as reviewVerdictRules.cjs accepts them (test/review-report-verdict-forms). */
export const REPORT_VERDICT_FORMS = ['"false"', '"fixed"', '{"verdict": "real", "missed": true}', '{"verdict": "real", "card": "<follow-up card id>", "outOfScope": "<why it is outside this card>"}'] as const;

/** How the reviewer reports on a review card: the shape parseReviewReport reads, as one line for the card text. */
export function reviewReportShape(reviewCardId: string, cardId: string, steps: readonly { title: string }[], engine: CampToolEngine): string {
  const numbered = steps.map((s, i) => `${i + 1} "${s.title}"`).join(', ');
  return `Report: call ${campToolCall('finish_card', engine)} with cardId ${reviewCardId}, brief, summary and the typed report in its "review" field (a JSON object) {"card": "${cardId}", "head": "<full sha you reviewed>", "verdict": "accept" | "send_back", `
    + '"fixes": [{"where", "scenario", "expected"}] (at least one on a send_back), "escalate": false | {"reason"}, optional "noCodeChange": true (a send_back whose fixes need no commit), '
    + `"coverage": [{"step": <number>, "evidence"}] (an accept needs one entry for each of ${cardId}'s steps: ${numbered}), `
    + '"tokens": {"net": "lower" | "same" | "higher", "adds", "removes", "payer", "reason"} (all five non-empty; write "none" where nothing applies), '
    + '"leftovers": [{"title", "scenario", "harm"?, "harmEvidence"?}] (only an out-of-scope defect in behaviour that ships, with the input or state and the wrong result it gives today; a missing test for working behaviour, a comment, docblock, import or naming point, a tidy, a "could/consider" idea or a race with no reproducing scenario is neither a leftover nor a send-back reason; on a PokeCamp card a leftover gets its own card only with "harm": ' + CARD_HARMS.map((h) => `"${h}"`).join(' | ') + ' and "harmEvidence", where it was seen, else it stays a note; [] if none), "reviewVerdicts": {"<sha>#<n>": ' + REPORT_VERDICT_FORMS.join(' | ') + '} (every merge-review finding listed; a bare "real" is refused), '
    + 'optional "needs_boss": {"reason"} for a question only the Boss can answer, optional "owedQuestion": {"question", "options"} when the work ends in a question for Lime (the card then stays open until Lime is asked)}.';
}

/** The reviewer's id, live first, else an archived one: whose merge-review verdicts a close counts. */
export function reviewerSeatIdOf(agents: readonly AgentLike[] | Record<string, AgentLike> | undefined): string | undefined {
  const live = reviewerIdOf(agents);
  if (live) return live;
  const list = Array.isArray(agents) ? agents : Object.entries(agents ?? {}).map(([id, a]) => ({ ...a, id: a?.id ?? id }));
  const hit = list.find((a) => a && isReviewerRole(a.role) && typeof a.id === 'string');
  return hit ? String(hit.id) : undefined;
}

/** True when the registry has a reviewer at all, live or archived: the floor runs the reviewer flow. */
export function hasReviewerSeat(agents: readonly AgentLike[] | Record<string, AgentLike> | undefined): boolean {
  const list = Array.isArray(agents) ? agents : Object.values(agents ?? {});
  return list.some((a) => a && isReviewerRole(a.role));
}

/** Why a typed review report cannot be acted on, or undefined. `steps` is the reviewed card's step count: an accept
 *  maps every step to its evidence. */
export function reviewReportError(r: unknown, opts: ReviewStepsOpts): string | undefined {
  if (!isObj(r)) return 'the done carries no typed review object';
  if (!text(r.card) || !text(r.head)) return 'review.card and review.head must name the reviewed card and the head you reviewed';
  if (r.verdict !== 'accept' && r.verdict !== 'send_back') return 'review.verdict must be "accept" or "send_back"';
  const fixes = Array.isArray(r.fixes) ? r.fixes : [];
  if (!Array.isArray(r.fixes)) return 'review.fixes must be a list ([] for an accept)';
  for (const f of fixes) {
    if (!isObj(f) || !text(f.where) || !text(f.scenario) || !text(f.expected)) return 'each review fix needs where, scenario and expected';
  }
  if (r.escalate !== false && !(isObj(r.escalate) && text(r.escalate.reason))) return 'review.escalate must be false or {"reason": "..."}';
  if (r.noCodeChange !== undefined && typeof r.noCodeChange !== 'boolean') return 'review.noCodeChange must be true or false';
  if (r.noCodeChange === true && r.verdict !== 'send_back') return 'review.noCodeChange is only for a send_back';
  if (r.leftovers !== undefined) {
    if (!Array.isArray(r.leftovers)) return 'review.leftovers must be a list of {title, scenario}';
    for (const l of r.leftovers) {
      if (!isObj(l) || !text(l.title) || !text(l.scenario)) return 'each review leftover needs a title and a scenario (the input or state and the wrong result it gives today); drop a nit instead of listing it';
      const harmErr = harmShapeError(l);
      if (harmErr) return `review leftover "${l.title.trim()}": ${harmErr}`;
      if (NO_LEFTOVER.test(l.title.trim())) return `review.leftovers lists "${l.title.trim()}" as a leftover; use [] for none`;
    }
  }
  if (r.owedQuestion !== undefined && !parseOwedQuestion(r.owedQuestion)) return `review.${OWED_QUESTION_SHAPE}`;
  if (r.needs_boss !== undefined && !(isObj(r.needs_boss) && text(r.needs_boss.reason))) return 'review.needs_boss must be {"reason": "..."} with a reason';
  const tokens = tokensError(r.tokens);
  if (tokens) return `review.${tokens}`;
  if (r.verdict === 'send_back') {
    if (!fixes.length) return 'a send_back needs at least one fix (where, scenario, expected)';
    return undefined;
  }
  const coverage = Array.isArray(r.coverage) ? r.coverage : [];
  const steps = coverageSteps(coverage);
  if (coverage.some((c, i) => !isObj(c) || steps[i] === undefined)) return 'each coverage entry needs an integer step';
  const misnamed = misnamedCoverage(coverage, steps, opts.titles);
  if (misnamed.length) return `${misnamed.join('; ')}; number each coverage step`;
  const missing: number[] = [];
  for (let step = 1; step <= opts.steps; step++) {
    if (!coverage.some((c, i) => isObj(c) && steps[i] === step && text(c.evidence))) missing.push(step);
  }
  if (missing.length) return `an accept needs coverage evidence for step${missing.length > 1 ? 's' : ''} ${missing.join(', ')} of ${opts.steps}`;
  return undefined;
}

/** The card's step count, and its step titles when known (they let an unnumbered label be checked against its slot). */
export type ReviewStepsOpts = { steps: number; titles?: readonly string[] };

const normalizeLabel = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/** Unnumbered coverage labels that name another step's title but not their own slot's (card lo39wz): position
 *  crediting would count that evidence for the wrong step. A label naming no title stays credited by position.
 *  `steps` holds the slot coverageSteps gave each entry. */
function misnamedCoverage(coverage: unknown[], steps: readonly (number | undefined)[], titles: readonly string[] | undefined): string[] {
  if (!titles?.length) return [];
  const norm = titles.map((t) => normalizeLabel(String(t ?? '')));
  const out: string[] = [];
  const namedAt = coverage.map((c) => {
    if (!isObj(c) || typeof c.step !== 'string' || /^\s*\d/.test(c.step)) return [] as number[];
    const label = ` ${normalizeLabel(c.step)} `;
    return norm.flatMap((t, k) => (t && label.includes(` ${t} `) ? [k + 1] : []));
  });
  coverage.forEach((c, i) => {
    if (!isObj(c) || typeof c.step !== 'string' || /^\s*\d/.test(c.step)) return;
    const slot = steps[i];
    const named = namedAt[i];
    if (slot === undefined || !named.length || named.includes(slot)) return;
    // A title word inside a label ("code review of the failing set") is not proof of a swap: refuse only when the
    // slot it names holds an entry that itself names some other step (the labels contradict each other).
    const contradicted = named.some((k) => coverage.some((_, j) => j !== i && steps[j] === k && namedAt[j].length > 0 && !namedAt[j].includes(k)));
    if (!contradicted) return;
    out.push(`coverage entry ${i + 1} ("${c.step}") names ${named.map((k) => `step ${k} "${titles[k - 1]}"`).join(' and ')}, not step ${slot}`);
  });
  return out;
}

/** The step number each coverage entry covers, read by coverageStepOf as the close path reads it (an integer, a
 *  positive-integer string, a label opening with the number then a word: "1 code: tests"; undefined for anything else),
 *  except that a name-only label takes its place among the unnumbered entries (a reviewer that labels steps by name
 *  lists them in order), so a numbered entry ahead of it does not shift it. Positional credit is kept on purpose (card loegpq): archived real verdicts label
 *  steps by name only ("FireBoltCapture: reset in finally"), so rejecting or title-matching them would refuse genuine
 *  accepts. Count and non-empty evidence still gate; the one title check is misnamedCoverage (card lo39wz), which
 *  refuses only a label that names another step's title and not its own slot's. */
const coverageSteps = (coverage: unknown[]): (number | undefined)[] => coverageStepsOf(coverage);

/** A report carried in a done's body (card 3393): a `REVIEW_JSON: {...}` line, a JSON object that is the report, or
 *  one wrapping it as {"review": {...}, "cardId"?}. Undefined when the body carries none. */
export function reviewFromBody(body: unknown): { review: unknown; cardId?: string } | undefined {
  if (typeof body !== 'string') return undefined;
  const tryParse = (t: string): unknown => { const a = t.indexOf('{'); const b = t.lastIndexOf('}'); if (a < 0 || b <= a) return undefined; try { return JSON.parse(t.slice(a, b + 1)); } catch { return undefined; } };
  const marked = /^\s*REVIEW_JSON\s*:\s*(.*)$/m.exec(body);
  const o = (marked && tryParse(marked[1])) ?? tryParse(body);
  if (!isObj(o)) return undefined;
  if (isObj(o.review) && text(o.review.verdict)) return { review: o.review, ...(text(o.cardId) ? { cardId: o.cardId } : {}) };
  if (!text(o.verdict) || !text(o.card)) return undefined;
  return { review: o, ...(text(o.cardId) ? { cardId: o.cardId } : {}) };
}

/** The typed report from a reviewer's done message: its `review` field, or the report in its body. */
export function parseReviewReport(msg: { review?: unknown; body?: unknown } | undefined, opts: ReviewStepsOpts): { ok: true; report: ReviewReport } | { ok: false; error: string } {
  const r: unknown = msg?.review ?? reviewFromBody(msg?.body)?.review;
  const error = reviewReportError(r, opts);
  if (error) return { ok: false, error };
  const x = r as Raw;
  const raw = Array.isArray(x.coverage) ? (x.coverage as Raw[]) : [];
  const steps = coverageSteps(raw);
  const coverage = raw.map((c, i) => ({ ...c, step: steps[i] })).filter((c) => c.step !== undefined);
  return { ok: true, report: { ...(x as unknown as ReviewReport), leftovers: Array.isArray(x.leftovers) ? (x.leftovers as ReviewLeftover[]).map((l) => ({ title: l.title.trim(), scenario: l.scenario.trim(), ...harmFieldsOf(l) })) : [], coverage: coverage as unknown as ReviewReport['coverage'] } };
}
