/**
 * When a dormant roster agent should be spawned.
 *
 * On app launch only the Boss starts; every other roster agent stays dormant
 * (restorable, no PTY) until this says it has work. Kept pure so the rule is
 * testable on its own, the way `broadcast.ts` is.
 */

import { campToolCall, type CampToolEngine } from './campToolCall';
import { jobResultLines } from './jobResults';
import { isProgressOnly } from './hiveNudge';
import { startPacketText, type StartPacket } from './startPacket';
import { isBacklogged } from './backlog';
import { openCards, sortOpenCards, type OpenCard } from './openCards';
import { computeWaitingOn, isCardBlocked, waitLabel } from './waitingOn';

/** The subset of a tasks.json card the rule reads. */
export interface WakeTask {
  id?: string;
  assignee?: string;
  status?: string;
  dependsOn?: string[];
  assignment?: string;
  claimId?: string;
  backloggedAt?: unknown;
  humanQA?: unknown;
}

/** The subset of an inbox message the rule reads. */
export interface WakeMessage {
  id?: string;
  to?: string;
  from?: string;
  act?: string;
  wake?: boolean;
  progress?: boolean;
  subject?: string;
  in_reply_to?: string | null;
}

/** Whether one inbox message is work that starts a sleeping agent. Harness mail that only
 *  reports (an AUTO-MERGED inform, a done) waits for the next real wake unless it is flagged `wake`. */
export function mailWakesAgent(m: WakeMessage): boolean {
  if (m.to === 'broadcast' || isProgressOnly(m)) return false;
  return !(m.from === 'harness' && (m.act === 'inform' || m.act === 'done') && !m.wake);
}

export interface WakeReason {
  /** Cards assigned to the agent in 'todo' or 'doing'. */
  taskIds: string[];
  /** Unread inbox messages addressed to the agent directly. */
  messageIds: string[];
}

/** Statuses that wake an agent. 'blocked' waits on the human's ASK ME answer and
 *  the Boss acts on that answer, so it never wakes the worker; 'done' is finished. */
const WORKING_STATUSES = new Set(['todo', 'doing']);

/** Accepts the raw `hive.tasks()` value: `{ tasks: [...] }`, a bare array, or junk. */
export function tasksOf(ledger: unknown): WakeTask[] {
  const list = Array.isArray(ledger)
    ? ledger
    : (ledger && typeof ledger === 'object' && Array.isArray((ledger as { tasks?: unknown }).tasks))
      ? (ledger as { tasks: unknown[] }).tasks
      : [];
  return list.filter((t): t is WakeTask => !!t && typeof t === 'object');
}

/**
 * Why `agentId` has work, or null when it has none and should stay asleep.
 *
 * A card waiting on anyone (Backlog, an ASK ME, a dependency, Boss review, a verify, the Unity broker,
 * closing time, Boss triage: shared/waitingOn.ts) is not work. The session pick (openCards) drops the same
 * cards, so nothing wakes an agent onto a card its start prompt cannot name (snip-20261208-163448).
 * A worker's park (card 2400) is one of those waits.
 *
 * `inbox` is the agent's unread mail (files directly in `inbox/`, not
 * `inbox/.done/`). A broadcast does not count: one reaches a dormant agent's disk
 * only when sent with `includeDormant`, and it is a floor-wide notice, not work
 * for that agent.
 *
 * `finished` names cards whose done waits in the outbox for its checks: they stay open in the ledger but are
 * no work to wake for. Main passes it (HiveManager.ownWorkReason); the window cannot see the outbox.
 */
export function dormantWakeReason(
  agentId: string,
  tasks: readonly WakeTask[],
  inbox: readonly WakeMessage[],
  finished?: (taskId: string) => boolean
): WakeReason | null {
  const taskIds = tasks
    .filter((t) => t.assignee === agentId && WORKING_STATUSES.has(String(t.status)) && !isCardBlocked(t, tasks))
    .map((t) => String(t.id ?? '?'))
    .filter((id) => !finished?.(id));
  const messageIds = inbox
    .filter(mailWakesAgent)
    .map((m) => String(m.id ?? '?'));
  return taskIds.length || messageIds.length ? { taskIds, messageIds } : null;
}

/**
 * The cards a fresh session is woken to work, in work order: the agent's open cards that
 * count as work (not backlogged, not waiting on an ASK ME). The start prompt names the
 * first one and the model pick reads its difficulty and step from the same one, so the
 * two cannot differ (card 2271). Empty when only mail woke the agent.
 */
export function sessionCards<T extends OpenCard & WakeTask>(agentId: string, tasks: readonly T[], mail: readonly WakeMessage[] = []): T[] {
  const ids = new Set(dormantWakeReason(agentId, tasks, [])?.taskIds ?? []);
  const cards = openCards(agentId, tasks).filter((t) => ids.has(String(t.id ?? '?')));
  return putPickedFirst(cards, mailedCardId(cards, mail));
}

/** The card a waking mail is about: its subject or in_reply_to carries the card id. The first
 *  mail (oldest first) naming a card in `cards` wins; undefined when none does (card 2273). */
export function mailedCardId(cards: readonly { id?: string }[], mail: readonly WakeMessage[]): string | undefined {
  for (const m of mail) {
    if (!mailWakesAgent({ ...m, to: m.to ?? '' })) continue;
    const hit = cards.find((c) => c.id && (namesId(m.subject ?? '', c.id) || m.in_reply_to === c.id));
    if (hit) return hit.id;
  }
  return undefined;
}

const ID_CHAR = /[A-Za-z0-9_-]/;

/** True when `text` holds `id` as a whole token: no id character right before or after it, so
 *  'wwr-itch' does not match inside 'wwr-itch-build' (card 2312). */
function namesId(text: string, id: string): boolean {
  for (let at = text.indexOf(id); at >= 0; at = text.indexOf(id, at + 1)) {
    const before = text[at - 1];
    const after = text[at + id.length];
    if ((before === undefined || !ID_CHAR.test(before)) && (after === undefined || !ID_CHAR.test(after))) return true;
  }
  return false;
}

/** `cards` with the one the model pick was made for moved to the front; unchanged when it is not among them. */
export function putPickedFirst<T extends { id?: string }>(cards: readonly T[], pickedId: string | undefined): T[] {
  const at = pickedId ? cards.findIndex((c) => c.id === pickedId) : -1;
  return at <= 0 ? [...cards] : [cards[at], ...cards.slice(0, at), ...cards.slice(at + 1)];
}

/**
 * What a Boss wake request does with an agent. Main's PTY list decides whether a floor
 * session is live: a floor entry whose terminal main no longer runs (a crash, or a
 * dormant close the floor missed) is put to sleep first, then woken.
 */
export function wakeRequestPlan(w: {
  floorPtyId: string | undefined;
  livePtyIds: readonly string[];
  restorable: boolean;
}): { sleepFirst: boolean } | { refuse: string } {
  if (w.floorPtyId !== undefined) {
    if (w.livePtyIds.includes(w.floorPtyId)) return { refuse: 'the worker is on the floor with a live terminal' };
    return { sleepFirst: true };
  }
  return w.restorable ? { sleepFirst: false } : { refuse: 'the worker is not on this floor' };
}

/**
 * The Boss's inbox message for an answered ASK ME, sent when the harness could not
 * route the answer to the assignee itself (HiveManager.routeHumanAnswer) or the answer
 * moves scope or model. A blocked card never wakes a worker, so it says how the
 * assignee resumes.
 */
export function humanAnswerBody(task: { id: string; title?: string; assignee?: string }, q: string, a: string): string {
  const lines = [
    `The human answered the open question on task ${task.id} ("${task.title ?? ''}"):`,
    `Q: ${q}`,
    `A: ${a}`,
    'The answer is also recorded in the card\'s humanQA. Act on it, unblock the card, and continue the work.'
  ];
  if (task.assignee && task.assignee !== 'god' && task.assignee !== 'boss') {
    lines.push(`Its assignee ${task.assignee} may be dormant (blocked cards do not wake it): set the card to "todo" or "doing", or send it direct mail with the answer, and it starts fresh.`);
  }
  return lines.join('\n');
}

/** memory.md above this many characters is archived down to a digest at the agent's
 *  next spawn. The file is read at the start of every task, so its size is paid on
 *  every wake. */
export const MEMORY_DIGEST_CAP = 8000;

/** One open card, as the start prompt names it. */
export interface StartTask {
  id: string;
  title?: string;
  status?: string;
  project?: string;
  description?: string;
  brief?: string;
  /** The Boss's own note lines on the card, newest last (bookkeeping notes are never here). */
  bossNotes?: string[];
  /** Card 2493: the start-prompt lines of the card's newest long-job results. */
  jobResults?: string[];
}

/** How many of a card's Boss note lines the start prompt shows: the newest. */
export const START_BOSS_NOTES_SHOWN = 3;
/** The most characters of one Boss note line the start prompt shows (the rest is in my-tasks.md). */
export const BOSS_NOTE_LINE_CHARS = 300;

/** The start-prompt view of one card (both wake routes build it here). Only the Boss's note lines
 *  pass through; the card's harness-written notes stay out of the prompt. */
export function startTaskOf(card: object): StartTask {
  const c = card as { id?: unknown; title?: unknown; status?: unknown; project?: unknown; description?: unknown; brief?: unknown; bossNotes?: unknown; jobResults?: unknown };
  const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
  const lines = Array.isArray(c.bossNotes)
    ? c.bossNotes
      .map((n) => (typeof n === 'string' ? n : str((n as { text?: unknown } | null)?.text) ?? ''))
      .filter((s) => s.trim())
      .slice(-START_BOSS_NOTES_SHOWN)
    : [];
  const jobLines = jobResultLines(c.jobResults);
  return {
    id: String(c.id ?? '?'),
    title: str(c.title),
    status: str(c.status),
    project: str(c.project),
    description: str(c.description),
    brief: str(c.brief),
    bossNotes: lines.length ? lines : undefined,
    jobResults: jobLines.length ? jobLines : undefined
  };
}

/** One of the agent's open cards with what it waits on (empty when it is workable). */
export interface OwnedStartTask extends StartTask {
  waitingOn: readonly string[];
}

/** The agent's todo/doing cards that are not shelved, in work order, each with its waits. */
export function ownedStartCards<T extends OpenCard & WakeTask>(agentId: string, tasks: readonly T[]): OwnedStartTask[] {
  const mine = tasks.filter((t) => t.assignee === agentId && WORKING_STATUSES.has(String(t.status)) && !isBacklogged(t));
  return sortOpenCards(mine, tasks).map((t) => ({ ...startTaskOf(t), waitingOn: computeWaitingOn(t, tasks).map(waitLabel) }));
}

/** One pending inbox message, as the start prompt names it. */
export interface StartMessage {
  id: string;
  from?: string;
  subject?: string;
}

/** Everything the start prompt says; paths are absolute and native, built by the caller. */
export interface StartWork {
  isGod: boolean;
  /** The agent's engine: how its prompt spells the camp tools. */
  engine: CampToolEngine;
  memoryPath: string;
  archivePath: string;
  memoryChars: number;
  myTasksPath: string;
  tasksPath: string;
  inboxDir: string;
  tasks: readonly StartTask[];
  messages: readonly StartMessage[];
  /** The Boss's reason from wake-requests/, when that is what started the agent. */
  bossReason?: string;
  /** The harness's handoff note when a usage limit moved the agent off its last
   *  session's provider (main/handoff.ts). */
  handoff?: string;
  /** Root of the hive directory, for loading message template overrides from <hive>/prompts/messages/. */
  hiveRoot?: string;
  /** The agent's open cards (ownedStartCards). An empty pick lists the workable ones, or names what the rest wait on. */
  owned?: readonly OwnedStartTask[];
  /** Card 2492: what Camp already knows about the first card; a worker's start carries it (never the Boss's). */
  packet?: StartPacket;
  /** The vault keeper's start: the closed card it is started on (main/vaultPass.ts vaultPassBrief). */
  vaultPass?: string;
}

export const START_WORK_LIST_LIMIT = 12;
const clip = (s: string | undefined, n: number): string => {
  const t = (s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

/** The archive step, or '' while memory.md is under the cap. */
export function memoryArchiveStep(memoryPath: string, archivePath: string, chars: number): string {
  if (chars <= MEMORY_DIGEST_CAP) return '';
  return `Your memory.md is ${chars} chars, over the ${MEMORY_DIGEST_CAP}-char cap. Before anything else, move all but a current digest into ${archivePath}: APPEND the moved text there verbatim (never delete it; create the file if missing), then rewrite ${memoryPath} as a digest under ${MEMORY_DIGEST_CAP} chars (current work, standing rules, open threads, pointers into the archive). Do not run git on either file; the harness commits them.`;
}

/**
 * The first instruction a freshly spawned agent gets: its work by id, so the start turn
 * reads memory.md plus the named items instead of the whole inbox, the task ledger and
 * the protocol. Codex and other initial-prompt CLIs get it appended to the hive prompt;
 * Claude gets it typed as the first message.
 */
/** Registered by main/messageTemplates (this module is shared with the renderer, so it cannot read files). */
type StartTemplateLoader = (hiveRoot: string, key: string, values: Record<string, string | number>) => string | null;
let startTemplateLoader: StartTemplateLoader | null = null;
export function setStartTemplateLoader(loader: StartTemplateLoader | null): void { startTemplateLoader = loader; }

export function startPromptText(w: StartWork): string {
  const bundled = bundledStartPromptText(w);
  if (!w.hiveRoot || !startTemplateLoader) return bundled;
  return startTemplateLoader(w.hiveRoot, 'startPrompt', {
    bundled,
    memoryPath: w.memoryPath,
    archivePath: w.archivePath,
    myTasksPath: w.myTasksPath,
    tasksPath: w.tasksPath,
    inboxDir: w.inboxDir,
    role: w.isGod ? 'boss' : 'worker'
  }) ?? bundled;
}

/** The ids of the messages a start prompt lists by name (the rest are only counted). */
export function startNamedMessageIds(messages: readonly { id: string }[]): string[] {
  return messages.slice(0, START_WORK_LIST_LIMIT).map((m) => m.id);
}

function bundledStartPromptText(w: StartWork): string {
  const steps: string[] = [];
  const archive = memoryArchiveStep(w.memoryPath, w.archivePath, w.memoryChars);
  if (archive) steps.push(archive);
  const packet = !w.isGod && w.packet ? w.packet : undefined;
  if (w.handoff && !packet) {
    steps.push(`You are continuing work another session started; its first lines say why it stopped. Here is where it left off, as the harness recorded it:\n<handoff>\n${w.handoff.trim()}\n</handoff>\nThat session may have left uncommitted changes: check \`git status\` and \`git diff\` in the repo before editing anything, and build on its work rather than redoing it.`);
  }
  steps.push(`Read ${w.memoryPath}.`);
  const owned = w.owned ?? [];
  // An empty pick never hides a card the agent can work: it falls back to the workable owned cards.
  const pick = w.tasks.length ? w.tasks : owned.filter((c) => !c.waitingOn.length);
  // Card 2478: a worker's session is for one card, so its start names only that one; the Boss sees them all.
  const tasks = w.isGod ? pick : pick.slice(0, 1);
  const work: string[] = [];
  if (w.bossReason) work.push(`- The Boss woke you: ${clip(w.bossReason, 300)}`);
  for (const t of tasks.slice(0, START_WORK_LIST_LIMIT)) {
    work.push(`- Task \`${t.id}\`${t.status ? ` (${t.status})` : ''}: ${clip(t.title, 120)}`);
  }
  const named = new Set(startNamedMessageIds(w.messages));
  for (const m of w.messages.filter((x) => named.has(x.id))) {
    work.push(`- Message \`${m.id}.json\` in ${w.inboxDir}${m.from ? ` from ${m.from}` : ''}: ${clip(m.subject, 120)}`);
  }
  const more = Math.max(0, tasks.length - START_WORK_LIST_LIMIT) + Math.max(0, w.messages.length - START_WORK_LIST_LIMIT);
  if (more) work.push(`- and ${more} more (see your inbox directory and ${w.myTasksPath}).`);
  const cardHelp = packet ? 'Your card, brief, handoff, notes, new informs and branch state are in the START PACKET below, so do not read them again.' : `Your open cards are summarised in ${w.myTasksPath}; read one card with \`hive-card <id>\` (add --full for the whole JSON from ${w.tasksPath}).`;
  if (w.isGod) {
    steps.push(work.length
      ? `Handle what is pending for you:\n${work.join('\n')}`
      : 'Nothing is pending in your inbox.');
    steps.push(`The LIVE ROSTER line in your context is the floor's state. Do not read board.md, tasks.json, fleet.json, registry.json, COMMANDS.md or PROTOCOL-BOSS.md now; open them with jq or grep (never in full) when a message or heartbeat needs them. ${w.myTasksPath} lists every open card in a few lines.`);
    steps.push('Then wait for the next message.');
  } else if (work.length) {
    steps.push(packet ? `Your work, by id:\n${work.join('\n')}` : `Your work, by id (read only these, not the rest of your inbox):\n${work.join('\n')}`);
    const first = tasks[0];
    const startWith = first ? `Start with \`${first.id}\`, the first card above${first.status === 'doing' ? ' (it is already "doing": continue it)' : ''}; work one card at a time. ` : '';
    steps.push(`${startWith}${cardHelp} Set a card to "doing" when you start it with ${campToolCall('patch_my_card', w.engine)}; never write tasks.json. After handling a message, move its file into inbox/.done/.`);
    if (first && packet) steps.push(startPacketText(packet));
    if (first) {
      if (first.description?.trim() && !packet) {
        steps.push(`Card \`${first.id}\` description:\n${first.description.trim()}`);
      }
      if (first.brief?.trim() && !packet) {
        steps.push(`Card \`${first.id}\` handoff brief:\n${first.brief.trim()}`);
      }
      if (first.project === 'PokeCamp') {
        steps.push(`Include a "Token cost" section in your done message or testsReady handoff brief covering added or removed model turns, wakes, mails, nudges, prompt or tool-description text, who pays (Boss/Opus, worker, Lime’s phone), how often, and "net: lower|same|higher" with one reason. A higher net needs Lime’s approval on the card. The harness derives net, adds and removes from your diff and stores them on the card; send payer and reason (${campToolCall('patch_my_card', w.engine)} tokens {net, adds, removes, payer, reason}, or the tokens field of ${campToolCall('finish_card', w.engine)}) before your done only when your diff adds or removes session starts, wakes, mails or nudges (anywhere, not only in wake/nudge/mail files). A done on a diff without such code is never refused for tokens.`);
      }
    }
    for (const t of tasks.slice(0, START_WORK_LIST_LIMIT)) {
      if (t.bossNotes?.length) steps.push(`From the Boss on card \`${t.id}\` (its newest notes):\n${t.bossNotes.map((n) => `- ${clip(n, BOSS_NOTE_LINE_CHARS)}`).join('\n')}`);
      if (t.jobResults?.length) steps.push(`Job results on card \`${t.id}\` (newest last; the full output is at each path):\n${t.jobResults.join('\n')}`);
    }
  } else if (!w.vaultPass) {
    const waiting = owned.filter((c) => c.waitingOn.length).slice(0, START_WORK_LIST_LIMIT);
    const wait = 'Reply "ready" in one line and wait; do not read any other file until a message arrives.';
    steps.push(waiting.length
      ? `Your open cards all wait on someone else: ${waiting.map((c) => `\`${c.id}\` (waiting on ${c.waitingOn.join(', ')})`).join('; ')}. Do not work them now. ${wait}`
      : `Nothing is assigned to you yet. ${wait}`);
  }
  if (w.vaultPass && !w.isGod) steps.push(`Your work: a closed card for its vault pass.\n${w.vaultPass.trim()}`);
  return [`START (${w.isGod ? 'boss boot' : 'your work'}):`, ...steps.map((s, i) => `${i + 1}. ${s}`)].join('\n');
}

/** The subset of a registry entry the dormancy plan reads. */
export interface DormancyCandidate {
  isGod?: boolean;
  isAssistant?: boolean;
  /** Pichu: a standing agent, never archived for being off the roster. */
  isDispatcher?: boolean;
  archived?: boolean;
  dormant?: boolean;
}

/**
 * Which PTY-less registry agents to mark dormant and which to archive.
 *
 * `rosterIds` is every agent on the renderer roster (live cards plus the
 * restorable list), `restorableIds` the restorable list alone. Agents with a
 * live PTY, the Boss and the prep assistant outside boot are never touched.
 *
 * At boot no worker owns a PTY yet, so every roster agent becomes dormant and
 * every other non-archived entry is archived (a stale carry-over that would
 * otherwise be steered by the breaker and fanned broadcasts).
 *
 * At runtime only settled states move: an archived agent the human put back on
 * the restorable list becomes dormant, and a dormant agent dismissed from the
 * roster is archived. An entry that is neither archived nor dormant may be
 * mid-spawn (registered before its PTY is), so it is left alone. `heldIds` are agents the
 * Boss unarchived that the renderer roster has not picked up yet: they stay dormant, at boot too.
 */
export function planDormancy(
  agents: Record<string, DormancyCandidate | undefined>,
  opts: { godId: string | null; liveIds: ReadonlySet<string>; rosterIds: ReadonlySet<string>; restorableIds: ReadonlySet<string>; boot: boolean; heldIds?: ReadonlySet<string> }
): { dormant: string[]; archived: string[] } {
  const dormant: string[] = [];
  const archived: string[] = [];
  for (const [id, a] of Object.entries(agents)) {
    if (!a || id === opts.godId || a.isGod || opts.liveIds.has(id)) continue;
    if (opts.boot) {
      if (!a.isAssistant && (a.isDispatcher || opts.rosterIds.has(id) || opts.heldIds?.has(id))) {
        if (!a.dormant || a.archived) dormant.push(id);
      } else if (!a.archived || a.dormant) {
        archived.push(id);
      }
      continue;
    }
    if (a.isAssistant) continue;
    if (a.archived && !a.dormant && opts.restorableIds.has(id)) dormant.push(id);
    else if (a.dormant && !a.isDispatcher && !opts.rosterIds.has(id) && !opts.heldIds?.has(id)) archived.push(id);
  }
  return { dormant, archived };
}

/**
 * A pooled spawn registers the agent (dormant:false) before its late recheck can refuse it. With no PTY
 * behind it planDormancy would leave it as "mid-spawn" forever (live 2026-12-05: Bulbasaur, claim 1879,
 * marked live with a claimed card and never re-woken), so a refused spawn puts it back to dormant.
 */
export function agentsToRestoreAfterRefusedSpawn(
  id: string,
  agent: { dormant?: boolean; archived?: boolean; isGod?: boolean } | undefined,
  opts: { live: boolean; restorable: boolean }
): { dormant: string[]; archived: string[] } {
  const stuck = !!agent && !agent.isGod && !agent.dormant && !agent.archived && !opts.live && opts.restorable;
  return { dormant: stuck ? [id] : [], archived: [] };
}

/** Agent ids out of a roster snapshot's opaque agent lists. */
export function rosterIdsOf(list: unknown): string[] {
  if (!Array.isArray(list)) return [];
  return list
    .map((a) => (a && typeof a === 'object' ? (a as { id?: unknown }).id : undefined))
    .filter((id): id is string => typeof id === 'string' && id.length > 0);
}
