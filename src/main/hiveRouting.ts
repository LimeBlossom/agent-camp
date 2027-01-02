// HiveManager: message routing (normalize, routeMessage, drainOutboxes, drop notices, writeTasks).
// Each function is a HiveManager method moved verbatim (card 4500); the class keeps a one-line delegate, so call it as this.name().
import { currentAgentId } from './agentRenames';
import { parseOwedQuestion } from '../shared/owedQuestion';
import { recordDoneQuestion } from './owedAsk';
import { closeOnVerdict } from './hiveVerdictOnly';
import { ARCHIVE_AGENT_ACT, UNARCHIVE_AGENT_ACT } from '../shared/agentArchive';
import { applySetEffort, SET_EFFORT_ACT } from '../shared/setEffort';
import { saveEffort, settingEffort } from './effortSetting';
import { ARCHIVE_FILE } from '../shared/doneArchiveRead';
import { ARCHIVE_LOCK, DONE_ARCHIVE_FIRST_SWEEP_MS, DONE_ARCHIVE_SWEEP_MS, DoneArchiveIndex, type DoneArchiveMigration, type DoneArchiveSweep, fsyncPath, sweepArchive, tryLock, unlock, verifyMigration } from './doneArchive';
import { BOSS_PUSH_ACT } from './bossPush';
import { pichuCloseRefusal } from './verdictsReady';
import { CAPTURE_PAGE_ACT } from '../shared/pageCapture';
import { CLEAR_PIN_ACT } from '../shared/agentClearPin';
import { DEFAULT_RECENT_DONE_HOURS, pinRefs } from '../shared/doneArchivePlan';
import { EXPLORATION_FAILED_NOTE, EXPLORATION_MAX_ATTEMPTS, briefWithFindings, explorationFailures, needsExploration } from './cardExploration';
import type { HelperUsage } from './claudeHelper';
import { INTERRUPT_AGENT_ACT } from './agentInterrupt';
import { RESTART_AGENT_ACT } from './agentRestart';
import { RESTART_CAMP_ACT } from './campRestart';
import { FRICTION_ACT, FRICTION_HANDLED_ACT, TOOL_GATE_ACT } from './friction';
import { gateResolutionsOf } from './gateResolution';
import { REVIEW_VERDICTS_ACT, judgedFindingIds, mergesOf } from './reviewVerdicts';
import { RUN_CREDITS_CARD_ACT } from '../shared/creditsCardRun';
import { VAULT_PASS_ACT } from './vaultPass';
import { VISUAL_VERDICT_ACT } from './visualVerdict';
import { type RelatedNotice, noteRelatedChanges } from '../shared/cardRelations';
import { type StartWork, startPromptText, tasksOf } from '../shared/dormantWake';
import type { TasksReply } from '../shared/tasksFeed';
import { agentStamp } from './agentTime';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, truncateSync, unlinkSync, writeFileSync } from 'node:fs';
import { applyDependsOnHolds } from './autoUnblockDependents';
import { asksForWork, isSpawnWorkerId, workMailRefusal } from '../shared/workMail';
import { bridgeOf, canReceiveInbox } from '../shared/agentProvider';
import { declineMail, needsLimeApproval } from './harnessFfMerge';
import { estimateCostUsd } from './pricing';
import { hiveScratchRoot, migrateRegistryWorkerCwds } from './workspacePaths';
import { isAgentConfigAct } from '../shared/modelBalance';
import { isBossMailAlias, isBossMailTarget } from './bossMail';
import { bossLaneTarget, classifyBossMail, doneHandledByHarness, isBossMailKind } from '../shared/bossLane';
import { isShutdownOrder, isWrapUpAck } from './closingTime';
import { isTaskAct, joinNote } from './taskPatch';
import { stampSendBacks } from './sentBackWork';
import { join } from 'node:path';
import { mergeReviewStamp } from './mergeReviewStamp';
import { branchOnlyRecorded } from './harnessFfMergeRepo';
import { archiveClaim, claimOutboxFile, recoverClaimedFiles } from './outboxClaim';
import { noteOutboxSkip, pruneOutboxSkips, supersededDones } from './outboxSkip';
import { mergeTaskLedger, retireSupersededAsks } from '../shared/taskLedger';
import { renderBossDecisionView, renderTaskView } from './taskViews';
import { reviewerMailError } from './reviewerMail';
import { reworkEscalateError, reworkNoCodeChangeError } from '../shared/reworkEscalate';
import { selectBroadcastTargets } from '../shared/broadcast';
import { taskRepoRoots } from './gitDirs';
import { withClaudeConfigDifficulty } from './claudeConfigFence';
import { noteBranchReleases } from './branchRelease';
import { BOSS_DIGEST_BODY_CHARS, BOSS_DIGEST_FILE, DROP_NOTICE_HEAD_CHARS, HOP_CAP, MAX_CAMP_SUITE_RETRIES, OUTBOX_SETTLE_MS, REVIEW_ACCEPTED_FILE, isAwaitedReceiptId, repairLiteralLineBreaksInJsonStrings, shortRand, stamp, withPriorityLevel, type AgentMeta, type HiveMessage, type HiveTask, type MessageAct, type Registry } from './hiveTypes';
import { oneLine } from './hiveDocs';
import type { HiveManager } from './hive';
import { isReviewReplayFile, waitingDoneDead } from './deadDone';
import { suiteLandingOutcome } from './hiveSuiteLanding';
import { isDeepStrictEqual } from 'node:util';
import { computeWaitingOn } from '../shared/waitingOn';
import { settleHandoff, sharedClaimIds } from '../shared/settleHandoff';
import { nameBranchHolder } from './stalePassedReview';
import { branchesFollowHolder } from './branchTakeover';
import { endStaleMergeWait } from './mergeWait';
import type { ReviewPassed } from './reviewPassedMerge';
import { holdBeforeReview, holdDoneOnRules } from './ruleHold';
import { refuseDoneWithoutSymptomCheck } from './symptomHold';
import { noRepoCard } from './noRepoCard';
import { claudeLedgerRules, claudeOpen } from './claudeCardState';
import { configMainHolds } from './claudeConfigApply';



// Failures for cards whose notes have a shape joinNote leaves alone: the count cannot live in the notes there.
const oddNotesFailures = new WeakMap<object, Map<string, number>>();

export async function withExploration<S extends { text: string; input: StartWork }>(this: HiveManager, meta: AgentMeta, start: S, cwd: string): Promise<S> {
  const cardId = start.input.tasks[0]?.id;
  const explorer = this.explorer;
  if (!explorer || meta.isGod || meta.isAssistant || !cardId) return start;
  const card = this.ledgerTasks().find((t) => t.id === cardId) as (HiveTask & { notes?: unknown; kind?: string; blind?: boolean }) | undefined;
  const notes = card && typeof card.notes === 'string' ? card.notes : card && Array.isArray(card.notes) ? (card.notes as string[]).join('\n') : '';
  const oddFails = oddNotesFailures.get(this)?.get(cardId) ?? 0;
  if (oddFails >= EXPLORATION_MAX_ATTEMPTS) return start;
  if (!card || !needsExploration({ id: cardId, brief: typeof card.brief === 'string' ? card.brief : undefined, notes, blind: card.blind === true })) return start;
  const found = await explorer({ id: cardId, title: card.title, description: card.description, brief: typeof card.brief === 'string' ? card.brief : undefined, notes, kind: card.kind }, cwd, this.root());
  if (found?.usage) this.appendHelperLedger(meta.id, found.usage, cardId);
  if (!found?.text) {
    // Re-read the notes: the helper ran for up to 180 s and patchTask replaces the whole field.
    const fresh = this.ledgerTasks().find((t) => t.id === cardId) as (HiveTask & { notes?: unknown }) | undefined;
    const current = fresh && typeof fresh.notes === 'string' ? fresh.notes : fresh && Array.isArray(fresh.notes) ? (fresh.notes as string[]).join('\n') : '';
    const failures = explorationFailures(current) + 1;
    const tail = failures >= EXPLORATION_MAX_ATTEMPTS ? ': starting without exploration from now on' : ': one retry left';
    const next = joinNote(fresh?.notes, `${EXPLORATION_FAILED_NOTE} (${failures}/${EXPLORATION_MAX_ATTEMPTS})${tail}`);
    if (next !== undefined) this.patchTask(cardId, { notes: next } as Partial<Omit<HiveTask, 'id'>>);
    else {
      const m = oddNotesFailures.get(this) ?? new Map<string, number>();
      m.set(cardId, oddFails + 1);
      oddNotesFailures.set(this, m);
    }
    return start;
  }
  // Re-read the brief: the helper ran for up to 180 s and patchTask replaces the whole field.
  const freshCard = this.ledgerTasks().find((t) => t.id === cardId) ?? card;
  // A patch that set blind true during the run wins: the card starts with no findings.
  if (freshCard.blind === true) return start;
  const brief = briefWithFindings(typeof freshCard.brief === 'string' ? freshCard.brief : undefined, found.text);
  if (!this.patchTask(cardId, { brief } as Partial<Omit<HiveTask, 'id'>>)) return start;
  this.appendLog({ kind: 'card-exploration', agentId: meta.id, card: cardId, model: found.model, chars: found.text.length });
  const tasks = start.input.tasks.map((t, i) => (i === 0 ? { ...t, brief } : t));
  const input = { ...start.input, tasks };
  return { ...start, input, text: startPromptText(input) };
}



/** One helper run's spend as a cost-ledger row carrying its card (the reviewer's rows do the same). */
export function appendHelperLedger(this: HiveManager, agentId: string, usage: HelperUsage | { model: string; input: number; output: number; cacheRead: number; cacheCreation: number }, cardId?: string): void {
  const root = this.root();
  if (!root) return;
  const card = cardId ?? this.sessionCardIds.get(agentId) ?? (this.ledgerTasks().find((t) => t.assignee === agentId && t.status === 'doing')?.id as string | undefined);
  const usd = 'usd' in usage && usage.usd > 0 ? usage.usd : estimateCostUsd(usage.model, { inputTokens: usage.input, outputTokens: usage.output, cacheReadTokens: usage.cacheRead, cacheWriteTokens: usage.cacheCreation });
  const row = {
    agent_id: agentId, session_id: `helper-${Date.now().toString(36)}`, ts: Date.now(),
    input: usage.input, output: usage.output, cache_read: usage.cacheRead, cache_creation: usage.cacheCreation,
    model: usage.model, usd, helper: true, ...('timedOut' in usage && usage.timedOut ? { timed_out: true } : {}), ...('calls' in usage && usage.calls ? { calls: usage.calls } : {}), ...(card ? { card } : {})
  };
  this.appends.append(join(root, 'cost-ledger.jsonl'), JSON.stringify(row) + '\n');
}



/** The pending ids no earlier nudge (or the start message) named this session; recorded as named now. */
export function claimNudgeIds(this: HiveManager, agentId: string, ids: readonly string[], closing: boolean): string[] {
  // Mail about a card of a project that is off stays unnamed, so no nudge starts a turn on it.
  const waking = new Set(this.wakingInbox(agentId).map((m) => m.id));
  const held = new Set(this.inbox(agentId).map((m) => m.id).filter((id) => !waking.has(id)));
  return this.nudges.claim(agentId, ids.filter((id) => !held.has(id)), closing);
}

/** Undo a claimNudgeIds whose nudge was never delivered, so the mail is named again. */
export function releaseNudgeIds(this: HiveManager, agentId: string, ids: readonly string[], closing: boolean): void {
  this.nudges.release(agentId, ids, closing);
}



/** Repo roots named by the agent's todo/doing cards, inside its project dirs. */
export function taskRepos(this: HiveManager, agentId: string, projectDirs: string[]): string[] {
  const open = this.ledgerTasks().filter((t) => t.assignee === agentId && (t.status === 'todo' || t.status === 'doing'));
  return taskRepoRoots(open.map((t) => ({ text: `${t.title ?? ''}\n${t.description ?? ''}\n${t.notes ?? ''}`, project: t.project })), projectDirs);
}



/**
 * Rewrite each agent's `my-tasks.md`, a few-line view of its open cards, so no agent
 * has to read tasks.json (hundreds of KB) to find its own work. The Boss's view lists
 * every open card on the floor. Cheap to call often: it does nothing until tasks.json
 * changes, and only writes a file whose content changed.
 */
export function refreshTaskViews(this: HiveManager, force = false): void {
  const root = this.root();
  if (!root) return;
  let mtime = 0;
  const tasksStat = this.store.stat(join(root, 'tasks.json'));
  if (!tasksStat) return;
  mtime = tasksStat.mtimeMs;
  if (!force && mtime === this.taskViewsMtime) return;
  this.taskViewsMtime = mtime;
  const tasks = this.ledgerTasks();
  const reg = this.registry();
  const judged = judgedFindingIds(root, this.store);
  for (const [id, a] of Object.entries(reg.agents)) {
    const dir = this.agentDir(id);
    if (!this.store.exists(dir)) continue;
    this.logCardSwitch(id, tasks);
    const body = renderTaskView({ tasks, agentId: id, isBoss: !!a.isGod || !!a.isDispatcher, tasksPath: join(root, 'tasks.json'), judged });
    const views: Array<[string, string]> = [[join(dir, 'my-tasks.md'), body]];
    if (a.isGod) views.push([join(dir, 'boss-tasks.md'), renderBossDecisionView({ tasks, tasksPath: join(root, 'tasks.json'), judged })]);
    for (const [path, text] of views) {
      try {
        if (this.store.exists(path) && this.store.readText(path) === text) continue;
        this.store.writeText(path, text);
      } catch { /* best-effort; the next change retries */ }
    }
  }
}



// — messaging —

/** Log once when a card becomes doing (started) after the session began, differing from the session card; the model stays until the next session re-picks (card 2273). */
export function logCardSwitch(this: HiveManager, agentId: string, tasks: ReadonlyArray<Partial<HiveTask>>): void {
  const session = this.sessionCardIds.get(agentId);
  if (!session) return;
  const baseline = this.sessionBaselineDoing.get(agentId);
  if (baseline) {
    for (const id of baseline) {
      if (!tasks.some((t) => t.assignee === agentId && t.status === 'doing' && t.id === id)) baseline.delete(id);
    }
  }
  const seq = this.sessionSeq.get(agentId) ?? 0;
  for (const doing of tasks) {
    if (doing.assignee !== agentId || doing.status !== 'doing' || !doing.id || doing.id === session) continue;
    if (baseline?.has(doing.id)) continue;
    const key = `${agentId}:${seq}:${session}:${doing.id}`;
    if (this.switchLogged.has(key)) continue;
    this.switchLogged.add(key);
    this.appendLog({ kind: 'session-card-switch', agentId, from: session, to: doing.id });
  }
}



/** Normalize a partial message into a full HiveMessage. */
export function normalize(this: HiveManager, partial: Partial<HiveMessage>, from: string): HiveMessage {
  const act = (partial.act ?? 'inform') as MessageAct;
  const bossDecisionQ = partial.needsBossDecision && typeof partial.needsBossDecision === 'object'
    && typeof partial.needsBossDecision.q === 'string'
    ? partial.needsBossDecision.q.trim()
    : '';
  const owedQuestion = parseOwedQuestion(partial.owedQuestion);
  return {
    id: partial.id ?? `${stamp()}-${shortRand()}`,
    conversation: partial.conversation ?? `conv-${shortRand()}`,
    in_reply_to: partial.in_reply_to ?? null,
    from: partial.from ?? from,
    to: partial.to ?? 'god',
    act,
    subject: partial.subject ?? '',
    body: partial.body ?? '',
    hops: typeof partial.hops === 'number' ? partial.hops : 0,
    requires_reply: partial.requires_reply ?? ['request', 'query', 'propose'].includes(act),
    needs_human: partial.needs_human ?? false,
    created_at: partial.created_at ?? new Date().toISOString(),
    ...(typeof partial.cardId === 'string' && partial.cardId.trim() ? { cardId: partial.cardId.trim() } : {}),
    ...(typeof partial.proposalFile === 'string' && partial.proposalFile.trim() ? { proposalFile: partial.proposalFile.trim() } : {}),
    ...(partial.includeDormant === true ? { includeDormant: true } : {}),
    ...(partial.action_required === true ? { action_required: true } : {}),
    ...(typeof partial.rework === 'string' && partial.rework.trim() ? { rework: partial.rework.trim() } : {}),
    ...(partial.escalate !== undefined ? { escalate: partial.escalate } : {}),
    ...(partial.noCodeChange === true ? { noCodeChange: true } : {}),
    ...(partial.wake === true && from === 'harness' ? { wake: true } : {}),
    ...(partial.digest === true && !Object.prototype.hasOwnProperty.call(this.registry().agents ?? {}, from) ? { digest: true } : {}),
    ...(partial.progress === true && act === 'inform' ? { progress: true } : {}),
    ...(partial.partial === true && act === 'done' ? { partial: true } : {}),
    ...(bossDecisionQ && act === 'done' ? { needsBossDecision: { q: bossDecisionQ } } : {}),
    ...(owedQuestion && act === 'done' ? { owedQuestion } : {}),
    ...(isBossMailKind(partial.bossKind) && !Object.prototype.hasOwnProperty.call(this.registry().agents ?? {}, from) ? { bossKind: partial.bossKind } : {})
  };
}



/** Atomically deliver a message into a recipient agent's inbox.
 *  Returns false when the recipient has no inbox, so the caller can bounce and
 *  log the drop rather than let the message vanish. */
export function deliver(this: HiveManager, msg: HiveMessage, toId: string): boolean {
  const inbox = join(this.agentDir(toId), 'inbox');
  if (!this.store.exists(inbox)) return false; // unknown recipient — the caller reports it
  if (this.isClosingActive() && isShutdownOrder(msg) && msg.closingGeneration === undefined) {
    msg.closingGeneration = this.getClosingGeneration();
  }
  // Lime's-zone rendering beside the UTC field: agents quote this instead of converting.
  const created_local = typeof msg.created_at === 'string' && msg.created_at ? agentStamp(msg.created_at) : undefined;
  this.atomicWriteJson(join(inbox, `${msg.id}.json`), created_local ? { ...msg, created_local } : msg);
  return true;
}



/** Inject a message directly (used by the orchestrator / UI / tests). */
export function send(this: HiveManager, partial: Partial<HiveMessage>, from = 'system'): HiveMessage {
  const msg = this.normalize(partial, from);
  if (this.isWorkMailToCardWorker(msg)) {
    // Card 2478: work reaches a worker only as a card, so Camp code cannot mail it either.
    // The card is the recipient's doing card, so a friction digest can sample it (card 969).
    let cardId: string | undefined;
    try { cardId = ((this.tasks() as { tasks?: HiveTask[] }).tasks ?? []).find((c) => c.assignee === msg.to && c.status === 'doing')?.id; } catch { /* the log row just has no card */ }
    this.appendLog({ kind: 'work-mail-refused', from: msg.from, to: msg.to, act: msg.act, subject: oneLine(msg.subject, 160), ...(cardId ? { cardId } : {}) });
    console.error(`[hive] ${workMailRefusal(msg.to)} (refused ${msg.act} from ${msg.from}: ${oneLine(msg.subject, 160)})`);
    // Tell the sender, as the outbox path does; a sender with no inbox (harness, breaker) just stays in the log.
    try {
      this.deliver(this.normalize({
        to: msg.from,
        act: 'inform',
        subject: `message to ${msg.to} refused: ${oneLine(msg.subject, 100)}`,
        body: workMailRefusal(msg.to),
        requires_reply: false
      }, 'harness'), msg.from);
    } catch { /* best-effort bounce */ }
    return msg;
  }
  this.routeMessage(msg);
  this.commit(`hive: msg ${msg.from}→${msg.to} (${msg.act})`);
  return msg;
}



/** A request, query or propose to a card worker (or a broadcast), with no rework: work that must go on a card. */
export function isWorkMailToCardWorker(this: HiveManager, msg: HiveMessage): boolean {
  // A closing-time shutdown order is floor control, not card work: it still reaches every session.
  if (!asksForWork(msg.act, msg.rework) || isShutdownOrder(msg)) return false;
  if (msg.to === 'broadcast') return true;
  if (isBossMailAlias(msg.to) || isSpawnWorkerId(msg.to)) return false;
  const agent = this.registry().agents[msg.to];
  return !!agent && !agent.isGod && !agent.isAssistant && !agent.isDispatcher;
}



export function routeMessage(this: HiveManager, msg: HiveMessage, meta?: { doneAlreadyReported?: boolean }): void {
  if (msg.hops > HOP_CAP) {
    // loop guard — drop a runaway message rather than let agents ping-pong.
    // There's no human queue to fall back on; the god agent owns conflicts.
    this.appendLog({ kind: 'drop', reason: 'hop-cap', from: msg.from, to: msg.to, id: msg.id });
    this.writeSendReceipt(msg, [], 'hop-cap');
    return;
  }
  const reg = this.registry();
  const godId = reg.godId ?? 'god';
  // The hive has no separate human-approval queue — approvals are native to
  // each agent's Claude Code session (and approvable remotely). A message aimed
  // at "human" is handled by the god/orchestrator, the human's proxy here.
  // "harness" is the orchestrator's name in dispatches; worker mail to it (a rebuild reply) is the Boss's mail.
  // Boss-bound mail splits by lane (shared/bossLane.ts): Pikachu (godId) decides, Pichu dispatches.
  // A digest stays a no-wake line at Pikachu; Pikachu's own mail to an alias is still self-filtered below.
  const bossBound = msg.to !== 'broadcast' && isBossMailTarget(msg.to, godId) && msg.from !== godId;
  const digestAtBoss = bossBound && this.digestForBoss(msg);
  // Card 795: a done on a card the harness took over (done-auto-block plus a handed-off wait) wakes nobody.
  const fromAgent = Object.prototype.hasOwnProperty.call(reg.agents, msg.from);
  const handedOff = bossBound && !digestAtBoss && fromAgent && doneTakenOverByHarness.call(this, msg);
  const route = bossBound && !digestAtBoss ? classifyBossMail({ ...msg, fromAgent, handedOff }) : 'decider';
  const handledByHarness = route === 'handled';
  const lane = route === 'handled' ? 'decider' : route;
  const bossTarget = bossLaneTarget(lane, godId, this.dispatcherId());
  // A reply to mail from before a rename names the old id.
  const resolveTo = (to: string): string => (bossBound ? bossTarget : isBossMailAlias(to) ? godId : reg.agents[to] ? to : currentAgentId(this.root(), to));
  const live = this.liveAgentSource?.();
  const targets = msg.to === 'broadcast'
    // Fan-out reaches agents with a live session only, plus dormant ones when the
    // message opts in. Hookless providers are NOT skipped: the per-target path
    // below serves them a terminal work order. See selectBroadcastTargets.
    ? selectBroadcastTargets(reg.agents, msg.from, live ? new Set(live) : null, msg.includeDormant === true)
    // Never deliver to self — guards a god → "human" message looping back to god.
    : handledByHarness ? [] : [resolveTo(msg.to)].filter((t) => t !== msg.from);
  if (handledByHarness) {
    const summary = oneLine(msg.body ?? '', BOSS_DIGEST_BODY_CHARS);
    this.appendLog({ kind: 'done-handled-by-harness', from: msg.from, cardId: msg.cardId, id: msg.id, summary });
    // Card 795: the reviewer and the later close read the worker's summary from the card notes, since no one is woken.
    try { this.appendCardNote(msg.cardId as string, `done from ${msg.from} (handled by harness, no wake): ${summary}`); } catch { /* the log row keeps the summary */ }
  }
  // Targets that actually took delivery. The log below reports these instead of
  // intent, so a bounced or dropped message can never read as delivered.
  const delivered: string[] = [];
  let digested = false;
  let refusalReason = msg.to === 'broadcast' && !targets.length ? 'broadcast has no eligible recipients' : undefined;
  for (const t of targets) {
    // Card 799: Pichu cannot relay a close while merge-review verdicts are owed; the harness mails the close itself.
    if (t === godId) {
      const owed = pichuCloseRefusal.call(this, msg);
      if (owed) {
        refusalReason = owed;
        this.appendLog({ kind: 'drop', reason: 'close-verdicts-owed', from: msg.from, to: t, id: msg.id });
        try { this.deliver(this.normalize({ to: msg.from, act: 'inform', subject: `close request not delivered: ${msg.subject}`, body: owed, requires_reply: false }, 'harness'), msg.from); } catch { /* sender folder gone */ }
        continue;
      }
    }
    // The send-only prep assistant must never be a delivery target: it doesn't
    // drain an inbox, so direct mail to it would rot unread (observed live: a
    // task brief plus the follow-up reprimand about the unread inbox, both
    // unread for hours). Bounce such mail to god instead, so the sender's intent
    // surfaces immediately and nothing is silently lost.
    if (reg.agents[t]?.isAssistant) {
      refusalReason = `recipient "${t}" is the send-only prep assistant; message was bounced to Boss`;
      this.deliver({
        ...msg,
        to: godId,
        subject: `[bounced — "${t}" is the send-only prep assistant; route work to a real agent] ${msg.subject}`
      }, godId);
      continue;
    }
    // A provider without safe-idle lifecycle state (a hookless custom command)
    // would let direct mail rot unread. Claude and bridged Antigravity/Codex
    // receive directly into inbox/ for guarded renderer delivery. Otherwise try
    // a terminal work-order handoff to its REPL (#53);
    // if the renderer is unavailable, bounce to god to relay. God is exempt
    // (the bounce target).
    if (t !== godId && !canReceiveInbox(reg.agents[t]?.provider)) {
      if (!this.emitTerminalHandoff(msg, t)) {
        refusalReason = `terminal handoff to "${t}" failed; message was bounced to Boss`;
        this.deliver({
          ...msg,
          to: godId,
          subject: `[undeliverable — "${t}" runs ${reg.agents[t]?.provider ?? 'a hookless CLI'} and the terminal handoff failed (renderer unavailable); relay this to it] ${msg.subject}`
        }, godId);
      } else delivered.push(t);
      continue;
    }
    // 1d — proxy-tier providers (qwen) CAN receive inbox, but only via a
    // SYNTHESIZED Stop, which just advances the cursor — the sidecar observes the
    // CLI's stream and can't inject a drain reason back into its turn. So the real
    // mail rides the terminal work-order path verbatim, exactly like a hookless
    // provider; the synthesized Stop→drain keeps the cursor in step.
    const proxyDesc = bridgeOf(reg.agents[t]?.provider);
    if (t !== godId && proxyDesc?.kind === 'proxy' && proxyDesc.inboxDelivery === 'terminal') {
      if (!this.emitTerminalHandoff(msg, t)) {
        refusalReason = `terminal handoff to "${t}" failed; message was bounced to Boss`;
        this.deliver({
          ...msg,
          to: godId,
          subject: `[undeliverable — "${t}" runs ${reg.agents[t]?.provider ?? 'a proxy-tier CLI'} and the terminal handoff failed (renderer unavailable); relay this to it] ${msg.subject}`
        }, godId);
      } else delivered.push(t);
      continue;
    }
    if (t === godId && this.store.exists(join(this.agentDir(t), 'inbox')) && this.digestForBoss(msg)) {
      this.fileBossDigest(msg, t);
      digested = true;
      delivered.push(t);
      continue;
    }
    if (this.deliver(msg, t)) {
      delivered.push(t);
      if (t === godId && bossBound && lane === 'decider') this.bossDecisionsSinceCompact++;
      continue;
    }
    // No agents/<t>/inbox — an id that isn't on the floor. This was the one
    // delivery failure with neither bounce nor log, so the sender saw a routed
    // message and the mail simply ceased to exist. Record the drop beside the
    // hop-cap one and bounce to god, mirroring the undeliverable bounces above.
    this.appendLog({ kind: 'drop', reason: 'no-inbox', from: msg.from, to: t, id: msg.id });
    refusalReason = `no agent "${t}"`;
    this.tellSenderOfNoInboxDrop(msg, t);
    if (t !== godId) {
      this.deliver({
        ...msg,
        to: godId,
        subject: `[undeliverable — no agent "${t}" on this floor; check the id against the roster] ${msg.subject}`
      }, godId);
    }
  }
  this.appendLog({ kind: 'message', from: msg.from, to: msg.to, act: msg.act, subject: msg.subject, id: msg.id, delivered, ...(bossBound && !digestAtBoss ? { lane } : {}), ...(msg.cardId ? { cardId: msg.cardId } : {}), ...(digested ? { digest: true } : {}) });
  this.writeSendReceipt(msg, delivered, refusalReason ?? (delivered.length ? undefined : `recipient "${msg.to}" was not delivered; inspect log.jsonl`));
  this.emitMessage(msg, targets);
  // Main-process observer (e.g. the closing-time controller watching for the
  // team's ACKs and the god's COMPLETE). Best-effort, never breaks routing.
  try { this.routedObserver?.(msg, targets, meta); } catch { /* observer error */ }
}



/** Card 795: the card behind a worker's done is auto-blocked and handed off (see doneHandledByHarness). */
function doneTakenOverByHarness(this: HiveManager, msg: HiveMessage): boolean {
  if (msg.act !== 'done' || !msg.cardId) return false;
  // A merge held on Lime's approval is a Boss decision: the done still reaches god.
  // The approval mail already carried this done: it wakes nobody a second time.
  if (msg.inApprovalMail) return true;
  if (this.lastApprovalHeld) return false;
  try {
    const tasks = (this.readLedger() ?? []) as HiveTask[];
    const card = tasks.find((t) => t?.id === msg.cardId);
    return !!card && doneHandledByHarness(msg, card, computeWaitingOn(card as never, tasks as never).length);
  } catch { return false; }
}

/** Card 2396: mail the Boss reads as a digest line rather than wakes for: Camp marked it digest, or a
 *  worker's done lands on a card the harness already closed or whose close waits on the worker's own
 *  paperwork (Camp mailed the worker what is missing). A done asking a question or incomplete still wakes. */
export function digestForBoss(this: HiveManager, msg: HiveMessage): boolean {
  if (msg.digest === true) return true;
  if (msg.act !== 'done' || msg.needsBossDecision || msg.partial || !msg.cardId) return false;
  try {
    const card = ((this.readLedger() ?? []) as HiveTask[]).find((t) => t?.id === msg.cardId);
    if (!card) return false;
    if (card.status === 'done') return true;
    if (!mergesOf({ ...card }).length) return false;
    const verdict = this.closeVerdictOf(card);
    return !verdict.close && verdict.who === 'worker';
  } catch { return false; }
}



/** File a digest message for the Boss: the full message in inbox/.done, one line in the digest file. */
export function fileBossDigest(this: HiveManager, msg: HiveMessage, godId: string): void {
  const doneDir = join(this.agentDir(godId), 'inbox', '.done');
  this.store.mkdirp(doneDir);
  const created_local = typeof msg.created_at === 'string' && msg.created_at ? agentStamp(msg.created_at) : undefined;
  this.atomicWriteJson(join(doneDir, `${msg.id}.json`), { ...msg, digest: true, ...(created_local ? { created_local } : {}) });
  const body = oneLine(msg.body ?? '', BOSS_DIGEST_BODY_CHARS);
  const line = `${created_local ? `${created_local} ` : ''}${msg.from}: ${msg.subject}${body ? ` (${body})` : ''}`;
  try { this.store.append(join(this.agentDir(godId), BOSS_DIGEST_FILE), `${JSON.stringify({ id: msg.id, line })}\n`); } catch { /* the full message is filed */ }
}



export function removeDigestLines(this: HiveManager, file: string, shown: readonly string[]): string[] {
  if (!shown.length) return [];
  let text = '';
  try { text = this.store.readText(file); } catch { return []; }
  const owed = new Map<string, number>();
  for (const l of shown) owed.set(l, (owed.get(l) ?? 0) + 1);
  const keep: string[] = [];
  const taken: string[] = [];
  for (const raw of text.split('\n')) {
    if (!raw.trim()) continue;
    let line: unknown;
    try { line = (JSON.parse(raw) as { line?: unknown }).line; } catch { continue; }
    const n = typeof line === 'string' ? owed.get(line) ?? 0 : 0;
    if (n > 0 && typeof line === 'string') { owed.set(line, n - 1); taken.push(line); } else keep.push(raw);
  }
  if (!taken.length) return [];
  try {
    if (keep.length) {
      const tmp = `${file}.${process.pid}-${Date.now()}.tmp`;
      this.store.writeText(tmp, `${keep.join('\n')}\n`);
      this.store.rename(tmp, file);
    } else this.store.remove(file);
  } catch { return []; }
  return taken;
}



export function readDigestLines(this: HiveManager, file: string): string[] {
  let text = '';
  try { text = this.store.readText(file); } catch { return []; }
  return text.split('\n').flatMap((l) => {
    try { const o = JSON.parse(l) as { line?: unknown }; return typeof o.line === 'string' ? [o.line] : []; } catch { return []; }
  });
}



/** The Boss's pending digest lines, oldest first. */
export function bossDigest(this: HiveManager): string[] {
  return this.readDigestLines(join(this.agentDir(this.registry().godId ?? 'god'), BOSS_DIGEST_FILE));
}



/** Removes digest lines once the Boss has seen them and returns what it removed. `shown` is the lines a
 *  delivered nudge typed: only those go, so a line filed after the nudge peeked waits for the next one.
 *  With no `shown`, every pending line is taken. Digest writes all run synchronously in this process. */
export function takeBossDigest(this: HiveManager, shown?: readonly string[]): string[] {
  const file = join(this.agentDir(this.registry().godId ?? 'god'), BOSS_DIGEST_FILE);
  if (shown) return this.removeDigestLines(file, shown);
  const taken = `${file}.${process.pid}-${Date.now()}.taking`;
  try { this.store.rename(file, taken); } catch { return []; }
  const lines = this.readDigestLines(taken);
  try { this.store.remove(taken); } catch { /* read once; a leftover is never read again */ }
  return lines;
}



export function writeSendReceipt(this: HiveManager, msg: HiveMessage, delivered: string[], reason?: string): void {
  if (!msg.id.startsWith('send-') || !msg.from || msg.from === 'harness' || msg.from === 'system') return;
  const dir = join(this.agentDir(msg.from), 'outbox', '.receipts');
  try {
    this.store.mkdirp(dir);
    const receipt: Record<string, unknown> = {
      id: msg.id,
      outcome: delivered.length ? 'delivered' : reason === 'hop-cap' ? 'dropped' : 'refused',
      to: delivered.length ? delivered.join(',') : msg.to
    };
    if (reason) receipt.reason = reason;
    this.store.writeText(join(dir, `${msg.id}.json`), JSON.stringify(receipt));
  } catch { /* receipt failure is visible to hive-send as a timeout */ }
}



/** Mail the sender that its outbox file was dropped, and the Boss too when it looks like a done. */
export function tellSenderOfDrop(this: HiveManager, sender: string, file: string, reason: string, raw: string): void {
  try {
    let parseError = '';
    try { JSON.parse(raw); } catch (e) { parseError = e instanceof Error ? e.message : String(e); }
    const head = raw.slice(0, DROP_NOTICE_HEAD_CHARS);
    const malformed = reason === 'malformed-json';
    const kept = `outbox/.sent/${malformed ? 'bad' : 'forged'}-${file}`;
    this.deliver(this.normalize({
      to: sender,
      act: 'inform',
      subject: `outbox file dropped (${file}): ${reason}`,
      body: `Dropped outbox/${file} (${reason}); kept as ${kept}. Nobody received it.\n`
        + (malformed ? `Parse error: ${parseError}\n` : '')
        + `First ${DROP_NOTICE_HEAD_CHARS} chars:\n${head}\n\n`
        + (malformed ? 'Rewrite it as valid JSON and send again.' : 'A review-accepted file is written only by Camp; do not create one.'),
      requires_reply: false
    }, 'harness'), sender);
    const looksDone = /done/i.test(file) || /"act"\s*:\s*"done"/.test(raw);
    if (!looksDone) return;
    const godId = this.registry().godId ?? 'god';
    if (sender === godId) return;
    const owned = (this.readLedger() ?? []) as Array<{ id?: string; assignee?: string; status?: string }>;
    const cards = owned.filter((c) => c.assignee === sender && c.status !== 'done').map((c) => c.id).filter(Boolean);
    const hit = cards.filter((c) => raw.includes(c as string) || file.includes(c as string));
    const named = hit.length ? hit : cards;
    this.routeMessage(this.normalize({
      to: godId,
      act: 'inform',
      bossKind: 'dropped-done',
      subject: `${sender}'s done was dropped (${file}): not delivered`,
      body: `${sender} sent outbox/${file}, which was dropped (${reason}); ${sender} was told ${malformed ? 'to resend' : 'not to forge it'}. `
        + `Cards of theirs not yet done: ${named.join(', ') || 'none'}. Raw copy: agents/${sender}/${kept}.`,
      requires_reply: false
    }, 'harness'));
  } catch { /* best-effort notice */ }
}



export function tellSenderOfNoInboxDrop(this: HiveManager, msg: HiveMessage, target: string): void {
  try {
    if (!msg.from || msg.from === 'harness' || msg.from === target) return;
    if (msg.from === (this.registry().godId ?? 'god')) return; // the god bounce already reaches the Boss
    this.deliver(this.normalize({
      to: msg.from,
      act: 'inform',
      subject: `message not delivered: no agent "${target}"`,
      body: `Dropped (no-inbox): "${msg.subject}" to "${target}", which is not an agent on this floor. `
        + 'Check the id against the roster and send again.',
      requires_reply: false
    }, 'harness'), msg.from);
  } catch { /* best-effort notice */ }
}



/** True while an outbox file was modified within the settle window of this pass's start (either side: a write
 *  landing mid-pass, or a coarse mtime a few ms ahead of the clock, still counts as being written). */
export function outboxStillWriting(this: HiveManager, file: string, passAt: number): boolean {
  const st = this.store.stat(file);
  if (!st) return false;
  const age = passAt - st.mtimeMs;
  return age > -OUTBOX_SETTLE_MS && age < OUTBOX_SETTLE_MS;
}



export function drainOutboxes(this: HiveManager, agentsDir: string): number {
  const passAt = Date.now();
  let routed = 0;
  const doneMsgs: Array<{ msg: HiveMessage; partial: Partial<HiveMessage>; writtenAtMs: number; full: string; archived: string }> = [];
  // A done replaced or withdrawn while its precheck ran keeps no wait; its verdict then acts on nothing.
  for (const waiting of [...this.precheckWaits.keys()]) if (!this.store.exists(waiting)) this.precheckWaits.delete(waiting);
  // A held done whose file is gone ends here, so its row does not outlive it (gateHoldWaits only sees listed files).
  this.loadGateHolds();
  for (const p of this.gateHolds.paths()) if (!this.store.exists(p)) this.gateHoldWaits(p);
  // Once per start only: later, a file in .claimed is an edit this run applied and has not written yet.
  if (!this.claimsRecovered.has(agentsDir)) {
    this.claimsRecovered.add(agentsDir);
    for (const row of recoverClaimedFiles(this.store, agentsDir)) this.appendLog({ kind: 'outbox-claim-recovered', ...row });
  }
  for (const id of this.store.readdir(agentsDir)) {
    const outbox = join(agentsDir, id, 'outbox');
    if (!this.store.exists(outbox)) continue;
    const names = this.store.readdir(outbox);
    const superseded = supersededDones(names);
    for (const f of names) {
      if (!f.endsWith('.json')) continue;
      const full = join(outbox, f);
      const newer = superseded.get(f);
      if (newer) {
        // Card 853: a newer done for the same card replaces this one; archive it loudly and drop its queue place.
        this.appendLog({ kind: 'done-superseded', from: id, file: f, newer });
        try { this.store.rename(full, join(outbox, '.sent', `superseded-${f}`)); } catch { /* noop */ }
        this.campSuiteOutbox.delete(full);
        this.campSuiteRetries.delete(full);
        this.suiteLandingCtx.delete(full);
        continue;
      }
      if (this.campSuiteOutbox.get(full) === null) {
        const landing = this.suiteLandingCtx.get(full);
        const dead = waitingDoneDead(this, id, f, full);
        if (!dead) { noteOutboxSkip(this, full, id, 'camp-suite-queued', landing?.branch ? { branch: landing.branch } : undefined); continue; }
        // The queued job stays: its run sees the done gone and counts itself out. The refusal below archives the done.
        this.campSuiteOutbox.delete(full);
        this.campSuiteRetries.delete(full);
        this.suiteLandingCtx.delete(full);
        this.clearVerifying(full);
        this.appendLog({ kind: 'suite-job-dropped', branch: landing?.branch ?? null, target: landing?.target ?? null, card: dead.card, from: id, file: f, reason: dead.reason });
      }
      this.loadGateHolds();
      if (this.gateHoldWaits(full)) { noteOutboxSkip(this, full, id, 'gate-hold'); continue; }
      const wait = this.typecheckWaits.get(full);
      if (wait && this.doneTypechecks.isPending(wait.worktree, wait.head)) { noteOutboxSkip(this, full, id, 'typecheck-pending'); continue; }
      const precheckWait = this.precheckWaits.get(full);
      if (precheckWait && this.donePrechecks.isPending(precheckWait)) { noteOutboxSkip(this, full, id, 'precheck-pending'); continue; }
      const sent = join(outbox, '.sent', f);
      // Everything but a done is claimed before it is applied. A done waits in the outbox for its gates; no tool withdraws one.
      let claimed = null as string | null;
      // Set once the edit landed: a later error is only logged, since a refusal mail would tell the sender to send it again.
      let applied = false as boolean;
      // Set with `applied` for a card edit, whose claim waits for the ledger write.
      let inBatch = false as boolean;
      let finished = false as boolean;
      const noteGone = (): void => { this.appendLog({ kind: 'outbox-gone', from: id, file: f, reason: 'withdrawn before Camp took it' }); };
      const claim = (): boolean => {
        claimed = claimOutboxFile(this.store, full);
        if (!claimed) noteGone();
        return !!claimed;
      };
      /** `ledgerEdit`: the card change is only in the open batch, so the file stays claimed until routePass writes it. */
      const settle = (ledgerEdit = false): void => {
        applied = true;
        if (finished) return;
        finished = true;
        routed++;
        const done = { claimed: claimed as string, archived: sent, from: id };
        if (ledgerEdit && this.ledgerBatch) this.appliedClaims.push(done);
        else archiveClaim(this, done);
      };
      /** For a handler that may save later: its claim waits for that, so a Camp that dies meanwhile replays the file. */
      const settleWhen = (saving: Promise<void> | void): void => {
        if (!saving) return settle(true);
        applied = true;
        finished = true;
        routed++;
        const done = { claimed: claimed as string, archived: sent, from: id };
        void saving.then(
          () => archiveClaim(this, done),
          (e: unknown) => this.appendLog({ kind: 'outbox-after-apply-failed', reason: e instanceof Error ? e.message : String(e), from: id, file: f })
        );
      };
      /** For an act that must not run twice, even after a crash: archived first, then run. */
      const settleFirst = (run: () => void): void => {
        this.store.rename(claimed as string, sent);
        claimed = sent;
        run();
        applied = true;
        finished = true;
        routed++;
      };
      try {
        const raw = this.store.readText(full);
        if (REVIEW_ACCEPTED_FILE.test(f) && !this.isOwnReplayFile(full, f, raw)) {
          this.appendLog({ kind: 'drop', reason: 'forged-review-accepted', from: id, file: f });
          try { this.store.rename(full, join(outbox, '.sent', `forged-${f}`)); } catch { /* noop */ }
          this.tellSenderOfDrop(id, f, 'forged-review-accepted', raw);
          continue;
        }
        let writtenAtMs = Date.now();
        writtenAtMs = this.store.stat(full)?.mtimeMs ?? writtenAtMs;
        let partial: Partial<HiveMessage>;
        try {
          partial = JSON.parse(raw) as Partial<HiveMessage>;
          // replay is harness-only: settleReviewReplay sets it in memory, so a file's own copy never counts (card 3093).
          if (partial && typeof partial === 'object') delete (partial as { replay?: unknown }).replay;
        } catch {
          const repaired = repairLiteralLineBreaksInJsonStrings(raw);
          if (!repaired.changed) {
            if (this.outboxStillWriting(full, passAt)) { noteOutboxSkip(this, full, id, 'still-writing'); continue; } // retry on the next pass once settled
            this.appendLog({ kind: 'drop', reason: 'malformed-json', from: id, file: f });
            try { this.store.rename(full, join(outbox, '.sent', `bad-${f}`)); } catch { /* noop */ }
            this.tellSenderOfDrop(id, f, 'malformed-json', raw);
            continue;
          }
          try {
            partial = JSON.parse(repaired.text) as Partial<HiveMessage>;
          } catch {
            if (this.outboxStillWriting(full, passAt)) { noteOutboxSkip(this, full, id, 'still-writing'); continue; } // retry on the next pass once settled
            this.appendLog({ kind: 'drop', reason: 'malformed-json', from: id, file: f });
            try { this.store.rename(full, join(outbox, '.sent', `bad-${f}`)); } catch { /* noop */ }
            this.tellSenderOfDrop(id, f, 'malformed-json', raw);
            continue;
          }
          this.appendLog({
            kind: 'outbox-repair',
            from: id,
            file: f,
            repair: 'literal-line-break'
          });
        }
        if (this.isReviewerAgent(id) && !isTaskAct(partial.act)) {
          const mailError = reviewerMailError(partial.to, (to) => this.isGod(to));
          if (mailError) {
            const reworkField = (partial as { rework?: unknown }).rework;
            const hint = reworkField ? '; the card was not moved. A send-back is a card patch, not mail: call patch_card with rework {fixes, escalate}' : '';
            throw new Error(mailError + hint);
          }
        }
        if (isTaskAct(partial.act)) {
          if (!claim()) continue;
          this.openLedgerBatch();
          const receiptId = (partial as { receiptId?: unknown }).receiptId;
          const outcome = this.applyTaskMessage(id, partial.act, partial.body, isAwaitedReceiptId(receiptId));
          applied = outcome.ok;
          // A refusal has nothing to wait for: archived at once, or a failed write would queue it again.
          inBatch = outcome.ok || !!outcome.held;
          const receiptWritten = this.writeEditReceipt(id, receiptId, partial.act, partial.body, outcome);
          // The waiting tool answers the refusal from its receipt; mail it only when no receipt got written.
          if (!receiptWritten && outcome.refusalMail) this.deliverTaskRefusalMail(id, outcome.refusalMail);
          settle(inBatch);
          continue;
        }
        if ((partial.act as string | undefined) === SET_EFFORT_ACT) {
          if (!claim()) continue;
          const effort = this.isGod(id)
            ? applySetEffort(partial.body, { current: settingEffort, save: saveEffort, log: (row) => this.appendLog({ kind: 'effort-set', agentId: id, ...row }) })
            : { ok: false, error: 'the effort setting is the Boss\'s to change' };
          if (!effort.ok) this.appendLog({ kind: 'effort-set-refused', agentId: id, reason: effort.error });
          settle();
          continue;
        }
        if ((partial.act as string | undefined) === ARCHIVE_AGENT_ACT) {
          if (!claim()) continue;
          this.applyArchiveAgentMessage(id, partial.body, (partial as { receiptId?: unknown }).receiptId);
          settle();
          continue;
        }
        if ((partial.act as string | undefined) === UNARCHIVE_AGENT_ACT) {
          if (!claim()) continue;
          this.applyUnarchiveAgentMessage(id, partial.body, (partial as { receiptId?: unknown }).receiptId);
          settle();
          continue;
        }
        if ((partial.act as string | undefined) === FRICTION_ACT || (partial.act as string | undefined) === FRICTION_HANDLED_ACT) {
          if (!claim()) continue;
          if ((partial.act as string | undefined) === FRICTION_ACT) this.applyFrictionMessage(id, partial.body);
          else this.applyFrictionHandledMessage(id, partial.body);
          settle();
          continue;
        }
        if ((partial.act as string | undefined) === TOOL_GATE_ACT) {
          if (!claim()) continue;
          this.applyToolGateRefusal(id, partial.body);
          settle();
          continue;
        }
        if ((partial.act as string | undefined) === REVIEW_VERDICTS_ACT) {
          if (!claim()) continue;
          this.applyReviewVerdictsMessage(id, partial.body, (partial as { receiptId?: unknown }).receiptId);
          settle(true);
          continue;
        }
        if ((partial.act as string | undefined) === VAULT_PASS_ACT) {
          if (!claim()) continue;
          this.applyVaultPassMessage(id, partial.body, (partial as { receiptId?: unknown }).receiptId);
          settle(true);
          continue;
        }
        if ((partial.act as string | undefined) === VISUAL_VERDICT_ACT) {
          if (!claim()) continue;
          settleWhen(this.applyVisualVerdictMessage(id, partial.body, (partial as { receiptId?: unknown }).receiptId));
          continue;
        }
        if ((partial.act as string | undefined) === CLEAR_PIN_ACT) {
          if (!claim()) continue;
          this.applyClearPinMessage(id, partial.body, (partial as { receiptId?: unknown }).receiptId);
          settle();
          continue;
        }
        if ((partial.act as string | undefined) === CAPTURE_PAGE_ACT) {
          if (!claim()) continue;
          settleFirst(() => this.applyCapturePageMessage(id, partial.body, (partial as { receiptId?: unknown }).receiptId));
          continue;
        }
        if ((partial.act as string | undefined) === RUN_CREDITS_CARD_ACT) {
          if (!claim()) continue;
          this.applyRunCreditsCardMessage(id, partial.body, (partial as { receiptId?: unknown }).receiptId);
          settle();
          continue;
        }
        if ((partial.act as string | undefined) === RESTART_AGENT_ACT) {
          if (!claim()) continue;
          settleFirst(() => this.applyRestartAgentMessage(id, partial.body, (partial as { receiptId?: unknown }).receiptId));
          continue;
        }
        if ((partial.act as string | undefined) === INTERRUPT_AGENT_ACT) {
          if (!claim()) continue;
          settleFirst(() => this.applyInterruptAgentMessage(id, partial.body, (partial as { receiptId?: unknown }).receiptId));
          continue;
        }
        if ((partial.act as string | undefined) === BOSS_PUSH_ACT) {
          if (!claim()) continue;
          settleFirst(() => this.applyBossPushMessage(id, partial.body, (partial as { receiptId?: unknown }).receiptId));
          continue;
        }
        if ((partial.act as string | undefined) === RESTART_CAMP_ACT) {
          if (!claim()) continue;
          settleFirst(() => this.applyRestartCampMessage(id, partial.body, (partial as { receiptId?: unknown }).receiptId));
          continue;
        }
        if (isAgentConfigAct(partial.act)) {
          if (!claim()) continue;
          this.applyAgentConfigMessage(id, partial.body);
          settle();
          continue;
        }
        const reworkError = reworkEscalateError(partial.rework, partial.escalate) ?? reworkNoCodeChangeError(partial.rework, partial.noCodeChange);
        if (reworkError) throw new Error(reworkError);
        const msg = this.normalize(partial, id);
        msg.from = id; // sender is authoritative — the owning directory
        // Card 3045: a send-back records the card's work head; that git read runs as a child while the message waits.
        if (msg.rework && this.gitPends(writtenAtMs, () => this.reworkWorkHead(msg))) { noteOutboxSkip(this, full, id, 'git-read-pending'); continue; }
        // A WRAP-UP-ACK sent as a done reports parked work, not a finished card: it must not reach the card-done or auto-merge path.
        if (msg.act === 'done' && isWrapUpAck(msg.subject)) msg.act = 'inform';
        if (msg.act === 'done') {
          if (msg.rework) this.withGitReads(writtenAtMs, () => this.refuseRework(id, partial, msg));
          if (isReviewReplayFile(f, msg.cardId) && !this.settleReviewReplay(id, msg, outbox, f, full)) {
            routed++;
            continue;
          }
          this.doneWrittenAtMs.set(msg, writtenAtMs);
          doneMsgs.push({ msg, partial, writtenAtMs, full, archived: sent });
          continue;
        }
        if (!claim()) continue;
        if (msg.rework) {
          // A send-back is a card move: the fix list goes on the card and a fresh session starts from it; nothing is mailed.
          const reworked = this.withGitReads(writtenAtMs, () => { this.refuseRework(id, partial, msg); return this.applyRework(id, msg); });
          applied = reworked.ok;
          inBatch = reworked.ok || !!reworked.held;
          this.writeEditReceipt(id, (partial as { receiptId?: unknown }).receiptId, 'rework', { rework: msg.rework, to: msg.to, subject: msg.subject }, reworked);
        } else if (this.refuseReviewerInform(msg, claimed as string, sent)) {
          routed++;
          continue;
        } else if (this.isWorkMailToCardWorker(msg)) {
          throw new Error(workMailRefusal(msg.to));
        } else {
          this.routeMessage(msg);
          applied = true;
          if (msg.act === 'request' || msg.act === 'query' || msg.act === 'propose') this.recordExit(id, msg.cardId ?? null, msg.act);
        }
        settle(inBatch);
        this.fileRepliedInbox(id, partial, msg.to, writtenAtMs);
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        if (applied) {
          this.appendLog({ kind: 'outbox-after-apply-failed', reason, from: id, file: f });
          if (claimed) settle(inBatch);
          continue;
        }
        if (!claimed && (err as NodeJS.ErrnoException | null)?.code === 'ENOENT' && !this.store.exists(full)) { noteGone(); continue; }
        const at = claimed ?? full;
        this.appendLog({ kind: 'drop', reason, from: id, file: f });
        try {
          const rid = (JSON.parse(this.store.readText(at)) as { receiptId?: unknown }).receiptId;
          if (!this.store.exists(join(outbox, '.receipts', `${String(rid)}.json`))) this.writeEditReceipt(id, rid, 'send', null, { ok: false, reason });
        } catch { /* unreadable: nothing names a receipt */ }
        try { this.store.rename(at, join(outbox, '.sent', `bad-${f}`)); } catch { /* noop */ }
        try {
          this.deliver(this.normalize({
            to: id,
            act: 'inform',
            subject: `outbox message refused (${f}): ${reason}`,
            body: `Quarantined outbox/${f} to outbox/.sent/bad-${f}: ${reason}`,
            requires_reply: false
          }, 'harness'), id);
        } catch { /* best-effort refusal */ }
      }
    }
  }
  // Fold in queued card edits, including the Boss's asks, before evaluating worker handoffs.
  // Card 551: every gate that stops a done goes through here.
  const refused = (msg: HiveMessage): void => { routed++; this.renewRebaseWaitOnRefusal(msg); };
  for (const { msg, partial, writtenAtMs, full, archived } of doneMsgs) {
    // Card 2441: the reviewer's typed report on a review card is acted on here and never reaches the Boss.
    if (this.handleReviewerDone(msg, partial as Record<string, unknown>, full, archived)) { routed++; continue; }
    // A worker's done for a card whose project is off waits in the outbox, so no gate, suite or review starts.
    // One whose suite or review already passed goes on: the merge needs no agent.
    const offCard = (msg as { cardId?: unknown }).cardId;
    if (msg.act === 'done' && !this.isGod(msg.from) && typeof offCard === 'string' && this.heldOffId(offCard) &&
        !this.campSuiteOutbox.get(full) && !this.reviewerPassedAtTip(offCard)) { noteOutboxSkip(this, full, msg.from, 'project-off'); continue; }
    if (this.refuseDoneOnRequeuedCard(msg, partial, full, archived)) { refused(msg); continue; }
    this.stampDoneCard(msg, writtenAtMs);
    if (this.refuseDoneWithoutCard(msg, partial, writtenAtMs, full, archived)) { refused(msg); continue; }
    if (this.refuseDoneWithReworkUnread(msg, partial, full, archived)) { refused(msg); continue; }
    this.markLandedDone(msg, writtenAtMs);
    if (this.refuseDoneDuringBaseCheck(msg, partial, full, archived)) { refused(msg); continue; }
    const testsReadyRefused = this.refuseDoneWithoutTestsReady(msg, partial, writtenAtMs, full, archived);
    if (testsReadyRefused === 'pending') { noteOutboxSkip(this, full, msg.from, 'git-read-pending'); continue; }
    if (testsReadyRefused) { refused(msg); continue; }
    // Card 930: a fix card's done is held until its symptom check proves the fix at the branch head.
    if (refuseDoneWithoutSymptomCheck.call(this, msg, partial, writtenAtMs, full, archived)) { refused(msg); continue; }
    let testsStep = false as boolean | 'held';
    if (this.gitPends(writtenAtMs, () => { testsStep = this.refuseDoneAtTestsStep(msg, partial, writtenAtMs, full, archived); })) { noteOutboxSkip(this, full, msg.from, 'git-read-pending'); continue; }
    // Held: the tests checkpoint has not settled; the done stays in the outbox and its settle re-routes it.
    if (testsStep === 'held') { noteOutboxSkip(this, full, msg.from, 'tests-step-held'); continue; }
    if (testsStep) { refused(msg); continue; }
    // The done stays in the outbox while its typecheck runs in the background; a later pass routes it.
    // Card 3045: the worktree head these checks read comes from a git child started after the done was written.
    let typeRefused = false as ReturnType<HiveManager['refuseDoneOnTypeError']>;
    if (this.gitPends(writtenAtMs, () => { typeRefused = this.refuseDoneOnTypeError(msg, partial, writtenAtMs, full, archived); })) { noteOutboxSkip(this, full, msg.from, 'git-read-pending'); continue; }
    if (typeRefused === 'pending') { noteOutboxSkip(this, full, msg.from, 'typecheck-pending'); continue; }
    if (typeRefused) { refused(msg); continue; }
    // A done with a ~/.claude change asks this below, once its files are known: they may be what is new.
    const bringsClaude = (partial as { claudeChange?: unknown }).claudeChange !== undefined;
    let sentBack = false as boolean;
    const sentBackPends = (): boolean => this.gitPends(writtenAtMs, () => { sentBack = this.refuseDoneAtSentBackWorkHead(msg, partial, writtenAtMs, full, archived); });
    if (!bringsClaude && sentBackPends()) { noteOutboxSkip(this, full, msg.from, 'git-read-pending'); continue; }
    if (sentBack) { refused(msg); continue; }
    const tokensRefused = this.refuseDoneWithoutTokens(msg, partial, writtenAtMs, full, archived);
    if (tokensRefused === 'pending') { noteOutboxSkip(this, full, msg.from, 'tokens-pending'); continue; }
    if (tokensRefused) { refused(msg); continue; }
    // Rebase onto the target and run the changed tests before the done parks or queues; the cheap refusals above go first.
    let precheckRefused = false as ReturnType<HiveManager['refuseDoneOnPrecheck']>;
    if (this.gitPends(writtenAtMs, () => { precheckRefused = this.refuseDoneOnPrecheck(msg, partial, writtenAtMs, full, archived); })) { noteOutboxSkip(this, full, msg.from, 'git-read-pending'); continue; }
    if (precheckRefused === 'pending') { noteOutboxSkip(this, full, msg.from, 'precheck-pending'); continue; }
    if (precheckRefused) { refused(msg); continue; }
    // Card 729: the ~/.claude change becomes a commit before the review card that names it opens.
    const claudeStep = this.claudeChangeStep(msg, partial as Record<string, unknown>, writtenAtMs, full, archived);
    if (claudeStep === 'pending') { noteOutboxSkip(this, full, msg.from, 'claude-change-pending'); continue; }
    if (claudeStep === 'refused') { refused(msg); continue; }
    if (bringsClaude && sentBackPends()) { noteOutboxSkip(this, full, msg.from, 'git-read-pending'); continue; }
    if (sentBack) { refused(msg); continue; }
    const evidence = this.campSuiteOutbox.get(full) ?? undefined;
    recordDoneQuestion.call(this, msg);
    // Card 2441: a worker's done goes to the reviewer, not the Boss.
    const reviewCandidate = this.reviewRoutedCard(msg);
    let routedCard = reviewCandidate;
    // Card 1485: a small diff, measured now, takes the small-lane path with no review card.
    if (evidence) this.revokeOrphanSizeSkip(full, reviewCandidate?.id, msg, writtenAtMs);
    // Card 435: a visual-judgment gate with no merge-worthy diff closes on its verdict, with no review card.
    const mustReview = claudeOpen(reviewCandidate);
    let verdictCard: string | undefined;
    if (reviewCandidate && !evidence && !mustReview) {
      const verdict = this.verdictOnlyStep(reviewCandidate, msg, writtenAtMs);
      if (verdict === 'pending') { noteOutboxSkip(this, full, msg.from, 'verdict-only-pending'); continue; }
      if (verdict === 'hold') {
        this.holdCheck(reviewCandidate, msg);
        try { this.store.rename(full, archived); } catch { /* already archived */ }
        routed++;
        continue;
      }
      if (verdict === 'verdict-only') {
        // Nothing to merge: close on the done with merge:false so the merge path skips and no scratch file lands.
        this.patchTask(reviewCandidate.id, { merge: false } as Partial<Omit<HiveTask, 'id'>>);
        routedCard = undefined;
        verdictCard = reviewCandidate.id;
      }
    }
    // Only the worker's own finish_card done says a hot file review happened; a Boss close leaves no stamp.
    if (msg.act === 'done' && (partial as { noRepo?: unknown }).noRepo === true) {
      const reviewed = this.reviewLedger().find((t) => t.id === (msg as { cardId?: unknown }).cardId);
      if (reviewed?.hotFile && reviewed.assignee === msg.from) this.patchTask(reviewed.id, { hotFile: { ...reviewed.hotFile, reportedAt: new Date().toISOString() } } as Partial<Omit<HiveTask, 'id'>>);
    }
    // A no-repo done (finish_card marks it, from a non-git scratch dir) on a card with no repo work closes with merge:false; a code card's done still goes to review.
    if (reviewCandidate && routedCard && !mustReview && (partial as { noRepo?: unknown }).noRepo === true && noRepoCard(reviewCandidate)) {
      // The mark is the sender's word: the worker's own branch with commits in the project repo sends the done to review instead.
      let unmerged = false as boolean;
      if (this.gitPends(writtenAtMs, () => { unmerged = !!this.reviewMergeInfo(reviewCandidate, msg).branch; })) { noteOutboxSkip(this, full, msg.from, 'git-read-pending'); continue; }
      if (!unmerged) {
        this.patchTask(reviewCandidate.id, { merge: false } as Partial<Omit<HiveTask, 'id'>>);
        routedCard = undefined;
      }
    }
    if (reviewCandidate && routedCard && !mustReview) {
      const size = this.sizeSkipStep(reviewCandidate, msg, full, writtenAtMs, !!evidence);
      if (size === 'pending') { noteOutboxSkip(this, full, msg.from, 'size-pending'); continue; }
      if (size === 'skip') routedCard = undefined;
    }
    // An accept at the tip still merges with the reviewer archived since: the review is done (a restart replays it).
    const noReviewer = !this.reviewerId() && !this.reviewerPassedAtTip(routedCard?.id);
    // The reviewed branch's tip and worktree (read below and when the review card opens) come from git children too.
    let reviewSentBack = false as boolean;
    let staleReviewPassed = false as boolean;
    if (routedCard && this.gitPends(writtenAtMs, () => {
      const info = this.reviewMergeInfo(routedCard as HiveTask, msg);
      if (!evidence) reviewSentBack = this.refuseDoneAtSentBackHead(routedCard as HiveTask);
      const passed = (routedCard as HiveTask).reviewPassed as ReviewPassed | undefined;
      const sent = (routedCard as HiveTask).sentBackHead;
      // An accept at the sent-back head clears sentBackHead, so one still beside it (there, or at that work before a rebase) is older than the send-back.
      const voided = sent?.noCodeChange === true && (passed?.head === sent.head || info.head === sent.head);
      if (!evidence && passed) staleReviewPassed = voided || !this.reviewPassedCoversTip(passed, info, gateResolutionsOf(routedCard));
    })) { noteOutboxSkip(this, full, msg.from, 'git-read-pending'); continue; }
    // Card 4946: a rule edit makes a new head, so the rules hold a done before its review card opens, not at the merge after it.
    const early = routedCard && !evidence && !reviewSentBack ? this.withGitReads(writtenAtMs, () => this.reviewMergeInfo(routedCard as HiveTask, msg)) : undefined;
    const preReview = routedCard && early && (noReviewer || staleReviewPassed || (!routedCard.reviewPassed
      && (branchOnlyRecorded(routedCard, msg, early.branch) || routedCard.sentBackHead || needsLimeApproval(routedCard as unknown as Record<string, unknown>)))) ? early : undefined;
    if (routedCard && preReview?.branch) {
      const rules = holdBeforeReview.call(this, msg, full, archived, { id: routedCard.id, head: preReview.head });
      if (rules === 'pending') { noteOutboxSkip(this, full, msg.from, 'ff-merge-pending'); continue; }
      if (rules === 'held') { routed++; continue; }
    }
    // A passed review that does not cover this head's commits is stale: drop it so the merge paths skip it and the head is
    // reviewed. Only once the rules clear: a pending or held done is judged again, and must still read as stale then.
    if (routedCard && staleReviewPassed && !reviewSentBack && !noReviewer) {
      this.patchTask(routedCard.id, { reviewPassed: undefined });
      (routedCard as { reviewPassed?: unknown }).reviewPassed = undefined;
    }
    if (routedCard && !evidence && (reviewSentBack || noReviewer)) {
      if (noReviewer) this.openReviewCard(routedCard.id, { ...this.withGitReads(writtenAtMs, () => this.reviewMergeInfo(routedCard as HiveTask, msg)), done: this.storedDone(msg) });
      try { this.store.rename(full, archived); } catch { /* already archived */ }
      if (reviewSentBack) refused(msg); else routed++;
      continue;
    }
    if (routedCard && !evidence && !routedCard.reviewPassed) {
      // No merge path before the review: an approval-gated card merges only after Lime's yes, and a card with no
      // typed branch has nothing to merge (an accept closes it; a needed merge is the reviewer's send-back).
      const info = this.withGitReads(writtenAtMs, () => this.reviewMergeInfo(routedCard as HiveTask, msg));
      if (!info.branch || branchOnlyRecorded(routedCard, msg, info.branch) || staleReviewPassed || routedCard.sentBackHead || needsLimeApproval(routedCard as unknown as Record<string, unknown>)) {
        this.openReviewCard(routedCard.id, { ...info, done: this.storedDone(msg) });
        try { this.store.rename(full, archived); } catch { /* already archived */ }
        routed++;
        continue;
      }
    }
    let pending = false;
    // Card 931: how this suite result's routing answered, for the landing wait that holds the suite lane.
    let landing: 'reviewer' | 'review-deferred' | 'declined' | null = null;
    // The merge child's answer for this done, so the landing settle reads no git on the router path (card 3045).
    let ffAnswer: HiveManager['presetFfResult'] = null;
    let reported = !!evidence;
    const finishDone = (alreadyReported: boolean): void => {
      this.ffEvals.delete(full);
      this.campSuiteOutbox.delete(full);
      this.campSuiteRetries.delete(full);
      this.clearVerifying(full);
      this.endGateHold(full, 'released');
      if (routedCard) this.appendLog({ kind: 'done-to-reviewer', from: msg.from, id: routedCard.id, subject: msg.subject ?? '' });
      else this.routeMessage(msg, alreadyReported ? { doneAlreadyReported: true } : undefined);
      if (msg.rework) {
        const reworked = this.withGitReads(writtenAtMs, () => this.applyRework(msg.from, msg));
        this.writeEditReceipt(msg.from, (partial as { receiptId?: unknown }).receiptId, 'rework', { rework: msg.rework, to: msg.to, subject: msg.subject }, reworked);
      }
      this.store.rename(full, archived);
      routed++;
      this.fileRepliedInbox(msg.from, partial, msg.to, writtenAtMs);
    };
    try {
      this.wakeCardsForDone(msg.from, msg, writtenAtMs);
      // Card 3045: the merge evaluation's git runs in the merge child; the done waits here until it answers.
      if (this.ffMergeGate(full, msg, evidence) === 'pending') { pending = true; noteOutboxSkip(this, full, msg.from, 'ff-merge-pending'); continue; }
      // Card 4946: before the card is parked or reviewed, since a rule edit makes a new head.
      // The hold filed the done itself, so the finally below must not finish it.
      if (holdDoneOnRules.call(this, msg, full, archived, evidence)) { pending = true; routed++; continue; }
      // Stamped only past the hold: a held done's stamp would be replayed at the next start.
      if (routedCard && !evidence && !routedCard.reviewPassed) {
        const review = mergeReviewStamp(routedCard.review, this.reviewerId(routedCard.project) as string, this.storedDone(msg), writtenAtMs, new Date().toISOString());
        if (review) this.patchTask(routedCard.id, { review });
      }
      if (verdictCard && closeOnVerdict.call(this, verdictCard, msg)) msg.body = `${msg.body ?? ''}\n\nCamp closed ${verdictCard} on this verdict.`;
      else if (!evidence && !routedCard) this.autoBlockOnDone(msg.from, msg);
      this.lastAwaitsReview = null;
      this.lastApprovalHeld = false;
      this.lastPendingCard = null;
      this.lastRequeueReason = null;
      this.lastMergeFlowStarted = false;
      this.routingDone = msg.act === 'done' ? msg : null;
      this.freshDoneAsked = null;
      let instruction: ReturnType<HiveManager['autoFfMergeOnDone']>;
      ffAnswer = this.presetFfResult;
      // An approval hold found by this evaluation opens a review below; a card that skipped its review gets one then too.
      const toReview = routedCard ?? (reviewCandidate && this.skippedDones.get(reviewCandidate.id)?.full === full ? reviewCandidate : undefined);
      this.reviewOpening = toReview && !toReview.reviewPassed ? toReview.id : null;
      try { instruction = this.autoFfMergeOnDone(msg.from, msg, undefined, false, evidence); } finally { this.presetFfResult = null; this.reviewOpening = null; }
      const pendingCard = this.lastPendingCard;
      this.lastPendingCard = null;
      const requeueReason = this.lastRequeueReason;
      this.lastRequeueReason = null;
      // A skipped done whose merge waits on a review or on Lime is reviewed after all.
      if (!routedCard && reviewCandidate && this.skippedDones.get(reviewCandidate.id)?.full === full
        && (this.lastAwaitsReview === reviewCandidate.id || this.lastApprovalHeld)) {
        this.revokeSizeSkip(reviewCandidate.id, this.lastApprovalHeld ? 'approval-held' : 'awaits-review');
        routedCard = reviewCandidate;
      }
      if (!routedCard && this.lastAwaitsReview && !evidence) routedCard = this.finishedTestsHeadCard(this.lastAwaitsReview, msg, writtenAtMs);
      if (routedCard && this.lastAwaitsReview) {
        this.openReviewCard(this.lastAwaitsReview, { ...this.withGitReads(writtenAtMs, () => this.reviewMergeInfo(routedCard as HiveTask, msg)), done: this.storedDone(msg) });
      } else if (routedCard && this.lastApprovalHeld && !routedCard.reviewPassed) {
        // An approval hold (token net higher, measured prompt growth) is Lime's gate; the code review is a separate gate and still opens at this head.
        this.openReviewCard(routedCard.id, { ...this.withGitReads(writtenAtMs, () => this.reviewMergeInfo(routedCard as HiveTask, msg)), done: this.storedDone(msg) });
        // The Boss hears of the hold once the review is over, in one mail with this done. With no review open it goes now.
        if (this.rerunHandoff(routedCard.id) === 'deferred' && this.openReviewCardsOf(routedCard.id).length) msg.inApprovalMail = true;
      } else if (routedCard && instruction === undefined && !this.lastMergeFlowStarted && this.freshDoneAsked !== routedCard.id && !this.reviewerPassedAtTip(routedCard.id)) {
        const after = this.reviewLedger().find((t) => t.id === routedCard?.id);
        // Card 5582: a merge result that already closed or held the card (an accept on an integrated branch) leaves nothing to review.
        // Nothing to merge (no branch): the reviewer still reviews the done; an accept closes the card.
        if (after && after.status !== 'done' && !after.askHold) this.openReviewCard(routedCard.id, { done: this.storedDone(msg) });
      } else if (this.lastAwaitsReview) {
        this.reviewHeldDones.set(this.lastAwaitsReview, { from: msg.from, full, archived, cardId: this.lastAwaitsReview });
        this.saveHeldState();
        landing = 'review-deferred';
        const held = this.cardRecord(this.lastAwaitsReview) as HiveTask | null;
        // Card 858: the held done waits on the reviewer actually assigned; the sweep follows that review if it moves or closes.
        if (held && held.status !== 'done' && !this.validReviewWait(held)) this.routeReviewWait(held.id, { cause: 'done-deferred' });
      }
      if (this.lastAwaitsReview) this.reportUnreviewedHold(this.lastAwaitsReview, msg.from);
      this.lastAwaitsReview = null;
      this.routingDone = null;
      if (typeof instruction === 'string') msg.body = `${msg.body ?? ''}\n\n${instruction}`;
      if (instruction && typeof instruction !== 'string') {
        const retries = evidence ? (this.campSuiteRetries.get(full) ?? 0) + 1 : 0;
        // Review comes before the queue: with no clearance the done is reviewed now, outside the suite lane.
        const reviewCard = pendingCard ?? routedCard?.id;
        const cleared = retries > MAX_CAMP_SUITE_RETRIES ? null : this.clearForQueue(instruction, reviewCard, !!routedCard);
        if (retries > MAX_CAMP_SUITE_RETRIES) {
          const reason = 'The target or worker commit kept moving during the full Camp suite. Send a fresh done for the current commits.';
          const doneCard = msg.cardId ?? pendingCard ?? this.wakeCardsForDone(msg.from, msg, writtenAtMs)[0];
          const mail = declineMail({ cause: 'camp-suite', branch: instruction.branch, target: instruction.target, reason, cardId: doneCard });
          if (doneCard && !this.returnDeclinedToPool({ branch: instruction.branch, reason, cardId: doneCard }, msg.from)) this.askForFreshDone(doneCard, msg.from, mail);
          msg.body = `${msg.body ?? ''}\n\nAuto-merge declined: ${reason}`;
          landing = 'declined';
        } else if (!cleared) {
          const plan = instruction;
          const root = this.root();
          if (!reported) try { this.doneReportedObserver?.(msg.from); } catch { /* observer error */ }
          reported = true;
          const step = this.reviewBeforeQueue(plan, { msg, ...(reviewCard ? { cardId: reviewCard } : {}), reviewBound: !!routedCard, waiter: { full, finish: () => {
            if (this.root() === root && this.store.exists(full)) { finishDone(true); return; }
            this.campSuiteOutbox.delete(full);
            this.campSuiteRetries.delete(full);
            this.clearVerifying(full);
          } } });
          if (step === 'waiting') {
            if (evidence) this.settleSuiteLanding(full, 'requeued', plan.candidate);
            pending = true;
            this.campSuiteOutbox.set(full, null);
            noteOutboxSkip(this, full, msg.from, 'review-before-queue', { branch: plan.branch });
            if (pendingCard) this.markVerifying(full, pendingCard, plan.branch);
          }
        } else {
          const instruction = cleared;
          if (retries > 0) this.campSuiteRetries.set(full, retries);
          // A re-queue settles the open landing wait first, so the queue place follows the head the job left.
          if (evidence) this.settleSuiteLanding(full, 'requeued', instruction.candidate);
          // Card 826: a green gate that cannot land says why it runs again.
          if (evidence) this.appendLog({ kind: 'suite-requeued', branch: instruction.branch, target: instruction.target, card: pendingCard ?? msg.cardId ?? null, reason: requeueReason ?? 'the suite evidence no longer matches the target and branch' });
          pending = true;
          this.campSuiteOutbox.set(full, null);
          noteOutboxSkip(this, full, msg.from, 'camp-suite-queued', { branch: instruction.branch });
          if (pendingCard) this.markVerifying(full, pendingCard, instruction.branch);
          if (!reported && cleared.cleared !== 'merge-review') try { this.doneReportedObserver?.(msg.from); } catch { /* observer error */ }
          const root = this.root();
          this.queueCampSuite(instruction, () => {
            if (this.root() !== root || !this.store.exists(full)) {
              this.campSuiteOutbox.delete(full);
              this.campSuiteRetries.delete(full);
              this.clearVerifying(full);
              return false;
            }
            return true;
          }, (result) => {
            if (this.root() !== root || !this.store.exists(full)) {
              this.campSuiteOutbox.delete(full);
              this.campSuiteRetries.delete(full);
              this.clearVerifying(full);
              return;
            }
            this.campSuiteOutbox.set(full, result);
            // The lane holds until this result's merge lands or is declined: the next job must not read a stale target.
            const wait = this.suiteLandingWait(full, { gtLane: instruction.kind === 'GT', repo: instruction.repo, target: instruction.target, branch: instruction.branch, ...(pendingCard ? { cardId: pendingCard } : {}), evidence: result });
            this.routeOnce();
            return wait;
          }, undefined, { agentId: msg.from, full, ...(pendingCard ? { cardId: pendingCard } : {}), ...(pendingCard && this.replayedReviewDones.has(pendingCard) ? { replay: true } : {}) }, (message, head, onTarget, timeouts) => {
            if (this.root() !== root || !this.store.exists(full)) {
              this.campSuiteOutbox.delete(full);
              this.campSuiteRetries.delete(full);
              this.clearVerifying(full);
              return;
            }
            this.loadGateHolds();
            const cardId = pendingCard ?? msg.cardId;
            // The head ran its suite the most times it may: no row for this file, it is declined as a dropped hold is.
            const capped = head?.cap === true;
            if (capped) this.gateHolds.end(full);
            const state = capped ? 'dropped' : this.gateHolds.fail(full, { ...(cardId ? { cardId } : {}), branch: instruction.branch, reason: message, ...(head ? { headKey: head.headKey, headRef: head.headRef } : {}), ...(onTarget ? { onTarget } : {}), ...(timeouts ? { timeouts } : {}) }, Date.now(), head?.retryAt);
            this.saveGateHolds();
            this.revokeSizeSkip(cardId, 'gate-unknown');
            if (state === 'dropped' && timeouts) {
              // Card 693: timed-out files say nothing about the branch, so a spent hold is parked and the Boss told once, never declined.
              const first = this.gateHolds.park(full, { ...(cardId ? { cardId } : {}), branch: instruction.branch, reason: message, ...(head ? { headKey: head.headKey, headRef: head.headRef } : {}), timeouts }, Date.now(), this.store.stat(full)?.mtimeMs);
              this.saveGateHolds();
              this.settleSuiteLanding(full, 'gate-held');
              this.appendLog({ kind: 'gate-hold', state: 'parked', path: full, ...(cardId ? { id: cardId } : {}), branch: instruction.branch, reason: message });
              this.campSuiteOutbox.delete(full);
              this.campSuiteRetries.delete(full);
              if (first) this.send({ to: this.registry().godId ?? 'god', act: 'inform', subject: `${cardId ?? instruction.branch}: the merge gate could not verify the branch`, body: `${instruction.branch} is not merged and not declined: these test files ran past the time limit on every try, and nothing shows the branch caused it: ${timeouts.join(', ')}. The done stays held. Sending it again or moving the branch starts new tries.` }, 'harness');
            } else if (state === 'dropped') {
              // One head-cap line per head: the files it drops after the first say nothing new.
              const capRow = capped && head ? this.gateHolds.heads.get(head.headKey) : undefined;
              if (capRow && !capRow.capLogged) {
                capRow.capLogged = true;
                this.saveGateHolds();
                this.appendLog({ kind: 'head-cap', path: full, ...(cardId ? { id: cardId } : {}), branch: instruction.branch, reason: message });
              }
              // The gate stayed broken for every retry: decline as a failed suite, as before.
              this.appendLog({ kind: 'gate-hold', state: 'dropped', path: full, ...(cardId ? { id: cardId } : {}), branch: instruction.branch, reason: message });
              this.campSuiteOutbox.set(full, { ...instruction, rebaseFailure: `Camp suite preparation failed: ${message}` });
              this.settleSuiteLanding(full, 'gate-dropped');
            } else {
              this.settleSuiteLanding(full, 'gate-held');
              const row = this.gateHolds.get(full);
              this.appendLog({ kind: 'gate-hold', state: 'held', path: full, ...(cardId ? { id: cardId } : {}), branch: instruction.branch, attempts: row?.attempts ?? 1, reason: message });
              // Out of the pending set so the next pass routes it once the wait ends; the card keeps its review and its verifying wait.
              this.campSuiteOutbox.delete(full);
              this.campSuiteRetries.delete(full);
            }
            this.routeOnce();
          });
        }
      }
    } finally {
      if (!pending) {
        if (evidence) this.settleSuiteLanding(full, landing ?? (routedCard ? 'reviewer' : suiteLandingOutcome(this, full, evidence, ffAnswer)));
        finishDone(reported);
      }
    }
    if (pending) continue;
    this.retryApprovedMergeOnDone(msg.from, msg);
    this.pullInfraHoldOnDone(msg.from, msg);
    this.mergeReviewPassedOnDone(msg.from, msg);
  }
  pruneOutboxSkips(this);
  this.autoUnblockDependents();
  return routed;
}



// — read helpers (for IPC / UI) —

/** One-time migration: drops the retired per-agent `network` key from every registry entry
 *  (card needs are the only network source) and returns the ids changed. */
export function dropInertNetworkFlags(this: HiveManager): string[] {
  const root = this.root();
  if (!root) return [];
  const reg = this.registry();
  const ids = Object.keys(reg.agents).filter((id) => 'network' in (reg.agents[id] as object));
  if (!ids.length) return [];
  for (const id of ids) delete (reg.agents[id] as { network?: unknown }).network;
  this.atomicWriteJson(join(root, 'registry.json'), reg);
  this.appendLog({ kind: 'registry-network-dropped', agents: ids });
  this.commit('hive: drop inert network flags');
  return ids;
}



/** Moves every worker recorded inside a merge target to its scratch folder (created here)
 *  and returns the ids moved. The spawn refuses such a cwd, so an unmigrated worker could not start. */
export function migrateWorkerCwds(this: HiveManager, repos: string[], scratchRoot: string = hiveScratchRoot()): string[] {
  const root = this.root();
  if (!root) return [];
  const { registry, moved } = migrateRegistryWorkerCwds(this.registry(), { repos, scratchRoot });
  if (!moved.length) return [];
  for (const id of moved) mkdirSync(join(scratchRoot, id), { recursive: true });
  this.atomicWriteJson(join(root, 'registry.json'), registry);
  this.appendLog({ kind: 'worker-cwd-migrated', agents: moved, scratchRoot });
  this.commit(`hive: move ${moved.join(', ')} out of merge targets`);
  return moved;
}



export function registry(this: HiveManager): Registry {
  const memo = this.passMemo;
  if (memo?.registry) return memo.registry;
  const root = this.root();
  if (!root) return { godId: null, agents: {} };
  const registry = this.readJson<Registry>(join(root, 'registry.json'), { godId: null, agents: {} });
  if (memo) memo.registry = registry;
  return registry;
}


export function board(this: HiveManager): string {
  const root = this.root();
  return root && this.store.exists(join(root, 'board.md')) ? this.store.readText(join(root, 'board.md')) : '';
}



export function doneArchiveIndex(this: HiveManager): DoneArchiveIndex | null {
  const root = this.root();
  if (!root) return null;
  const file = join(root, ARCHIVE_FILE);
  if (this.archiveIdx?.file !== file) this.archiveIdx = new DoneArchiveIndex(file);
  this.archiveIdx.refresh();
  return this.archiveIdx;
}



/** An archived card as its last archive line holds it (archivedAt included), without restoring it. */
export function archivedCard(this: HiveManager, id: string): Record<string, unknown> | undefined {
  return this.doneArchiveIndex()?.get(id);
}



/** The kanban's "N older in archive" line: archived ids that are not live (the one count rule). */
export function olderInArchiveCount(this: HiveManager): number {
  const idx = this.doneArchiveIndex();
  if (!idx?.size) return 0;
  const live = new Set(((this.readLedger() ?? []) as Array<{ id?: unknown } | null>).map((c) => c?.id));
  let n = 0;
  for (const id of idx.ids()) if (!live.has(id)) n++;
  return n;
}



export function restoredFromArchive(this: HiveManager, id: string, now: string): HiveTask | null {
  const archived = this.doneArchiveIndex()?.get(id);
  if (!archived) return null;
  const { archivedAt: _archivedAt, ...card } = archived;
  // restoredAt restarts the card's window; doneAt stays true to history.
  return { ...card, restoredAt: now } as unknown as HiveTask;
}



/** Put an archived card back in tasks.json. True when the card is live afterwards. */
export function restoreArchived(this: HiveManager, id: string): boolean {
  const ledger = this.readLedger() as HiveTask[] | null;
  if (!ledger) return false;
  if (ledger.some((c) => c?.id === id)) return true;
  const card = this.restoredFromArchive(id, new Date().toISOString());
  if (!card) return false;
  this.appendLog({ kind: 'ledger-archive-restore', id });
  return this.writeTasks([...ledger, card]);
}



/** An open card's pin (dependsOn, reviewOf, supersededBy, waitingOn card) on an archived id restores that card, so
 *  the dependency resolves as done without taskDeps or the renderer knowing about the archive. */
export function withPinnedRestored(this: HiveManager, list: HiveTask[]): HiveTask[] {
  let ids: Set<unknown> | null = null;
  let add: HiveTask[] | null = null;
  let now: string | null = null;
  for (const c of list) {
    if (!c || c.status === 'done') continue;
    const refs = pinRefs(c as unknown as Record<string, unknown>);
    if (!refs.length) continue;
    ids ??= new Set(list.map((x) => x?.id));
    for (const [, ref] of refs) {
      if (ids.has(ref)) continue;
      ids.add(ref);
      const card = this.restoredFromArchive(ref, now ??= new Date().toISOString());
      if (!card) continue;
      (add ??= []).push(card);
      this.appendLog({ kind: 'ledger-archive-restore', id: ref, pinnedBy: c.id });
    }
  }
  return add ? [...list, ...add] : list;
}



/** One sweep: old unpinned done cards move to the archive. Skips while another process holds the archive lock. */
export async function sweepDoneArchive(this: HiveManager, o: { now?: number; afterAppend?: () => void } = {}): Promise<DoneArchiveSweep> {
  const root = this.root();
  if (!root) return { moved: 0, skipped: 'no-hive' };
  if (this.archiveDisabled) return { moved: 0, skipped: 'disabled' };
  if (this.ledgerBatch || this.archiveHold) return { moved: 0, skipped: 'busy' };
  const lock = join(root, ARCHIVE_LOCK);
  if (!tryLock(lock)) return { moved: 0, skipped: 'locked' };
  try {
    return this.sweepUnderLock(root, o);
  } finally {
    unlock(lock);
  }
}



export function sweepUnderLock(this: HiveManager, root: string, o: { now?: number; afterAppend?: () => void; corruptLine?: (l: string) => string; onFsync?: (p: string) => void }, migration = false): DoneArchiveSweep {
  const started = Date.now();
  const tasksPath = join(root, 'tasks.json');
  const r = sweepArchive({
    file: join(root, ARCHIVE_FILE),
    now: o.now ?? Date.now(),
    recentDoneHours: DEFAULT_RECENT_DONE_HOURS,
    readLedger: (fresh) => { if (fresh) this.forgetCachedParse(tasksPath); return this.readLedger(); },
    writeLedger: (tasks) => {
      this.atomicWriteLedgerKeep(tasksPath, { tasks });
      this.poolLedgerChanged?.();
      this.appendLog({ kind: 'tasks', count: tasks.length });
    },
    afterAppend: o.afterAppend,
    corruptLine: o.corruptLine,
    onFsync: o.onFsync
  });
  if (r.skipped) return r;
  this.appendLog({ kind: 'ledger-archive', moved: r.moved, live: r.live, pinned: r.pinned, archiveBytes: r.archiveBytes, ms: Date.now() - started, ...(migration ? { migration: true } : {}) });
  if (r.moved && !migration) this.commit(`hive: archive ${r.moved} done card(s)`);
  return r;
}



/** The one-time migration: backup, sweep, then verify both files against the backup under both locks. On a mismatch
 *  tasks.json and the archive go back to their state before, and sweeps stay off until the next Camp start. */
export async function migrateDoneArchive(this: HiveManager, o: { now?: number; corruptLine?: (l: string) => string; duringVerify?: () => void; onFsync?: (p: string) => void } = {}): Promise<DoneArchiveMigration> {
  const root = this.root();
  if (!root) return { ok: false, backup: null, moved: 0, skipped: 'no-hive' };
  if (this.archiveDisabled) return { ok: false, backup: null, moved: 0, skipped: 'disabled' };
  if (this.ledgerBatch || this.archiveHold) return { ok: false, backup: null, moved: 0, skipped: 'busy' };
  const lock = join(root, ARCHIVE_LOCK);
  if (!tryLock(lock)) return { ok: false, backup: null, moved: 0, skipped: 'locked' };
  this.archiveHold = [];
  try {
    return this.migrateUnderLocks(root, o);
  } finally {
    unlock(lock);
    const queued = this.archiveHold ?? [];
    this.archiveHold = null;
    for (const run of queued) {
      try { run(); } catch (e) { console.error('[ledger-archive] a queued ledger edit failed:', e); }
    }
  }
}



export function migrateUnderLocks(this: HiveManager, root: string, o: { now?: number; corruptLine?: (l: string) => string; duringVerify?: () => void; onFsync?: (p: string) => void }): DoneArchiveMigration {
  const tasksPath = join(root, 'tasks.json');
  const archivePath = join(root, ARCHIVE_FILE);
  const backup = `${tasksPath}.bak-archive-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  copyFileSync(tasksPath, backup);
  fsyncPath(backup, o.onFsync);
  const originalBytes = readFileSync(backup);
  if (!readFileSync(tasksPath).equals(originalBytes)) return { ok: false, backup, moved: 0, firstMismatch: '(backup)' };
  const existed = existsSync(archivePath);
  const preSize = existed ? statSync(archivePath).size : 0;
  const original = tasksOf(JSON.parse(originalBytes.toString('utf8'))) as unknown[];
  let moved = 0;
  let mismatch: string | null = null;
  try {
    moved = this.sweepUnderLock(root, o, true).moved;
    if (existsSync(archivePath)) fsyncPath(archivePath, o.onFsync);
    fsyncPath(tasksPath, o.onFsync);
    fsyncPath(root, o.onFsync);
    o.duringVerify?.();
    mismatch = verifyMigration(root, original);
  } catch (e) {
    mismatch = `(error: ${e instanceof Error ? e.message : String(e)})`;
  }
  if (mismatch === null) {
    if (!existed) appendFileSync(archivePath, '');
    this.commit(`hive: archive ${moved} done card(s) (migration)`);
    return { ok: true, backup, moved };
  }
  const tmp = `${tasksPath}.tmp-${shortRand()}`;
  copyFileSync(backup, tmp);
  renameSync(tmp, tasksPath);
  this.forgetCachedParse(tasksPath);
  if (existed) truncateSync(archivePath, preSize);
  else rmSync(archivePath, { force: true });
  fsyncPath(tasksPath, o.onFsync);
  if (existed) fsyncPath(archivePath, o.onFsync);
  fsyncPath(root, o.onFsync);
  this.archiveDisabled = true;
  this.appendLog({ kind: 'ledger-archive-failed', id: mismatch, backup });
  return { ok: false, backup, moved, firstMismatch: mismatch };
}



/** Camp start migrates (or sweeps when the archive exists), then a timer sweeps. No model turn, wake or mail. */
export function startDoneArchive(this: HiveManager): void {
  if (this.archiveTimer) return;
  const beat = (): void => {
    const root = this.root();
    if (!root) return;
    const run = this.store.exists(join(root, ARCHIVE_FILE)) ? this.sweepDoneArchive() : this.migrateDoneArchive();
    run.catch((e) => console.error('[ledger-archive]', e));
  };
  this.archiveTimer = setInterval(beat, DONE_ARCHIVE_SWEEP_MS);
  this.archiveTimer.unref?.();
  setTimeout(beat, DONE_ARCHIVE_FIRST_SWEEP_MS).unref?.();
}



/** The ledger, or a short reply when the caller already holds this version (mtime and size of tasks.json). */
export function tasksSince(this: HiveManager, knownVersion: unknown): TasksReply {
  const root = this.root();
  let version = 'none';
  const s = this.store.stat(join(root ?? '', 'tasks.json'));
  if (s) version = `${s.mtimeMs}:${s.size}:${s.ino}`;
  if (knownVersion === version) return { version, unchanged: true };
  return { version, ledger: this.tasks(), olderInArchive: this.olderInArchiveCount() };
}


export function tasks(this: HiveManager): unknown {
  if (this.ledgerBatch) return { tasks: this.ledgerBatch.tasks };
  const root = this.root();
  return root ? this.readJsonCached(join(root, 'tasks.json'), { tasks: [] }) : { tasks: [] };
}



/** Persist the task ledger to hive/tasks.json and commit it. Mirrors the
 *  board/message persist pattern: write JSON (tmp + rename, so a reader never
 *  parses half a file), log the change, single-commit. Writes nothing while the
 *  on-disk ledger does not parse.
 *
 *  MERGES by card id instead of clobbering. Callers hold PARTIAL models of a
 *  card — the renderer's kanban parser knows nine fields, the god writes as
 *  many as the work needs (`result`, the verbatim Slack reply posted back to
 *  the user; `repo`; `scope`; `origin`; `commit`; …). A wholesale write meant
 *  one small edit through the UI deleted every unmodelled field on EVERY card
 *  on the board. Now an unmentioned field keeps its on-disk value.
 *
 *  Deleting a card still works: the incoming list IS the membership, so a card
 *  dropped from it (TasksKanban dismiss, the voice delete_task action) is
 *  gone. Merging protects fields, never card membership. */
export function writeTasks(this: HiveManager, tasks: HiveTask[]): boolean {
  const root = this.root();
  if (!root) return false;
  this.ensureHiveOnce();
  const path = join(root, 'tasks.json');
  const current = this.readLedger();
  if (!current) {
    this.appendLog({ kind: 'tasks-unreadable', count: tasks.length });
    return false;
  }
  const now = new Date().toISOString();
  const ruled = claudeLedgerRules(stampSendBacks(current, this.withPinnedRestored(mergeTaskLedger(current, tasks) as HiveTask[])).map((t) => withClaudeConfigDifficulty(withPriorityLevel(retireSupersededAsks(t, now).card) as HiveTask)), now, configMainHolds);
  const settled = settleHandoffs.call(this, current, applyDependsOnHolds(ruled) as HiveTask[], now);
  const { cards: merged, starts } = this.returnAnsweredParks(current, settled, now);
  const { cards, notices } = noteRelatedChanges(current, noteBranchReleases.call(this, current, merged as HiveTask[], now));
  this.claudeOnClose(current as HiveTask[], cards as HiveTask[]);
  if (this.ledgerBatch) {
    this.ledgerBatch.tasks = cards;
    this.ledgerBatch.dirty = true;
    if (notices.length) (this.ledgerBatch.relationNotices ??= []).push(...notices);
    for (const [cardId, assignee] of starts) (this.ledgerBatch.todoStarts ??= new Map()).set(cardId, assignee);
    return true;
  }
  this.atomicWriteLedgerKeep(path, { tasks: cards });
  this.poolLedgerChanged?.();
  this.appendLog({ kind: 'tasks', count: cards.length });
  this.mailRelatedChanges(notices);
  this.commit(`hive: tasks (${cards.length})`);
  for (const [cardId, assignee] of starts) this.startOrRequeueTodoCard(cardId, assignee);
  return true;
}



/** Card 3390: every card a write changes goes through settleHandoff, so a hand-off (a done waiting on the Boss, a
 *  park, a send-back to todo) is never stored doing and releases its pool claim in the same write. Unchanged cards are
 *  left as stored: an older build's doing+review card moves only in migrateHandedOffDoingCards, which keeps its prior
 *  updatedAt as the hand-off time. */
function settleHandoffs(this: HiveManager, current: unknown[], merged: HiveTask[], now: string): HiveTask[] {
  const byId = new Map<string, unknown>();
  for (const c of current) if (c && typeof c === 'object' && typeof (c as { id?: unknown }).id === 'string') byId.set((c as { id: string }).id, c);
  const shared = sharedClaimIds(merged);
  const settledCards = merged.map((card) => {
    if (!card || typeof card !== 'object') return card;
    const before = byId.get(card.id) as HiveTask | undefined;
    if (before && isDeepStrictEqual(before, card)) return card;
    const sharedClaim = typeof card.claimId === 'string' && shared.has(card.claimId);
    // Before settleHandoff, which can clear the new assignee in this same write. Every claim and assignment lands here.
    const held = before ? branchesFollowHolder(this, before, card) : card;
    const { card: settled, flipped, released } = settleHandoff(before, held, now, { sharedClaim });
    if (flipped || released) this.appendLog({ kind: 'handed-off-leaves-doing', taskId: card.id, ...(flipped ? { waits: computeWaitingOn(settled, merged).map((w) => w.kind) } : {}), ...(released ? { claimReleased: true } : {}) });
    return endStaleMergeWait(settled);
  });
  // Every card, not only the changed ones: another card reopening can block an untouched one.
  return settledCards.map((card) => card && typeof card === 'object' ? nameBranchHolder(card, settledCards, () => {
    const agents = this.registry().agents;
    return new Set([...this.knownPoolWorkers()].filter((id) => !agents[id].archived));
  }) : card);
}



export function mailRelatedChanges(this: HiveManager, notices: RelatedNotice[]): void {
  if (!notices.length) return;
  const boss = this.registry().godId ?? 'god';
  for (const { source, changes, asks } of notices) {
    this.routeMessage(this.normalize({
      to: boss,
      act: 'inform',
      subject: `Related card changed: ${source}`,
      digest: true,
      body: `${source} -> ${changes.join(' / ')}. Open asks that may need rewording: ${asks.join(', ')}.`
    }, 'harness'));
  }
}
