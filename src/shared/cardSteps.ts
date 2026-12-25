/**
 * A card's ordered steps, each with its own work kind, and which one is current. The
 * engine pick follows the current step's kind (main/agentPick.ts), so a card's tests and
 * wiring go to the code engines and only its art step to an engine reserved for art.
 * The current step is derived from the card, never hand-set: a tests step finishes with
 * testsReady, every other step with a stepsDone entry (taskPatch.ts stepDone).
 */
import { entryLabel, type AgentModelEntry } from './modelEntry';
import { effortLevelsError, isEffortLevel, type EffortLevel } from './effort';
import { DIFFICULTIES, isDifficulty, type Difficulty } from './difficulty';
import { describeReservation, isReservationActive, reservationCovers, type Reservation } from './reservations';
import { isArtCard, isWorkKind, workKindError, type WorkKind } from './workKind';

/** `difficulty` picks this step's model and `effort` its effort; without them the card's apply. */
export interface CardStep { title: string; kind?: WorkKind; difficulty?: Difficulty; effort?: EffortLevel }

export interface CurrentStep extends CardStep {
  /** 1-based place in the list. */
  number: number;
  total: number;
  /** Finished by testsReady rather than stepDone. */
  tests: boolean;
  /** The step's own difficulty, else the card's: the one its session runs at. */
  difficulty?: Difficulty;
}

/** `difficulty` is set only where the step's own differs from the card's. */
export interface StepView extends CardStep { number: number; state: 'done' | 'current' | 'todo' }

export interface StepsCard {
  id?: string;
  title?: unknown;
  kind?: unknown;
  difficulty?: unknown;
  steps?: unknown;
  /** Whether the card has a tests step; absent means its kind's default (code on, every other kind off). */
  tests?: unknown;
  /** "small": one session, no tests step (smallLane.ts). */
  lane?: unknown;
  testsReady?: unknown;
  stepsDone?: unknown;
}

const TESTS_TITLE = 'tests';
/** The tests step runs at this tier on an art card unless it sets its own (Lime 2026-12-06 ruling B). */
const ART_TESTS_DIFFICULTY: Difficulty = 'normal';

export const isTestsStep = (s: { title: string }): boolean => s.title.trim().toLowerCase() === TESTS_TITLE;

/** The design step (card 2228): its state | path | test table is reviewed by Camp before the tests step. */
export const isDesignStep = (s: { title?: unknown; kind?: unknown }): boolean => s.kind === 'design';

/** A coverage step (tests for code already shipped): its tests must pass on the merge base, not fail. */
export const isCoverageStep = (s: { kind?: unknown }): boolean => s.kind === 'coverage';

/** Whether the card's tests step is coverage: its tests are required green on the base (testsReady base check). */
export function isCoverageCard(card: StepsCard): boolean {
  return cardSteps(card).some((s) => isTestsStep(s) && isCoverageStep(s));
}

const isStepList = (v: unknown): v is CardStep[] => stepsError(v) === undefined;

/** Whether the card has a tests step by default: never for a deflake card, else `tests` when set, else off in the small lane, else on for code (and an unset kind), off for any other kind. */
/** A generated deflake card ("Deflake <file>", id deflake-...): its whole fix is test files, so a tests-first checkpoint can never pass the judge. Derived, so no stored `tests` value can bring the step back. */
export const DEFLAKE_TITLE_PREFIX = 'Deflake ';
export const DEFLAKE_ID_PREFIX = 'deflake-';
export function isDeflakeCard(card: StepsCard): boolean {
  return (typeof card.id === 'string' && card.id.startsWith(DEFLAKE_ID_PREFIX)) || (typeof card.title === 'string' && card.title.startsWith(DEFLAKE_TITLE_PREFIX));
}

export function wantsTests(card: StepsCard): boolean {
  if (isDeflakeCard(card)) return false;
  if (typeof card.tests === 'boolean') return card.tests;
  if (card.lane === 'small') return false;
  return !isWorkKind(card.kind) || card.kind === 'code';
}

/** The card's steps: its own list, else one step of the card's kind, with tests (code) first when the card wants them. */
export function cardSteps(card: StepsCard): CardStep[] {
  if (isStepList(card.steps)) return card.steps.map((s) => ({ title: s.title.trim(), kind: s.kind, ...(s.difficulty ? { difficulty: s.difficulty } : {}), ...(s.effort ? { effort: s.effort } : {}) }));
  const kind = isWorkKind(card.kind) ? card.kind : undefined;
  const own: CardStep = kind ? { title: kind, kind } : { title: 'work' };
  if (kind === 'coverage') return [{ title: TESTS_TITLE, kind }];
  return wantsTests(card) ? [{ title: TESTS_TITLE, kind: 'code' }, own] : [own];
}

function doneSteps(card: StepsCard): Set<number> {
  const list = Array.isArray(card.stepsDone) ? card.stepsDone : [];
  return new Set(list.map((d) => (d && typeof d === 'object' ? (d as { step?: unknown }).step : undefined))
    .filter((n): n is number => typeof n === 'number'));
}

const stepIsDone = (card: StepsCard, s: CardStep, number: number, done: Set<number>): boolean =>
  isTestsStep(s) ? !!card.testsReady || done.has(number) : done.has(number);

/** The first step not finished; once every step is, the last one. */
export function currentStep(card: StepsCard): CurrentStep {
  const list = cardSteps(card);
  const done = doneSteps(card);
  const at = list.findIndex((s, i) => !stepIsDone(card, s, i + 1, done));
  const i = at < 0 ? list.length - 1 : at;
  const s = list[i];
  // Art steps run hard (Lime 2026-12-05: "felt requires hard"); an art card's tests step runs normal unless it sets its own.
  const art = isArtCard(card as Parameters<typeof isArtCard>[0]);
  const difficulty = art ? s.difficulty ?? (isTestsStep(s) ? ART_TESTS_DIFFICULTY : 'hard') : s.difficulty ?? (isDifficulty(card.difficulty) ? card.difficulty : undefined);
  return { number: i + 1, total: list.length, title: s.title, ...(s.kind ? { kind: s.kind } : {}), tests: isTestsStep(s), ...(difficulty ? { difficulty } : {}), ...(s.effort ? { effort: s.effort } : {}) };
}

/** Whether the card is on its last step: every step before it is finished. */
export function onLastStep(card: StepsCard): boolean {
  const cur = currentStep(card);
  return cur.number === cur.total;
}

/** A card that judges a picture: its kind, or any of its steps. */
export function isVisualGate(card: StepsCard): boolean {
  return card.kind === 'visual-judgment' || cardSteps(card).some((s) => s.kind === 'visual-judgment');
}

export function stepsView(card: StepsCard): StepView[] {
  const cur = currentStep(card).number;
  const done = doneSteps(card);
  return cardSteps(card).map((s, i) => {
    const number = i + 1;
    const state = number === cur ? 'current' : stepIsDone(card, s, number, done) ? 'done' : 'todo';
    const own = s.difficulty && s.difficulty !== card.difficulty ? { difficulty: s.difficulty } : {};
    return { number, title: s.title, ...(s.kind ? { kind: s.kind } : {}), ...own, ...(s.effort ? { effort: s.effort } : {}), state };
  });
}

/** `step 1/2 tests (code)`; a step with no kind drops the bracket. */
export function stepLabel(s: Pick<CurrentStep, 'number' | 'total' | 'title' | 'kind'>): string {
  return `step ${s.number}/${s.total} ${s.title}${s.kind ? ` (${s.kind})` : ''}`;
}

/** The step `before` was on and the one `after` is on, when they differ. */
export function stepChange(before: StepsCard, after: StepsCard): { from: CurrentStep; to: CurrentStep } | null {
  const from = currentStep(before);
  const to = currentStep(after);
  return stepLabel(from) === stepLabel(to) ? null : { from, to };
}

const STEPS_FORM = 'steps must be a non-empty list of {"title": "<text>", "kind": "<work kind>", "difficulty"?: "easy|normal|hard", "effort"?: "low|medium|high|xhigh|max"}, or null to clear it';
const STEP_KEYS = ['title', 'kind', 'difficulty', 'effort'];

/** Why `v` is not a step list, or undefined when it is one. */
export function stepsError(v: unknown): string | undefined {
  if (!Array.isArray(v) || !v.length) return STEPS_FORM;
  let tests = 0;
  let design = false;
  for (const [i, s] of v.entries()) {
    const at = `steps[${i}]`;
    if (!s || typeof s !== 'object' || Array.isArray(s)) return `${STEPS_FORM}; ${at} is not an object`;
    const extra = Object.keys(s).filter((k) => !STEP_KEYS.includes(k));
    if (extra.length) return `steps take only title, kind, difficulty and effort; ${at} also has ${extra.join(', ')}`;
    const { title, kind } = s as { title?: unknown; kind?: unknown };
    if ('difficulty' in s && !isDifficulty((s as { difficulty?: unknown }).difficulty)) {
      return `a step's difficulty is one of ${DIFFICULTIES.join(', ')}, or left out for the card's; ${at} has ${JSON.stringify((s as { difficulty?: unknown }).difficulty)}`;
    }
    if ('effort' in s && !isEffortLevel((s as { effort?: unknown }).effort)) {
      return `a step's ${effortLevelsError((s as { effort?: unknown }).effort)}, or left out for the card's; ${at}`;
    }
    if (typeof title !== 'string' || !title.trim()) return `steps need a title; ${at} has none`;
    if (!isWorkKind(kind)) return `steps need a kind; ${at}: ${workKindError(kind)}`;
    if (isDesignStep({ title, kind })) {
      if (tests) return `steps: the design step comes before the tests step, so its table is reviewed before any test is written; ${at}`;
      if (design) return 'steps may hold one design step';
      design = true;
    }
    if (isTestsStep({ title })) {
      if (kind !== 'code' && kind !== 'coverage') return `steps: the tests step is kind code or coverage, not ${kind}; ${at}`;
      if (++tests > 1) return 'steps may hold one tests step; testsReady finishes it';
    }
  }
  return undefined;
}

/** Why a pin to `entry` is refused while `step` is current, or undefined when it may be
 *  set: an active reservation keeps that engine for kinds the step is not. */
export function reservedPinError(x: {
  entry: AgentModelEntry;
  agent: string;
  cardId?: string;
  step: CurrentStep | null;
  reservations: readonly Reservation[];
  nowMs: number;
}): string | undefined {
  const kind = x.step?.kind;
  const r = x.reservations.find((res) => isReservationActive(res, x.nowMs) && reservationCovers(res, x.entry)
    && (kind === undefined || !res.kinds.includes(kind)));
  if (!r) return undefined;
  const where = x.step
    ? `${x.agent}'s current step on ${x.cardId ?? 'its card'} is ${stepLabel(x.step)}`
    : `${x.agent} has no open card, so no step is reserved work`;
  return `pin to ${entryLabel(x.entry)} refused: ${describeReservation(r)}, and ${where}. It may be pinned while a step of a reserved kind is current`;
}

/** Whose step handoff a stepsDone patch triggers: a Boss override of a held design (card 471) advances the card's
 *  assignee, since the step boundary skips the Boss itself; any other patch advances its sender. */
export function stepAdvanceAgent(sender: string, patch: { designReview?: { bossOverride?: unknown } }, assignee: unknown): string {
  return patch.designReview?.bossOverride === true && assignee ? String(assignee) : sender;
}
