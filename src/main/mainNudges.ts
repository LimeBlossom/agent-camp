// Worker wake beat, todo nudge and Codex session poll (split out of index.ts by card 4500)
import { ipcMain } from './electronBridge';
import { isDesktopSender } from './desktop';
import { holdsDormantWake } from './restartPending';
import { createPromptSubmitWatch } from '../shared/promptSubmit';
import { MERGE_KIND_PROJECT, mergeProjects, mergeRepos } from './workspacePaths';
import { runHotFileReview } from './hotFileReview';
import { asyncGit } from './gateConflict';
import { targetBranch } from './harnessFfMerge';
import { jailAllowsWorktreeGit } from './agentJail';
import { runPublicSync, createPublicSyncDeps } from './publicSync';
import { existsSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseModelTiers, TIERS } from '../shared/modelTiers';
import { isResidentAgent } from './localEngine';
import { cardOwner } from '../shared/settleHandoff';
import { entryLabel, cleanModelList } from '../shared/modelBalance';
import { liveModelAllowed, sessionModel } from '../shared/liveModel';
import { readConfig } from './config';
import type { WorkerWakeFacts } from './workerWake';
import { type NudgeCard, openCards, type TodoNudgeFacts, todoNudgeEligible, deliverResidentTodoNudge, todoNudgeText, ignoredTodoNudgeBody, withHeld } from './todoNudge';
import { campToolEngine } from '../shared/campToolCall';
import { liveWakeIds } from '../shared/hiveNudge';
import { tasksOf, mailWakesAgent } from '../shared/dormantWake';
import { type CodexContextReading, codexContextState } from './codexUsage';
import { type BossCodexCompactDue, hasExactBossBudget, passesContextPressure } from '../shared/contextPressure';
import { control, hive, hookServer, ptyManager, restartPending, roster, stuckEscalator, todoNudger, workerWake, turnsHeld } from './mainBoot';
import { liveWorkers, teardownPty } from './mainPty';
import { contextRule, liveWebContents, ptyForAgent } from './mainBeats';
import { canCompactAgent } from './mainSpawn';
import { closingTime, fileCampFailureCard } from './mainStall';
import { mergeOnlyOn, wakeModeFor } from './mainPool';
import { mergeOnlyHolds } from '../shared/mergeOnly';
import { agentLiveModel, agentPicker, agentSessionLog, checkpointRestarts, holdForRestart, lastModelClose, limitHeld, limitRosterAgents, liveSessions, MODEL_CLOSE_COOLDOWN_MS, modelSwitcher, readTailSnapshot, switchAgentView, holdCheckpointRestart, clearCheckpointRestart } from './mainEngine';
import { liveModelOf, writeHandoff } from './mainLimits';
import { nudgeWorker } from './mainServices';

/** Main-process inbox-wake beat (issue #151, fix A): the renderer's idle nudge
 *  (useHive.ts) is the only path that wakes a worker parked on an undrained
 *  inbox — and it lives on a setInterval in the renderer, which a throttled or
 *  occluded window stops honoring. This beat is the renderer-INDEPENDENT fallback:
 *  it gathers live-worker facts (PTY quiescence, inbox depth, control flags) and
 *  lets WorkerWakeWatchdog.decide apply the exact renderer guards (idle-only,
 *  post-boot-grace, not paused/halted, no pending HITL, cooldown), then types the
 *  same nudge the renderer would have. God is never a candidate (its heartbeat
 *  path already re-engages it). */
export function runWorkerWakeBeat(): void {
  if (!hive.enabled()) return;
  const reg = hive.registry();
  if (!reg?.agents || !reg.godId) return;
  const now = Date.now();
  const facts: WorkerWakeFacts[] = [];
  for (const [agentId, a] of Object.entries(reg.agents)) {
    if (agentId === reg.godId || a?.archived || limitHeld(agentId)) continue;
    const ptyId = ptyForAgent(agentId);
    if (!ptyId) continue;
    const snap = control.snapshot(agentId);
    facts.push({
      agentId,
      isGod: agentId === reg.godId,
      ptyId,
      lastOutputAt: ptyManager.lastOutputAt(ptyId) ?? 0,
      inboxIds: liveWakeIds(hive.wakingInbox(agentId)),
      autoDeliveryPaused: snap.autoDeliveryPaused,
      paused: snap.paused,
      halted: snap.halted,
      interruptPending: snap.interruptPending,
      wakeMode: closingTime.wakeMode(agentId)
    });
  }
  for (const agentId of workerWake.decide(facts, now)) {
    const ptyId = ptyForAgent(agentId);
    if (!ptyId) continue;
    // Re-read at delivery time, not from the facts snapshot: the agent may have
    // drained the mail during the beat, and a nudge naming ids it already filed
    // is the exact staleness #187 exists to stop.
    const live = liveWakeIds(hive.wakingInbox(agentId));
    if (!live.length) { console.log(`[worker-wake] ${agentId} drained before delivery, skipping`); continue; }
    const mode = wakeModeFor(agentId);
    if (mode === 'skip') { console.log(`[worker-wake] ${agentId} acked closing time or is closing for a new card, not waking`); continue; }
    // Card snip-20261207-151431: the renderer nudge or the start message may already have named these.
    const ids = hive.claimNudgeIds(agentId, live, mode === 'closing');
    if (!ids.length) { console.log(`[worker-wake] ${agentId} was already told about its pending mail, skipping`); continue; }
    console.log(`[worker-wake] nudging ${agentId} on ${ptyId} (${ids.length} pending${mode === 'closing' ? ', closing time' : ''})`);
    const provider = reg.agents[agentId]?.provider;
    // Same UserPromptSubmit-capable engines as submitToPty in useHive.ts; an unset
    // provider is a legacy Claude entry.
    const acknowledges = provider === undefined || provider === 'claude' || provider === 'codex' || provider === 'gemini' || provider === 'antigravity';
    const closingNudge = mode === 'closing';
    // A nudge that never reached the pty must not leave its ids marked named, or later beats skip mail nobody was told about.
    void nudgeWorker(ptyId, agentId, ids, provider === 'codex', closingNudge, acknowledges)
      .then((typed) => { if (!typed) hive.releaseNudgeIds(agentId, ids, closingNudge); })
      .catch(() => hive.releaseNudgeIds(agentId, ids, closingNudge));
  }
}

/** Roster agents the human pinned with "keep running" in Edit Agent. */
export function keepRunningIds(): Set<string> {
  const snap = roster.read();
  const out = new Set<string>();
  for (const entry of Array.isArray(snap?.agents) ? snap.agents : []) {
    const a = entry as { id?: unknown; keepRunning?: unknown } | null;
    if (a && typeof a.id === 'string' && a.keepRunning === true) out.add(a.id);
  }
  return out;
}

/** Next-card nudge eligibility, read when the check scheduled at Stop runs. A limit
 *  hold set by the Stop's own limit beat lands before then. */
/** The nudge fact for a worker whose guard-denied command lost an outbox send. */
export function lostSendFact(agentId: string, ledger: NudgeCard[]): { lostSend?: string } {
  const lostSend = hookServer.lostSends.lostFor(agentId, hive.offerCards(agentId, openCards(agentId, ledger)).cards);
  return lostSend ? { lostSend } : {};
}

export function todoNudgeFacts(agentId: string): TodoNudgeFacts {
  const reg = hive.registry();
  const a = reg.agents[agentId];
  const ptyId = ptyForAgent(agentId);
  const snap = control.snapshot(agentId);
  const eligible = todoNudgeEligible({
    hiveEnabled: hive.enabled(),
    closingTime: closingTime.isActive(),
    hasPty: !!ptyId,
    registered: !!a,
    archived: a?.archived,
    isBoss: agentId === reg.godId || !!a?.isGod,
    isAssistant: a?.isAssistant,
    onHold: a?.onHold,
    limitHeld: limitHeld(agentId),
    paused: snap.paused,
    halted: snap.halted,
    autoDeliveryPaused: snap.autoDeliveryPaused
  });
  if (!eligible) return { eligible, hasMail: false, cards: [] };

  let hasWork = false;
  let lastWorkAt: number | undefined;
  const root = hive.root();
  if (root) {
    const outboxDir = join(root, 'agents', agentId, 'outbox');
    try {
      if (existsSync(outboxDir)) {
        if (readdirSync(outboxDir).some((f) => f.endsWith('.json'))) hasWork = true;
        const sentDir = join(outboxDir, '.sent');
        if (existsSync(sentDir)) {
          for (const f of readdirSync(sentDir)) {
            if (!f.endsWith('.json')) continue;
            try {
              const mt = statSync(join(sentDir, f)).mtimeMs;
              if (lastWorkAt === undefined || mt > lastWorkAt) lastWorkAt = mt;
            } catch { /* noop */ }
          }
        }
      }
    } catch { /* noop */ }
    if (a?.cwd) {
      try {
        const headLog = join(a.cwd, '.git', 'logs', 'HEAD');
        if (existsSync(headLog)) {
          const mt = statSync(headLog).mtimeMs;
          if (lastWorkAt === undefined || mt > lastWorkAt) lastWorkAt = mt;
        }
      } catch { /* noop */ }
    }
  }

  const ledger = tasksOf(hive.tasks()) as NudgeCard[];
  let memoryUpdated = false;
  const session = liveSessions.get(agentId);
  if (session && root) {
    try { memoryUpdated = statSync(join(root, 'agents', agentId, 'memory.md')).mtimeMs >= session.atMs; } catch { /* no handoff yet */ }
  }
  const resident = isResidentAgent(readConfig(), agentId);
  return {
    eligible,
    hasMail: hive.wakingInbox(agentId).some(mailWakesAgent),
    ...hive.offerCards(agentId, openCards(agentId, ledger).filter((c) => !mergeOnlyHolds(mergeOnlyOn(), c))),
    ...lostSendFact(agentId, ledger),
    finishedCards: ledger.filter((c) => cardOwner(c) === agentId && (c.status === 'blocked' || c.status === 'done')),
    memoryUpdated,
    resident,
    canClose: !!ptyId && !liveWorkers.has(ptyId) && !keepRunningIds().has(agentId) && !resident,
    ...(session && hive.sessionStranded(agentId, session.cwd) ? { stranded: true } : {}),
    ...(hasWork ? { hasWork } : {}),
    ...(lastWorkAt !== undefined ? { lastWorkAt } : {})
  };
}

export const CODEX_STOP_WRITE_GRACE_MS = 300;
export const CODEX_CONTEXT_TAIL_BYTES = 256 * 1024;
// A lease spans several renderer drain ticks. A lost or refused offer is
// retried by the existing fleet beat after expiry, never in an IPC loop.
export const CODEX_COMPACT_OFFER_MS = 16_000;
export const CODEX_COMPACT_ACK_WAIT_MS = 10_000;
export let bossCodexCompactAcks!: ReturnType<typeof createPromptSubmitWatch>;

/** Load-time steps of index.ts, run in their original order (index.ts calls installNudges). */
export function installNudges(): void {
  bossCodexCompactAcks = createPromptSubmitWatch();

  // The renderer grants its idle/empty-prompt check immediately before this call.
  // Recheck the live rollout and operator holds in main before writing any bytes.
  ipcMain.handle('hive:bossCodexCompact', async (evt, offerId: unknown): Promise<void> => {
    const lease = bossCodexCompactOffer;
    if (evt.sender !== liveWebContents() || !lease || lease.consumed || lease.due.offerId !== offerId
        || Date.now() >= lease.due.expiresAt) return;
    lease.consumed = true;
    const offer = lease.due;
    const { agentId, ptyId, sessionId, completedAt } = offer;
    if (alreadySubmittedCodexBoundary(offer) || !bossCodexPromptFree(agentId, ptyId) || !todoNudger.canCompact(agentId)) return;
    const rollout = liveCodexRollout(agentId);
    if (rollout?.ptyId !== ptyId || rollout.sessionId !== sessionId || rollout.launchAt !== lease.launchAt) return;
    const state = codexContextState(rollout.text, rollout.truncated);
    if (state.completedAt !== completedAt || !bossCodexCompactEligible(agentId, rollout, state)) return;
    // The bracketed single-line paste and Enter are one PTY write. Another
    // input handler cannot put keystrokes between them, and there is no partial
    // draft to clear when an eligibility check refuses the offer.
    const payload = '\x1b[200~/compact\x1b[201~';
    if (!ptyManager.write(ptyId, payload + '\r').ok) return;
    todoNudger.noteInput(agentId, payload);
    const attempt: NonNullable<typeof bossCodexCompactAttempt> = { ...offer, launchAt: rollout.launchAt, phase: 'submitted' };
    bossCodexCompactAttempt = attempt;
    // Hook IPC cannot run until this handler yields.
    const waitForCompact = bossCodexCompactAcks.arm(bossCodexCompactKey(attempt));
    hive.appendLog({ kind: 'boss-codex-compact-submitted', ...offer, tokens: state.reading?.tokens, limit: state.reading?.limit });
    if (!(await waitForCompact(CODEX_COMPACT_ACK_WAIT_MS)) && attempt.phase === 'submitted') {
      attempt.phase = 'unconfirmed';
      hive.appendLog({ kind: 'boss-codex-compact-unconfirmed', ...offer });
    }
  });

  ipcMain.handle('hive:cardCloseRefuse', (evt, agentId: unknown, reason: unknown): void => {
    if (typeof agentId !== 'string' || isDesktopSender(evt.sender)) return;
    const allowed = ['closing-time', 'missing-agent', 'missing-pty', 'boss-or-assistant', 'keep-running', 'missing-cwd', 'queued-message', 'draft'];
    refuseCardClose(agentId, typeof reason === 'string' && allowed.includes(reason) ? reason : 'renderer-refused');
  });

  ipcMain.handle('hive:queueCleared', (evt, agentId: unknown): void => {
    if (typeof agentId !== 'string' || isDesktopSender(evt.sender)) return;
    todoNudger.queueCleared(agentId);
  });

  /** The renderer accepts a card-close proposal. Read again: a turn, input, a hold or a
   *  card set to "doing" since the proposal keeps the session. */
  ipcMain.handle('hive:cardClose', (evt, agentId: unknown): { ok: boolean; error?: string; wake?: boolean } => {
    if (typeof agentId !== 'string' || isDesktopSender(evt.sender)) return { ok: false, error: 'invalid' };
    const ptyId = ptyForAgent(agentId);
    if (!pendingCardCloses.has(agentId)) return refuseCardClose(agentId, 'no-close-pending');
    if (!ptyId) return refuseCardClose(agentId, 'missing-pty');
    const f = todoNudgeFacts(agentId);
    if (!todoNudger.closeStands(agentId)) return refuseCardClose(agentId, 'agent-no-longer-idle');
    if (!f.eligible) return refuseCardClose(agentId, 'agent-ineligible');
    if (!f.canClose) return refuseCardClose(agentId, 'session-cannot-close');
    if (!todoNudger.shouldClose(agentId, f)) return refuseCardClose(agentId, 'no-card-boundary');
    const reason = todoNudger.finished(agentId, f) ? 'card-finished' : 'new-card-while-idle';
    const wake = (f.cards.length > 0 || f.hasMail) && !holdsDormantWake(restartPending.state(), { live: false, hasMail: f.hasMail, cards: f.cards });
    if (!f.cards.length) agentPicker.forget(agentId);
    pendingCardCloses.delete(agentId);
    ptyManager.kill(ptyId, { caller: 'nudges', reason: 'a nudge flow ended the session' });
    teardownPty(ptyId, { dormant: true, caller: 'teardown-dormant:card-close-park', reason: 'session closed after its cards closed' });
    hive.appendLog({ kind: 'card-close', agentId, reason, next: f.cards.map((c) => String(c.id)) });
    console.log('[card-close]', agentId, reason, wake ? 'waking fresh' : 'parked');
    return { ok: true, wake };
  });

  ipcMain.handle('hive:canCompact', (evt, agentId: unknown): boolean => {
    if (typeof agentId !== 'string' || isDesktopSender(evt.sender)) return false;
    return canCompactAgent(agentId);
  });

  /** Before mail is typed into a worker: is its live session on a model its list allows?
   *  If not, close it so the mail wakes it fresh on an allowed one, the same way a new
   *  card does. The queued message is left for the fresh session. */
  ipcMain.handle('hive:modelCheck', (evt, agentId: unknown): { closed: boolean; live?: string } => {
    if (typeof agentId !== 'string' || isDesktopSender(evt.sender)) return { closed: false };
    const live = agentLiveModel(agentId);
    const s = liveSessions.get(agentId);
    if (!live || !s) return { closed: false };
    const view = limitRosterAgents().live.find((v) => v.id === agentId);
    if (!view || view.isGod || view.pinned) return { closed: false, live };
    const tiers = parseModelTiers(readConfig().modelTiers);
    const onList = cleanModelList([...TIERS.flatMap((t) => tiers[t]), ...(view.pin ? [view.pin] : []), view.current]);
    if (liveModelAllowed(live, s.provider, onList)) return { closed: false, live };
    const now = Date.now();
    if (now - (lastModelClose.get(agentId) ?? 0) < MODEL_CLOSE_COOLDOWN_MS) return { closed: false, live };
    const f = todoNudgeFacts(agentId);
    const ptyId = ptyForAgent(agentId);
    if (!f.eligible || !f.canClose || !ptyId) return { closed: false, live };
    if (f.awaitingCheck || withHeld(f).some((c) => c.status === 'doing')) return { closed: false, live };
    lastModelClose.set(agentId, now);
    ptyManager.kill(ptyId, { caller: 'nudges', reason: 'a nudge flow ended the session' });
    teardownPty(ptyId, { dormant: true, caller: 'teardown-dormant:model-close-park', reason: 'session closed after its model finished its cards' });
    hive.appendLog({ kind: 'model-close', agentId, live, allowed: onList.map(entryLabel) });
    console.log('[model-close]', agentId, 'was running', live, 'outside', onList.map(entryLabel).join(', '));
    return { closed: true, live };
  });

  /** The model each live agent's session is actually running, for the agent cards. */
  ipcMain.handle('hive:liveModels', (): Record<string, string> => {
    const out: Record<string, string> = {};
    for (const id of liveSessions.keys()) {
      const m = sessionModel(agentLiveModel(id), liveModelOf(id));
      if (m) out[id] = m;
    }
    return out;
  });
}
export const bossCodexDraftPtys = new Set<string>();
export const codexContextReadings = new Map<string, { sessionId: string; launchAt: number; reading: CodexContextReading }>();
export let bossCodexCompactOfferId = 0;
export let bossCodexCompactOffer: { due: BossCodexCompactDue; launchAt: number; consumed: boolean } | undefined;
export let bossCodexCompactAttempt: (BossCodexCompactDue & {
  launchAt: number;
  phase: 'submitted' | 'accepted' | 'completed' | 'unconfirmed';
}) | undefined;

export function readCodexContext(agentId: string) {
  const sample = codexContextReadings.get(agentId);
  const session = liveSessions.get(agentId);
  if (!sample || sample.launchAt !== session?.atMs || sample.sessionId !== session.codexThread
      || sample.sessionId !== hive.registry().agents[agentId]?.sessionId) return null;
  const { tokens, limit, atMs } = sample.reading;
  return { tokens, limit, ts: atMs };
}

export function liveCodexRollout(agentId: string) {
  const session = liveSessions.get(agentId);
  const ptyId = ptyForAgent(agentId);
  const sessionId = hive.registry().agents[agentId]?.sessionId;
  if (session?.provider !== 'codex' || !ptyId || !sessionId || session.codexThread !== sessionId) return null;
  const path = agentSessionLog(agentId, 'codex', session.cwd);
  // A summarizer or a previous launch can also write rollouts in this home.
  if (!path?.endsWith(`-${sessionId}.jsonl`)) return null;
  const tail = readTailSnapshot(path, CODEX_CONTEXT_TAIL_BYTES);
  return tail?.text ? { ...tail, ptyId, sessionId, launchAt: session.atMs } : null;
}

export type CodexBoundary = Omit<BossCodexCompactDue, 'offerId' | 'expiresAt'>;

export function sameCodexThread(a: CodexBoundary | undefined, b: CodexBoundary) {
  return a?.agentId === b.agentId && a.ptyId === b.ptyId && a.sessionId === b.sessionId;
}

export function alreadySubmittedCodexBoundary(boundary: CodexBoundary) {
  const attempt = bossCodexCompactAttempt;
  return attempt && sameCodexThread(attempt, boundary) && attempt.completedAt >= boundary.completedAt;
}

export function bossCodexCompactKey(offer: BossCodexCompactDue): string {
  return JSON.stringify([offer.ptyId, offer.sessionId, offer.completedAt]);
}

export function bossCodexCompactEligible(agentId: string, rollout: NonNullable<ReturnType<typeof liveCodexRollout>>, state: ReturnType<typeof codexContextState>) {
  const { reading, completedAt } = state;
  const rule = contextRule('compact');
  return agentId === hive.registry().godId && rule.enabled && hasExactBossBudget(rule)
    && reading && completedAt !== null && reading.atMs >= rollout.launchAt
    && passesContextPressure({ isGod: true, contextTokens: reading.tokens, contextLimit: reading.limit }, rule);
}

export function bossCodexPromptFree(agentId: string, ptyId: string) {
  const snap = control.snapshot(agentId);
  const agent = hive.registry().agents[agentId];
  return !bossCodexDraftPtys.has(ptyId) && !snap.paused && !snap.halted && !snap.autoDeliveryPaused && !agent?.onHold
    && !limitHeld(agentId) && !closingTime.isActive() && !turnsHeld();
}

export function pollCodexSession(agentId: string): void {
  const rollout = liveCodexRollout(agentId);
  if (!rollout) {
    codexContextReadings.delete(agentId);
    return;
  }
  todoNudger.noteSession(agentId, rollout.text);
  const state = codexContextState(rollout.text, rollout.truncated);
  if (state.reading) {
    codexContextReadings.set(agentId, { sessionId: rollout.sessionId, launchAt: rollout.launchAt, reading: state.reading });
  } else {
    codexContextReadings.delete(agentId);
  }
  if (state.completedAt === null || !bossCodexCompactEligible(agentId, rollout, state)
      || !todoNudger.canCompact(agentId) || !bossCodexPromptFree(agentId, rollout.ptyId)) return;
  const { ptyId, sessionId } = rollout;
  const boundary = { agentId, ptyId, sessionId, completedAt: state.completedAt };
  const previous = bossCodexCompactOffer?.due;
  const now = Date.now();
  if (alreadySubmittedCodexBoundary(boundary)
      || (previous && sameCodexThread(previous, boundary) && previous.completedAt === boundary.completedAt
          && bossCodexCompactOffer?.launchAt === rollout.launchAt && now < previous.expiresAt)) return;
  const wc = liveWebContents();
  if (!wc) return;
  const due = { ...boundary, offerId: ++bossCodexCompactOfferId, expiresAt: now + CODEX_COMPACT_OFFER_MS };
  try { wc.send('hive:bossCodexCompactDue', due); } catch { return; }
  bossCodexCompactOffer = { due, launchAt: rollout.launchAt, consumed: false };
}

export function pollCodexIdle(): void {
  for (const [agentId, session] of liveSessions) {
    if (session.provider === 'codex') pollCodexSession(agentId);
  }
}

export function noteBossCodexCompact(agentId: string, event: 'PreCompact' | 'PostCompact', sessionId?: string): void {
  const attempt = bossCodexCompactAttempt;
  const live = liveSessions.get(agentId);
  if (!attempt || attempt.agentId !== agentId || attempt.sessionId !== sessionId
      || attempt.ptyId !== ptyForAgent(agentId) || live?.codexThread !== sessionId || live?.atMs !== attempt.launchAt
      || hive.registry().agents[agentId]?.sessionId !== sessionId) return;
  const { ptyId, completedAt } = attempt;
  if (event === 'PreCompact' && (attempt.phase === 'submitted' || attempt.phase === 'unconfirmed')) {
    attempt.phase = 'accepted';
    bossCodexCompactAcks.notify(bossCodexCompactKey(attempt));
    hive.appendLog({ kind: 'boss-codex-compact-accepted', agentId, ptyId, sessionId, completedAt });
  } else if (event === 'PostCompact' && ['submitted', 'unconfirmed', 'accepted'].includes(attempt.phase)) {
    attempt.phase = 'completed';
    bossCodexCompactAcks.notify(bossCodexCompactKey(attempt));
    hive.appendLog({ kind: 'boss-codex-compact-completed', agentId, ptyId, sessionId, completedAt });
  }
}

export let tasksMtime = -1;
/** A card assigned to an idle worker closes it for that card (TodoNudger.cardsChanged). */
export function noteTasksChanged(): void {
  const root = hive.root();
  if (!root) return;
  let m = -1;
  try { m = statSync(join(root, 'tasks.json')).mtimeMs; } catch { return; }
  if (m === tasksMtime) return;
  const first = tasksMtime < 0;
  tasksMtime = m;
  if (!first) todoNudger.cardsChanged();
}

/** Agents main asked the renderer to close for a new card, until it answers. */
export const pendingCardCloses = new Set<string>();

/** Ask the renderer to close at a card boundary. The renderer refuses while it holds
 *  a queued message or a draft; the final main-side check decides whether to wake. */
export function proposeCardClose(agentId: string, cards: NudgeCard[]): boolean {
  const wc = liveWebContents();
  if (!wc) { recordCardCloseRefusal(agentId, 'renderer-unavailable'); return false; }
  try { wc.send('hive:cardCloseDue', { agentId }); } catch { recordCardCloseRefusal(agentId, 'renderer-send-failed'); return false; }
  pendingCardCloses.add(agentId);
  hive.appendLog({ kind: 'card-close-proposed', agentId, reason: todoNudger.finished(agentId) ? 'card-finished' : 'new-card-while-idle', next: cards.map((c) => String(c.id)) });
  console.log('[card-close] proposed', agentId, 'next', cards.map((c) => String(c.id)).join(','));
  return true;
}

export function sendBossCompactResume(agentId: string): void {
  const wc = liveWebContents();
  const root = hive.root();
  if (!wc || !root) return;
  const text = hive.bossCompactLine();
  if (!text) return;
  try { wc.send('hive:compactResume', { agentId, text }); } catch { return; }
  hive.appendLog({ kind: 'compact-resume', agentId });
}

/** Queued through the renderer like a limit resume, so a draft or a queued message
 *  ahead of it is respected. Resident workers prepare their next card's clone/branch
 *  before receiving the in-session nudge, and fall back to a clean restart if the next
 *  card's repo `.git` dir is outside the live PTY's writable jail mounts. */
/** opts.manual: Lime's tile nudge, which a stuck hold (card 2401) does not stop.
 *  opts.ladder: the stall ladder counts a nudge only when text was typed, so a hold answers false. */
export function sendTodoNudge(agentId: string, cards: NudgeCard[], opts: { manual?: boolean; ladder?: boolean } = {}): boolean | Promise<boolean> {
  // A pending restart or shutdown holds every automatic nudge (the ladder's too); Lime's tile nudge still goes.
  if (!opts.manual && turnsHeld()) return false;
  // A card of a project that is off is never typed into a session, by hand either.
  const on = cards.filter((c) => !hive.heldOff(c));
  if (cards.length && !on.length) return false;
  cards = on;
  // Keyed on every open card, not the passed subset, so TodoNudger (all open) and the ladder (pending only) count one set.
  const open = openCards(agentId, tasksOf(hive.tasks()) as NudgeCard[]);
  // True, so TodoNudger latches the held set instead of retrying it every minute; the ladder gets false, nothing was typed.
  if (!opts.manual && stuckEscalator.holds(agentId, open)) return !opts.ladder;
  const wc = liveWebContents();
  const root = hive.root();
  if (!wc || !root) return false;
  const outboxDir = join(root, 'agents', agentId, 'outbox');
  const lostSend = hookServer.lostSends.lostFor(agentId, cards);
  const engine = campToolEngine(hive.agentProvider(agentId));
  if (isResidentAgent(readConfig(), agentId)) {
    return deliverResidentTodoNudge({
      agentId,
      cards,
      outboxDir,
      engine,
      lostSend,
      prepareCard: () => hive.prepareResidentCard(agentId),
      isAliveAndIdle: () => !!ptyForAgent(agentId) && todoNudger.isIdle(agentId),
      jailAllowsCwd: (cwd) => jailAllowsWorktreeGit(liveSessions.get(agentId)?.jail, cwd),
      remountRestart: async (cwd) => {
        if (checkpointRestarts.has(agentId)) return;
        hive.appendLog({ kind: 'resident-jail-remount', agentId, cwd, cards: cards.map((c) => String(c.id)) });
        const token = holdCheckpointRestart(agentId);
        try {
          const v = switchAgentView(agentId);
          // A live worker's note is written by the restart itself, from its last state.
          if (v && !v.live) await writeHandoff(v, entryLabel(v.current), entryLabel(v.current), undefined, 'checkpoint');
          if (checkpointRestarts.get(agentId) === token) await holdForRestart(agentId, modelSwitcher.freshRestart(agentId, 'jail-remount', { repick: false }));
        } catch (e) {
          if (checkpointRestarts.get(agentId) === token) clearCheckpointRestart(agentId);
          console.error('[resident-jail-remount] fresh restart failed:', e);
        }
      },
      sendNudge: (text) => {
        const liveWc = liveWebContents();
        if (!liveWc) return false;
        try { liveWc.send('hive:todoNudge', { agentId, text }); } catch { return false; }
        hive.appendLog({ kind: 'todo-nudge', agentId, cards: cards.map((c) => String(c.id)) });
        stuckEscalator.nudged(agentId, open);
        return true;
      }
    });
  }
  try { wc.send('hive:todoNudge', { agentId, text: todoNudgeText(cards, outboxDir, { engine, lostSend }) }); } catch { return false; }
  hive.appendLog({ kind: 'todo-nudge', agentId, cards: cards.map((c) => String(c.id)) });
  stuckEscalator.nudged(agentId, open);
  return true;
}

export function reportIgnoredTodoNudge(agentId: string, cards: NudgeCard[]): void {
  const ids = cards.map((c) => String(c.id));
  hive.appendLog({ kind: 'todo-nudge-ignored', agentId, cards: ids });
  const name = hive.registry().agents[agentId]?.name ?? agentId;
  hive.send({
    to: 'god',
    act: 'inform',
    bossKind: 'not-starting-cards',
    subject: `${name} is not starting its cards`,
    body: ignoredTodoNudgeBody(name, agentId, cards),
    requires_reply: false
  }, 'harness');
}

export function recordCardCloseRefusal(agentId: string, reason: string): void {
  pendingCardCloses.delete(agentId);
  hive.appendLog({ kind: 'card-close-refused', agentId, reason });
}

export function refuseCardClose(agentId: string, reason: string): { ok: false; error: string } {
  if (!todoNudger.closeRefused(agentId, reason)) recordCardCloseRefusal(agentId, reason);
  return { ok: false, error: reason };
}

/** (Re)arm the always-on beats (decoupled from the optional heartbeat): the live
 *  fleet snapshot Michael reads (~8s) + the breaker/cost-ledger beat (~30s).
 *  Guarded (clear-then-set) so a re-bootstrap (changeHome recovery) OR a
 *  powerMonitor resume can't stack duplicate timers — these are setInterval
 *  handles that freeze during true system sleep and must be re-armed on wake. */
/** Public sync (card 2230): a cheap rev-parse each hour; the day gate inside runPublicSync limits it to one attempt a day. */
export const PUBLIC_SYNC_BEAT_MS = 60 * 60_000;
let publicSyncRunning = false;
let hotFileRunning = false;
/** Weekly hot file check: hourly, but git runs only once a week's slot is due and not yet recorded in the state file. */
export async function runHotFileReviewBeat(): Promise<void> {
  const root = hive.root();
  if (hotFileRunning || !hive.enabled() || !root) return;
  hotFileRunning = true;
  try {
    const { repos, bases } = mergeProjects(root);
    await runHotFileReview({
      now: Date.now,
      settings: readConfig().hotFileReview,
      repos: (['GT', 'Camp'] as const).flatMap((kind) => repos[kind]
        ? [{ project: MERGE_KIND_PROJECT[kind], path: repos[kind], ref: `refs/heads/${targetBranch(kind, bases)}` }]
        : []),
      git: asyncGit,
      statePath: join(root, 'hot-file-review.json'),
      fs: {
        read: (p) => readFileSync(p, 'utf8'),
        write: (p, data) => { writeFileSync(`${p}.tmp`, data); renameSync(`${p}.tmp`, p); },
        rename: renameSync
      },
      hive: {
        tasks: () => hive.tasks(),
        addTask: (card, refused) => hive.addTask(card, refused),
        archivedCard: (id) => hive.archivedCard(id)
      },
      informBoss: (subject, body) => { hive.send({ to: 'boss', act: 'inform', subject, body }, 'harness'); },
      log: (row) => hive.appendLog(row as never)
    });
  } catch (e) { console.error('[hot-file-review]', e); } finally { hotFileRunning = false; }
}
export async function runPublicSyncBeat(): Promise<void> {
  const root = hive.root();
  const repo = mergeRepos(root).Camp;
  if (publicSyncRunning || !hive.enabled() || !root || !repo) return;
  publicSyncRunning = true;
  try {
    await runPublicSync(createPublicSyncDeps({
      repo, exportScript: join(repo, 'scripts', 'public-export.sh'), stateFile: join(root, 'public-sync.json'),
      fileCard: fileCampFailureCard, log: (row) => hive.appendLog(row as never)
    }));
  } catch (e) { console.error('[public-sync]', e); } finally { publicSyncRunning = false; }
}
