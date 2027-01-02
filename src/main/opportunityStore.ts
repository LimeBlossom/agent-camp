/**
 * <hive>/opportunities.json (shared/opportunities.ts). Camp main is its only writer: a tool call from an agent or from
 * a session outside the hive queues a JSON file in <hive>/opportunity-changes/, and main applies it.
 * Runs under plain node too (the propose MCP and the alert runner): no electron.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import {
  applyOpportunityChange, campProblems, deadlineText, emptyOpportunityState, localDay, opportunityViews, parseOpportunityState, settleSteps, withIds,
  type CampProblem, type Opportunity, type OpportunityChange, type OpportunityState, type OpportunityView
} from '../shared/opportunities';

export const OPPORTUNITIES_FILE = 'opportunities.json';
export const OPPORTUNITY_CHANGES_DIR = 'opportunity-changes';
const SEND_FAILURES_DIR = 'opportunity-alert-failures';

export interface SendFailure { error: string; reminders: string[] }

export interface QueuedChange { change: OpportunityChange; create: boolean; by: string; queuedAt: string }

const newId = (): string => randomBytes(4).toString('hex');

/** Empty when the file does not exist; throws when it exists and cannot be read. */
export function readOpportunities(hiveRoot: string): OpportunityState {
  const file = path.join(hiveRoot, OPPORTUNITIES_FILE);
  if (!fs.existsSync(file)) return emptyOpportunityState();
  return parseOpportunityState(JSON.parse(fs.readFileSync(file, 'utf8')));
}

function writeJson(file: string, data: unknown): void {
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(`${file}.tmp`, file);
}

export function readCards(hiveRoot: string): unknown[] {
  return cardList(JSON.parse(fs.readFileSync(path.join(hiveRoot, 'tasks.json'), 'utf8')));
}
export const cardList = (raw: unknown): unknown[] => {
  const tasks = (raw as { tasks?: unknown } | null)?.tasks;
  return Array.isArray(tasks) ? tasks : [];
};

const queueDir = (hiveRoot: string): string => path.join(hiveRoot, OPPORTUNITY_CHANGES_DIR);

/** Changes still waiting for main, oldest first. */
export function queuedChanges(hiveRoot: string): Array<{ file: string; queued: QueuedChange | null }> {
  const dir = queueDir(hiveRoot);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((n) => n.endsWith('.json')).sort().map((file) => {
    try {
      const q = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8')) as QueuedChange;
      return { file, queued: q && typeof q.change === 'object' && typeof q.by === 'string' ? q : null };
    } catch {
      return { file, queued: null };
    }
  });
}

/** The state as it will be once the queue is applied. */
function pendingState(hiveRoot: string, cards: unknown[]): OpportunityState {
  // Listed before the file is read: a change main applies in between is then in both, never in neither.
  const queue = queuedChanges(hiveRoot);
  let state = readOpportunities(hiveRoot);
  for (const { queued } of queue) {
    if (!queued) continue;
    const r = applyOpportunityChange(state, queued.change, queued.create, { now: new Date(queued.queuedAt), by: queued.by, cards, newId });
    if (r.ok) state = r.state;
  }
  return state;
}

/** Finds an opportunity by id, one still waiting in the queue included. Throws when the hive cannot be read. */
export function findOpportunity(hiveRoot: string, id: string): Opportunity | undefined {
  return pendingState(hiveRoot, readCards(hiveRoot)).opportunities.find((o) => o.id === id);
}

let seq = 0;

/** Checks a change against the state as it will be once the queue is applied, then queues it. */
export function queueOpportunityChange(
  hiveRoot: string, args: OpportunityChange, by: string, now = new Date()
): { ok: true; summary: string } | { ok: false; error: string } {
  if (!hiveRoot || !fs.existsSync(hiveRoot)) return { ok: false, error: `hive root not found: ${hiveRoot || '(HIVE_ROOT unset)'}` };
  const cards = readCards(hiveRoot);
  const state = pendingState(hiveRoot, cards);
  const create = !args.id;
  const change = withIds(args, state, newId);
  const r = applyOpportunityChange(state, change, create, { now, by, cards, newId });
  if (!r.ok) return r;
  const dir = queueDir(hiveRoot);
  fs.mkdirSync(dir, { recursive: true });
  seq = (seq + 1) % 1_000_000;
  // Zero-padded: files of one millisecond are applied in name order.
  writeJson(path.join(dir, `${now.getTime()}-${process.pid}-${String(seq).padStart(6, '0')}.json`), { change, create, by, queuedAt: now.toISOString() } satisfies QueuedChange);
  const view = opportunityViews(r.state, cards, localDay(now)).find((v) => v.id === r.opportunity.id)!;
  return { ok: true, summary: summarize(view) };
}

function summarize(v: OpportunityView): string {
  const steps = v.steps.map((s) => `  ${s.id} [${s.done ? 'done' : s.holder}] ${s.title}, by ${s.due}${s.cardId ? ` (card ${s.cardId})` : ''}`);
  return [`${v.id} ${v.title}, ${deadlineText(v)} (${v.phase === 'open' ? v.risk : v.phase})`, ...steps].join('\n');
}

export interface OpportunityDeps {
  tasks: () => unknown;
  log: (entry: Record<string, unknown>) => void;
  mailBoss: (mail: { act: 'request' | 'inform'; subject: string; body: string }) => void;
}

/** A change made in the app itself: applied at once. */
export function changeOpportunityNow(hiveRoot: string, args: OpportunityChange, by: string, deps: Pick<OpportunityDeps, 'tasks' | 'log'>, now = new Date()): { ok: boolean; error?: string } {
  const state = readOpportunities(hiveRoot);
  const create = !args.id;
  const r = applyOpportunityChange(state, withIds(args, state, newId), create, { now, by, cards: cardList(deps.tasks()), newId });
  if (!r.ok) return r;
  writeJson(path.join(hiveRoot, OPPORTUNITIES_FILE), r.state);
  logChange(deps, r.opportunity, by);
  return { ok: true };
}

function logChange(deps: Pick<OpportunityDeps, 'log'>, opp: { id: string; title: string; history: Array<{ what: string }> }, by: string): void {
  deps.log({ kind: 'opportunity', id: opp.id, title: opp.title, by, what: opp.history[opp.history.length - 1].what });
}

/** Left by the alert runner, which runs outside Camp, for the next tick to mail. Camp closed: it waits here. */
export function queueSendFailure(hiveRoot: string, failure: SendFailure, now = new Date()): void {
  if (!fs.existsSync(hiveRoot)) throw new Error(`hive root not found: ${hiveRoot}`);
  const dir = path.join(hiveRoot, SEND_FAILURES_DIR);
  fs.mkdirSync(dir, { recursive: true });
  seq = (seq + 1) % 1_000_000;
  writeJson(path.join(dir, `${now.getTime()}-${process.pid}-${seq}.json`), failure);
}

function mailSendFailures(hiveRoot: string, deps: OpportunityDeps): void {
  const dir = path.join(hiveRoot, SEND_FAILURES_DIR);
  if (!fs.existsSync(dir)) return;
  for (const name of fs.readdirSync(dir).filter((n) => n.endsWith('.json')).sort()) {
    const file = path.join(dir, name);
    const { error, reminders } = JSON.parse(fs.readFileSync(file, 'utf8')) as SendFailure;
    deps.mailBoss({
      act: 'inform',
      subject: `Opportunity reminder not sent: ${error}`,
      body: `The reminder job failed to send: ${error}.\nNot sent:\n${reminders.map((r) => `- ${r}`).join('\n')}\nIt tries again each hour. This error is not reported again until a send succeeds. See journalctl --user -u opportunity-alerts.service.`
    });
    deps.log({ kind: 'opportunity-alert-failed', error, reminders });
    // Removed only once mailed: a send that throws is tried again on the next tick.
    fs.rmSync(file);
  }
}

/** Applies the queue, stamps steps whose card closed, and mails the Boss each new problem with a step Camp holds. */
export function opportunityTick(hiveRoot: string, deps: OpportunityDeps, now = new Date()): void {
  mailSendFailures(hiveRoot, deps);
  const queue = queuedChanges(hiveRoot);
  if (!queue.length && !fs.existsSync(path.join(hiveRoot, OPPORTUNITIES_FILE))) return;
  const cards = cardList(deps.tasks());
  const before = readOpportunities(hiveRoot);
  let state = before;
  const moves: Array<() => void> = [];
  const refusals: Array<ReturnType<typeof rejectionMail>> = [];
  for (const { file, queued } of queue) {
    const r = queued
      ? applyOpportunityChange(state, queued.change, queued.create, { now: new Date(queued.queuedAt), by: queued.by, cards, newId })
      : { ok: false as const, error: 'the file is not readable' };
    if (r.ok) {
      state = r.state;
      moves.push(() => { moveTo(hiveRoot, '.done', file); logChange(deps, r.opportunity, queued!.by); });
    } else {
      moves.push(() => { moveTo(hiveRoot, '.failed', file); deps.log({ kind: 'opportunity-refused', file, reason: r.error }); });
      refusals.push(rejectionMail(file, queued, r.error));
    }
  }
  state = settleSteps(state, cards, now) ?? state;
  const problems = campProblems(opportunityViews(state, cards, localDay(now)));
  const fresh = problems.filter((p) => !state.notified.includes(p.key));
  const standing = state.notified.filter((k) => problems.some((p) => p.key === k));
  if (standing.length !== state.notified.length) state = { ...state, notified: standing };
  const save = (s: OpportunityState): void => writeJson(path.join(hiveRoot, OPPORTUNITIES_FILE), s);
  if (state !== before) save(state);
  // Queue files leave before any mail goes out, so a send that throws cannot apply a change twice.
  for (const move of moves) move();
  for (const mail of refusals) deps.mailBoss(mail);
  if (!fresh.length) return;
  // Stored only once mailed: a send that throws is tried again on the next tick.
  deps.mailBoss(problemMail(fresh));
  save({ ...state, notified: [...standing, ...fresh.map((p) => p.key)] });
}

function moveTo(hiveRoot: string, sub: string, file: string): void {
  const dir = queueDir(hiveRoot);
  fs.mkdirSync(path.join(dir, sub), { recursive: true });
  fs.renameSync(path.join(dir, file), path.join(dir, sub, file));
}

function rejectionMail(file: string, queued: QueuedChange | null, reason: string): { act: 'inform'; subject: string; body: string } {
  return {
    act: 'inform',
    subject: `Opportunity change not applied: ${queued?.change.title ?? queued?.change.id ?? file}`,
    body: `A change to the opportunities was refused: ${reason}.\nFrom: ${queued?.by || 'unknown'}\nSent: ${JSON.stringify(queued?.change ?? null)}\nSend it again with save_opportunity if it still holds.`
  };
}

const PROBLEM_FIX: Partial<Record<NonNullable<CampProblem['step']['problem']>, string>> = {
  noCard: 'It has no card. Create one, then link it: save_opportunity with this step id and its cardId.',
  cardMissing: 'Its card is no longer on the board. Link the card that does the work.',
  parked: 'Its card is parked or shelved past that day. Release it in time.',
  late: 'It is past that day. Get it finished, or tell the human what is in the way.'
};

function problemMail(problems: readonly CampProblem[]): { act: 'request'; subject: string; body: string } {
  const lines = problems.map(({ opportunity: o, step: s }) =>
    `- ${o.title} (${o.id}), ${deadlineText(o)}: step ${s.id} "${s.title}", due ${s.due}${s.cardId ? `, card ${s.cardId}` : ''}. ${PROBLEM_FIX[s.problem!] ?? ''}`);
  return { act: 'request', subject: `Opportunity steps need you: ${[...new Set(problems.map((p) => p.opportunity.title))].join(', ')}`, body: `An opportunity is lost for good once it closes.\n${lines.join('\n')}` };
}
