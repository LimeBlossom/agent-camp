/**
 * Card 5365: which engine runs a review. The API credit pays when it can; when it is refused (or there is no key)
 * the review runs on a subscription engine (the Claude CLI on the plan) through the same runReview path, and
 * only "no engine at all" skips, loudly.
 */
import { claudeHelperArgv, helperConclusion, type HelperRun } from './claudeHelper';
import { settingEffort } from './effortSetting';
import { NO_REVIEW_ENGINE, runSubscriptionReview, type SubscriptionExec } from './subscriptionReview';

export interface ReviewOut { ok: boolean; stdout: string; /** Card 1480: the credit path got a credit refusal; the caller re-runs on an engine. */ creditRefused?: boolean }

/** The engine name a fallback run records on its log row. */
export const CLAUDE_CLI_ENGINE = 'claude-cli';
/** The subscription model a fallback review runs on; without it the CLI takes the user's default, Opus. */
export const ENGINE_REVIEW_MODEL = 'sonnet';
/** A fallback run past this is killed and counts as a failed run. */
export const ENGINE_REVIEW_TIMEOUT_MS = 600_000;
/** The reason a review was skipped for want of any engine; the log row and the skip result carry it. */
export const NO_ENGINE_REASON = 'no-credit-no-engine';

export type ReviewRoute = { via: 'credit' } | { via: 'engine'; engine: string } | { via: 'none'; reason: string };

export function routeReview(o: { refusal: string | null; hasKey: boolean; engine: string | null }): ReviewRoute {
  if (!o.refusal && o.hasKey) return { via: 'credit' };
  if (o.engine) return { via: 'engine', engine: o.engine };
  return { via: 'none', reason: o.refusal ?? 'no Anthropic API key for the reviewer' };
}

export function engineReviewOut(prose: string, ok: boolean): ReviewOut {
  return { ok, stdout: `REVIEW_BEGIN\n${prose.trim()}\nREVIEW_END` };
}

const ENGINE_SYSTEM = 'You are a careful code reviewer. You can only read files (Read, Grep, Glob). '
  + 'Report real defects only: bugs, missed edge cases, test gaps that let a regression through. '
  + 'For each: file:line, what breaks, how to reproduce. List findings most severe first. For a fix of a reported defect: equivalence tests, "replay passed" and "no profile taken" are not proof; a blocking finding unless a check shows the symptom on the parent and not on the branch. Do not number anything that is not a defect (a per-step coverage summary is not a finding). Say plainly if you find nothing. Be concise. '
  + 'End your answer with ONE fenced json block, exactly this shape: {"findings":[{"severity":"blocking","text":"file:line what breaks"}]}. '
  + 'severity is required on every finding: "blocking" (a correctness bug, a crash, data loss, or a test that does not test what it claims) or "non-blocking" (cosmetic, docs, minor coverage). '
  + 'Add "noCodeChange": true to a blocking finding that needs no commit to settle (evidence, a card or brief fix). '
  + 'With nothing to report, emit {"findings":[]}.';

/** The default review prompt of resources/merge-review.mjs, for a diff review. */
export const DIFF_REVIEW_PROMPT = 'Review the change in .merge-review/COMMIT.diff. The working directory contains only changed files present at the merged head. '
  + '.merge-review/CHANGED_FILES.txt lists changed paths, including deleted paths that have no file to read. '
  + 'Read every available changed file for context, then output your findings and a one-line verdict. '
  + 'When .merge-review/CARD.md exists, it is the card this change was made for: check each step it asks for against the diff. '
  + 'A step the diff does not do, or whose tests do not exercise the behaviour the step asks for (calling the changed code, not only matching its source text), is blocking; '
  + 'a step listed as declared without a test is not a finding for that reason alone. '
  + 'Visual approval bar: when CARD.md says "Lime approved the visual change from an embedded review image", his approval of the stills is the proof of the look. A finding that only says no check shows the symptom on the parent (a coverage-only finding) is "non-blocking" at most. '
  + 'Still "blocking": broken code, a compile error, a wrong file, or a regression outside the approved look.';

/** Runs the review prompt on the Claude CLI, read-only, in the prepared tree. Never throws. */
export async function runEngineReview(o: { prompt: string; cwd: string; run: HelperRun; signal?: AbortSignal }): Promise<ReviewOut> {
  try {
    const argv = claudeHelperArgv({ task: `${ENGINE_SYSTEM}\n\n${o.prompt}`, model: ENGINE_REVIEW_MODEL, mode: 'read', effort: settingEffort() });
    const res = await o.run(argv, o.cwd, o.signal ? { signal: o.signal } : undefined);
    const c = helperConclusion(res.stdout);
    if (res.code !== 0 || !c.ok || !c.text.trim()) return { ok: false, stdout: `engine review failed (exit ${res.code})` };
    const out = engineReviewOut(c.text, true);
    const usage = engineUsageLine(res.stdout);
    return usage ? { ...out, stdout: `${out.stdout}\n${usage}` } : out;
  } catch (e) { return { ok: false, stdout: `engine review failed: ${String((e as Error)?.message ?? e).slice(0, 200)}` }; }
}

/** The CLI result's cost and turns as the CREDITS_USAGE line parseReview totals, so a subscription
 *  review's API-equivalent cost reaches its merge-review row instead of reading $0. */
export function engineUsageLine(stdout: string): string | undefined {
  try {
    const j = JSON.parse(stdout) as { total_cost_usd?: unknown; num_turns?: unknown };
    if (typeof j.total_cost_usd !== 'number' || !Number.isFinite(j.total_cost_usd)) return undefined;
    return `CREDITS_USAGE ${JSON.stringify({ cost_usd: j.total_cost_usd, num_turns: typeof j.num_turns === 'number' ? j.num_turns : 0 })}`;
  } catch { return undefined; }
}

/** Card 5561: the design review's engine pick. The merge-review pick wins; else any claude or codex binary on the extended PATH runs it as 'subscription'. */
export function designReviewEngine(base: string | null, find: (name: string) => string | null): string | null {
  return base ?? (find('claude') || find('codex') ? 'subscription' : null);
}

/** Card 5561: runs a design review on the picked engine; the Claude CLI engine goes through runEngineReview, anything else through the subscription pair. */
export async function runDesignReviewOnEngine(d: {
  engine: string; prompt: string; cwd: string; run: HelperRun; signal?: AbortSignal;
  find: (name: string) => string | null; timeoutSec: number;
  exec: SubscriptionExec;
}): Promise<ReviewOut> {
  if (d.engine === CLAUDE_CLI_ENGINE) return runEngineReview({ prompt: d.prompt, cwd: d.cwd, run: d.run, signal: d.signal });
  const ran = await runSubscriptionReview(d.cwd, d.prompt, { find: d.find, timeoutSec: d.timeoutSec, exec: d.exec, effort: settingEffort() });
  return ran ?? { ok: false, stdout: `${NO_REVIEW_ENGINE}: neither claude nor codex is installed` };
}

export function routedRunReview<J extends { cardId?: string }>(d: {
  refusal: () => string | null;
  hasKey: () => boolean;
  engine: () => string | null;
  runCredit: (job: J) => Promise<ReviewOut>;
  runEngine: (job: J, engine: string) => Promise<ReviewOut>;
  log: (e: Record<string, unknown>) => void;
}): (job: J) => Promise<ReviewOut> {
  return async (job) => {
    const route = routeReview({ refusal: d.refusal(), hasKey: d.hasKey(), engine: d.engine() });
    if (route.via === 'credit') {
      const out = await d.runCredit(job);
      const eng = out.creditRefused ? d.engine() : null;
      if (!eng) return out;
      d.log({ kind: 'review-credit-refused-rerun', engine: eng, ...(job.cardId ? { card: job.cardId } : {}) });
      return d.runEngine(job, eng);
    }
    if (route.via === 'engine') return d.runEngine(job, route.engine);
    d.log({ kind: 'review-skipped', level: 'error', reason: NO_ENGINE_REASON, detail: route.reason, ...(job.cardId ? { card: job.cardId } : {}) });
    return { ok: false, stdout: `${NO_REVIEW_ENGINE}: ${route.reason}` };
  };
}
