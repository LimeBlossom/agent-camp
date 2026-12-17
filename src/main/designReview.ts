/**
 * Card 2228: Camp's review of a design step's table. A design stepDone records designReview pending (taskPatch.ts);
 * this runs the merge-review reviewer on the table with a design prompt, then finishes the step and advances to tests
 * on a clean review, or sends the step back to the worker on a blocking finding. No Boss turn on either path.
 */
import { spawnSync } from 'node:child_process';
import { parseReview } from './mergeReview';
import { NO_REVIEW_ENGINE } from './subscriptionReview';
import { branchChangedFiles } from './approvedMerge';
import { cardSteps, currentStep, isTestsStep, type CurrentStep } from '../shared/cardSteps';
import { withoutDesignTables, type DesignRow } from '../shared/designTable';

type Raw = Record<string, unknown>;
const isRaw = (v: unknown): v is Raw => !!v && typeof v === 'object' && !Array.isArray(v);

/** Card 3437: `round` counts the reviews of this design (1 when absent, as stored before 3437); priorFindings and
 *  priorRows are the previous round's, so the reviewer can tell a gap it could have seen from one on a new row.
 *  followUp names the card the harness filed for findings outside this card's scope. */
export interface DesignReviewState { state: 'pending' | 'passed' | 'blocking' | 'failed'; step: number; rows: DesignRow[]; summary?: string; requestedAt: string; at?: string; findings?: string[]; reason?: string; round?: number; priorFindings?: string[]; priorRows?: DesignRow[]; followUp?: string; noEngine?: boolean; held?: boolean; noEngineNotified?: boolean }
export interface DesignReviewJob { cardId: string; prompt: string; brief: string; rows: DesignRow[] }

export interface DesignReviewDeps {
  now: () => number;
  card: (id: string) => Raw | null;
  runReview: (job: DesignReviewJob) => Promise<{ ok: boolean; stdout: string }>;
  patchCard: (id: string, fields: Raw) => void;
  /** Sends the step back to the worker like a merge-review send-back. */
  sendBack: (cardId: string, agentId: string, subject: string, body: string) => { ok: boolean; reason?: string };
  advance: (agentId: string, cardId: string, from: CurrentStep, to: CurrentStep) => Promise<unknown> | void;
  tell: (agentId: string, cardId: string, text: string, subject?: string) => void;
  notifyBoss: (subject: string, body: string) => void;
  ledger: (row: Raw) => void;
  /** Files one follow-up card holding the findings outside this card's scope. */
  fileFollowUp: (cardId: string, findings: string[]) => { ok: boolean; cardId?: string; reason?: string };
  /** Parks the card for the Boss instead of another send-back (DESIGN_REVIEW_ROUND_CAP). */
  holdForBoss: (cardId: string, round: number, findings: string[]) => void;
}

/** Card 3437: the last round in which a "new" finding (on a row or path the previous table did not have) still
 *  sends the design back; from the next round it goes to the follow-up card, so the review converges. */
export const DESIGN_NEW_SCOPE_LAST_ROUND = 2;

/** The round from which a still-blocking design goes to the Boss instead of back to the worker: "fix" findings have no
 *  bound of their own, and card 1183 ran 27 rounds in 67 minutes. A Boss rework allows one more round. */
export const DESIGN_REVIEW_ROUND_CAP = 5;

const BRIEF_CAP_CHARS = 20_000;
const BRIEF_TABLE_MARKER = '(a revision of the design table; the Table above is the current one)';
/** Card 1326: the value of designReview.followUp when the leftovers went to the card's own brief. */
export const BRIEF_LEFTOVERS = 'brief';

/** Whether the card is past its tests step: tests done, or the card is in review or done. */
function testsStepPast(c: Raw): boolean {
  if (c.status === 'done' || c.status === 'review') return true;
  // no tests step on the card: no step would act on a brief requirement, so the leftovers get a follow-up card
  if (!cardSteps(c).some((s) => isTestsStep(s))) return true;
  const done = Array.isArray(c.stepsDone) ? c.stepsDone.map((d) => (isRaw(d) ? d.step : undefined)) : [];
  return !!c.testsReady || cardSteps(c).some((s, i) => isTestsStep(s) && done.includes(i + 1));
}
const FINDINGS_SHOWN = 10;

const tableOf = (rows: readonly DesignRow[]): string =>
  ['| State | Path | Test |', '|---|---|---|', ...rows.map((r) => `| ${r.state} | ${r.path} | ${r.test} |`)].join('\n');

export function designReviewPrompt(cardId: string, brief: string, rows: readonly DesignRow[], prior: { round?: number; priorFindings?: readonly string[]; priorRows?: readonly DesignRow[] } = {}): string {
  const round = prior.round ?? 1;
  const previous = round > 1 ? [
    '', `Previous round's findings:`, ...(prior.priorFindings ?? []).map((f, i) => `${i + 1}. ${f}`),
    '', `Previous round's table:`, tableOf(prior.priorRows ?? []),
  ] : [];
  return [
    `Review the design table of card ${cardId} before any test is written (round ${round} of this design's review). The card adds stored state or a lifecycle path; the table lists each state it stores, every path that reads or clears it, and the test that will cover that path.`,
    'Judge the rows against the paths the fix changes. Blocking findings: a missing path (a way the state is set, read or cleared that has no row, such as a declined, failed, escalated, reassigned or closed card, infra-unknown, or a Camp restart); state that can outlive what it was computed for (a stored value still trusted after the input it was computed from changed); a path with no test, or a test name that would not exercise the path.',
    `Every blocking finding needs a "scenario" field: the concrete state or order of events, and the wrong outcome the planned design gives in it (a card left stuck, mail or a merge lost, a stale value trusted, a broken path whose test still passes). A finding you cannot give that scenario for is a nit: leave it out. Camp drops a blocking finding with no scenario.`,
    'Not findings: wording, naming, table formatting, a row that looks cut off in the brief (the Table below is the one under review), asking for one test per status or per interleaving when one named test already exercises the path, and rows that are fine. The working directory may hold no code; judge the table and the brief.',
    `Give every finding a "scope" field: "fix" for a gap on a path the fix changes that the previous round's table already had (or any gap in round 1 that is not outside); "new" for a gap on a row or path the previous round's table did not have; "outside" for a path the card's fix does not change. Outside findings, and new ones after round ${DESIGN_NEW_SCOPE_LAST_ROUND}, go to a follow-up card instead of back to the worker.`,
    '', 'Table:', tableOf(rows), ...previous, '', 'Card brief:', withoutDesignTables(brief, BRIEF_TABLE_MARKER).slice(0, BRIEF_CAP_CHARS),
  ].join('\n');
}

export function createDesignReview(deps: DesignReviewDeps) {
  const running = new Set<string>();

  async function run(cardId: string): Promise<void> {
    if (running.has(cardId)) return;
    const c = deps.card(cardId);
    const dr = c && isRaw(c.designReview) ? (c.designReview as unknown as DesignReviewState) : undefined;
    if (!c || !dr || dr.state !== 'pending' || c.status === 'done') return;
    running.add(cardId);
    try { await review(cardId, c, dr); } finally { running.delete(cardId); }
  }

  async function review(cardId: string, c: Raw, dr: DesignReviewState): Promise<void> {
    const assignee = String(c.assignee ?? '');
    const brief = typeof c.brief === 'string' ? c.brief : '';
    let out: { ok: boolean; stdout: string } | undefined;
    let error = '';
    try { out = await deps.runReview({ cardId, prompt: designReviewPrompt(cardId, brief, dr.rows, dr), brief, rows: dr.rows }); }
    catch (e) { error = (e as Error)?.message ?? String(e); }
    const at = new Date(deps.now()).toISOString();
    const cur = deps.card(cardId);
    const curDr = cur && isRaw(cur.designReview) ? (cur.designReview as unknown as DesignReviewState) : undefined;
    // The worker sent a new table while this one ran: the newer review owns the card.
    if (!cur || !curDr || curDr.requestedAt !== dr.requestedAt || curDr.state !== 'pending') {
      deps.ledger({ kind: 'design-review-discarded', card: cardId, why: 'replaced' });
      return;
    }
    if (cur.status === 'done' || String(cur.assignee ?? '') !== assignee) {
      // Nobody is waiting on this result; a new assignee sends the design stepDone again.
      deps.patchCard(cardId, { designReview: { ...dr, state: 'failed', at, reason: cur.status === 'done' ? 'the card closed while the review ran' : 'the card was reassigned while the review ran' } });
      deps.ledger({ kind: 'design-review-discarded', card: cardId, why: cur.status === 'done' ? 'closed' : 'reassigned' });
      return;
    }
    const parsed = out?.ok ? parseReview(out.stdout) : undefined;
    if (out && !out.ok && out.stdout.startsWith(NO_REVIEW_ENGINE)) {
      // Card 5561: credit refuses and no subscription engine is installed: one refusal, and the worker is told not to resend.
      const reason = out.stdout.slice(0, 200);
      deps.patchCard(cardId, { designReview: { ...dr, state: 'failed', at, reason, noEngine: true, noEngineNotified: true } });
      deps.tell(assignee, cardId, `The design review of ${cardId} cannot run (${reason}). Do NOT send the design stepDone again: Camp told the Boss, and a resend only refuses again until an engine is available. Wait for the Boss.`);
      // The flag rides on the card (a resend carries it forward), so a restart does not notify again.
      if (dr.noEngineNotified !== true) {
        deps.notifyBoss(`Design review of ${cardId} has no engine`, `The design review of ${cardId} (${assignee}) did not run: ${reason}. Neither the Claude CLI nor Codex was found. The worker was told not to resend; Camp re-runs the review once an engine is available, or review the table by hand.`);
      }
      deps.ledger({ kind: 'design-review', card: cardId, state: 'failed', reason, noEngine: true, loud: true });
      return;
    }
    if (!out?.ok || !parsed || !parsed.text || parsed.noBlock) {
      const reason = error || (out ? `the reviewer ended without a review${parsed?.noBlock ? ' (no findings block)' : ''}: ${out.stdout.slice(0, 200)}` : 'the reviewer did not run');
      deps.patchCard(cardId, { designReview: { ...dr, state: 'failed', at, reason } });
      deps.tell(assignee, cardId, `The design review of ${cardId} could not run (${reason}). Send the design stepDone again to queue a new review.`);
      deps.ledger({ kind: 'design-review', card: cardId, state: 'failed', reason });
      return;
    }
    const round = dr.round ?? 1;
    // The no-nitpick bar: a blocking finding that names no failing scenario sends nothing back.
    const nits = parsed.items.filter((i) => i.severity === 'blocking' && !i.scenario && !i.malformed).length;
    const blockingItems = parsed.items.filter((i) => i.severity === 'blocking' && (i.scenario || i.malformed));
    const deferred = (i: { scope?: string }) => i.scope === 'outside' || (i.scope === 'new' && round > DESIGN_NEW_SCOPE_LAST_ROUND);
    const blocking = blockingItems.filter((i) => !deferred(i)).map((i) => i.text);
    const shown = blockingItems.filter((i) => !deferred(i)).map((i) => (i.scenario ? `${i.text} (scenario: ${i.scenario})` : i.text));
    const toFollow = blockingItems.filter(deferred).map((i) => i.text);
    const followUp = toFollow.length ? leftovers(cardId, cur, round, toFollow) : undefined;
    const withFollow = followUp ? { followUp } : {};
    if (blocking.length && round >= DESIGN_REVIEW_ROUND_CAP) {
      deps.patchCard(cardId, { designReview: { ...dr, state: 'blocking', at, findings: blocking, ...withFollow, held: true } });
      deps.holdForBoss(cardId, round, blocking);
      deps.ledger({ kind: 'design-review', card: cardId, state: 'blocking', ...(nits ? { nitsDropped: nits } : {}), findings: blocking.length, held: true, round });
      return;
    }
    if (blocking.length) {
      deps.patchCard(cardId, { designReview: { ...dr, state: 'blocking', at, findings: blocking, ...withFollow } });
      const subject = `Design review: ${cardId} needs changes`;
      const body = `Camp's design review found gaps in the design table of ${cardId}. Fix the table in the brief (briefAppend a revised State | Path | Test table), then send the design stepDone again:\n${shown.slice(0, FINDINGS_SHOWN).map((t, i) => `${i + 1}. ${t}`).join('\n')}${followUp ? `\nFindings outside this card's scope ${followUp === BRIEF_LEFTOVERS ? 'went to your brief as a tests-step requirement' : `went to follow-up card ${followUp}`}; add no rows for them.` : ''}`;
      const sent = deps.sendBack(cardId, assignee, subject, body);
      if (!sent.ok) {
        deps.patchCard(cardId, { designReview: { ...dr, state: 'blocking', at, findings: blocking, ...withFollow, reason: `send-back refused: ${sent.reason ?? 'unknown'}` } });
        deps.notifyBoss(`Design review send-back refused on ${cardId}`, `The design review of ${cardId} has blocking findings, but sending the step back to ${assignee} was refused (${sent.reason ?? 'unknown'}), so nothing moves the card:\n${blocking.slice(0, FINDINGS_SHOWN).join('\n')}`);
      }
      deps.ledger({ kind: 'design-review', card: cardId, state: 'blocking', ...(nits ? { nitsDropped: nits } : {}), findings: blocking.length, sentBack: sent.ok });
      return;
    }
    const before = cur;
    const steps = cardSteps(before);
    const step = steps[dr.step - 1];
    const prior = Array.isArray(before.stepsDone) ? before.stepsDone : [];
    const stepsDone = [...prior, { step: dr.step, title: step?.title ?? 'design', ...(step?.kind ? { kind: step.kind } : {}), summary: dr.summary ?? 'design table reviewed', by: 'harness', at }];
    const from = currentStep(before);
    deps.patchCard(cardId, { designReview: { ...dr, state: 'passed', at, ...withFollow }, stepsDone });
    deps.ledger({ kind: 'design-review', card: cardId, state: 'passed', ...(nits ? { nitsDropped: nits } : {}), ...withFollow });
    const after = deps.card(cardId) ?? { ...before, stepsDone };
    const to = currentStep(after);
    if (to.number !== from.number) await deps.advance(assignee, cardId, from, to);
  }

  /** Card 1326: leftover findings of a card whose tests step has not run go on its own brief as a tests-step
   *  requirement (once per round) and its assignee is mailed; only a card past its tests step gets a follow-up card.
   *  Returns BRIEF_LEFTOVERS, the follow-up card's id, or undefined when filing was refused. */
  function leftovers(cardId: string, cur: Raw, round: number, findings: string[]): string | undefined {
    if (testsStepPast(cur)) return fileFollowUp(cardId, findings);
    const mark = `Design review round ${round} leftovers`;
    const brief = typeof cur.brief === 'string' ? cur.brief : '';
    if (!brief.includes(`## ${mark}`)) {
      const entry = `## ${mark} (tests-step requirement)\nCamp's design review round ${round} found these gaps outside its fix's scope or new after round ${DESIGN_NEW_SCOPE_LAST_ROUND}. Cover each with a test in the tests step; add no design rows for them:\n${findings.map((t, i) => `${i + 1}. ${t}`).join('\n')}`;
      deps.patchCard(cardId, { brief: `${brief}${brief ? '\n\n' : ''}${entry}` });
      const assignee = String(cur.assignee ?? '');
      if (assignee) deps.tell(assignee, cardId, `Design review of ${cardId} left ${findings.length} finding(s) outside the design's scope. They are now in your brief under "${mark}" as a tests-step requirement; no follow-up card was filed.`, `Design review leftovers for ${cardId}`);
      deps.ledger({ kind: 'design-review-leftovers-briefed', card: cardId, round, findings: findings.length });
    }
    return BRIEF_LEFTOVERS;
  }

  /** The follow-up card's id, or undefined when filing was refused (the Boss then gets the findings). */
  function fileFollowUp(cardId: string, findings: string[]): string | undefined {
    let r: { ok: boolean; cardId?: string; reason?: string };
    try { r = deps.fileFollowUp(cardId, findings); } catch (e) { r = { ok: false, reason: (e as Error)?.message ?? String(e) }; }
    if (r.ok && r.cardId) return r.cardId;
    deps.notifyBoss(`Design review follow-up not filed for ${cardId}`, `The design review of ${cardId} found gaps outside its scope, but filing the follow-up card was refused (${r.reason ?? 'unknown'}). File them yourself:\n${findings.slice(0, FINDINGS_SHOWN).map((t, i) => `${i + 1}. ${t}`).join('\n')}`);
    deps.ledger({ kind: 'design-review-followup-refused', card: cardId, reason: r.reason ?? 'unknown', findings: findings.length });
    return undefined;
  }

  /** Reviews a Camp restart left pending. */
  async function resumePending(cards: readonly unknown[]): Promise<void> {
    for (const c of cards) {
      if (isRaw(c) && isRaw(c.designReview) && c.designReview.state === 'pending' && c.status !== 'done' && typeof c.id === 'string') await run(c.id);
    }
  }

  /** Card 5561: a review that failed for want of an engine goes back to pending once one is available. */
  async function retryNoEngine(cards: readonly unknown[], engineAvailable: () => boolean): Promise<void> {
    const stuck = cards.filter((c): c is Raw => isRaw(c) && isRaw(c.designReview) && c.designReview.state === 'failed' && c.designReview.noEngine === true && c.status !== 'done' && typeof c.id === 'string');
    if (!stuck.length || !engineAvailable()) return;
    for (const c of stuck) {
      const dr = c.designReview as unknown as DesignReviewState;
      const { noEngine: _n, reason: _r, at: _a, ...rest } = dr;
      deps.patchCard(String(c.id), { designReview: { ...rest, state: 'pending' } });
      deps.ledger({ kind: 'design-review-retry', card: c.id, why: 'engine available' });
      await run(String(c.id));
    }
  }

  return { run, resumePending, retryNoEngine };
}

export type DesignReview = ReturnType<typeof createDesignReview>;

const TEST_FILE = /(^|\/)(test|tests|__tests__)\/|\.(test|spec)\.[cm]?[jt]sx?$/;
const TEST_TITLE = /\b(?:test|it|describe)(?:\.\w+)?\s*\(\s*(['"`])((?:\\.|(?!\1)[^\\])*)\1/g;

/** The test titles in the test files the branch changes, read at `head`; undefined when git cannot say. */
export function branchTestTitles(worktree: string, branch: string, head: string): string[] | undefined {
  let files: string[];
  try { files = branchChangedFiles(worktree, branch, head); } catch { return undefined; }
  const titles: string[] = [];
  for (const f of files.filter((p) => TEST_FILE.test(p))) {
    const r = spawnSync('git', ['show', `${head}:${f}`], { cwd: worktree, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    if (r.status !== 0) continue; // deleted at head
    for (const m of r.stdout.matchAll(TEST_TITLE)) titles.push(m[2]);
  }
  return titles;
}
