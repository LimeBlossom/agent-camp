import { isBacklogged } from '../shared/backlog';
import { computeWaitingOn, isCardBlocked, waitLabel } from '../shared/waitingOn';
import { getUnmetDependencies } from '../shared/taskDeps';
import { currentStep, stepLabel } from '../shared/cardSteps';
import { priorityLevel } from '../shared/taskPriority';
import { sortOpenCards, type NudgeCard } from './todoNudge';
import { isSmallCard } from '../shared/smallLane';
import { queuedPoolCard } from '../shared/poolCard';
import { owedVerdictFindings, verdictsOwedLine } from './reviewVerdicts';
import { owedVerdictsCardOf } from '../shared/reviewWait';

export interface TaskViewCard extends NudgeCard {
  owedVerdictsFor?: string[];
  assignment?: 'pool' | 'manual';
  project?: string;
  sendBacks?: number;
  needs?: unknown;
  steps?: unknown;
  stepsDone?: unknown;
  testsReady?: unknown;
}

const OPEN = new Set(['todo', 'doing', 'blocked']);
const BRIEF_MAX = 400;
const DESCRIPTION_MAX = 400;
const squash = (s: string): string => s.replace(/\s+/g, ' ').trim();
const cut = (s: string, max: number): string => (s.length > max ? `${s.slice(0, max - 1)}…` : s);
const ANSWER_MAX = 200;

/** The body of one agent's my-tasks.md: its open cards in work order (the Boss's lists
 *  every open card on the floor), each with priority and any undone dependency. */
export function renderTaskView(o: { tasks: readonly TaskViewCard[]; agentId: string; isBoss: boolean; tasksPath: string; judged?: ReadonlySet<string> }): string {
  const { tasks, isBoss } = o;
  const open = tasks.filter((t) => OPEN.has(String(t.status)) && !isBacklogged(t) && (isBoss || t.assignee === o.agentId));
  const one = (t: TaskViewCard): string => {
    const asks = Array.isArray(t.humanQA) ? (t.humanQA as Array<{ a?: unknown }>) : [];
    const lastAsk = asks.length ? asks[asks.length - 1] : null;
    const description = squash(typeof t.description === 'string' ? t.description : '');
    // The notes log is history for people and the Boss (hive-card reads it). The brief is handoff context for the card in hand only:
    // a queued card's brief reaches the worker in the start prompt when that card starts.
    const brief = squash(typeof t.brief === 'string' ? t.brief : '');
    const waits = computeWaitingOn(t, tasks);
    const blocked = t.status === 'blocked' || isCardBlocked(t, tasks);
    const displayStatus = blocked ? (isBoss && waits.length === 0 ? 'blocked, no wait' : 'blocked') : t.status;
    const waiting = getUnmetDependencies(t, tasks);
    const waitLabels = waits.filter((w) => !(w.kind === 'card' && waiting.includes(w.id))).map(waitLabel);
    const owner = t.assignee || (t.assignment === 'pool' ? 'Pool' : 'unassigned');
    // A card the worker cannot start yet shows its headline only; hive-card reads the rest (card 2395).
    const parked = !isBoss && (blocked || waiting.length > 0);
    const owed = verdictsWith(t, tasks) ?? verdictsOwedLine(owedVerdictFindings(t, o.judged ?? new Set()).map((f) => f.id));
    return [
      `- \`${t.id}\` ${displayStatus}${t.project ? ` [${t.project}]` : ''}${isBoss ? ` @${owner}` : ''}: ${t.title ?? ''} [${priorityLevel(t.priority)}; ${t.difficulty ?? 'normal'}${t.kind ? `; ${t.kind}` : ''}${Array.isArray(t.needs) && t.needs.length ? `; needs ${t.needs.join(', ')}` : ''}; ${stepLabel(currentStep(t))}; send-backs ${t.sendBacks ?? 0}]${waiting.length ? ` waiting on ${waiting.map((d) => `\`${d}\``).join(', ')}` : waitLabels.length ? ` waiting on ${waitLabels.join(', ')}` : ''}`,
      !isBoss && !parked && isSmallCard(t as { lane?: unknown }) ? `  small lane: ONE commit for this card (its failing test plus its fix, message names the card id); send "escalate" if it turns out bigger` : '',
      !parked && !isBoss && description ? `  description: ${cut(description, DESCRIPTION_MAX)}` : '',
      !isBoss && t.status === 'doing' && brief ? `  brief: ${cut(brief, BRIEF_MAX)}` : '',
      owed ? `  ${owed}` : '',
      !parked && !isBoss && lastAsk ? `  last ask: ${lastAsk.a ? 'answered' : 'open'}${lastAsk.a ? `: ${String(lastAsk.a).replace(/\s+/g, ' ').slice(0, ANSWER_MAX)}` : ''}` : ''
    ].filter(Boolean).join('\n');
  };
  const head = `# Open cards\n\n_Written by the harness from tasks.json whenever it changes; do not edit. Listed in the order you work them (doing, then todo by priority and age, then todo waiting on a dependency, then blocked). A blocked or waiting card shows its headline only. Read one card with \`hive-card <id>\` (add --full for the whole JSON from ${o.tasksPath}). tasks.json is read-only for agents: change a card with a \`task-patch\` message to \`harness\` (PROTOCOL.md, "Changing a card")._\n\n`;
  const done = isBoss ? 0 : tasks.filter((t) => t.assignee === o.agentId && t.status === 'done').length;
  return head + (open.length ? sortOpenCards(open, tasks).map(one).join('\n') : '_None open._')
    + (done ? `\n\n${done} done card(s) not listed.` : '') + '\n';
}

/** The line for a merged card whose owed verdicts a reviewer holds on the open owed-verdicts card, or undefined. */
function verdictsWith(t: TaskViewCard, tasks: readonly TaskViewCard[]): string | undefined {
  const batch = owedVerdictsCardOf(tasks, t.id);
  return batch ? `verdicts with ${batch.id}` : undefined;
}

/** Why a card waits on the Boss's decision, or null when it does not: a boss-triage hold, a dead holder's
 *  dirty worktree only the Boss can keep or discard, or a blocked card with no recorded wait. */
function waitsOnBoss(t: TaskViewCard, tasks: readonly TaskViewCard[], judged: ReadonlySet<string>): string | null {
  const waits = computeWaitingOn(t, tasks);
  const hold = waits.find((w) => w.kind === 'boss-triage');
  if (hold) return `boss-triage: ${hold.kind === 'boss-triage' && hold.reason ? squash(hold.reason) : 'no reason recorded'}`;
  const dirty = waits.find((w) => w.kind === 'dirty-worktree' && w.mustAct === 'boss');
  if (dirty) return waitLabel(dirty);
  if ((t.status === 'blocked' || isCardBlocked(t, tasks)) && waits.length === 0) return 'blocked, no wait';
  // Only a Boss close can judge these, and nothing else moves the card while they are owed.
  if (t.status !== 'doing' && !verdictsWith(t, tasks)) {
    const owed = verdictsOwedLine(owedVerdictFindings(t, judged).map((f) => f.id));
    if (owed) return owed;
  }
  return null;
}

/** The Boss's boss-tasks.md: cards in progress and cards waiting on a Boss decision, headlines only (card 881).
 *  my-tasks.md stays the whole floor for Pichu; this is what the Decider re-reads after a compaction. */
export function renderBossDecisionView(o: { tasks: readonly TaskViewCard[]; tasksPath: string; judged?: ReadonlySet<string> }): string {
  const { tasks } = o;
  const judged = o.judged ?? new Set<string>();
  const open = tasks.filter((t) => OPEN.has(String(t.status)) && !isBacklogged(t));
  const owner = (t: TaskViewCard): string => t.assignee || (t.assignment === 'pool' ? 'Pool' : 'unassigned');
  const line = (t: TaskViewCard, why: string): string =>
    `- \`${t.id}\` ${why}${t.project ? ` [${t.project}]` : ''} @${owner(t)}: ${cut(squash(t.title ?? ''), DESCRIPTION_MAX)} [${priorityLevel(t.priority)}]`;
  const waiting = open.flatMap((t) => { const why = waitsOnBoss(t, tasks, judged); return why ? [line(t, why)] : []; });
  const doing = open.filter((t) => t.status === 'doing' && !waitsOnBoss(t, tasks, judged)).map((t) => line(t, 'doing'));
  const withReviewer = open.flatMap((t) => { const why = t.status !== 'doing' && !waitsOnBoss(t, tasks, judged) ? verdictsWith(t, tasks) : undefined; return why ? [line(t, why)] : []; });
  const head = `# Cards for the Decider\n\n_Written by the harness from tasks.json; do not edit. Cards waiting on your decision, then cards in progress. Every other open card is Pichu's and is in my-tasks.md. Read one card with \`hive-card <id>\` (whole JSON in ${o.tasksPath})._\n\n`;
  const section = (title: string, rows: string[]): string => `## ${title}\n\n${rows.length ? rows.join('\n') : '_None._'}\n`;
  if (!waiting.length && !doing.length && !withReviewer.length) return `${head}_Nothing waits on you._\n`;
  return `${head}${section('Waiting on you', waiting)}\n${section('In progress', doing)}${withReviewer.length ? `\n${section('With the reviewer', withReviewer)}` : ''}`;
}
