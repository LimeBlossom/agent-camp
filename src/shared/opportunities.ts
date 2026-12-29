/**
 * Opportunities: things that are lost for good after a closing date (an application, an event sign-up, a filing,
 * a renewal). Each has ordered steps, done by the human or by a Camp card. Steps live beside the opportunities, not
 * inside them, so one step can serve several and finishing it once finishes it everywhere.
 * Pure: the store (main/opportunityStore.ts) owns the file, main/opportunityAlertRunner.ts sends the alerts.
 */
import { computeWaitingOn } from './waitingOn';

export type StepOwner = 'human' | 'camp';
export const STEP_OWNERS: readonly StepOwner[] = ['human', 'camp'];

export interface OpportunityStep {
  id: string;
  title: string;
  owner: StepOwner;
  /** Finish by this day (YYYY-MM-DD). Absent: the opportunity's own day. */
  due?: string;
  /** The step is done when this card closes. */
  cardId?: string;
  doneAt?: string;
}

export type OpportunityOutcome =
  /** `proof` is absent when the human marked it submitted without a note. */
  | { kind: 'submitted'; proof?: string; at: string; by: string }
  | { kind: 'skipped'; reason: string; at: string; by: string };

export interface Opportunity {
  id: string;
  title: string;
  /** Last day it can be taken (YYYY-MM-DD), inclusive. Absent: nobody published one, and `decideBy` is set. */
  closes?: string;
  /** Camp's own target day when no closing date is known (YYYY-MM-DD). Never show it as a deadline. */
  decideBy?: string;
  url?: string;
  project?: string;
  /** Free text: festival, grant, renewal, filing. */
  kind?: string;
  notes?: string;
  /** Step ids, in order. */
  steps: string[];
  createdAt: string;
  outcome?: OpportunityOutcome;
  history: Array<{ at: string; by: string; what: string }>;
}

export interface OpportunityState {
  opportunities: Opportunity[];
  steps: OpportunityStep[];
  /** Problems already mailed to the Boss, by key; a key leaves when its problem does. */
  notified: string[];
}

export const emptyOpportunityState = (): OpportunityState => ({ opportunities: [], steps: [], notified: [] });

export interface StepChange { id?: string; title?: string; owner?: string; due?: string; cardId?: string; done?: boolean; remove?: boolean }
export interface OpportunityChange {
  id?: string;
  title?: string;
  /** A day, or UNKNOWN_CLOSES together with `decideBy`. */
  closes?: string;
  decideBy?: string;
  url?: string;
  project?: string;
  kind?: string;
  notes?: string;
  steps?: StepChange[];
  submitted?: string;
  skipped?: string;
  reopen?: boolean;
}

/** A card to start from the Opportunities page: for one listed step, or for related work the note describes. */
export type OpportunityTaskRequest = { opportunityId: string } & ({ stepId: string } | { note: string });

type Raw = Record<string, unknown>;
const isRaw = (v: unknown): v is Raw => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

const DAY_MS = 86_400_000;
const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** UTC midnight of a calendar day, or NaN when it is not a real one. */
function dayMs(day: string): number {
  if (!DAY_RE.test(day)) return NaN;
  const ms = Date.parse(`${day}T00:00:00Z`);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === day ? ms : NaN;
}
export const isDay = (v: unknown): v is string => typeof v === 'string' && Number.isFinite(dayMs(v));
/** Whole days from one calendar day to another; negative once `to` has passed. */
export const daysBetween = (from: string, to: string): number => Math.round((dayMs(to) - dayMs(from)) / DAY_MS);
/** The calendar day on the machine's own clock and zone. */
export function localDay(now: Date): string {
  const two = (n: number): string => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}`;
}

/** `closes` in a change when no closing date is published. */
export const UNKNOWN_CLOSES = 'unknown';
type Days = Pick<Opportunity, 'closes' | 'decideBy'>;
/** The day it is counted to: the closing day, or Camp's target when none is known. */
const dayOf = (o: Days): string => o.closes ?? o.decideBy ?? '';
export const deadlineText = (o: Days): string => (o.closes ? `closes ${o.closes}` : `no known closing date, decide by ${o.decideBy} (Camp's target)`);
/** Can still be taken. Passing Camp's own target loses nothing, so only a real closing day ends it. */
export const isOpenOpportunity = (o: Opportunity, today: string): boolean => !o.outcome && (!o.closes || o.closes >= today);

/** Reads the stored file. Throws on a shape it does not know, so a damaged file is never taken for an empty one. */
export function parseOpportunityState(raw: unknown): OpportunityState {
  if (!isRaw(raw) || !Array.isArray(raw.opportunities) || !Array.isArray(raw.steps)) throw new Error('opportunities file is not readable');
  return { opportunities: raw.opportunities as Opportunity[], steps: raw.steps as OpportunityStep[], notified: Array.isArray(raw.notified) ? raw.notified as string[] : [] };
}

const TEXT_FIELDS = ['title', 'url', 'project', 'kind', 'notes'] as const;
const CHANGE_KEYS: readonly string[] = ['id', ...TEXT_FIELDS, 'closes', 'decideBy', 'steps', 'submitted', 'skipped', 'reopen'];
const STEP_KEYS: readonly string[] = ['id', 'title', 'owner', 'due', 'cardId', 'done', 'remove'];

export interface ChangeContext { now: Date; by: string; cards: readonly unknown[]; newId: () => string }
export type ChangeResult = { ok: true; state: OpportunityState; opportunity: Opportunity } | { ok: false; error: string };

class Refused extends Error {}
const refuse = (why: string): never => { throw new Refused(why); };

/** Gives a new opportunity and its new steps their ids, so the caller learns them before the change is applied. */
export function withIds(change: OpportunityChange, state: OpportunityState, newId: () => string): OpportunityChange {
  const steps = Array.isArray(change.steps) ? change.steps.map((s) => {
    if (!isRaw(s) || str(s.id)) return s;
    const shared = str(s.cardId) ? state.steps.find((x) => x.cardId === str(s.cardId)) : undefined;
    return { ...s, id: shared?.id ?? newId() };
  }) : change.steps;
  return { ...change, id: str(change.id) || newId(), ...(steps ? { steps } : {}) };
}

/** One change to one opportunity: creates it when `create` is set, else edits it. Never mutates `state`. */
export function applyOpportunityChange(state: OpportunityState, change: OpportunityChange, create: boolean, ctx: ChangeContext): ChangeResult {
  try {
    return changeOpportunity(state, change, create, ctx);
  } catch (e) {
    if (e instanceof Refused) return { ok: false, error: e.message };
    throw e;
  }
}

function changeOpportunity(state: OpportunityState, change: OpportunityChange, create: boolean, ctx: ChangeContext): ChangeResult {
  if (!isRaw(change)) refuse('the change must be an object');
  const unknown = Object.keys(change).filter((k) => !CHANGE_KEYS.includes(k));
  if (unknown.length) refuse(`unknown field: ${unknown.join(', ')}`);
  const at = ctx.now.toISOString();
  const today = localDay(ctx.now);
  const next: OpportunityState = structuredCloneJson(state);
  const said: string[] = [];

  const found = next.opportunities.find((o) => o.id === change.id);
  if (create && found) refuse(`opportunity ${change.id} already exists`);
  if (!create && !found) refuse(`unknown opportunity: ${change.id}`);
  const opp: Opportunity = found ?? { id: str(change.id), title: '', steps: [], createdAt: at, history: [] };

  if (change.reopen) {
    if (!opp.outcome) refuse('it is already open');
    delete opp.outcome;
    said.push('reopened');
  } else if (opp.outcome) {
    refuse(`it is already ${opp.outcome.kind}; reopen it first`);
  }

  for (const field of TEXT_FIELDS) {
    if (change[field] === undefined) continue;
    if (typeof change[field] !== 'string') refuse(`${field} must be text`);
    const value = str(change[field]);
    if (value === (opp[field] ?? '')) continue;
    if (!value && field === 'title') refuse('title cannot be empty');
    if (!create) said.push(`${field} changed`);
    if (value) opp[field] = value; else delete opp[field];
  }
  if (!opp.title) refuse('title is required');
  const daysBefore = deadlineText(opp);
  changeDays(opp, change, create);
  if (!create && deadlineText(opp) !== daysBefore) said.push(`${daysBefore}, now ${deadlineText(opp)}`);
  if (opp.url && !/^https?:\/\//i.test(opp.url)) refuse('url must start with http:// or https://');
  if (create && dayOf(opp) < today) refuse(`${opp.closes ? 'closes' : 'decideBy'} ${dayOf(opp)} has already passed`);
  const twin = next.opportunities.find((o) => o.id !== opp.id && isOpenOpportunity(o, today)
    && (o.title.toLowerCase() === opp.title.toLowerCase() || (!!opp.url && o.url === opp.url)));
  if (create && twin) refuse(`already tracked as ${twin.id} (${twin.title})`);

  if (change.steps !== undefined && !Array.isArray(change.steps)) refuse('steps must be a list');
  for (const step of change.steps ?? []) said.push(...changeStep(next, opp, step, ctx));

  if (change.submitted !== undefined && change.skipped !== undefined) refuse('give submitted or skipped, not both');
  if (change.submitted !== undefined) {
    if (typeof change.submitted !== 'string') refuse('submitted must be text: its proof');
    const proof = str(change.submitted);
    // The human sends the form, so their click is enough; anyone else must show it was sent.
    if (!proof && ctx.by !== 'human') refuse('submitted needs its proof: a confirmation number, link, email or file');
    opp.outcome = { kind: 'submitted', ...(proof ? { proof } : {}), at, by: ctx.by };
    said.push('submitted');
  }
  if (change.skipped !== undefined) {
    const reason = str(change.skipped) || refuse('skipped needs the reason');
    opp.outcome = { kind: 'skipped', reason, at, by: ctx.by };
    said.push('skipped');
  }

  if (create) next.opportunities.push(opp);
  // Checked over the whole state: a step's new date, or a new closing day, can break another opportunity that shares the step.
  for (const o of next.opportunities) {
    if (o.outcome) continue;
    for (const s of next.steps.filter((x) => o.steps.includes(x.id) && !x.doneAt && x.due)) {
      if (s.due! > dayOf(o)) refuse(`step "${s.title}" is due ${s.due}, after "${o.title}" ${o.closes ? `closes on ${o.closes}` : `reaches its decideBy day ${o.decideBy}`}`);
    }
  }
  next.steps = next.steps.filter((s) => next.opportunities.some((o) => o.steps.includes(s.id)));
  if (create) said.unshift('added');
  if (!said.length) refuse('nothing to change');
  opp.history.push({ at, by: ctx.by, what: said.join('; ') });
  return { ok: true, state: next, opportunity: opp };
}

/** Leaves exactly one of `closes` and `decideBy` set. */
function changeDays(opp: Opportunity, change: OpportunityChange, create: boolean): void {
  for (const field of ['closes', 'decideBy'] as const) {
    if (change[field] !== undefined && typeof change[field] !== 'string') refuse(`${field} must be text`);
  }
  const closes = str(change.closes);
  const decideBy = str(change.decideBy);
  if (closes !== UNKNOWN_CLOSES && (create || change.closes !== undefined)) {
    if (!isDay(closes)) refuse(`closes must be a calendar day, YYYY-MM-DD, or "${UNKNOWN_CLOSES}" with decideBy when none is published`);
    if (change.decideBy !== undefined) refuse(`give decideBy only with closes "${UNKNOWN_CLOSES}"`);
    opp.closes = closes;
    delete opp.decideBy;
    return;
  }
  if (closes) delete opp.closes;
  if (change.decideBy !== undefined) {
    if (opp.closes) refuse(`it closes on ${opp.closes}; give decideBy only with closes "${UNKNOWN_CLOSES}"`);
    if (!isDay(decideBy)) refuse('decideBy must be a calendar day, YYYY-MM-DD');
    opp.decideBy = decideBy;
  }
  if (!opp.closes && !opp.decideBy) refuse(`closes "${UNKNOWN_CLOSES}" needs decideBy: the day to decide by, YYYY-MM-DD`);
}

function changeStep(state: OpportunityState, opp: Opportunity, c: StepChange, ctx: ChangeContext): string[] {
  if (!isRaw(c)) refuse('each step must be an object');
  const unknown = Object.keys(c).filter((k) => !STEP_KEYS.includes(k));
  if (unknown.length) refuse(`unknown step field: ${unknown.join(', ')}`);
  const cardId = str(c.cardId);
  const known = state.steps.find((s) => s.id === c.id) ?? (cardId ? state.steps.find((s) => s.cardId === cardId) : undefined);
  if (c.remove) {
    if (!known || !opp.steps.includes(known.id)) refuse(`no step ${c.id} on this opportunity`);
    opp.steps = opp.steps.filter((id) => id !== known!.id);
    return [`step removed: ${known!.title}`];
  }
  const step: OpportunityStep = known ?? { id: str(c.id) || ctx.newId(), title: '', owner: 'human' };
  const before = JSON.stringify(step);
  if (c.title !== undefined) step.title = str(c.title);
  if (!step.title) refuse(known ? 'a step title cannot be empty' : `step ${c.id ?? ''} is new, so it needs a title`);
  if (c.owner !== undefined) {
    if (!(STEP_OWNERS as readonly string[]).includes(c.owner)) refuse(`step owner must be ${STEP_OWNERS.join(' or ')}`);
    step.owner = c.owner as StepOwner;
  }
  if (c.due !== undefined) {
    if (c.due && !isDay(c.due)) refuse(`step "${step.title}": due must be a calendar day, YYYY-MM-DD`);
    if (c.due) step.due = c.due; else delete step.due;
  }
  if (c.cardId !== undefined && cardId !== (step.cardId ?? '')) {
    if (cardId && !ctx.cards.some((t) => isRaw(t) && t.id === cardId)) refuse(`unknown card: ${cardId}`);
    // The tick belonged to the old card.
    if (cardId && step.cardId) delete step.doneAt;
    if (cardId) step.cardId = cardId; else delete step.cardId;
  }
  let unlinked = '';
  if (c.done !== undefined) {
    if (step.cardId && !step.doneAt) refuse(`step "${step.title}" is done when its card ${step.cardId} closes`);
    if (c.done) step.doneAt ??= ctx.now.toISOString(); else delete step.doneAt;
    // A closed card would tick it again, so unticking says that card did not do the step.
    const card = !c.done && step.cardId ? cardOf(step.cardId, ctx.cards) : undefined;
    if (!c.done && step.cardId && (!card || card.status === 'done')) { unlinked = step.cardId; delete step.cardId; }
  }
  const said: string[] = [];
  if (!known) state.steps.push(step);
  if (!opp.steps.includes(step.id)) { opp.steps.push(step.id); said.push(`step added: ${step.title}`); }
  else if (before !== JSON.stringify(step)) said.push(c.done === undefined ? `step changed: ${step.title}` : `step ${c.done ? 'done' : 'undone'}: ${step.title}${unlinked ? ` (unlinked ${unlinked})` : ''}`);
  return said;
}

/** State is plain JSON; the renderer, main and plain node all have JSON. */
const structuredCloneJson = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

// ─── What the cards say ─────────────────────────────────────────────────────

/** The card a step follows: a superseded card hands its step to the one that replaced it. */
function cardOf(cardId: string, cards: readonly unknown[]): Raw | undefined {
  const seen = new Set<string>();
  for (let id = cardId; id && !seen.has(id);) {
    seen.add(id);
    const card = cards.find((t): t is Raw => isRaw(t) && t.id === id);
    if (!card || card.status !== 'done' || !str(card.supersededBy)) return card;
    id = str(card.supersededBy);
  }
  return undefined;
}

/** Stamps every open step whose card has closed. Stored, because closed cards leave the board later. Null: no change. */
export function settleSteps(state: OpportunityState, cards: readonly unknown[], now: Date): OpportunityState | null {
  let changed = false;
  const steps = state.steps.map((s) => {
    if (s.doneAt || !s.cardId || cardOf(s.cardId, cards)?.status !== 'done') return s;
    changed = true;
    return { ...s, doneAt: now.toISOString() };
  });
  return changed ? { ...state, steps } : null;
}

// ─── Derived view ───────────────────────────────────────────────────────────

export type OpportunityPhase = 'open' | 'missed' | 'submitted' | 'skipped';
export type OpportunityRisk = 'onTrack' | 'atRisk' | 'late';
export type ProblemKind = 'late' | 'dueSoon' | 'parked' | 'noCard' | 'cardMissing' | 'noSteps' | 'notSubmitted';

export interface StepView {
  id: string;
  title: string;
  due: string;
  daysLeft: number;
  done: boolean;
  /** Whose step it is. */
  owner: StepOwner;
  /** Who can move it now: a Camp card with an open question to the human is the human's. */
  holder: StepOwner;
  cardId?: string;
  /** Unfinished, with no card on the board doing it: a card can be started for it. */
  startable: boolean;
  problem?: ProblemKind;
  /** Titles of the other open opportunities this step also serves. */
  sharedWith: string[];
}

export interface OpportunityView {
  id: string;
  title: string;
  /** The day `daysLeft` counts to: `closes`, or `decideBy` when no closing date is known. */
  day: string;
  closes?: string;
  decideBy?: string;
  daysLeft: number;
  url?: string;
  project?: string;
  kind?: string;
  notes?: string;
  phase: OpportunityPhase;
  risk: OpportunityRisk;
  steps: StepView[];
  next?: StepView;
  /** A problem of the opportunity itself, not of one step. */
  problem?: ProblemKind;
  outcome?: OpportunityOutcome;
}

/** An unfinished step this close to its day puts the opportunity at risk. */
export const STEP_SOON_DAYS = 3;
/** With every step done, this close to closing without a submission is a risk. */
export const SUBMIT_SOON_DAYS = 7;

function stepView(step: OpportunityStep, opp: Opportunity, state: OpportunityState, cards: readonly unknown[], today: string): StepView {
  const card = step.cardId ? cardOf(step.cardId, cards) : undefined;
  const due = step.due ?? dayOf(opp);
  const done = !!step.doneAt || card?.status === 'done';
  const daysLeft = daysBetween(today, due);
  const waits = card && !done ? computeWaitingOn(card, cards) : [];
  const holder: StepOwner = waits.some((w) => w.kind === 'lime') ? 'human' : step.owner;
  // A bare "until" day is its UTC midnight; a time is compared on the machine's own day.
  const parked = waits.some((w) => w.kind === 'backlog' || (w.kind === 'date' && (isDay(w.until) ? w.until : localDay(new Date(w.until))) > due));
  const problem: ProblemKind | undefined = done ? undefined
    : daysLeft < 0 ? 'late'
    : step.cardId && !card ? 'cardMissing'
    : step.owner === 'camp' && !step.cardId ? 'noCard'
    : parked ? 'parked'
    : daysLeft <= STEP_SOON_DAYS ? 'dueSoon'
    : undefined;
  const sharedWith = state.opportunities.filter((o) => o.id !== opp.id && isOpenOpportunity(o, today) && o.steps.includes(step.id)).map((o) => o.title);
  return { id: step.id, title: step.title, due, daysLeft, done, owner: step.owner, holder, startable: !done && !card, ...(step.cardId ? { cardId: str(card?.id) || step.cardId } : {}), ...(problem ? { problem } : {}), sharedWith };
}

function opportunityView(opp: Opportunity, state: OpportunityState, cards: readonly unknown[], today: string): OpportunityView {
  const steps = opp.steps.flatMap((id) => {
    const s = state.steps.find((x) => x.id === id);
    return s ? [stepView(s, opp, state, cards, today)] : [];
  });
  const day = dayOf(opp);
  const daysLeft = daysBetween(today, day);
  const phase: OpportunityPhase = opp.outcome?.kind ?? (isOpenOpportunity(opp, today) ? 'open' : 'missed');
  const next = steps.find((s) => !s.done);
  const problem: ProblemKind | undefined = phase !== 'open' ? undefined
    : !steps.length ? 'noSteps'
    : !next && daysLeft <= SUBMIT_SOON_DAYS ? 'notSubmitted'
    : undefined;
  const pastTarget = phase === 'open' && daysLeft < 0;
  const risk: OpportunityRisk = pastTarget || steps.some((s) => s.problem === 'late') ? 'late' : problem || steps.some((s) => s.problem) ? 'atRisk' : 'onTrack';
  const { steps: _ids, createdAt: _c, history: _h, ...fields } = opp;
  return { ...fields, day, daysLeft, phase, risk, steps, ...(next ? { next } : {}), ...(problem ? { problem } : {}) };
}

/** Open ones first, soonest day first; then the ended ones, latest first. */
export function opportunityViews(state: OpportunityState, cards: readonly unknown[], today: string): OpportunityView[] {
  const views = state.opportunities.map((o) => opportunityView(o, state, cards, today));
  const open = views.filter((v) => v.phase === 'open').sort((a, b) => a.day.localeCompare(b.day));
  const ended = views.filter((v) => v.phase !== 'open').sort((a, b) => b.day.localeCompare(a.day));
  return [...open, ...ended];
}

// ─── What Camp must act on ──────────────────────────────────────────────────

export interface CampProblem { key: string; opportunity: OpportunityView; step: StepView }

/** Steps Camp holds that will not finish by themselves: no card, a vanished card, parked past the day, or late. */
export function campProblems(views: readonly OpportunityView[]): CampProblem[] {
  const seen = new Set<string>();
  const out: CampProblem[] = [];
  for (const opportunity of views.filter((v) => v.phase === 'open')) {
    for (const step of opportunity.steps) {
      if (step.holder !== 'camp' || !step.problem || step.problem === 'dueSoon') continue;
      const key = `${step.id}:${step.problem}:${step.due}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ key, opportunity, step });
    }
  }
  return out;
}

// ─── Alerts ─────────────────────────────────────────────────────────────────

export interface AlertLeads {
  /** Days before a human step's day to say it is coming due. */
  step: readonly number[];
  /** Days before closing to say so. */
  closing: readonly number[];
}
export const DEFAULT_ALERT_LEADS: AlertLeads = { step: [3, 1, 0], closing: [14, 7, 3, 1, 0] };

/** `key` is spent once the alert is delivered; a moved date makes a new key, and a late step makes one a day. */
export interface OpportunityAlert { key: string; opportunityId: string; heading: string; line: string; url?: string }

const dayText = (day: string): string => new Date(dayMs(day)).toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' });
const leftText = (days: number): string => (days === 0 ? 'today' : days === 1 ? 'tomorrow' : `in ${days} days`);
/** The smallest lead already reached, so a late start sends one alert and not one per lead. */
const reachedLead = (leads: readonly number[], days: number): number | undefined => leads.filter((l) => days <= l).sort((a, b) => a - b)[0];

const STEP_LINES: Partial<Record<ProblemKind, (s: StepView) => string>> = {
  parked: (s) => `its card is parked past ${dayText(s.due)}: ${s.title}`,
  noCard: (s) => `no card yet: ${s.title}`,
  cardMissing: (s) => `its card is gone: ${s.title}`
};

function alertHeading(v: OpportunityView): string {
  if (v.closes) return v.phase === 'missed' ? `${v.title}: closed ${dayText(v.closes)}` : `${v.title}: closes ${dayText(v.closes)}, ${leftText(v.daysLeft)}`;
  return `${v.title}: no known closing date, Camp's target ${v.daysLeft < 0 ? `was ${dayText(v.day)}` : `is ${dayText(v.day)}, ${leftText(v.daysLeft)}`}`;
}

export function planOpportunityAlerts(views: readonly OpportunityView[], today: string, leads: AlertLeads = DEFAULT_ALERT_LEADS): OpportunityAlert[] {
  const out: OpportunityAlert[] = [];
  for (const v of views) {
    const heading = alertHeading(v);
    const add = (key: string, line: string): void => { out.push({ key: `${v.id}:${key}`, opportunityId: v.id, heading, line, ...(v.url ? { url: v.url } : {}) }); };
    if (v.phase === 'missed') add(`missed:${v.closes}`, 'Missed: no submission was recorded');
    if (v.phase !== 'open') continue;
    // Said once: with no closing day the entry stays open, so a daily late line would never stop.
    if (v.daysLeft < 0) { add(`target:${v.day}`, 'Not decided yet: submit it, skip it or move the target'); continue; }
    for (const s of v.steps) {
      if (s.done) continue;
      const who = s.holder === 'human' ? 'you' : 'Camp';
      if (s.problem === 'late') { add(`late:${s.id}:${today}`, `Late (${who}), was due ${dayText(s.due)}: ${s.title}`); continue; }
      const line = s.problem && STEP_LINES[s.problem];
      if (line) add(`${s.problem}:${s.id}:${s.due}`, `At risk (${who}), ${line(s)}`);
      const lead = s.holder === 'human' ? reachedLead(leads.step, s.daysLeft) : undefined;
      if (lead !== undefined) add(`due:${s.id}:${s.due}:${lead}`, `Yours, due ${leftText(s.daysLeft)}: ${s.title}`);
    }
    const lead = reachedLead(leads.closing, v.daysLeft);
    if (lead !== undefined) add(`closing:${v.day}:${lead}`, v.next ? `Next: ${v.next.title}` : v.steps.length ? 'Every step is done. Not submitted yet' : 'No steps planned');
  }
  return out;
}

/** One message for a batch of alerts, grouped by opportunity. */
export function alertMessage(alerts: readonly OpportunityAlert[]): string {
  const ids = [...new Set(alerts.map((a) => a.opportunityId))];
  return ids.map((id) => {
    const mine = alerts.filter((a) => a.opportunityId === id);
    return [mine[0].heading, ...mine.map((a) => `- ${a.line}`), ...(mine[0].url ? [mine[0].url] : [])].join('\n');
  }).join('\n\n');
}
