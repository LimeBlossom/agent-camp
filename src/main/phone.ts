/**
 * The phone view: a small read-and-answer web page for the floor, served only
 * on this machine's Tailscale address. It shows each agent's status and last
 * reply, the task board and the ASK ME questions, and takes two writes: an
 * answer to an open question (the same two steps the ASK ME card performs) and
 * a message to an agent (enqueued by the primary window like its composer).
 *
 * The one thing it can do to an agent is switch its model (POST /api/agent-model),
 * which restarts the agent on the new model. Every request needs the token. Agent-written text reaches the page as JSON and is inserted with
 * textContent, never as HTML.
 */
import { reviewWaitView } from '../shared/reviewWait';
import { resultsFeed } from '../shared/resultsFeed';
import { cardColumnsOf } from '../shared/waitingOn';
import { askPriority, sortAsksByPriority } from '../shared/askPriority';
import { awaitingCloseCounts } from '../shared/awaitingClose';
import { isCardOrigin, type CardOrigin } from '../shared/cardOrigin';
import { cardRelationLines } from '../shared/cardRelations';
import { modelsLabel, type CardModelRun } from '../shared/cardModels';
import { focusLabel, focusTitle } from '../shared/focusedTime';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { networkInterfaces } from 'node:os';
import { readFileSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { openForRead, readFileBinary, safeResolve } from './fs';
import { extensionOf, isImagePath } from '../shared/imageTypes';
import { humanAnswerBody } from '../shared/dormantWake';
import { PHONE_PAGE, brandPhonePage } from './phonePage';
import { restartHoldText, restartPendingStatus } from '../shared/restartPendingStatus';
import type { MergeProgressSnapshot } from '../shared/mergeProgress';
import type { RestartPendingKind, RestartPendingState } from './restartPending';
import { brandTitle } from './themePacks';
import type { ProjectFocusState } from './projectFocus';
import type { ProjectSwitchState } from '../shared/projectSwitches';
import { DEFAULT_TASKS_VIEW, POOL_ASSIGNEE, loadTasksView, viewTasks, waitingOn, type TasksView, type WaitingOn } from '../shared/tasksFilter';
import { priorityError, priorityLevel, readPriority, type TaskPriority } from '../shared/taskPriority';
import { shownDifficulty } from '../shared/difficulty';
import { hasMergeAction } from '../shared/mergeAsk';
import { askReplyRow, type AskReplyRow } from '../shared/askDrafts';
import { backlogMailBody, backlogPatch, buildBacklogCard, dependentsTree, isBacklogged, unbacklogMailBody, unbacklogPatch } from '../shared/backlog';
import type { PhoneEngineLimit } from '../shared/engineLimits';
import { readableTranscript, type PhoneSessionTranscript } from './phoneTranscript';
import { secretSlotBackend } from './backendKeys';
import { sdkAgentView, sdkCardStatus, sdkRowFacts, type SdkStateSnapshot } from '../shared/sdkAgentView';
import { currentCard, isWorking } from '../shared/agentCurrentCard';
import { isQuestionAnswer } from '../shared/askAnswerClass';
import { answerOpenAsks } from '../shared/taskLedger';
import type { AgentJob, AgentJobClearResult, AgentJobKillNotice } from '../shared/agentJobsView';
export { stripAnsi, tailLines } from './phoneTranscript';

export const PHONE_PORT = 7788;
const MAX_BODY = 64 * 1024;
/** Longest card title the phone agent row shows; a longer title shows the card id instead. */
const CARD_LABEL_MAX = 60;

/** The card an agent row names, the desktop's pick (currentCard): the card its live session was started on, else its first session card. Its title, or its nickname when the title is long (the id if it has none). */
function rowCard(tasks: Task[], agentId: string, working: boolean, sessionCardId?: string): { id: string; label: string } | undefined {
  const c = currentCard(tasks, agentId, { working, sessionCardId });
  if (!c) return undefined;
  return { id: c.id, label: c.title.length > CARD_LABEL_MAX ? (c.nickname || c.id) : c.title };
}

/** Dependents listed under a shelved card; the rest are counted (desktop StuckList shows six). */
const MAX_STUCK = 6;

interface PublishedAgent {
  id: string; name: string; status?: string; action?: string; isGod?: boolean;
  model?: string | null; liveModel?: string | null; usage7dLine?: string;
  character?: string; cwd?: string; recentAssistantText?: string; recentTextTs?: number;
}
interface QA { q?: string; a?: string; askedAt?: string; answeredAt?: string; dismissedAt?: string; secret?: string; configChange?: { diff: string } }

/** What a secret ask's card entry records in place of the value. */
const SECRET_SAVED = 'Saved';
interface Task {
  id: string; title?: string; status?: string; assignee?: string; humanQA?: QA[]; dependsOn?: string[];
  related?: string[]; supersededBy?: string;
  project?: string; backloggedAt?: string; description?: string;
  notes?: string; result?: string; createdAt?: string; startedAt?: string; doneAt?: string; updatedAt?: string; priority?: string | number;
  difficulty?: unknown;
  approveAction?: unknown;
  origin?: unknown;
}

export interface AgentActivity {
  /** Epoch ms the current action text first appeared. */
  actionSince?: number;
  /** Epoch ms of the agent terminal's last output byte. */
  lastOutputAt?: number;
}

type PhoneModelChoices = { current: PhoneModelChoice; choices: PhoneModelChoice[] } | null;

export interface PhoneDeps {
  /** The card an agent's live session was started on, the floor's "working on" card (card 2273). */
  sessionCard?: (agentId: string) => string | undefined;
  /** The merge queue's progress per lane (HiveManager.mergeProgress); unset shows none. */
  mergeProgress?: () => MergeProgressSnapshot;
  /** Stamps every unseen result seen (the Results tab on open); returns how many. */
  markResultsSeen?: () => number;
  /** The desktop's own Results handlers (hive.replyToResult, followUpFromResult, reopenResultCard): the phone adds no copy of the logic. */
  resultReply?: (cardId: string, at: string, text: string) => { ok: boolean; error?: string; assignee?: string | null; boss?: boolean };
  resultFollowUp?: (cardId: string, at: string, note: string) => { ok: boolean; error?: string; cardId?: string };
  resultReopen?: (cardId: string, at: string, reason: string) => { ok: boolean; error?: string };
  /** Per-agent live activity timing; unset leaves the fields null. */
  activity?: (agentId: string) => AgentActivity | undefined;
  /** Raw recent terminal output for an agent, ANSI included; null when it has no terminal. */
  transcript?: (agentId: string) => string | null;
  transcriptGeometry?: (agentId: string) => { cols: number; rows: number } | null;
  /** Session log behind this agent's current terminal, when the provider exposes one. */
  sessionTranscript?: (agentId: string) => PhoneSessionTranscript | null;
  /** Absolute path of a phone page file, read per request; unset or unusable serves the bundled page. */
  pagePath?: () => string | undefined;
  /** Agent SDK (headless) workers and their running wakes (`agent-sdk:state`); unset lists none. */
  sdk?: () => SdkStateSnapshot | null;
  /** Build id served in the page and /api/state; unset uses a fresh id per server start. */
  buildId?: () => string;
  token: () => string;
  /** The primary window's latest published store slice (desktop.ts). */
  state: () => unknown;
  tasks: () => unknown;
  /** The Camp suite queue, for the Review wait reasons (card 869). */
  suiteQueue?: () => ReadonlyArray<{ cardId?: string; branch?: string; gtRepo?: string; passedOver?: number }>;
  /** The picker's ordering inputs (batch landing order, starvation bound, decline caps) so the shown position is the real run position. */
  suiteOrderInputs?: () => Parameters<typeof reviewWaitView>[2];
  patchTask: (id: string, patch: Record<string, unknown>, opts?: { actor: string }) => boolean;
  sendToGod: (subject: string, body: string) => void;
  /** Appends one card to the ledger (HiveManager.addTask); false when it could not be written. Unset: the phone cannot add backlog items. */
  addTask?: (card: Record<string, unknown>) => boolean;
  /** Valid project names (projects.json) and the Boss agent id that owns new backlog items. */
  projects?: () => readonly string[];
  godId?: () => string;
  /** Routes an answer already saved on the card (HiveManager.routeHumanAnswer). Unset: the Boss is mailed. */
  routeAnswer?: (taskId: string, q: string, a: string) => void;
  /** Writes the log.jsonl row of a reply's attempt and outcome: card id and length, never the text. */
  logAskReply?: (row: AskReplyRow) => void;
  enqueue: (agentId: string, text: string) => boolean | Promise<boolean>;
  /** Writes a backend API key into the encrypted store (backendKeys.setBackendKey). Unset: secret asks cannot be saved. */
  saveBackendKey?: (backend: string, key: string) => { ok: boolean; error?: string };
  /** Folders images may be served from (hive, harness home, repos). */
  roots: () => string[];
  limits?: () => PhoneEngineLimit[];
  feedback?: () => unknown[];
  sendFeedback?: (reportId: string, agentId: string, note?: string) => Promise<{ ok: boolean; error?: string }> | { ok: boolean; error?: string };
  saveFeedbackNote?: (reportId: string, note: string) => Promise<{ ok: boolean; error?: string }> | { ok: boolean; error?: string };
  dismissFeedback?: (reportId: string) => Promise<{ ok: boolean; error?: string }> | { ok: boolean; error?: string };
  /** The models an agent can be switched to, and the one it runs now; null for an unknown agent. */
  modelChoices?: (agentId: string, refresh?: boolean) => PhoneModelChoices | Promise<PhoneModelChoices>;
  /** modelSwitch.switchAgentModel with reason "phone". */
  switchModel?: (agentId: string, entry: { provider: string; model?: string }, confirmBoss: boolean) => Promise<{ ok: boolean; state?: string; error?: string; code?: string }>;
  /** A switch queued or restarting for this agent. */
  modelSwitching?: (agentId: string) => { to: string; state: string } | null;
  /** The agent's model tier label and its pin, with why an unusable pin is not used; null when unknown. */
  agentTier?: (agentId: string) => PhoneAgentTier | null;
  /** Clears an agent's model pin the way Edit Agent does; false for an unknown agent. */
  clearPin?: (agentId: string) => boolean;
  /** The restart-or-shutdown switch, null when off. */
  restartPending?: () => RestartPendingState | null;
  /** Sets (on) or clears the switch, the way the desktop title bar does. */
  setRestartPending?: (on: boolean, kind: RestartPendingKind) => { ok: boolean; error?: string };
  /** Merge-only mode (new work paused while the merge queue drains). */
  mergeOnly?: () => boolean;
  /** Switches merge-only mode, the way the desktop banner does (setMergeOnly(on, 'lime')). */
  setMergeOnly?: (on: boolean) => void;
  /** The saved project focus and the names it can be set to; null until it can be read. */
  projectFocus?: () => ProjectFocusState | null;
  /** Changes the focus the way the desktop title bar does (null clears it). */
  setProjectFocus?: (project: unknown) => { ok: boolean; error?: string };
  /** The on/off switch per project, and one change to it, as the desktop title bar makes. */
  projectSwitches?: () => ProjectSwitchState | null;
  setProjectSwitch?: (change: unknown) => { ok: boolean; error?: string };
  /** Live and surviving orphaned background jobs per agent (card 2282 + card 2339). */
  agentJobs?: () => Record<string, AgentJob[]>;
  /** Latest runaway-guard kill notice for an agent, if any (card 2339). */
  jobKillNotice?: (agentId: string) => AgentJobKillNotice | null;
  /** Manually kills every background job started by `agentId` (card 2339). */
  clearAgentJobs?: (agentId: string) => Promise<AgentJobClearResult> | AgentJobClearResult;
}

/** POST /api/restart-pending body: `on` is required; turning it on needs kind 'shutdown' (a restart no longer waits for idle). */
export function restartPendingBody(body: unknown): { ok: true; on: boolean; kind: RestartPendingKind } | { ok: false; error: string } {
  const b = (body && typeof body === 'object' ? body : {}) as { on?: unknown; kind?: unknown };
  if (typeof b.on !== 'boolean') return { ok: false, error: 'on must be true or false.' };
  if (b.on && b.kind !== 'shutdown') return { ok: false, error: 'kind must be "shutdown": a restart no longer waits for idle.' };
  return { ok: true, on: b.on, kind: 'shutdown' };
}

/** The switch as the phone shows it: what it ends with, who set it, and the status line. */
function restartPendingView(state: RestartPendingState | null) {
  if (!state) return null;
  return {
    kind: state.kind ?? 'restart', by: state.by, since: state.since, firedAt: state.firedAt ?? null,
    hold: restartHoldText(state.phase), status: restartPendingStatus(state)
  };
}

export interface PhoneAgentTier { tier: string; pin?: { provider: string; model?: string; label: string; unused?: string } }

export interface PhoneModelChoice { provider: string; model?: string; label: string }

/** The Tailscale IPv4 address (100.64.0.0/10), or null when not on a tailnet. */
export function tailscaleAddress(): string | null {
  for (const [name, addrs] of Object.entries(networkInterfaces())) {
    for (const a of addrs ?? []) {
      if (a.family !== 'IPv4' || a.internal) continue;
      const [p, q] = a.address.split('.').map(Number);
      if (p === 100 && q >= 64 && q <= 127) return a.address;
      if (name.startsWith('tailscale')) return a.address;
    }
  }
  return null;
}

export function newPhoneToken(): string {
  return randomBytes(16).toString('hex');
}

function tokenOk(given: string | null | undefined, expected: string): boolean {
  if (!given || !expected) return false;
  const a = Buffer.from(given), b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function json(res: ServerResponse, code: number, body: unknown): void {
  res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

function readBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) { reject(new Error('too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch { reject(new Error('bad json')); }
    });
    req.on('error', reject);
  });
}

function taskList(raw: unknown): Task[] {
  const list = raw && typeof raw === 'object' && Array.isArray((raw as { tasks?: unknown }).tasks)
    ? (raw as { tasks: Task[] }).tasks : [];
  return list.filter((t) => t && typeof t === 'object' && typeof t.id === 'string');
}

/** The ASK ME definition (TasksKanban.openQuestion). */
function openQuestion(t: Task): QA | undefined {
  const qa = Array.isArray(t.humanQA) ? t.humanQA : [];
  for (let i = qa.length - 1; i >= 0; i--) {
    const e = qa[i];
    if (e && typeof e.q === 'string' && !e.a && !e.dismissedAt) return e;
  }
  return undefined;
}

/** Every open ask on a card, in the order asked. */
function openQuestions(t: Task): QA[] {
  const qa = Array.isArray(t.humanQA) ? t.humanQA : [];
  return qa.filter((e) => e && typeof e.q === 'string' && !e.a && !e.dismissedAt);
}

/** One row of the phone's Tasks board, as the server sends it (before the view filters it). */
export interface PhoneBoardEntry {
  id: string; title: string; status: string; assignee: string; project: string;
  createdAt: string; startedAt: string; doneAt: string; updatedAt: string; priority: unknown;
  /** What the card waits on, derived from its fields on this poll (tasksFilter.waitingOn). */
  waitingOn?: WaitingOn | null;
  /** Where the card came from (card 2227): the Tasks row badges a daily review. */
  origin?: CardOrigin;
  /** Card 869: what a Review card waits on, one line (reviewWaitView). */
  wait?: { kind: string; line: string; see?: string };
}

export interface PhoneTasksPanel {
  board: PhoneBoardEntry[];
  boardTotal: number;
  taskOptions: {
    projects: Array<{ project: string; count: number }>;
    assignees: Array<{ assignee: string; count: number }>;
    priorities: Record<TaskPriority, number>;
    waiting: Record<WaitingOn, number>;
    /** Card 3390 views: handed-off cards awaiting close; the phone shows "Awaiting close N". */
    awaitingClose?: { awaiting: number; stale: number };
  };
}

/** The Tasks view the page sends as ?tv=<JSON>: the desktop Tasks panel's view (tasksFilter.ts). The phone's
 *  'unassigned' filter is the Pool. An absent or unreadable query is the default view. */
export function phoneTasksView(raw: string | null): TasksView {
  const view = loadTasksView({ getItem: () => raw });
  return view.assignee === 'unassigned' ? { ...view, assignee: POOL_ASSIGNEE } : view;
}

/** The board for a view: the shared filter and sort, plus the counts of the whole board so the filter menus
 *  keep every choice while one is set. */
export function phoneTasksPanel(entries: PhoneBoardEntry[], view: TasksView): PhoneTasksPanel {
  const projectCount = new Map<string, number>();
  const assigneeCount = new Map<string, number>();
  const priorities: Record<TaskPriority, number> = { next: 0, high: 0, medium: 0, low: 0 };
  const waiting: Record<WaitingOn, number> = { lime: 0, card: 0, worker: 0, progress: 0 };
  for (const e of entries) {
    if (e.project) projectCount.set(e.project, (projectCount.get(e.project) ?? 0) + 1);
    const a = e.assignee || 'unassigned';
    assigneeCount.set(a, (assigneeCount.get(a) ?? 0) + 1);
    priorities[priorityLevel(e.priority)] += 1;
    if (e.waitingOn) waiting[e.waitingOn] += 1;
  }
  const projects = [...projectCount].map(([project, count]) => ({ project, count })).sort((a, b) =>
    b.count - a.count || a.project.localeCompare(b.project));
  const assignees = [...assigneeCount].map(([assignee, count]) => ({ assignee, count })).sort((a, b) =>
    (Number(a.assignee === 'unassigned') - Number(b.assignee === 'unassigned')) || b.count - a.count || a.assignee.localeCompare(b.assignee));
  return { board: viewTasks(entries, view), boardTotal: entries.length, taskOptions: { projects, assignees, priorities, waiting } };
}

/** A card's project when it is a real one (projects.json, when the host supplies the list); title words never make a project. */
function realProject(deps: PhoneDeps, t: { project?: unknown }): string {
  if (typeof t.project !== 'string' || !t.project) return '';
  const real = deps.projects?.();
  // An empty list means projects.json has not loaded (the desktop reads it the same way), not "no project is real".
  return !real?.length || real.includes(t.project) ? t.project : '';
}

/** The diff to offer behind "Show the code"; an older ask already has it in the question. */
const askCode = (e: { q?: unknown; configChange?: { diff: string } }): { code?: string } =>
  e.configChange && !String(e.q).includes(e.configChange.diff.trimEnd()) ? { code: e.configChange.diff } : {};

export function phoneSnapshot(deps: PhoneDeps, build: string, view: TasksView = DEFAULT_TASKS_VIEW) {
  const st = deps.state() as { agents?: PublishedAgent[]; restorableAgents?: PublishedAgent[] } | null;
  const tasks = taskList(deps.tasks());
  const jobsByAgent = deps.agentJobs?.() ?? {};
  const agents: Array<{ id: string; name: string; status: string; action: string; isGod: boolean; character: string; lastReply: string; lastReplyAt: unknown; actionSince: unknown; lastOutputAt: unknown; headless?: boolean; dormant?: boolean; progress?: string; card?: { id: string; label: string }; jobs?: AgentJob[]; jobNotice?: AgentJobKillNotice; [k: string]: unknown }> = (st?.agents ?? []).map((a) => {
    const status = a.status ?? 'idle';
    const card = rowCard(tasks, a.id, isWorking(status), deps.sessionCard?.(a.id));
    const jobs = jobsByAgent[a.id];
    const jobNotice = deps.jobKillNotice?.(a.id) ?? null;
    return {
      id: a.id, name: a.name, status, action: a.action ?? '',
      ...(card ? { card } : {}),
      ...(jobs && jobs.length > 0 ? { jobs } : {}),
      ...(jobNotice ? { jobNotice } : {}),
      isGod: !!a.isGod, character: a.character ?? '', lastReply: a.recentAssistantText ?? '',
      lastReplyAt: a.recentTextTs ?? null,
      actionSince: deps.activity?.(a.id)?.actionSince ?? null,
      lastOutputAt: deps.activity?.(a.id)?.lastOutputAt ?? null,
      ...(a.usage7dLine ? { usage7dLine: a.usage7dLine } : {}),
      ...(deps.modelSwitching?.(a.id) ? { switching: deps.modelSwitching(a.id) } : {}),
      ...(deps.agentTier?.(a.id) ?? {}),
      ...((typeof a.liveModel === 'string' && a.liveModel.trim())
        ? { model: a.liveModel.trim() }
        : (typeof a.model === 'string' && a.model.trim()) ? { model: a.model.trim() } : {}),
    };
  });
  // Headless (Agent SDK) workers have no terminal: listed here as the desktop floor shows them, working
  // while a wake runs (stalled: waiting), idle otherwise, and flagged so the page offers no terminal.
  const sdkSnap = deps.sdk?.() ?? null;
  const known = (id: string) => [...(st?.agents ?? []), ...(st?.restorableAgents ?? [])].find((x) => x.id === id);
  for (const id of sdkSnap?.enrolled ?? []) {
    // A stale enrolled id the app does not know is no worker to show (the desktop floor skips it too).
    const k = known(id);
    if (!k || agents.some((l) => l.id === id)) continue;
    const view = sdkAgentView(id, sdkSnap);
    const row = sdkRowFacts(id, sdkSnap);
    const status = sdkCardStatus('idle', view);
    const card = rowCard(tasks, id, isWorking(status), deps.sessionCard?.(id));
    const jobs = jobsByAgent[id];
    const jobNotice = deps.jobKillNotice?.(id) ?? null;
    agents.push({
      id, name: k?.name ?? id, status,
      action: row.running ? row.headline : '', progress: row.progress,
      isGod: !!k?.isGod, character: k?.character ?? '', lastReply: k?.recentAssistantText ?? '',
      lastReplyAt: k?.recentTextTs ?? null, actionSince: row.since, lastOutputAt: null, headless: true,
      ...(card ? { card } : {}),
      ...(jobs && jobs.length > 0 ? { jobs } : {}),
      ...(jobNotice ? { jobNotice } : {}),
    });
  }
  // Surface dormant/stopped agents that still have live orphaned background jobs or a runaway-guard notice,
  // so Lime can always see and clear them from the phone (card 2339).
  for (const a of st?.restorableAgents ?? []) {
    if (agents.some((l) => l.id === a.id)) continue;
    const jobs = jobsByAgent[a.id];
    const jobNotice = deps.jobKillNotice?.(a.id) ?? null;
    if ((!jobs || jobs.length === 0) && !jobNotice) continue;
    agents.push({
      id: a.id, name: a.name, status: a.status ?? 'dormant', action: a.action ?? '',
      isGod: !!a.isGod, character: a.character ?? '', lastReply: a.recentAssistantText ?? '',
      lastReplyAt: a.recentTextTs ?? null, actionSince: null, lastOutputAt: null, dormant: true,
      ...(jobs && jobs.length > 0 ? { jobs } : {}),
      ...(jobNotice ? { jobNotice } : {}),
    });
  }
  // Dormant floor agents wake when assigned work, so the feedback picker lists them too.
  const dormant = (st?.restorableAgents ?? [])
    .filter((a) => !a.isGod && !agents.some((l) => l.id === a.id))
    .map((a) => ({ id: a.id, name: a.name }));
  // Every open ask, oldest first within a card, each with its own askedAt.
  const waitingCards = tasks.filter((t) => t.status !== 'done' && !isBacklogged(t) && openQuestion(t));
  // Card 658's order and score, computed here over the whole board (the blocked count needs it). The order
  // goes beside the rows, not in them, so a card that moves keeps its node on the page.
  const nowMs = Date.now();
  const askOrder = sortAsksByPriority(waitingCards, tasks, nowMs, openQuestion).map((t) => t.id);
  const asks = waitingCards
    .flatMap((t) => {
      const { line: prio } = askPriority(t, openQuestion(t), tasks, nowMs);
      const relations = cardRelationLines(t, tasks);
      const difficulty = shownDifficulty(t);
      return openQuestions(t).map((e) => ({
        id: t.id, title: t.title ?? '', assignee: t.assignee ?? '', project: realProject(deps, t), q: e.q as string, askedAt: e.askedAt, prio,
        ...(typeof e.secret === 'string' ? { secret: e.secret } : {}),
        // A config ask's diff, which the question only summarises (an older ask already holds it).
        ...askCode(e),
        ...(difficulty ? { difficulty } : {}),
        ...(hasMergeAction(t, e) ? { merge: true } : {}),
        ...(relations.length ? { relations } : {})
      }));
    });
  const live = tasks.filter((t) => !isBacklogged(t));
  const columnOf = cardColumnsOf(tasks);
  const reviewWaits = reviewWaitView(tasks as never, deps.suiteQueue?.() ?? [], deps.suiteOrderInputs?.() as never);
  const panel = phoneTasksPanel(live.map((t) => ({
    waitingOn: waitingOn(t, tasks),
    ...(isCardOrigin(t.origin) ? { origin: t.origin } : {}),
    ...(reviewWaits.byCard[t.id] ? { wait: reviewWaits.byCard[t.id] } : {}),
    id: t.id, title: t.title ?? '', status: columnOf(t), assignee: t.assignee ?? '', project: realProject(deps, t),
    createdAt: typeof t.createdAt === 'string' ? t.createdAt : '',
    startedAt: typeof t.startedAt === 'string' ? t.startedAt : '',
    doneAt: typeof t.doneAt === 'string' ? t.doneAt : '',
    updatedAt: typeof t.updatedAt === 'string' ? t.updatedAt : '',
    priority: t.priority ?? '',
  })), view);
  const shelvedMs = (t: Task): number => Date.parse(t.backloggedAt ?? '') || 0;
  // Newest shelved first, as the desktop Backlog orders it.
  const backlog = tasks.filter(isBacklogged).sort((a, b) => shelvedMs(b) - shelvedMs(a)).map((t) => {
    const stuck = dependentsTree(t.id, tasks);
    return {
      id: t.id, title: t.title ?? '', status: t.status ?? 'todo', assignee: t.assignee ?? '', project: realProject(deps, t),
      backloggedAt: t.backloggedAt ?? '', description: t.description ?? '', q: openQuestion(t)?.q ?? '',
      stuckCount: stuck.length,
      stuck: stuck.slice(0, MAX_STUCK).map((d) => ({ title: d.title ?? d.id, status: d.status ?? 'todo', assignee: d.assignee ?? '' })),
    };
  });
  const limits = deps.limits ? deps.limits() : [];
  const feedback = deps.feedback ? deps.feedback() : [];
  const results = resultsFeed(tasks);
  const projects = deps.projects && deps.addTask ? [...deps.projects()] : [];
  const restartPending = restartPendingView(deps.restartPending?.() ?? null);
  const mergeProgress = deps.mergeProgress?.().lanes ?? [];
  const mergeOnly = deps.mergeOnly?.() === true;
  const projectFocus = deps.projectFocus?.() ?? null;
  const projectSwitches = deps.projectSwitches?.() ?? null;
  return { projectFocus, projectSwitches, mergeOnly, mergeProgress, agents, dormant, asks, askOrder, results, board: panel.board, boardTotal: panel.boardTotal, taskOptions: { ...panel.taskOptions, awaitingClose: awaitingCloseCounts(live, Date.now()) }, reviewWaitCounts: reviewWaits.counts, backlog, projects, live: !!st, limits, feedback, build, restartPending };
}

async function backlogCard(deps: PhoneDeps, body: unknown): Promise<{ ok: boolean; error?: string }> {
  const b = body as { taskId?: unknown };
  if (typeof b.taskId !== 'string' || !b.taskId) return { ok: false, error: 'missing taskId' };
  const task = taskList(deps.tasks()).find((t) => t.id === b.taskId);
  if (!task || task.status === 'done' || !openQuestion(task) || isBacklogged(task)) {
    return { ok: false, error: 'question changed; refresh' };
  }
  if (!deps.patchTask(task.id, backlogPatch(new Date().toISOString()))) return { ok: false, error: 'task changed; refresh and retry' };
  deps.sendToGod(`BACKLOG: "${task.title ?? task.id}"`, backlogMailBody(task.title ?? task.id, task.id));
  return { ok: true };
}

/** POST /api/backlog-add: a new card, shelved on creation (blocked + backloggedAt) so nothing wakes. */
async function addBacklogItem(deps: PhoneDeps, body: unknown): Promise<{ ok: boolean; error?: string; id?: string }> {
  if (!deps.addTask) return { ok: false, error: 'This Camp cannot add cards from the phone.' };
  const built = buildBacklogCard(body, {
    validProjects: deps.projects?.() ?? [],
    godId: deps.godId?.() ?? 'god',
  });
  if (!built.ok) return { ok: false, error: built.error };
  if (!deps.addTask(built.card)) return { ok: false, error: 'Could not save the item. Try again.' };
  return { ok: true, id: built.card.id };
}

async function unbacklog(deps: PhoneDeps, body: unknown): Promise<{ ok: boolean; error?: string }> {
  const b = body as { taskId?: unknown };
  if (typeof b.taskId !== 'string' || !b.taskId) return { ok: false, error: 'missing taskId' };
  const task = taskList(deps.tasks()).find((t) => t.id === b.taskId);
  if (!task || !isBacklogged(task)) return { ok: false, error: 'card is no longer in the backlog' };
  if (!deps.patchTask(task.id, unbacklogPatch())) return { ok: false, error: 'task changed; refresh and retry' };
  deps.sendToGod(`BACK FROM BACKLOG: "${task.title ?? task.id}"`, unbacklogMailBody(task.title ?? task.id, task.id));
  return { ok: true };
}

/** Lime's priority picker, same as the desktop's: the value is read as hive:patchTask reads it
 *  and the patch carries actor 'lime', the only actor allowed to set "next". */
async function setPriority(deps: PhoneDeps, body: unknown): Promise<{ ok: boolean; error?: string }> {
  const b = (body ?? {}) as { id?: unknown; priority?: unknown };
  if (typeof b.id !== 'string' || !b.id) return { ok: false, error: 'missing id' };
  const priority = readPriority(b.priority);
  if (!priority) return { ok: false, error: priorityError() };
  const task = taskList(deps.tasks()).find((t) => t.id === b.id);
  if (!task) return { ok: false, error: 'card not found' };
  if (!deps.patchTask(task.id, { priority }, { actor: 'lime' })) return { ok: false, error: 'task changed; refresh and retry' };
  return { ok: true };
}

/** Agents the phone may switch: live floor agents and dormant roster ones. */
function knownAgent(deps: PhoneDeps, id: string): { isGod: boolean } | null {
  const st = deps.state() as { agents?: PublishedAgent[]; restorableAgents?: PublishedAgent[] } | null;
  const a = [...(st?.agents ?? []), ...(st?.restorableAgents ?? [])].find((x) => x.id === id);
  return a ? { isGod: !!a.isGod } : null;
}

/** POST /api/agent-model: validate, then hand the switch to the camp. Returns the HTTP status and body. */
async function agentModel(deps: PhoneDeps, body: unknown): Promise<{ code: number; body: Record<string, unknown> }> {
  const b = (body && typeof body === 'object' ? body : {}) as { id?: unknown; provider?: unknown; model?: unknown; confirmBoss?: unknown };
  if (!deps.switchModel || !deps.modelChoices) return { code: 501, body: { ok: false, error: 'not implemented' } };
  if (typeof b.id !== 'string' || !b.id || typeof b.provider !== 'string' || !b.provider
    || (b.model !== undefined && b.model !== null && typeof b.model !== 'string')) {
    return { code: 400, body: { ok: false, error: 'missing fields' } };
  }
  const agent = knownAgent(deps, b.id);
  if (!agent) return { code: 404, body: { ok: false, error: 'agent not found' } };
  const confirmBoss = b.confirmBoss === true;
  if (agent.isGod && !confirmBoss) return { code: 403, body: { ok: false, error: 'switching the Boss needs confirmation' } };
  const model = typeof b.model === 'string' && b.model ? b.model : undefined;
  const choices = (await deps.modelChoices(b.id))?.choices ?? [];
  if (!choices.some((c) => c.provider === b.provider && (c.model ?? '') === (model ?? ''))) {
    return { code: 400, body: { ok: false, error: 'that model is not available for this agent' } };
  }
  const res = await deps.switchModel(b.id, { provider: b.provider, ...(model ? { model } : {}) }, confirmBoss);
  return { code: res.ok ? 200 : 400, body: { ...res } };
}

export const TRANSCRIPT_MAX_LINES = 400;
export const TRANSCRIPT_MAX_BYTES = 64 * 1024;

async function transcriptTail(deps: PhoneDeps, id: string): Promise<{ ok: true; lines: string[]; truncated: boolean } | { ok: false; error: string }> {
  const st = deps.state() as { agents?: PublishedAgent[] } | null;
  if (!id || !st?.agents?.some((a) => a.id === id)) return { ok: false, error: 'agent not found' };
  const tail = await readableTranscript(
    deps.sessionTranscript?.(id), () => deps.transcript?.(id),
    TRANSCRIPT_MAX_LINES, TRANSCRIPT_MAX_BYTES - 64, deps.transcriptGeometry?.(id)
  );
  return tail ? { ok: true, ...tail } : { ok: false, error: 'no terminal output for this agent' };
}

/** Read-only detail for one card, the phone's stand-in for the desktop task drawer. */
export function taskDetail(deps: PhoneDeps, id: string): { ok: true; task: Record<string, unknown> } | { ok: false; error: string } {
  const tasks = taskList(deps.tasks());
  const t = tasks.find((x) => x.id === id);
  if (!t) return { ok: false, error: 'card not found' };
  const str = (v: unknown): string => (typeof v === 'string' ? v : '');
  const titleOf = (dep: string): string => tasks.find((x) => x.id === dep)?.title ?? dep;
  const relations = cardRelationLines(t, tasks);
  return {
    ok: true,
    task: {
      id: t.id, title: t.title ?? '', status: t.status ?? 'todo', assignee: t.assignee ?? '', project: realProject(deps, t),
      priority: t.priority ?? '', priorityLevel: priorityLevel(t.priority), createdAt: str(t.createdAt), startedAt: str(t.startedAt), doneAt: str(t.doneAt), updatedAt: str(t.updatedAt), backloggedAt: str(t.backloggedAt),
      description: str(t.description), notes: str(t.notes), result: str(t.result),
      ...(relations.length ? { relations } : {}),
      ...(modelsLabel((t as { models?: CardModelRun[] }).models) ? { models: modelsLabel((t as { models?: CardModelRun[] }).models) } : {}),
      ...(focusLabel((t as { focus?: unknown }).focus) ? { focus: focusLabel((t as { focus?: unknown }).focus), focusByModel: focusTitle((t as { focus?: unknown }).focus) } : {}),
      dependsOn: (Array.isArray(t.dependsOn) ? t.dependsOn : []).map((d) => ({ id: d, title: titleOf(d) })),
      qa: (Array.isArray(t.humanQA) ? t.humanQA : []).filter((e) => e && typeof e.q === 'string').map((e) => ({
        q: e.q, a: e.a ?? '', askedAt: e.askedAt ?? '', answeredAt: e.answeredAt ?? '', dismissed: !!e.dismissedAt, ...askCode(e),
      })),
    },
  };
}

/** Clears an ask off ASK ME without answering it, as the desktop X does: the open entry
 *  gets `dismissedAt`, the question stays in the card's history, and HiveManager.patchTask mails the Boss the card's loose ends. */
async function dismissAsk(deps: PhoneDeps, body: unknown): Promise<{ ok: boolean; error?: string }> {
  const b = body as { taskId?: unknown; q?: unknown };
  if (typeof b.taskId !== 'string' || typeof b.q !== 'string') return { ok: false, error: 'missing fields' };
  const task = taskList(deps.tasks()).find((t) => t.id === b.taskId);
  const open = task && openQuestion(task);
  if (!task || !open || open.q !== b.q) return { ok: false, error: 'question changed; refresh' };
  const now = new Date().toISOString();
  const qa = (task.humanQA ?? []).map((e) => (e === open ? { ...e, dismissedAt: now } : e));
  if (!deps.patchTask(task.id, { humanQA: qa })) return { ok: false, error: 'task changed; refresh' };
  return { ok: true };
}

/** A result's Reply, Make follow-up card or Reopen, through the same hive handlers the desktop uses. */
function resultAction(deps: PhoneDeps, body: unknown, kind: 'reply' | 'followUp' | 'reopen'): { ok: boolean; error?: string; cardId?: string } {
  const b = (body ?? {}) as { cardId?: unknown; at?: unknown; text?: unknown; reason?: unknown };
  if (typeof b.cardId !== 'string' || typeof b.at !== 'string') return { ok: false, error: 'invalid result' };
  const text = typeof b.text === 'string' ? b.text.trim() : typeof b.reason === 'string' ? b.reason.trim() : '';
  if (kind !== 'reopen' && !text) return { ok: false, error: kind === 'reply' ? 'Write a reply first' : 'Write a note first' };
  const run = kind === 'reply' ? deps.resultReply : kind === 'followUp' ? deps.resultFollowUp : deps.resultReopen;
  if (!run) return { ok: false, error: 'not available here' };
  return run(b.cardId, b.at, text);
}

async function answer(deps: PhoneDeps, body: unknown): Promise<{ ok: boolean; error?: string; reload?: boolean }> {
  const b = body as { taskId?: unknown; q?: unknown; text?: unknown };
  if (typeof b.taskId !== 'string' || typeof b.q !== 'string' || typeof b.text !== 'string' || !b.text.trim()) {
    return { ok: false, error: 'missing fields' };
  }
  const text = b.text.trim();
  const task = taskList(deps.tasks()).find((t) => t.id === b.taskId);
  const open = task && openQuestion(task);
  // Re-located by text, as the card does, so an answer never lands on a question
  // the orchestrator swapped in since the phone last polled.
  const asked = (task?.humanQA ?? []).filter((e) => e?.q === b.q);
  // A key posted as a reply gets no log row, its length included.
  const secret = asked.some((e) => e.secret !== undefined);
  const cardId = b.taskId;
  const log = (stage: AskReplyRow['stage'], reason?: AskReplyRow['reason']): void => {
    if (secret) return;
    try { deps.logAskReply?.(askReplyRow(stage, cardId, text, 'phone', reason)); } catch { /* a log row never fails a reply */ }
  };
  log('sent');
  if (!task || !open || open.q !== b.q) {
    // A retry of a reply that did land, whose confirmation the phone never got. Only the latest asking in these
    // words can be the one on the phone's screen: an older one's answer says nothing about this reply.
    if (!secret && asked[asked.length - 1]?.a === text) { log('recorded'); return { ok: true }; }
    log('failed', 'ask-closed');
    return { ok: false, error: 'question changed; refresh' };
  }
  // Only a page older than the secret field posts a secret ask here; tell it to reload.
  if (open.secret !== undefined) return { ok: false, error: 'Camp updated: reload this page to answer', reload: true };
  // A question is not an answer (card 656): the ask stays open and the router mails it to the Boss.
  let saved = false;
  try {
    if (!isQuestionAnswer(open, text)) {
      const qa = answerOpenAsks(task.humanQA ?? [], open, { a: text, answeredAt: new Date().toISOString() }, true);
      if (!deps.patchTask(task.id, { humanQA: qa })) { log('failed', 'not-saved'); return { ok: false, error: 'task changed; refresh' }; }
      saved = true;
    }
    if (deps.routeAnswer) deps.routeAnswer(task.id, open.q, text);
    else deps.sendToGod(`HUMAN ANSWER on task "${task.title ?? task.id}"`, humanAnswerBody(task, open.q, text));
  } catch (e) {
    if (!saved) { log('failed', 'error'); throw e; }
    // Recorded is recorded: asking for a resend would only be refused as already answered.
    console.error(`[ask-reply] ${cardId}: recorded, not routed`, e);
    log('failed', 'not-routed');
    return { ok: true };
  }
  log('recorded');
  return { ok: true };
}

/** Saves a secret ask's value into the backend key store; the card records only "Saved". The value is never echoed. */
async function saveSecret(deps: PhoneDeps, body: unknown): Promise<{ ok: boolean; error?: string }> {
  const b = body as { taskId?: unknown; q?: unknown; value?: unknown };
  if (typeof b.taskId !== 'string' || typeof b.q !== 'string' || typeof b.value !== 'string') return { ok: false, error: 'missing fields' };
  const value = b.value; // setBackendKey trims an API key; a password keeps its spaces
  if (!value.trim()) return { ok: false, error: 'Paste the key first' };
  const task = taskList(deps.tasks()).find((t) => t.id === b.taskId);
  const open = task && openQuestion(task);
  if (!task || !open || open.q !== b.q) return { ok: false, error: 'question changed; refresh' };
  const backend = secretSlotBackend(open.secret);
  if (!backend) return { ok: false, error: 'this question has no key field' };
  if (!deps.saveBackendKey) return { ok: false, error: 'key store unavailable' };
  let stored: { ok: boolean };
  try { stored = deps.saveBackendKey(backend, value); } catch { stored = { ok: false }; }
  if (!stored.ok) return { ok: false, error: 'could not save the key' };
  const qa = answerOpenAsks(task.humanQA ?? [], open, { a: SECRET_SAVED, answeredAt: new Date().toISOString() }, true);
  if (!deps.patchTask(task.id, { humanQA: qa })) return { ok: false, error: 'key saved, but the card changed; refresh' };
  if (deps.routeAnswer) deps.routeAnswer(task.id, open.q, SECRET_SAVED);
  else deps.sendToGod(`HUMAN ANSWER on task "${task.title ?? task.id}"`, humanAnswerBody(task, open.q, SECRET_SAVED));
  return { ok: true };
}

const VIDEO_MIME: Readonly<Record<string, string>> = { mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm' };
const AUDIO_MIME: Readonly<Record<string, string>> = {
  mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/ogg',
  wav: 'audio/wav', flac: 'audio/flac',
};

export function videoMimeForPath(p: string): string | null {
  return VIDEO_MIME[extensionOf(p)] ?? null;
}

export function audioMimeForPath(p: string): string | null {
  return AUDIO_MIME[extensionOf(p)] ?? null;
}

/** Video and audio both stream with Range support. */
function streamMimeForPath(p: string): string | null {
  return videoMimeForPath(p) ?? audioMimeForPath(p);
}

/** One `bytes=` range against a file of `size` bytes: inclusive bounds, null when
 *  unsatisfiable, 'all' when absent or multi-range (answered with the whole file). */
export function parseRange(header: string | undefined, size: number): { start: number; end: number } | 'all' | null {
  if (!header) return 'all';
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m) return header.includes(',') ? 'all' : null;
  if (!m[1] && !m[2]) return null;
  if (!m[1]) {
    const n = Number(m[2]);
    if (n <= 0 || size === 0) return null;
    return { start: Math.max(0, size - n), end: size - 1 };
  }
  const start = Number(m[1]);
  const end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
  if (start >= size || end < start) return null;
  return { start, end };
}

/** Each root-confined candidate for `clean`: absolute paths under a root, or relative to any. */
function candidates(deps: PhoneDeps, clean: string): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (const raw of deps.roots()) {
    const root = raw.replace(/\/+$/, '');
    if (!root) continue;
    if (clean.startsWith('/')) { if (clean.startsWith(root + '/')) out.push([root, clean.slice(root.length + 1)]); }
    else out.push([root, clean]);
  }
  return out;
}

/** A video or sound file streamed from disk with Range support: phones refuse to seek,
 *  and iOS refuses to play at all, without 206 answers. */
async function serveStream(deps: PhoneDeps, clean: string, req: IncomingMessage, res: ServerResponse): Promise<boolean> {
  const mime = streamMimeForPath(clean)!;
  for (const [root, rel] of candidates(deps, clean)) {
    const abs = await safeResolve(root, rel);
    if (!abs) continue;
    let fh;
    try { fh = await openForRead(abs); } catch { continue; }
    const st = await fh.stat().catch(() => null);
    if (!st || !st.isFile()) { await fh.close().catch(() => {}); continue; }
    const range = parseRange(req.headers.range, st.size);
    const base = { 'content-type': mime, 'accept-ranges': 'bytes', 'cache-control': 'private, max-age=60' };
    if (range === null) {
      await fh.close().catch(() => {});
      res.writeHead(416, { ...base, 'content-range': `bytes */${st.size}` });
      res.end();
      return true;
    }
    const { start, end } = range === 'all' ? { start: 0, end: st.size - 1 } : range;
    const length = st.size === 0 ? 0 : end - start + 1;
    res.writeHead(range === 'all' ? 200 : 206, {
      ...base,
      'content-length': String(length),
      ...(range === 'all' ? {} : { 'content-range': `bytes ${start}-${end}/${st.size}` })
    });
    if (req.method === 'HEAD' || length === 0) { await fh.close().catch(() => {}); res.end(); return true; }
    const stream = fh.createReadStream({ start, end });
    stream.on('error', () => res.destroy());
    res.on('close', () => stream.destroy());
    stream.pipe(res);
    return true;
  }
  return false;
}

/** An image, video or sound file named by an absolute path or one relative to any root, under a root. */
export async function serveFile(deps: PhoneDeps, p: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const clean = p.trim();
  if (clean && !clean.includes('\0') && streamMimeForPath(clean)) {
    if (!(await serveStream(deps, clean, req, res))) { res.writeHead(404); res.end(); }
    return;
  }
  if (!clean || clean.includes('\0') || !isImagePath(clean)) { res.writeHead(404); res.end(); return; }
  for (const [root, rel] of candidates(deps, clean)) {
    const r = await readFileBinary(root, rel);
    if (r.ok) {
      res.writeHead(200, { 'content-type': r.mime, 'cache-control': 'private, max-age=60' });
      res.end(Buffer.from(r.bytes));
      return;
    }
  }
  res.writeHead(404); res.end();
}

/** The phone page: the file at `customPath` when it is an absolute, readable file, else the bundled string. */
function phonePage(customPath: string | undefined): string {
  try {
    if (customPath && isAbsolute(customPath) && statSync(customPath).isFile()) return readFileSync(customPath, 'utf8');
  } catch { /* an unusable override serves the bundled page */ }
  return PHONE_PAGE;
}

export function startPhoneServer(deps: PhoneDeps): { server: Server; url: string } | null {
  const host = tailscaleAddress();
  if (!host) return null;
  // Fixed for this server's life: a restarted Camp serves a new id, so an open page can tell it is stale.
  const build = deps.buildId?.() ?? randomUUID();
  const server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', `http://${host}`);
      if (req.method === 'GET' && url.pathname === '/') {
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          'content-security-policy': "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self'; media-src 'self'",
          'referrer-policy': 'no-referrer',
        });
        res.end(brandPhonePage(phonePage(deps.pagePath?.()), brandTitle()).replace('__PHONE_BUILD__', () => build));
        return;
      }
      const auth = req.headers.authorization?.replace(/^Bearer /, '') ?? url.searchParams.get('t');
      if (!tokenOk(auth, deps.token())) { json(res, 401, { error: 'unauthorized' }); return; }
      try {
        if (req.method === 'GET' && url.pathname === '/api/state') { json(res, 200, phoneSnapshot(deps, build, phoneTasksView(url.searchParams.get('tv')))); return; }
        if ((req.method === 'GET' || req.method === 'HEAD') && url.pathname === '/api/file') {
          await serveFile(deps, url.searchParams.get('p') ?? '', req, res);
          return;
        }
        if (req.method === 'GET' && url.pathname === '/api/task') { json(res, 200, taskDetail(deps, url.searchParams.get('id') ?? '')); return; }
        if (req.method === 'GET' && url.pathname === '/api/transcript') { json(res, 200, await transcriptTail(deps, url.searchParams.get('id') ?? '')); return; }
        if (req.method === 'GET' && url.pathname === '/api/agent-model') {
          const id = url.searchParams.get('id') ?? '';
          const known = knownAgent(deps, id);
          const info = known && deps.modelChoices ? await deps.modelChoices(id, true) : null;
          if (!known || !info) { json(res, 404, { ok: false, error: 'agent not found' }); return; }
          json(res, 200, { ok: true, isGod: known.isGod, ...info });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/agent-model') {
          const r = await agentModel(deps, await readBody(req));
          json(res, r.code, r.body);
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/restart-pending') {
          const parsed = restartPendingBody(await readBody(req));
          if (!parsed.ok) { json(res, 400, parsed); return; }
          if (!deps.setRestartPending) { json(res, 501, { ok: false, error: 'not implemented' }); return; }
          const set = deps.setRestartPending(parsed.on, parsed.kind);
          json(res, set.ok ? 200 : 400, set);
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/merge-only') {
          if (!deps.setMergeOnly) { json(res, 501, { ok: false, error: 'not implemented' }); return; }
          const b = await readBody(req) as { on?: unknown };
          if (typeof b.on !== 'boolean') { json(res, 400, { ok: false, error: 'on must be true or false.' }); return; }
          deps.setMergeOnly(b.on);
          json(res, 200, { ok: true, on: deps.mergeOnly ? deps.mergeOnly() : b.on });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/project-focus') {
          if (!deps.setProjectFocus) { json(res, 501, { ok: false, error: 'not implemented' }); return; }
          const b = await readBody(req) as { project?: unknown };
          // A body without the field must not read as "clear": only an explicit null (or "") does.
          if (b.project === undefined) { json(res, 400, { ok: false, error: 'missing project (null clears the focus)' }); return; }
          const set = deps.setProjectFocus(b.project);
          json(res, set.ok ? 200 : 400, set);
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/project-switch') {
          if (!deps.setProjectSwitch) { json(res, 501, { ok: false, error: 'not implemented' }); return; }
          const set = deps.setProjectSwitch(await readBody(req));
          json(res, set.ok ? 200 : 400, set);
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/clear-pin') {
          if (!deps.clearPin) { json(res, 501, { ok: false, error: 'not implemented' }); return; }
          const b = await readBody(req) as { id?: unknown };
          if (typeof b.id !== 'string' || !b.id) { json(res, 400, { ok: false, error: 'missing id' }); return; }
          if (!knownAgent(deps, b.id) || !deps.clearPin(b.id)) { json(res, 404, { ok: false, error: 'agent not found' }); return; }
          json(res, 200, { ok: true });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/clear-jobs') {
          if (!deps.clearAgentJobs) { json(res, 501, { ok: false, error: 'not implemented' }); return; }
          const b = await readBody(req) as { agentId?: unknown };
          if (typeof b.agentId !== 'string' || !b.agentId) { json(res, 400, { ok: false, error: 'missing agentId' }); return; }
          const cleared = await deps.clearAgentJobs(b.agentId);
          json(res, 200, cleared);
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/dismiss') { json(res, 200, await dismissAsk(deps, await readBody(req))); return; }
        if (req.method === 'POST' && url.pathname === '/api/secret') { json(res, 200, await saveSecret(deps, await readBody(req))); return; }
        if (req.method === 'POST' && url.pathname === '/api/answer') { json(res, 200, await answer(deps, await readBody(req))); return; }
        if (req.method === 'POST' && url.pathname === '/api/results/reply') { json(res, 200, resultAction(deps, await readBody(req), 'reply')); return; }
        if (req.method === 'POST' && url.pathname === '/api/results/follow-up') { json(res, 200, resultAction(deps, await readBody(req), 'followUp')); return; }
        if (req.method === 'POST' && url.pathname === '/api/results/reopen') { json(res, 200, resultAction(deps, await readBody(req), 'reopen')); return; }
        if (req.method === 'POST' && url.pathname === '/api/results/seen') { json(res, 200, { ok: true, count: deps.markResultsSeen ? deps.markResultsSeen() : 0 }); return; }
        if (req.method === 'POST' && url.pathname === '/api/backlog') { json(res, 200, await backlogCard(deps, await readBody(req))); return; }
        if (req.method === 'POST' && url.pathname === '/api/backlog-add') { json(res, 200, await addBacklogItem(deps, await readBody(req))); return; }
        if (req.method === 'POST' && url.pathname === '/api/priority') { json(res, 200, await setPriority(deps, await readBody(req))); return; }
        if (req.method === 'POST' && url.pathname === '/api/unbacklog') { json(res, 200, await unbacklog(deps, await readBody(req))); return; }
        if (req.method === 'POST' && url.pathname === '/api/message') {
          const b = await readBody(req) as { agentId?: unknown; text?: unknown };
          const ok = typeof b.agentId === 'string' && typeof b.text === 'string' && !!b.text.trim()
            && await deps.enqueue(b.agentId, b.text.trim());
          json(res, 200, { ok });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/feedback/send') {
          if (!deps.sendFeedback) { json(res, 501, { error: 'not implemented' }); return; }
          const b = await readBody(req) as { reportId?: unknown; agentId?: unknown; note?: unknown };
          if (typeof b.reportId !== 'string' || typeof b.agentId !== 'string') {
            json(res, 400, { error: 'missing fields' }); return;
          }
          const resObj = await deps.sendFeedback(b.reportId, b.agentId, typeof b.note === 'string' ? b.note : undefined);
          json(res, 200, resObj);
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/feedback/note') {
          if (!deps.saveFeedbackNote) { json(res, 501, { error: 'not implemented' }); return; }
          const b = await readBody(req) as { reportId?: unknown; note?: unknown };
          if (typeof b.reportId !== 'string' || typeof b.note !== 'string') {
            json(res, 400, { error: 'missing fields' }); return;
          }
          json(res, 200, await deps.saveFeedbackNote(b.reportId, b.note));
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/feedback/dismiss') {
          if (!deps.dismissFeedback) { json(res, 501, { error: 'not implemented' }); return; }
          const b = await readBody(req) as { reportId?: unknown };
          if (typeof b.reportId !== 'string') {
            json(res, 400, { error: 'missing fields' }); return;
          }
          const resObj = await deps.dismissFeedback(b.reportId);
          json(res, 200, resObj);
          return;
        }
        json(res, 404, { error: 'not found' });
      } catch (e) {
        json(res, 400, { error: e instanceof Error ? e.message : 'bad request' });
      }
    })();
  });
  server.on('error', (e) => console.warn('[phone] server error:', e));
  server.listen(PHONE_PORT, host);
  return { server, url: `http://${host}:${PHONE_PORT}/` };
}
