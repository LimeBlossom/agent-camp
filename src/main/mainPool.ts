// Camp restart, wake modes and pool pass (split out of index.ts by card 4500)
import { currentAgentId } from './agentRenames';
import { agentSdkWorker } from './mainBrokers';
import { HIVE_SCRATCH_NAME } from './strayFiles';
import { hiveScratchRoot } from './workspacePaths';
import { watchSessionFolders } from './worktreeGuard';
import { holdsWorker } from '../shared/settleHandoff';
import { app, ipcMain, shell, campPid, campArgv } from './electronBridge';
import { isDesktopSender } from './desktop';
import { launchAppImageAfterExit } from './campAppImageLaunch';
import { relaunchCamp } from './campRelaunch';
import { readCampBuildSha, type CampRestartRequest, type RestartResult, weeklyModelCheckPaths, CampRestartController, campRestartPrecheck } from './campRestart';
import { createCampRestarts, shutdownRefusal } from './campRestartRequest';
import { type RestartPendingKind, type FloorWork, type FloorLive, withRunningSdkWakes, floorWork, type RestartPendingState, restartPendingRefusal, holdsDormantWake, parkedToEnd } from './restartPending';
import type { CampWrapUp } from '../shared/campWrapUp';
import { beginCampActivity } from './campActivity';
import { sdkCreditQuotaBlocked } from './creditsLedger';
import { projectEntry, projectNames } from './projects';
import { type ProjectFocusState, projectFocusState, readProjectFocus, validateProjectFocus, writeProjectFocus } from './projectFocus';
import { projectSwitchState, readProjectSwitches, writeProjectSwitches } from './projectSwitches';
import type { ProjectSwitches, ProjectSwitchState } from '../shared/projectSwitches';
import { type ResumeLiveAgent, RestartResumer, type RestartResumeRow } from './restartResume';
import { type LedgerRow, BootResume, transcriptFound as bootTranscriptFound } from './bootResume';
import { existsSync, readdirSync, statSync, readFileSync, writeFileSync, copyFileSync, constants } from 'node:fs';
import { removeTreeSync } from './removeTree';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { pickAgentEntry } from './tierPick';
import { poolIdleReport } from './poolIdleReasons';
import { EMPTY_IDLE_REPORT, type IdleReason, type PoolIdleReport } from '../shared/poolIdle';
import { agySignedOut } from './agyQuota';
import type { PoolCard } from '../shared/poolCard';
import type { ExhaustionMap } from './providerLimits';
import { parseModelTiers, HARD_MODEL_WAIT, CARD_ENGINE_WAIT } from '../shared/modelTiers';
import { stepEngineBlock } from './cardEngineGate';
import { isLocalOnlyAgent } from './localEngine';
import { getEngineThresholds, engineFor, type EngineId } from './engineChoice';
import { entryLabel } from '../shared/modelBalance';
import { parseModelEntry } from '../shared/modelEntry';
import { wakeModeBatch } from './wakeModeBatch';
import { currentStep } from '../shared/cardSteps';
import { isExhausted } from './providerLimits';
import { configPath, readConfig, resetConfig, writeConfig, type ScheduledMission, type HarnessConfig } from './config';
import { isAlive } from './procKill';
import { makePoolOwnerFence } from './poolOwnerFence';
import type { HiveTask } from './hive';
import { liveTimings } from './timings';
import { readContextTokens, readContextReadSince } from './transcript';
import { listIssues, listCIRuns } from './github';
import { postSlackReply } from './slack';
import { DEFAULT_CONTEXT_TRIGGER, type ContextTriggerConfig } from '../shared/triggers';
import { analytics } from './analytics';
import { type NudgeCard, openCards, cardStartRefusal } from './todoNudge';
import { campToolEngine } from '../shared/campToolCall';
import { tasksOf, mailWakesAgent, rosterIdsOf } from '../shared/dormantWake';
import { type WorkerStatus, nothingToSave } from './closingTime';
import type { AgentProvider } from '../shared/agentProvider';
import { stalledAgents } from './standupGate';
import { MERGE_ONLY_REFUSAL, mergeOnlyHolds, mergeOnlyHoldsWake } from '../shared/mergeOnly';
import { publishMergeOnly, readMergeOnly, syncMergeOnlyFile } from './mergeOnly';
import { PoolStallWatch, PoolStallMail, StartInFlightWatch, type PoolState, type PoolWorker, type ToldCauses, workerOnlyWaitsOnLime, planPoolClaim, settlePoolPass, reportUnservable, configuredPoolWorkers, unservedProjectNote, unservableRepeat } from './poolAssignment';
import { isWorkerProjects } from '../shared/poolProjects';
import { oneRunPerTurn } from './poolPassScheduler';
import { workerNeeds } from '../shared/cardNeeds';
import { notInPool, poolEnrollPlan, migratePoolProjects } from './poolEnroll';
import { poolOwnerBlocker } from '../shared/poolOwnerSettled';
import { liveSessionOwners, otherLiveSession, poolWakeRefusal, PoolWakeRetry, releasableClaimCards, poolClaimReleasePatch, poolWorkerHoldWhy } from './poolWakeRetry';
import { queuedPoolCard } from '../shared/poolCard';
import { isOpenAsk } from '../shared/taskLedger';
import { claudePacerVerdict } from '../shared/claudePacer';
import { getValidProjects } from './campTools';
import { shutdownNowAtRest } from './shutdownNowAtRest';
import { breaker, control, hive, hookServer, pendingInstallRelaunch, ptyManager, ptyToAgent, restartPending, roster, sessionWork, spawns, stuckEscalator, telemetry, todoNudger, toolCalls, warnedBadWorkerNeeds, turnsHeld } from './mainBoot';
import { allowQuit, allWindows, clearMissionTimers, informGod, integrationBroker, memory, persist, reflector, setAllowQuit, syncMissions, teardownPty } from './mainPty';
import { clearContextTimers, crashTracker, liveWebContents, ptyForAgent, slackReplyScriptPath, syncContextTriggers } from './mainBeats';
import { lastSlackUrl, slackServer, startSlackServer, stopSlackServer, stopWebhookDoneObserver } from './mainSlack';
import { type AgentSpawnOptions, creditsOnlyEntry, jailRefusals } from './mainSpawn';
import { engineWindows, exhaustedEngines, explicitWakeDispatches, forCardOf, liveSessionCard, nextOpenCard, poolClaimOf, sanitizeContextRule } from './mainIpc';
import { createShutdownGate, shutdownNowRoute } from './shutdownGate';
import { createWrapUpHandler } from './closeDrain';
import { agentAtRest, campInstallDir, campMaintenanceBlockers, campShutdown, campWrapUp, cancelCampShutdown, closingTime, mailCampBoss, setCampShutdown, startCampRestartWatchdog, teardownAndQuit } from './mainStall';
import { agentRestarter, agentWalk, candidateFor, checkpointRestarts, engineReadings, exclusionFor, isGodAgent, limitHeld, limitRosterAgents, limitWaits, liveSessions, pendingSwitches, quotaBlockedFor, readTailText, sdkCardEngineWait, switchAgentView, testsCheckpoint } from './mainEngine';
import { liveModelOf, writeHandoff } from './mainLimits';
import { agentOffNow, agentSdkScheduler, creditsLedger, isAgentSdkAgent, unityBroker } from './mainBrokers';
import { designReview, stopEphemeralWorkerWatcher } from './mainServices';
import { noteTasksChanged, pendingCardCloses, readCodexContext, sendTodoNudge, todoNudgeFacts } from './mainNudges';

/** Who blocks a restart or shutdown by being mid-step: every live worker that is not at rest, except `sender`
 *  and the agents in `skip` (they resume in place after a restart). */
export function campWorkerBlockers(sender: string, skip: ReadonlySet<string> = new Set()): string[] {
  const tasks = tasksOf(hive.tasks()) as NudgeCard[];
  const activeWorkers = ptyManager.list().flatMap(({ id, pid }) => {
    const agent = ptyToAgent.get(id);
    if (!agent || agent === sender || skip.has(agent) || !pid || !isAlive(pid) || agentAtRest(agent, tasks)) return [];
    return [agent];
  });
  return [...new Set(activeWorkers)].map((id) => `${id} is mid-step.`);
}

/** Each live PTY agent as the restart resume record sees it. */
export function resumeLiveAgents(): ResumeLiveAgent[] {
  const tasks = tasksOf(hive.tasks()) as Array<{ id: string }>;
  return ptyManager.list().flatMap(({ id, pid }) => {
    const agentId = ptyToAgent.get(id);
    const s = agentId ? liveSessions.get(agentId) : undefined;
    if (!agentId || !s || !pid || !isAlive(pid)) return [];
    const cardId = liveSessionCard(agentId) ?? null;
    const card = cardId ? tasks.find((t) => t.id === cardId) : undefined;
    return [{ agentId, engine: s.provider, cwd: s.cwd, sessionId: hive.lastSession(agentId) ?? null, model: liveModelOf(agentId) ?? null, cardId, step: card ? currentStep(card as never).number : null }];
  });
}

export let restartResumer!: RestartResumer;

/** Shutdown's lane hold and drain, through the restart's own waits. The switch has already waited for the gate; this one
 *  catches a job whose lane link had fired before the hold. */
export const shutdownGate = createShutdownGate(
  { holdGateDrain: (o) => hive.holdGateDrain(o), releaseGateDrain: (o) => hive.releaseGateDrain(o) },
  async (startedAtMs, isCancelled) => {
    const { gateWaitMs } = await restartResumer.waitGate(isCancelled);
    return restartResumer.drainTools(startedAtMs + gateWaitMs, isCancelled, { gateWaitMs, settleMs: 0 });
  }
);

/** Load-time steps of index.ts, run in their original order (index.ts calls installPool). */
export function installPool(): void {
  restartResumer = new RestartResumer({
    root: () => hive.root(),
    bossId: () => hive.registry().godId ?? null,
    live: () => resumeLiveAgents(),
    openCalls: (nowMs) => toolCalls.calls(nowMs),
    unityAgents: () => unityBroker.activeRuns().map((r) => r.agentId),
    batchGate: () => hive.batchGateRun,
    log: (e) => hive.appendLog(e)
  });
  bootResume = new BootResume({
    get root() { return hive.root(); },
    get sha() { return readCampBuildSha(app.getAppPath()) ?? null; },
    now: () => Date.now(),
    log: (row) => hive.appendLog(row as Parameters<typeof hive.appendLog>[0]),
    transcriptFound: (engine, sid) => bootTranscriptFound(engine, sid, { home: homedir(), hiveRoot: hive.root() ?? '' }),
    ensureHandoff: ensureRestartHandoff,
    readLedger: costLedgerTail,
    setTimer: (fn, ms) => setTimeout(fn, ms),
    clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>)
  });

  ipcMain.handle('hive:restartPending', () => restartPending.state());
  ipcMain.handle('hive:campWrapUp', () => campWrapUp.state());
  ipcMain.handle('hive:mergeOnly', () => mergeOnlyOn());
  ipcMain.handle('hive:setMergeOnly', (_evt, on: unknown): { ok: boolean; on: boolean } => {
    if (typeof on !== 'boolean') return { ok: false, on: mergeOnlyOn() };
    setMergeOnlyByLime(on);
    return { ok: true, on };
  });
  /** The tile's control for an agent that stopped holding a doing card with no done: nudge it, or restart it. */
  ipcMain.handle('hive:stoppedAgentFix', async (_evt, agentId: unknown, action: unknown): Promise<{ ok: boolean; error?: string }> => {
    if (typeof agentId !== 'string' || !hive.registry().agents[agentId]) return { ok: false, error: 'unknown agent' };
    if (action === 'nudge') {
      const cards = todoNudger.nudgeCards(agentId, hive.offerCards(agentId, openCards(agentId, tasksOf(hive.tasks()) as NudgeCard[])).cards);
      if (!cards.length) return { ok: false, error: 'no open card this session may work: restart it for a fresh session' };
      return (await sendTodoNudge(agentId, cards, { manual: true })) ? { ok: true } : { ok: false, error: 'the nudge could not be queued' };
    }
    if (action === 'restart') {
      const god = hive.registry().godId;
      if (!god) return { ok: false, error: 'no Boss to restart it' };
      const res = await agentRestarter.restart(god, { agentId, reason: 'stopped with a doing card and no done (agent tile)', force: true });
      return res.ok ? { ok: true } : { ok: false, error: res.error ?? 'restart refused' };
    }
    return { ok: false, error: 'invalid action' };
  });
  /** Lime's switch in the title bar: true holds new work and shuts down once idle, false cancels. */
  ipcMain.handle('hive:setRestartPending', (_evt, on: unknown, kind: unknown): RestartResult => {
    if (on === true) return kind === 'shutdown' ? setRestartPending('lime', 'shutdown') : { ok: false, error: 'Only a shutdown waits for idle: restart Camp now.' };
    if (on === false) return campRestarts.cancel('lime', 'the operator cancelled it') || restartPending.cancel('lime') ? { ok: true } : { ok: false, error: 'No Camp restart is pending.' };
    return { ok: false, error: 'invalid' };
  });
  /** Lime's Restart button: the restart_camp when:now path (drain, then resume in place). */
  ipcMain.handle('hive:restartCampNow', (): Promise<RestartResult> => Promise.resolve(restartCampNow('lime', { when: 'now' })));
  /** Shutdown now: the shutdown_camp when:now path (drain, then quit). The pending hold clears only once Camp accepts it.
   *  While a merge test runs it is the pending shutdown, which quits once that test and the running turns end. */
  ipcMain.handle('hive:shutdownCampNow', (): Promise<RestartResult> => {
    if (shutdownNowRoute({ force: false, gates: hive.runningGates().map((r) => r.branch) }) === 'pending') return Promise.resolve(setRestartPending('lime', 'shutdown'));
    const result = shutdownCampNow('lime', { when: 'now' }, false, shutdownNowAtRest(ptyManager.list(), ptyToAgent));
    if (result.ok) restartPending.cancel('lime', 'shutdown-now');
    return Promise.resolve(result);
  });
  ipcMain.handle('app:closeWithoutWorkers', (_evt, ids: unknown) => {
    if (!Array.isArray(ids)) return;
    closingTime.closeWithout(ids.filter((x): x is string => typeof x === 'string'));
  });
  hive.setDoneReportedObserver((agentId) => {
    todoNudger.noteDone(agentId);
  });
  hive.setRoutedObserver((msg, targets, meta) => {
    closingTime.onRouted(msg, targets);
    const godId = hive.registry().godId;
    if (godId) stuckEscalator.routed(msg, targets, godId);
    if (msg.from) {
      if (msg.act === 'done') {
        if (!meta?.doneAlreadyReported) todoNudger.noteDone(msg.from);
      } else {
        todoNudger.noteWork(msg.from);
      }
    }
  });
  // Broadcasts reach only these agents (plus dormant ones on an includeDormant opt-in).
  hive.setLiveAgentSource(() => liveSessionOwners(ptyToAgent, livePtyIds()));
  // A worktree folder of a live or starting session is never removed or moved (worktreeGuard.ts).
  watchSessionFolders({
    sessions: () => {
      const agents = hive.registry().agents;
      const starting = new Set(spawns.active());
      // The folder each session runs in: a card session's is its card worktree, while its registry cwd stays its workspace.
      const running: { agentId: string; cwd: string | null; pid?: number }[] = ptyManager.list().flatMap(({ id, cwd, pid }) => {
        const agentId = ptyToAgent.get(id);
        return agentId ? [{ agentId, cwd, pid }] : [];
      });
      for (const agentId of Object.keys(agents)) {
        const cwd = agentSdkWorker.runCwd(agentId);
        if (cwd !== null) running.push({ agentId, cwd });
      }
      // A session still starting may have no process yet.
      for (const agentId of starting) if (!running.some((r) => r.agentId === agentId)) running.push({ agentId, cwd: agents[agentId]?.cwd ?? null });
      return running.map(({ agentId, cwd, pid }) => ({ agentId, cwd, pid, starting: starting.has(agentId), card: hive.sessionCardOf(agentId) ?? null }));
    },
    starting: () => spawns.active(),
    scratchRoots: () => [hiveScratchRoot(), join(homedir(), HIVE_SCRATCH_NAME)],
    log: (row) => hive.appendLog(row)
  });
  hive.setLivePtyCheck((agentId) => [...ptyToAgent.values()].includes(agentId));
  hive.setAgentIdleSource((id) => todoNudger.isIdle(id));
  hive.setAgentAtRestSource((id) => agentAtRest(id));
  hive.setClosingTimeSource(() => closingTime.isActive());
  hive.setPoolWorkerUnavailableSource((id) => limitHeld(id) || control.snapshot(id).paused || control.snapshot(id).halted);
  hive.setPoolWorkerConfigSource((id) => readConfig().poolAssignment?.workers?.[id]);
  hive.setPoolWorkerNeedsSource((id) => readConfig().poolAssignment?.workers?.[id]?.needs ?? (readConfig().poolAssignment?.workers?.[id] ? [] : undefined));
  hive.setPoolWorkerCountSource(() => Object.keys(readConfig().poolAssignment?.workers ?? {}).length);
  hive.setPoolEnrollSink((id, role, quiet) => {
    const poolAssignment = readConfig().poolAssignment;
    const plan = poolEnrollPlan(id, role, poolAssignment, hive.registry().agents, quiet === true);
    for (const b of plan.bad) console.warn(`[pool] config ignored: ${b}`);
    if (plan.notice) informGod(`[pool] ${id} is not in the pool`, plan.notice);
    if (!plan.workers) return;
    writeConfig({ poolAssignment: { ...poolAssignment, workers: plan.workers } });
    hive.appendLog({ kind: 'pool-enrolled', agentId: id, role } as Parameters<typeof hive.appendLog>[0]);
  });
  hive.setPoolBrokerRunSource((id, cardId) => unityBroker.activeRuns().some((r) => (id ? r.agentId === id : unityBroker.waitingCardIds(r.agentId).has(cardId))));
  hive.setPoolOwnerRestartSource((id) => checkpointRestarts.has(id) || pendingSwitches.get(id)?.manual === true);
  hive.setPoolOwnerFence(makePoolOwnerFence({
    isPaused: (id) => control.snapshot(id).paused || control.snapshot(id).halted,
    ptyForAgent,
    kill: (ptyId) => ptyManager.kill(ptyId, { caller: 'pool-owner-fence', reason: 'pool owner fence ended a stale session' }),
    teardownDormant: (ptyId) => teardownPty(ptyId, { dormant: true, caller: 'teardown-dormant:pool-teardown', reason: 'pool parked the PTY' })
  }));
  hive.setModelTiersSource(() => parseModelTiers(readConfig().modelTiers));
  hive.setCurrentEntrySource((id) => switchAgentView(id)?.current);
  hive.setMergeOnlySource(mergeOnlyOn);
  hive.donePrechecks.staticTests = () => readConfig().donePrecheckStaticTests;
  hive.setApprovedMergeDeps({ cleanup: () => readConfig().harnessMergeCleanup === true });
  hive.setCardPatchedObserver((sender, cardId) => stuckEscalator.cardPatched(sender, cardId));
  hive.setCardPatchGate((sender, cardId, patch, ledger) => {
    if (patch.status === 'doing') {
      const card = tasksOf(ledger).find((t) => t?.id === cardId);
      if (card && card.status !== 'doing' && hive.heldOff(card)) {
        hive.appendLog({ kind: 'card-start-refused', agentId: sender, card: cardId, reason: 'project-off' });
        return `${cardId} is in a project Lime switched off: it waits until the project is on again.`;
      }
    }
    if (patch.status === 'doing' && mergeOnlyOn()) {
      const card = tasksOf(ledger).find((t) => t?.id === cardId);
      if (card && card.status !== 'doing' && mergeOnlyHolds(true, card)) {
        hive.appendLog({ kind: 'card-start-refused', agentId: sender, card: cardId, reason: 'merge-only' });
        return MERGE_ONLY_REFUSAL;
      }
    }
    const held = restartPendingRefusal(restartPending.state(), cardId, patch, tasksOf(ledger) as NudgeCard[]);
    if (held) {
      hive.appendLog({ kind: 'card-start-refused', agentId: sender, card: cardId, reason: 'restart-pending' });
      return held;
    }
    const f = todoNudgeFacts(sender);
    if (!f.eligible) return null;
    if (f.resident) {
      todoNudger.mayWork(sender, cardId, openCards(sender, tasksOf(ledger) as NudgeCard[]));
      return null;
    }
    if (!f.canClose) return null;
    const allowed = todoNudger.mayWork(sender, cardId, openCards(sender, tasksOf(ledger) as NudgeCard[]));
    if (allowed || patch.status !== 'doing') return null;
    hive.appendLog({ kind: 'card-start-refused', agentId: sender, card: cardId });
    return cardStartRefusal(cardId, hive.offerCards(sender, openCards(sender, tasksOf(ledger) as NudgeCard[])).cards.filter((c) => c.status === 'doing' && String(c.id) !== cardId).map((c) => String(c.id)), campToolEngine(hive.agentProvider(sender)));
  });
  ipcMain.handle('app:startClosingTime', createWrapUpHandler({
    cancelRestart: () => campRestarts.cancel('lime', 'the operator is closing Camp'),
    start: async () => {
      todoNudger.cancelAll();
      if (!closingTime.isActive()) await parkIdleWorkers();
      return closingTime.start();
    }
  }));

  ipcMain.handle('hive:idlePark', (evt, agentId: unknown, refuse: unknown): boolean => {
    if (typeof agentId !== 'string' || isDesktopSender(evt.sender)) return false;
    const done = pendingIdleParks.get(agentId);
    if (!done) return false;
    const ptyId = ptyForAgent(agentId);
    if (refuse === true || !ptyId || !idleParkable(agentId)) { done(false); return false; }
    ptyManager.kill(ptyId, { caller: 'pool', reason: 'pool ended the session' });
    teardownPty(ptyId, { dormant: true, caller: 'teardown-dormant:idle-park', reason: 'idle agent parked by the pool' });
    hive.appendLog({ kind: 'closing-time-auto-ack', agentId });
    done(true);
    return true;
  });
  ipcMain.handle('app:cancelClosingTime', () => {
    const wrapUpLabel = campShutdown?.label;
    const wrappingUp = closingTime.cancel();
    // A restart still waiting for a merge test has no wrap-up to cancel. Its own cancel mails the Boss.
    cancelCampShutdown('lime', 'the operator cancelled it');
    if (wrappingUp) {
      if (wrapUpLabel === 'shutdown') mailCampBoss(`Camp ${wrapUpLabel} cancelled`, 'The operator cancelled wrap-up.');
      // Cancelling a restart leaves a shutdown still waiting for idle: it has its own Cancel button.
      if (wrapUpLabel !== 'restart' || restartPending.state()?.firedAt) restartPending.cancel('lime', 'wrap-up cancelled');
    }
  });
  poolStallWatch = new PoolStallWatch();
  poolStallMail = new PoolStallMail(toldCausesFile(() => hive.root()));
  poolStartWatch = new StartInFlightWatch((message) => {
    console.warn(`[pool] ${message}`);
    hive.appendLog({ kind: 'pool-start-deadline', message });
  });
  poolWakeRetry = new PoolWakeRetry({
    now: () => Date.now(),
    schedule: (fn, ms) => { setTimeout(fn, ms); },
    retry: () => schedulePoolPass(),
    // A live session of the agent, not a pty whose process has already exited (card 1910).
    hasSession: (agentId) => otherLiveSession(agentId, '', ptyToAgent, livePtyIds()),
    releaseClaim: (agentId, claimId) => {
      // A small-lane batch (card 2195) shares one claim id: every card of it goes back, not just the first found.
      // A card whose done waits in the outbox is finished work: it never goes back to the pool.
      const { cards } = hive.offerCards(agentId, releasableClaimCards(tasksOf(hive.tasks()) as HiveTask[], agentId, claimId));
      for (const card of cards) {
        hive.patchTask(String(card.id), poolClaimReleasePatch() as Partial<HiveTask>);
        hive.appendLog({ kind: 'pool-claim-released', agentId, card: String(card.id) });
      }
      return cards.length > 0;
    },
    sdkSessionLive: (agentId, claimId) => {
      if (!agentSdkScheduler.isRunning(agentId)) return false;
      const batch = (tasksOf(hive.tasks()) as HiveTask[]).filter((t) => t.claimId === claimId);
      if (!batch.length) return false;
      return batch.some((card) => card.status === 'doing' || agentSdkScheduler.wakeCardsOf(agentId).includes(String(card.id)));
    },
    sdkRefused: (agentId, sinceMs) => {
      const f = agentSdkScheduler.lastWakeFailure(agentId);
      return !!f && f.exit === 'refused' && (f.at >= sinceMs || agentSdkScheduler.holdRemainingMs(agentId) > 0);
    }
  });

  hive.onPoolLedgerChange(schedulePoolPass);

  ipcMain.handle('projectFocus:get', () => projectFocusNow());
  ipcMain.handle('projectFocus:set', (_evt, project: unknown) => setProjectFocusByLime(project));
  setInterval(syncProjectFocus, PROJECT_FOCUS_POLL_MS).unref();
  ipcMain.handle('projectSwitches:get', () => projectSwitchesNow());
  ipcMain.handle('projectSwitches:set', (_evt, change: unknown) => setProjectSwitchByLime(change));
  setInterval(syncProjectSwitches, PROJECT_FOCUS_POLL_MS).unref();
  // A worker's done is matched to the card its headless wake ran on (card 1899).
  hive.setWakeCardsOf((id, atMs) => agentSdkScheduler.wakeCardsAt(id, atMs));
  // Releasing an unstarted card: a quota-blocked owner (limitHeld) has no session and will not run it, so it is settled (card 1864).
  hive.setAgentOff((id) => agentOffNow(id));
  hive.setCardEngineBlock((card, engine) => {
    // The Boss holds cards it does not work, so its own limits say nothing about the worker that will run the card.
    const worker = typeof card.assignee === 'string' && card.assignee && !isGodAgent(card.assignee) ? card.assignee : undefined;
    return stepEngineBlock(card, engine, { cfg: readConfig(), nowMs: Date.now(), ...(worker ? { exclusion: exclusionFor(worker, false), role: hive.registry().agents[worker]?.role } : {}) });
  });
  hive.setOwnerQuotaBlocked((id) => {
    const { live, dormant } = limitRosterAgents();
    const entry = [...live, ...dormant].find((a) => a.id === id)?.current;
    if (sdkCreditQuotaBlocked(isAgentSdkAgent(id), creditsLedger)) return true;
    return !!entry && !pendingSwitches.has(id) && !checkpointRestarts.has(id) && quotaBlockedFor(id, entry, Date.now(), exhaustedEngines(Date.now()));
  });
  hive.setPoolOwnerSettled((id) => {
    if (agentOffNow(id)) return true;
    const agent = hive.registry().agents[id];
    const root = hive.root();
    if (!root) return 'the hive root is not set';
    if (!agent) return 'the owner is not a registered agent';
    const dispatchedUntil = explicitWakeDispatches.get(id) ?? 0;
    return poolOwnerBlocker({
      dormant: !!agent.dormant,
      liveSession: !!ptyForAgent(id) || liveSessions.has(id) || spawns.active().includes(id) || toolCalls.active().includes(id) ||
        pendingInstallRelaunch.has(id) || pendingCardCloses.has(id) || Date.now() < dispatchedUntil,
      wakeQueued: existsSync(join(root, 'wake-requests', `${id}.json`)),
      mailWakes: hive.wakingInbox(id).some(mailWakesAgent)
    });
  });

  /** A model change from the panel starts a fresh session; leave it the same handoff note a
   *  limit switch writes, so the work in flight carries over. Call before the old PTY dies. */
  ipcMain.handle('hive:switchHandoff', async (_evt, id: unknown, from: unknown, to: unknown) => {
    if (typeof id !== 'string' || typeof from !== 'string' || typeof to !== 'string') return false;
    const name = hive.registry().agents[id]?.name ?? id;
    await writeHandoff({ id, name }, from, to, undefined, 'manual');
    return true;
  });

  // Card snip-20261207-151431: the queued renderer nudge claims its ids from the same ledger as the watchdog.
  ipcMain.handle('hive:claim-nudge-ids', (_evt, agentId: unknown, ids: unknown, closing: unknown): string[] => {
    if (typeof agentId !== 'string' || !Array.isArray(ids) || !ids.every((id) => typeof id === 'string')) return [];
    return hive.claimNudgeIds(agentId, ids, closing === true);
  });
  ipcMain.handle('hive:release-nudge-ids', (_evt, agentId: unknown, ids: unknown, closing: unknown) => {
    if (typeof agentId !== 'string' || !Array.isArray(ids) || !ids.every((id) => typeof id === 'string')) return;
    hive.releaseNudgeIds(agentId, ids, closing === true);
  });
  ipcMain.handle('hive:wakeMode', (_evt, id: unknown) => (typeof id === 'string' ? wakeModeFor(id) : 'normal'));
  ipcMain.handle('hive:poolClaim', (_evt, id: unknown) => (typeof id === 'string' ? poolClaimOf(id) : undefined));
  // One batched read per renderer tick (card 1896): the nudge loop and the dormant wakes ask once, not once per agent.
  ipcMain.handle('hive:poolIdle', (): PoolIdleReport => poolIdle);
  ipcMain.handle('hive:wakeModes', (_evt, ids: unknown) => wakeModeBatch(ids, (id) => wakeModeFor(id)));
  ipcMain.handle('hive:dormantWakeModes', (_evt, ids: unknown) => wakeModeBatch(ids, (id) => dormantWakeModeFor(id)));

  /** The renderer could not start a worker a wake request named: refile it under .failed/ with
   *  the reason, so the Boss sees a refusal instead of a .done that started nothing. */
  ipcMain.handle('hive:wakeRequestFailed', (_evt, id: unknown, reason: unknown) => {
    if (typeof id !== 'string') return false;
    explicitWakeDispatches.delete(id);
    return hive.failWakeRequest(id, typeof reason === 'string' ? reason : 'the worker could not be started');
  });

  // ─── IPC: full reset (wipe data + config, relaunch into onboarding) ──────────
  ipcMain.handle('app:resetAll', () => {
    setAllowQuit(true);
    // Tear everything down first so nothing writes back into the dirs we wipe.
    try { clearMissionTimers(); } catch (e) { console.error('[reset] clearMissionTimers:', e); }
    try { clearContextTimers(); } catch (e) { console.error('[reset] clearContextTimers:', e); }
    try { stopWebhookDoneObserver(); } catch (e) { console.error('[reset] stopWebhookDoneObserver:', e); }
    try { stopEphemeralWorkerWatcher(); } catch (e) { console.error('[reset] stopWorkerWatcher:', e); }
    try { integrationBroker.stop(); } catch (e) { console.error('[reset] broker.stop:', e); }
    try { hive.stopRouter(); } catch (e) { console.error('[reset] stopRouter:', e); }
    try { hookServer.stop(); } catch (e) { console.error('[reset] hookServer.stop:', e); }
    try { telemetry.stop(); } catch (e) { console.error('[reset] telemetry.stop:', e); }
    try { stopSlackServer(); } catch (e) { console.error('[reset] slack.stop:', e); }
    try { memory.stop(); } catch (e) { console.error('[reset] memory.stop:', e); }
    try { reflector.stop(); } catch (e) { console.error('[reset] reflector.stop:', e); }
    try { persist.close(); } catch (e) { console.error('[reset] persist.close:', e); }
    try { ptyManager.killAll(); } catch (e) { console.error('[reset] killAll:', e); }
    try { hive.removeExposedCodexData(); } catch (e) { console.error('[reset] removeExposedCodexData:', e); }
    // Erase the hive (Michael's + every agent's memory, inboxes, tasks, board,
    // git history) and the semantic-memory palace. Only these harness-created
    // subdirs are removed — never the user's whole harnessHome folder.
    for (const dir of [hive.root(), memory.palacePath()]) {
      if (!dir) continue;
      try { removeTreeSync(dir); }
      catch (e) { console.error('[reset] rm', dir, e); }
    }
    // The roster is the renderer's half of the same state, so it retires with the
    // hive — archived into roster-backups/ rather than deleted, and cleared as the
    // active file so re-selecting this folder later doesn't resurrect agents whose
    // sessions and memory are gone.
    try { roster.archive(); }
    catch (e) { console.error('[reset] roster.archive:', e); }
    // Back to first-run defaults, then relaunch clean so all in-memory services
    // re-bootstrap from scratch and the renderer lands on onboarding.
    resetConfig();
    relaunchCamp({ appImage: process.env.APPIMAGE, args: campArgv, pid: campPid, app, launchAfterExit: launchAppImageAfterExit });
    app.exit(0);
  });

  // ─── IPC: token telemetry (context size from CC transcripts) ────────────────
  // Current context size (tokens) of an agent's LIVE session — the transcript
  // path is learned from the agent's hook payloads (SessionStart fires right at
  // spawn), so this works even when several agents share one cwd. Null until the
  // first hook fires; a known-but-empty transcript reads as 0 so a freshly
  // (re)started session zeroes the gauge instead of leaving a stale value up.
  ipcMain.handle('hive:agentContext', (_evt, agentId: unknown) => {
    if (typeof agentId !== 'string') return null;
    if (liveSessions.get(agentId)?.provider === 'codex') return readCodexContext(agentId);
    const tp = hookServer.transcriptPath(agentId);
    if (!tp) return null;
    return readContextTokens(tp) ?? 0;
  });
  ipcMain.handle('hive:agentContextRead', (_evt, agentId: unknown) => {
    if (typeof agentId !== 'string') return null;
    const tp = hookServer.transcriptPath(agentId);
    if (!tp) return null;
    return readContextReadSince(tp, Date.now() - CONTEXT_READ_WINDOW_MS);
  });

  // ─── IPC: live telemetry (the OTel collector — the locked usage-provider seam) ─
  // The fleet grid + span waterfall (#7B) read these; Lane A's breaker (#6)
  // consumes getAgentUsage in-process via the provider, not over IPC.
  ipcMain.handle('telemetry:usage', (_evt, agentId: unknown) =>
    typeof agentId === 'string' ? telemetry.getAgentUsage(agentId) : null);
  ipcMain.handle('telemetry:spans', (_evt, agentId: unknown) =>
    typeof agentId === 'string' ? telemetry.getSpans(agentId) : []);
  ipcMain.handle('telemetry:snapshot', () => telemetry.snapshot());

  // ─── IPC: circuit-breaker state (Lane A #6 policy → this lane's avatars/meter) ─
  // Lane A's breaker calls this with a BreakerState; we fan it out to the renderer
  // on `control:breakerState`, where the avatar adapter gives it precedence over
  // hook-derived status (#5C looping/zombie). Defined here so the channel exists
  // before Jim's policy lands; he produces, this lane consumes.
  ipcMain.handle('control:setBreakerState', (_evt, state: unknown) => {
    try { liveWebContents()?.send('control:breakerState', state); } catch { /* window tore down */ }
    return { ok: true };
  });

  // ─── IPC: operator control over agents (#7C.1–7C.3) ─────────────────────────
  // All return the agent's fresh control snapshot so the UI can reflect state.
  ipcMain.handle('control:pause', (_evt, agentId: unknown, on: unknown) => {
    if (typeof agentId !== 'string') return null;
    control.pause(agentId, on === true);
    return control.snapshot(agentId);
  });
  ipcMain.handle('control:autoDelivery', (_evt, agentId: unknown, paused: unknown) => {
    if (typeof agentId !== 'string') return null;
    const on = paused === true;
    control.pauseAutoDelivery(agentId, on);
    const current = new Set(readConfig().autoDeliveryPausedAgents ?? []);
    if (on) current.add(agentId); else current.delete(agentId);
    writeConfig({ autoDeliveryPausedAgents: Array.from(current).sort() });
    return control.snapshot(agentId);
  });
  ipcMain.handle('control:resume', (_evt, agentId: unknown) => {
    if (typeof agentId !== 'string') return null;
    control.resume(agentId);
    return control.snapshot(agentId);
  });
  ipcMain.handle('control:gateTool', (_evt, agentId: unknown, tool: unknown, on: unknown) => {
    if (typeof agentId !== 'string' || typeof tool !== 'string') return null;
    control.gateTool(agentId, tool, on === true);
    return control.snapshot(agentId);
  });
  ipcMain.handle('control:steer', (_evt, agentId: unknown, text: unknown) => {
    if (typeof agentId !== 'string' || typeof text !== 'string') return null;
    control.steer(agentId, text);
    // A steer typed into the control strip is a human message. Counted HERE, at
    // the IPC seam, and deliberately not inside control.steer(): closingTime and
    // the voice action layer call that directly, and neither is a person typing.
    analytics.trackMessageSent('steer');
    return control.snapshot(agentId);
  });
  ipcMain.handle('control:halt', (_evt, agentId: unknown) => {
    if (typeof agentId !== 'string') return null;
    control.halt(agentId, 'operator', sessionWork(agentId));
    return control.snapshot(agentId);
  });
  ipcMain.handle('control:unhalt', (_evt, agentId: unknown) => {
    if (typeof agentId !== 'string') return null;
    control.unhalt(agentId);
    return control.snapshot(agentId);
  });
  ipcMain.handle('control:snapshot', (_evt, agentId: unknown) =>
    typeof agentId === 'string' ? control.snapshot(agentId) : null);
  ipcMain.handle('control:flagsSnapshot', (_evt, ids: unknown) =>
    Array.isArray(ids) ? control.flagsSnapshot(ids.filter((id): id is string => typeof id === 'string')) : null);

  // ─── IPC: scheduled missions (recurring auto-dispatch) ──────────────────────
  ipcMain.handle('missions:list', () => readConfig().missions ?? []);
  ipcMain.handle('missions:save', (_evt, missions) => {
    // lastFiredAt is scheduler-owned. The renderer loads missions once and later
    // sends back a STALE array, so a wholesale write would clobber every
    // lastFiredAt the scheduler has stamped since. Merge by id and keep the newer
    // lastFiredAt (almost always the persisted one) so the UI can never erase it.
    const incoming = (Array.isArray(missions) ? missions : []) as ScheduledMission[];
    const persistedById = new Map(
      (readConfig().missions ?? []).map((m) => [m.id, m] as const)
    );
    const merged = incoming.map((m) => {
      const prevLastFired = persistedById.get(m.id)?.lastFiredAt ?? 0;
      const lastFiredAt = Math.max(m.lastFiredAt ?? 0, prevLastFired) || undefined;
      return { ...m, lastFiredAt };
    });
    writeConfig({ missions: merged });
    syncMissions();
    return { ok: true };
  });

  // ─── IPC: full-text search across hive files (board, tasks, memory) ──────────
  ipcMain.handle('hive:textSearch', (_evt, query: unknown) => {
    if (typeof query !== 'string' || !query.trim()) return { ok: false, results: [] };
    const root = hive.root();
    if (!root) return { ok: false, results: [] };
    const q = query.toLowerCase();
    const results: Array<{ source: string; excerpt: string }> = [];
    // Each target file is (path, readable label). agents/<id>/memory.md is expanded below.
    const targets: Array<{ path: string; source: string }> = [
      { path: join(root, 'board.md'), source: 'board.md' },
      { path: join(root, 'tasks.json'), source: 'tasks.json' }
    ];
    const agentsDir = join(root, 'agents');
    if (existsSync(agentsDir)) {
      for (const id of readdirSync(agentsDir)) {
        targets.push({ path: join(agentsDir, id, 'memory.md'), source: `${id}/memory.md` });
      }
    }
    for (const { path, source } of targets) {
      if (!existsSync(path)) continue;
      let hits = 0;
      for (const line of readFileSync(path, 'utf8').split('\n')) {
        if (hits >= 3) break;
        const idx = line.toLowerCase().indexOf(q);
        if (idx === -1) continue;
        // ~40 chars of context on either side of the match.
        const excerpt = line.slice(Math.max(0, idx - 40), idx + q.length + 40).trim();
        results.push({ source, excerpt });
        hits++;
      }
    }
    return { ok: true, results };
  });

  // ─── IPC: GitHub issue ingestion (gh CLI) ────────────────────────────────────
  ipcMain.handle('github:issues', (_evt, cwd: unknown) =>
    typeof cwd === 'string' ? listIssues(cwd) : { ok: false, error: 'no cwd' }
  );

  // ─── IPC: GitHub CI status watcher (gh CLI) ──────────────────────────────────
  ipcMain.handle('github:ciRuns', (_evt, cwd: unknown) =>
    typeof cwd === 'string' ? listCIRuns(cwd) : { ok: false, error: 'no cwd' }
  );

  // ─── IPC: desktop notifications toggle ──────────────────────────────────────
  ipcMain.handle('app:setNotifications', (_evt, val) => writeConfig({ notifications: val === true }));

  // ─── IPC: onboarding reliability — open Settings deep-link + login-item toggle ─
  /** Open a System Settings deep-link (or https URL) in the OS default handler.
   *  Restricted to Settings panes / https so the renderer can't shell arbitrary
   *  schemes. macOS uses `x-apple.systempreferences:`, Windows uses `ms-settings:`
   *  (Linux has no universal settings URI, so the renderer never sends one there).
   *  Used by the onboarding "Permissions & reliability" step. */
  ipcMain.handle('app:openExternal', async (_evt, url: unknown) => {
    if (typeof url !== 'string' || !/^(x-apple\.systempreferences:|ms-settings:|https:\/\/)/.test(url)) {
      return { ok: false, error: 'blocked url' };
    }
    await shell.openExternal(url);
    return { ok: true };
  });
  /** Toggle macOS "Open at Login" — fully programmatic, no permission prompt.
   *  Returns the resulting state so the renderer toggle reflects reality. */
  ipcMain.handle('app:setLoginItem', (_evt, enabled: unknown) => {
    app.setLoginItemSettings({ openAtLogin: enabled === true });
    return app.getLoginItemSettings().openAtLogin;
  });

  // ─── IPC: Slack integration ─────────────────────────────────────────────────
  ipcMain.handle('slack:start', () => startSlackServer());
  /** Stop must survive a restart. Boot re-arms from `slackEnabled`, so stopping
   *  without clearing it silently brought the server back on the next launch —
   *  the user pressed Stop and Slack was live again.
   *
   *  Persist BEFORE tearing down. If the write throws (read-only volume, ENOSPC)
   *  the server is still up and the UI stays truthful; the other order leaves a
   *  dead server that still reads as Connected with the flag set, which is this
   *  same bug again with no error to show for it.
   *
   *  Only this handler clears the flag. changeHome / quit / reset call
   *  `stopSlackServer()` directly and must not: they are lifecycle, not a user
   *  turning the integration off. (Start persists the flag from the renderer, in
   *  `SettingsModal.startSlack`, not here.) */
  ipcMain.handle('slack:stop', () => {
    writeConfig({ slackEnabled: false });
    stopSlackServer();
    return { ok: true };
  });
  /** Current connection state + last Request URL — lets Settings hydrate the
   *  "Connected" badge and re-show the persisted tunnel URL on reopen. */
  ipcMain.handle('slack:status', () => ({ running: slackServer != null, url: lastSlackUrl }));
  /** Absolute path to the bundled reply helper, for the prompt the office worker
   *  runs to post its summary back in-thread. No secret crosses this boundary. */
  ipcMain.handle('slack:replyScriptPath', () => slackReplyScriptPath());
  /** Renderer's immediate "queued" ack into the triggering Slack thread. The bot
   *  token stays in main — only channel/thread/text cross IPC. */
  ipcMain.handle('slack:reply', (_evt, arg: unknown) => {
    const p = (arg ?? {}) as { channel?: unknown; thread_ts?: unknown; text?: unknown };
    const cfg = readConfig();
    // CLAUSE-3 (human: "stop posting into Slack by default"): this is the ONLY
    // app/voice-INITIATED proactive Slack post (the renderer's "queued" ack). It is
    // OFF unless the user opts in via Settings → Slack. The Slack-ORIGIN done-reply
    // round-trip (done-poller) and an agent's own direct /reply are NOT routed
    // through here, so they are unaffected and always stay on.
    if (!cfg.slackProactivePosting) return { ok: false, error: 'app-initiated Slack posting disabled (enable in Settings → Slack)' };
    const botToken = cfg.slackBotToken;
    if (!botToken) return { ok: false, error: 'no bot token' };
    if (typeof p.channel !== 'string' || typeof p.thread_ts !== 'string' || typeof p.text !== 'string') {
      return { ok: false, error: 'channel, thread_ts, text required' };
    }
    // CLAUSE-1 (fix-slack-integration): an app-initiated send must target an
    // EXPLICIT thread — reject a blank/whitespace channel or thread rather than
    // letting it fall through to an implicit destination (the channel root).
    if (!p.channel.trim() || !p.thread_ts.trim()) {
      return { ok: false, error: 'explicit channel + thread_ts required' };
    }
    return postSlackReply({ botToken, channel: p.channel, thread_ts: p.thread_ts, text: p.text });
  });
  ipcMain.handle('slack:setConfig', (_evt, patch: unknown) => {
    const p = (patch ?? {}) as {
      signingSecret?: unknown; botToken?: unknown; channelId?: unknown; port?: unknown; enabled?: unknown;
      proactivePosting?: unknown;
    };
    const next: Partial<HarnessConfig> = {};
    // Trim string fields; an emptied field clears back to undefined.
    if (typeof p.signingSecret === 'string') next.slackSigningSecret = p.signingSecret.trim() || undefined;
    if (typeof p.botToken === 'string') next.slackBotToken = p.botToken.trim() || undefined;
    if (typeof p.channelId === 'string') next.slackChannelId = p.channelId.trim() || undefined;
    if (typeof p.port === 'number' && Number.isFinite(p.port)) next.slackPort = p.port;
    if (typeof p.enabled === 'boolean') next.slackEnabled = p.enabled;
    if (typeof p.proactivePosting === 'boolean') next.slackProactivePosting = p.proactivePosting;
    writeConfig(next);
    // Reconcile the running server: disabling (or clearing the secret) stops it. We
    // deliberately do NOT auto-(re)start here — the user presses Start in Settings
    // to fetch the fresh (ephemeral) tunnel URL.
    const cfg = readConfig();
    if (!cfg.slackEnabled || !cfg.slackSigningSecret) stopSlackServer();
    return { ok: true };
  });

  // ─── IPC: Triggers — context (auto-compact / auto-clear) ────────────────────
  ipcMain.handle('triggers:getContext', () => readConfig().contextTrigger ?? DEFAULT_CONTEXT_TRIGGER);
  ipcMain.handle('triggers:setContext', (_evt, arg: unknown) => {
    const current = readConfig().contextTrigger ?? DEFAULT_CONTEXT_TRIGGER;
    const p = (arg ?? {}) as Partial<ContextTriggerConfig>;
    const next: ContextTriggerConfig = {
      // Pikachu's budget has one writer, setContextLimit: a Triggers edit holding an old copy cannot undo it.
      compact: sanitizeContextRule({ ...p.compact, bossMinContextTokens: undefined }, current.compact),
      clear: sanitizeContextRule(p.clear, current.clear)
    };
    writeConfig({ contextTrigger: next });
    // The timers ARE the setting — a cadence saved but not re-armed would keep
    // firing on the old rhythm until the next boot.
    syncContextTriggers();
    return next;
  });
}

/** The doing cards an agent holds now, for the boot resume's card check. */
export function doingCardIds(agentId: string): string[] {
  return hive.resumableCardIds(agentId);
}

/** How much of cost-ledger.jsonl the first resumed turn reads for the session's last row before the restart. */
export const BOOT_RESUME_LEDGER_TAIL_BYTES = 4 * 1024 * 1024;

export function costLedgerTail(): LedgerRow[] {
  const root = hive.root();
  const text = root ? readTailText(join(root, 'cost-ledger.jsonl'), BOOT_RESUME_LEDGER_TAIL_BYTES) ?? '' : '';
  const rows: LedgerRow[] = [];
  for (const line of text.split('\n')) {
    try { const r = JSON.parse(line) as LedgerRow; if (r && typeof r.agent_id === 'string' && typeof r.ts === 'number') rows.push({ ...r, agent_id: currentAgentId(root, r.agent_id) }); } catch { /* partial first line */ }
  }
  return rows;
}

/** A restart fallback starts fresh from a handoff.md; one already waiting is kept. */
export async function ensureRestartHandoff(agentId: string, record: RestartResumeRow): Promise<void> {
  const root = hive.root();
  if (!root || existsSync(join(root, 'agents', agentId, 'handoff.md'))) return;
  const label = entryLabel({ provider: record.engine as AgentProvider, ...(record.model ? { model: record.model } : {}) });
  await writeHandoff({ id: agentId, name: hive.registry().agents[agentId]?.name ?? agentId }, label, label, undefined, 'restart', { provider: record.engine as AgentProvider, cwd: record.cwd });
}

export let bootResume!: BootResume;

/** Merges, builds and spawns under way, which a restart waits for. */
const campSettling = (): string[] => {
  const root = hive.root();
  return root ? campMaintenanceBlockers(root, { spawning: spawns.active() }) : ['No hive root.'];
};

const runningBuild = () => ({
  platform: process.platform, packaged: app.isPackaged, appImage: process.env.APPIMAGE,
  installDir: campInstallDir, oldSha: readCampBuildSha(app.getAppPath())
});

/** The one owner of a restart Camp asked for itself, from the request to the quit (campRestartRequest.ts). */
export const campRestarts = createCampRestarts({
  precheck: () => (closingTime.isActive() ? { ok: false, error: 'Camp is already closing.' } : campRestartPrecheck(runningBuild())),
  blockers: (by) => campWorkerBlockers(by, restartResumer.resumable()).concat(campSettling()),
  hold: () => hive.holdGateDrain('restart'),
  release: () => hive.releaseGateDrain('restart'),
  gate: () => hive.batchGateRun,
  takeMarker: () => {
    const release = beginCampActivity(hive.root() as string, 'restart');
    process.once('exit', release);
    return () => { process.removeListener('exit', release); release(); };
  },
  settling: campSettling,
  resumable: () => restartResumer.resumable(),
  startWrapUp: (resumable) => {
    todoNudger.cancelAll();
    const started = closingTime.start('restart', { resumable });
    if (!started.ok) return { ok: false, error: started.error ?? 'Wrap-up could not start.' };
    setCampShutdown({ label: 'restart', complete: () => campRestarts.complete(), cancel: () => {} });
    return { ok: true };
  },
  endWrapUp: () => {
    if (campShutdown?.label === 'restart') setCampShutdown(undefined);
    closingTime.cancel(true);
  },
  drainTools: (startedAtMs, isCancelled, waited) => restartResumer.drainTools(startedAtMs, isCancelled, waited),
  fire: (isCancelled) => {
    const weekly = weeklyModelCheckPaths();
    return new CampRestartController({
      ...runningBuild(), args: campArgv,
      weeklyModelCheck: existsSync(weekly.pending) && existsSync(weekly.launcher),
      getBlockers: () => [],
      startWatchdog: (payload) => startCampRestartWatchdog(payload, hive.root() as string),
      teardownAndQuit,
      setQuitting: (quitting) => { hive.quitting = quitting; },
      writeResumeRecord: (meta) => { restartResumer.write(meta); },
      isCancelled
    }).request({});
  },
  shutdownPending: () => !!restartPending.state() || campShutdown?.label === 'shutdown',
  externalPending: () => hive.gateDrainHolds.has('external'),
  publish: (state) => campWrapUp.restart(state?.phase),
  log: (row) => hive.appendLog(row as Parameters<typeof hive.appendLog>[0]),
  mailBoss: mailCampBoss
});

/** Restart on current.AppImage once the running merge test ends; `sender` itself never counts as mid-step. */
export function restartCampNow(sender: string, request: CampRestartRequest): Promise<RestartResult> {
  if (!hive.root() || allowQuit) return Promise.resolve({ ok: false, error: 'Camp is already closing.' });
  return campRestarts.request(sender, { force: request.force });
}

/** Wrap up and quit Camp: the restart's wrap-up, then teardown, and no second process starts. Same blockers and
 *  release as a restart; a shutdown needs no AppImage, so nothing is prechecked. */
export function shutdownCampNow(sender: string, request: CampRestartRequest, floorIdle = false, atRest: ReadonlySet<string> = new Set()): RestartResult {
  const root = hive.root();
  const refused = shutdownRefusal({ restart: campRestarts.current(), external: hive.gateDrainHolds.has('external') });
  if (refused) return { ok: false, error: refused };
  if (!root || allowQuit || closingTime.isActive()) return { ok: false, error: 'Camp is already closing.' };
  const maintenanceBlockers = (): string[] => campMaintenanceBlockers(root, { spawning: spawns.active() });
  const blockers = request.force ? [] : [...campWorkerBlockers(sender, atRest), ...maintenanceBlockers()];
  if (blockers.length) return { ok: false, error: blockers.join(' '), busy: true };
  const release = beginCampActivity(root, 'restart');
  todoNudger.cancelAll();
  if (!request.force) shutdownGate.hold();
  const started = closingTime.start('shutdown');
  if (!started.ok) { release(); shutdownGate.release(); return { ok: false, error: started.error ?? 'Wrap-up could not start.' }; }
  process.once('exit', release);
  let cancelled = false;
  setCampShutdown({
    label: 'shutdown',
    complete: async () => {
      await shutdownGate.drain(request.force === true, () => cancelled);
      if (cancelled) return { ok: false, error: 'Camp shutdown cancelled.' };
      const late = request.force ? [] : maintenanceBlockers();
      if (late.length) return { ok: false, error: late.join(' ') };
      hive.appendLog({ kind: 'camp-shutdown', by: sender, floorIdle });
      teardownAndQuit('close');
      return { ok: true };
    },
    cancel: () => { cancelled = true; process.removeListener('exit', release); release(); shutdownGate.release(); }
  });
  return { ok: true };
}

export function mergeOnlyOn(): boolean { return readConfig().mergeOnly === true; }

/** True when merge-only holds every open card of a dormant agent and no mail wakes it. */
export function mergeOnlyHoldsAgent(agentId: string): boolean {
  return mergeOnlyOn() && mergeOnlyHoldsWake(true, { live: false, hasMail: hive.wakingInbox(agentId).some(mailWakesAgent), cards: hive.offerCards(agentId, openCards(agentId, wakeModeTasks())).cards });
}

/** Lime's own switch, from the desktop banner or the phone page. */
export function setMergeOnlyByLime(on: boolean): void { setMergeOnly(on, 'lime'); }

function broadcastMergeOnly(on: boolean): void {
  for (const w of allWindows) {
    try { if (!w.isDestroyed()) w.webContents.send('hive:mergeOnly', on); } catch { /* window closing */ }
  }
}

/** A direct edit of config.json is a supported way to switch the mode: on a tick, when the
 *  hive-root mirror (the Boss's floor view) disagrees with config, bring it and the windows into step.
 *  Returns true when it had to. */
export function reconcileMergeOnly(): boolean {
  const root = hive.root();
  if (!root) return false;
  const on = mergeOnlyOn();
  if (on === readMergeOnly(root)) return false;
  try { syncMergeOnlyFile(root, on); } catch (e) { console.error('[merge-only] sync failed:', e); return false; }
  hive.appendLog({ kind: 'merge-only-synced', on, by: 'config' });
  broadcastMergeOnly(on);
  if (!on) todoNudger.cardsChanged();
  schedulePoolPass();
  return true;
}

/** Flips merge-only: persists it, mirrors it into the hive root for the Boss's floor view, logs it, and tells every window. */
export function setMergeOnly(on: boolean, by: string): void {
  if (on === mergeOnlyOn()) return;
  writeConfig({ mergeOnly: on });
  const root = hive.root();
  if (root) { try { publishMergeOnly(root, on); } catch (e) { console.error('[merge-only] publish failed:', e); } }
  hive.appendLog({ kind: 'merge-only', on, by });
  broadcastMergeOnly(on);
  if (!on) todoNudger.cardsChanged();
  schedulePoolPass();
}

export function setRestartPending(by: string, kind: RestartPendingKind): RestartResult {
  const refused = shutdownRefusal({ restart: campRestarts.current(), external: hive.gateDrainHolds.has('external') });
  if (refused) return { ok: false, error: refused };
  if (!hive.root() || allowQuit || closingTime.isActive()) return { ok: false, error: 'Camp is already closing.' };
  const set = restartPending.set(by, tasksOf(hive.tasks()) as NudgeCard[], currentFloorWork(), kind);
  if (!set.ok) return set;
  // On an idle floor the switch has already fired, and a refused fire leaves nothing to hold for.
  if (restartPending.state()) shutdownGate.hold();
  // A quiet floor sends no hook event, so the request starts its own check.
  checkRestartPending();
  return { ok: true };
}

/** Who is still working, for the idle check and the banner. Maintenance is read only
 *  once nobody is: the autobuild lock check spawns flock. */
export function currentFloorWork(): FloorWork {
  const root = hive.root();
  const reg = hive.registry();
  const tasks = tasksOf(hive.tasks()) as NudgeCard[];
  const now = Date.now();
  const ptyLive: FloorLive[] = ptyManager.list().flatMap(({ id, pid, lastOutputAt }) => {
    const agentId = ptyToAgent.get(id);
    return agentId && pid && isAlive(pid)
      ? [{ agentId, idle: agentAtRest(agentId, tasks), quietMs: todoNudger.quietMs(agentId, now), outputQuietMs: Math.max(0, now - lastOutputAt) }]
      : [];
  });
  // A headless SDK wake in flight is a turn in progress, though it has no PTY.
  const live = withRunningSdkWakes(ptyLive, Object.keys(reg.agents), (id) => agentSdkScheduler.isRunning(id));
  // An idle agent is between turns, so a count its engine never closed is stale.
  const busy = new Set(live.filter((l) => !l.idle).map((l) => l.agentId));
  const inToolCall = toolCalls.calls(now).filter((c) => busy.has(c.agentId));
  const work = floorWork({
    live, bossId: reg.godId ?? null, tasks, agents: reg.agents, inToolCall, unityRuns: unityBroker.activeRuns(), maintenance: []
  });
  const gates = hive.runningGates().map((r) => r.branch);
  if (work.working.length || work.inToolCall.length) return { ...work, gates };
  let maintenance: string[];
  try {
    maintenance = root ? campMaintenanceBlockers(root, { spawning: spawns.active(), wrapUp: closingTime.isActive(), gates }) : ['No hive root.'];
  } catch (e) { maintenance = [String(e)]; }
  return { ...work, maintenance, gates };
}

/** A pending restart ends the sessions of agents parked at their prompt with only todo cards;
 *  their cards start after the restart. */
export function parkQuietSessions(work: FloorWork): void {
  for (const agentId of work.parked ?? []) {
    const ptyId = ptyForAgent(agentId);
    if (!ptyId) continue;
    try { ptyManager.kill(ptyId, { caller: 'pool', reason: 'pool cleanup of a session' }); } catch { /* already gone */ }
    teardownPty(ptyId, { dormant: true, caller: 'teardown-dormant:pool-reclaim', reason: 'pool reclaimed the slot' });
    hive.appendLog({ kind: 'restart-pending-parked', agentId });
  }
}

export const RESTART_PENDING_CHECK_MS = 1_000;
export const RESTART_PENDING_RECHECK_MS = 15_000;
export let restartPendingTimer: ReturnType<typeof setTimeout> | undefined;
/** Hook events come in bursts and each check reads tasks.json: coalesce them. */
export function checkRestartPending(): void {
  if (!restartPending.state() || restartPendingTimer) return;
  restartPendingTimer = setTimeout(() => {
    restartPendingTimer = undefined;
    try { const work = currentFloorWork(); parkQuietSessions({ ...work, parked: parkedToEnd(restartPending.state(), work) }); restartPending.check(work); } catch (e) { console.error('[restart-pending] check failed:', e); }
    // Neither a quiet agent nor a merge test that ends sends a hook event: look again until the switch fires.
    const state = restartPending.state();
    if (state && !state.firedAt) restartPendingTimer = setTimeout(() => { restartPendingTimer = undefined; checkRestartPending(); }, RESTART_PENDING_RECHECK_MS);
  }, RESTART_PENDING_CHECK_MS);
}

export function sendCampWrapUp(state: CampWrapUp | null): void {
  for (const w of allWindows) {
    try { if (!w.isDestroyed()) w.webContents.send('hive:campWrapUp', state); } catch { /* window closing */ }
  }
}

export function sendRestartPending(state: RestartPendingState | null): void {
  for (const w of allWindows) {
    try { if (!w.isDestroyed()) w.webContents.send('hive:restartPending', state); } catch { /* window closing */ }
  }
}

export function outboxHasUnsent(id: string): boolean {
  const root = hive.root();
  if (!root) return false;
  try { return readdirSync(join(root, 'agents', id, 'outbox')).some((f) => f.endsWith('.json')); } catch { return false; }
}

/** Whether a worker can still answer the wrap-up brief. Frozen = mid-turn (not at its
 *  prompt) yet silent past the stall window; STALLED = the standup's stalled rule. */
export function closingWorkerStatus(id: string): WorkerStatus {
  const row = ((hive.fleet() as { agents?: Array<{ id?: string; lastActiveSecAgo?: number | null }> } | null)?.agents ?? []).find((a) => a.id === id);
  const silentSecAgo = typeof row?.lastActiveSecAgo === 'number' ? row.lastActiveSecAgo : undefined;
  const ptyId = ptyForAgent(id);
  const pid = ptyId ? ptyManager.list().find((p) => p.id === ptyId)?.pid : undefined;
  const session = liveSessions.get(id);
  const observation = { silentSecAgo, provider: session?.provider, idle: todoNudger.isIdle(id), unsentOutbox: outboxHasUnsent(id) };
  if (!session || !pid || !isAlive(pid)) return { canAnswer: false, dead: true, reason: 'no live process', ...observation };
  const cwd = session.cwd ? statSync(session.cwd, { throwIfNoEntry: false }) : undefined;
  if (!cwd?.isDirectory()) return { canAnswer: false, dead: true, reason: 'invalid working directory (cwd)', ...observation };
  if (limitWaits.has(id)) return { canAnswer: false, reason: 'out of usage quota', ...observation };
  const stallSec = liveTimings().stallAfterMs / 1000;
  if (stalledAgents(hive.fleet(), hive.tasks(), stallSec, Date.now(), (c) => hive.heldOff(c)).has(id)) return { canAnswer: false, stalled: true, reason: 'STALLED', ...observation };
  if (silentSecAgo !== undefined && silentSecAgo > stallSec && !todoNudger.isIdle(id)) return { canAnswer: false, frozen: true, reason: 'frozen', ...observation };
  return { canAnswer: true, ...observation };
}

/** Closing time puts workers with nothing to save (closingTime.ts) to sleep before the
 *  Boss's brief, so none spends a turn on its last card's context only to ACK. The renderer answers
 *  each request; one it refuses (a draft or queued message) gets the brief as usual. */
export const pendingIdleParks = new Map<string, (parked: boolean) => void>();
export const IDLE_PARK_WAIT_MS = 3_000;

export function idleParkable(agentId: string): boolean {
  const f = todoNudgeFacts(agentId);
  return f.eligible && !!f.canClose && nothingToSave({
    idle: todoNudger.isIdle(agentId),
    doingCards: f.cards.filter(holdsWorker).length,
    unsentOutbox: !!f.hasWork
  });
}

export async function parkIdleWorkers(): Promise<string[]> {
  const wc = liveWebContents();
  if (!wc) return [];
  const ids = [...new Set(ptyToAgent.values())].filter(idleParkable);
  const parked = await Promise.all(ids.map((agentId) => new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => { pendingIdleParks.delete(agentId); resolve(false); }, IDLE_PARK_WAIT_MS);
    pendingIdleParks.set(agentId, (ok) => { clearTimeout(timer); pendingIdleParks.delete(agentId); resolve(ok); });
    try { wc.send('hive:idleParkDue', { agentId }); } catch { pendingIdleParks.get(agentId)?.(false); }
  })));
  return ids.filter((_, i) => parked[i]);
}
export let wakeTasksCache: { key: string; tasks: NudgeCard[] } | null = null;
export function wakeModeTasks(): NudgeCard[] {
  const root = hive.root();
  if (!root) return [];
  let key = `${root}:missing`;
  try {
    const s = statSync(join(root, 'tasks.json'));
    key = `${root}:${s.mtimeMs}:${s.size}:${s.ino}`;
  } catch { /* missing */ }
  if (wakeTasksCache?.key === key) return wakeTasksCache.tasks;
  const tasks = tasksOf(hive.tasks()) as NudgeCard[];
  wakeTasksCache = { key, tasks };
  return tasks;
}

/** closingTime's wake mode, plus 'skip' while a worker closes for a new card first. The pool pass passes
 *  `forPoolClaim`: a worker with nothing to wake for is still free for another card. */
export function wakeModeFor(agentId: string, forPoolClaim = false): ReturnType<typeof closingTime.wakeMode> {
  const mode = closingTime.wakeMode(agentId);
  if (mode === 'normal' && turnsHeld() && holdsDormantWake(restartPending.state(), {
    live: !!ptyForAgent(agentId),
    hasMail: hive.wakingInbox(agentId).some(mailWakesAgent),
    cards: openCards(agentId, wakeModeTasks())
  })) return 'skip';
  if (mode === 'normal' && mergeOnlyOn() && mergeOnlyHoldsWake(true, {
    live: !!ptyForAgent(agentId), hasMail: hive.wakingInbox(agentId).some(mailWakesAgent), cards: hive.offerCards(agentId, openCards(agentId, wakeModeTasks())).cards
  })) return 'skip';
  // All its open cards are of projects that are off, and no other mail waits.
  if (!forPoolClaim && mode === 'normal' && hive.heldOffCards(agentId).length && !hive.wakingInbox(agentId).some(mailWakesAgent) &&
      !openCards(agentId, wakeModeTasks()).some((c) => !hive.heldOff(c))) return 'skip';
  const cardId = mode === 'normal' ? forCardOf(agentId)?.id : undefined;
  if (mode === 'normal' && crashTracker.held(agentId)) return 'skip';
  if (mode === 'normal' && jailRefusals.held(agentId, cardId)) return 'skip';
  if (mode === 'normal' && hive.cloneRefusalHeld(agentId, cardId)) return 'skip';
  return mode === 'normal' && todoNudger.holdMail(agentId) ? 'skip' : mode;
}

/** The window's mode for waking a dormant worker: also 'skip' when its own cards hold no work, every one's done
 *  still waiting in its outbox, and no mail waits. Only this wake asks: the worker stays free for the pool. */
export function dormantWakeModeFor(agentId: string): ReturnType<typeof wakeModeFor> {
  const mode = wakeModeFor(agentId);
  return mode === 'normal' && !hive.ownWorkReason(agentId, wakeModeTasks(), hive.inbox(agentId)) ? 'skip' : mode;
}

export let poolStallWatch!: PoolStallWatch;
export let poolStallMail!: PoolStallMail;
const warnedNotInPool = new Set<string>();
export let poolStartWatch!: StartInFlightWatch;

const requestPoolPass = oneRunPerTurn(() => {
  try { migratePoolConfig(); } catch (e) { reportPoolFault('moving the pool project lists over', e); }
  runPoolPass();
}, (error) => reportPoolFault('the pool assignment pass', error));

/** A failure that stops cards from starting goes to the Boss, with the same quiet interval as any other cause. */
function reportPoolFault(what: string, error: unknown): void {
  console.error(`[pool] ${what} failed:`, error);
  try {
    let raw: unknown;
    // An unreadable config may be what failed.
    try { raw = readConfig().poolAssignment?.unservableRepeatHours; } catch { /* the default interval */ }
    const repeatMs = unservableRepeat(raw).ms;
    const now = Date.now();
    const due = poolStallMail.due([{ cause: `${what} failed`, cards: [] }], now, repeatMs);
    if (!due.length) return;
    const why = error instanceof Error ? error.message : String(error);
    mailCampBoss(`Pool fault: ${what} failed`, `Cards may not start until this is fixed. The error: ${why}`, { bossKind: 'pool-stalled' });
    poolStallMail.markTold(due, now, repeatMs);
    hive.appendLog({ kind: 'pool-fault', what, error: why } as Parameters<typeof hive.appendLog>[0]);
  } catch (e) {
    console.error('[pool] reporting the failure failed:', e);
  }
}

/** Waits for a readable projects.json: without the registered names the old lists cannot be carried over. */
function migratePoolConfig(): void {
  const root = hive.root();
  const registered = root ? projectNames(root) : undefined;
  if (!registered) return;
  const done = migratePoolProjects(readConfig().poolAssignment, hive.registry().agents, registered);
  if (!done) return;
  keepConfigCopy();
  writeConfig({ poolAssignment: done.poolAssignment });
  hive.appendLog({ kind: 'pool-projects-migrated', excluded: done.excluded } as Parameters<typeof hive.appendLog>[0]);
}

/** Keeps config.json as it was beside it, for a rollback to older code that reads only lists. Never overwrites a copy. */
function keepConfigCopy(): void {
  const file = configPath();
  const before = readFileSync(file, 'utf8');
  for (let n = 0; ; n++) {
    const copy = `${file}.before-pool-projects${n ? `.${n}` : ''}`;
    if (!existsSync(copy)) return copyFileSync(file, copy, constants.COPYFILE_EXCL);
    if (readFileSync(copy, 'utf8') === before) return;
  }
}

/** Side work: an unreadable or unwritable file costs at most a repeated mail. */
function toldCausesFile(root: () => string | null): ToldCauses {
  const path = (): string => join(root() ?? '', 'pool-unservable-told.json');
  return {
    load: () => {
      try {
        const told: unknown = JSON.parse(readFileSync(path(), 'utf8'));
        return told && typeof told === 'object' && !Array.isArray(told)
          ? Object.fromEntries(Object.entries(told).filter((e): e is [string, number] => typeof e[1] === 'number'))
          : {};
      } catch { return {}; }
    },
    save: (told) => {
      if (!root()) return;
      try { writeFileSync(path(), JSON.stringify(told)); } catch (e) { console.error('[pool] saving told causes failed:', e); }
    }
  };
}

export function schedulePoolPass(): void {
  requestPoolPass();
}

/** Ids of the ptys with a running process, as ptyManager sees them. */
export function livePtyIds(): Set<string> {
  return new Set(ptyManager.list().map((p) => p.id));
}

export function poolOwnerHasSession(id: string): boolean {
  const dispatchedUntil = explicitWakeDispatches.get(id) ?? 0;
  return otherLiveSession(id, '', ptyToAgent, livePtyIds()) || liveSessions.has(id) || spawns.active().includes(id) || toolCalls.active().includes(id) ||
    pendingInstallRelaunch.has(id) || limitHeld(id) || pendingCardCloses.has(id) || Date.now() < dispatchedUntil;
}

/** Why a pooled launch is refused now: the words for the log and the typed code the claim handling reads (card 1910). */
export function poolWakeError(opts: AgentSpawnOptions): { reason: string; code: string } | undefined {
  if (opts.poolClaimId === undefined) return;
  const id = opts.hive?.id;
  if (!id) return { reason: 'Pooled wake needs a registered worker.', code: 'other' };
  const a = hive.registry().agents[id];
  const snap = control.snapshot(id);
  const next = nextOpenCard(id) as HiveTask | undefined;
  const refusal = poolWakeRefusal({
    agentKnown: !!a, archived: a?.archived, inRestorable: rosterIdsOf(roster.read()?.restorable).includes(id),
    hasPty: otherLiveSession(id, opts.id, ptyToAgent, livePtyIds()), closing: closingTime.isActive(), restartPending: turnsHeld(),
    onHold: !!a?.onHold, paused: snap.paused, halted: snap.halted, autoDeliveryPaused: snap.autoDeliveryPaused,
    limitHeld: limitHeld(id), breakerLevel: breaker.levelFor(id), wakeMode: wakeModeFor(id),
    nextAssignment: next?.assignment, nextClaimMatches: !!next && next.claimId === opts.poolClaimId,
    nextHeldAnswer: !!next?.heldAnswer, nextBacklogged: !!next?.backloggedAt, nextSuperseded: !!next?.supersededBy,
    nextOpenAsk: Array.isArray(next?.humanQA) && next.humanQA.some(isOpenAsk)
  });
  if (refusal) return { reason: `The pooled wake is no longer ready (${refusal.reason}). Camp will check again on its next wake pass.`, code: refusal.code };
}

/** Refused pooled wakes (cards 1895, 1898): the claim goes back to the pool, and the hold and the retry
 *  pass follow only when a release happened. */
export let poolWakeRetry!: PoolWakeRetry;

export const PROJECT_FOCUS_POLL_MS = 5_000;
export const FOCUS_SET_BY_LIME = 'lime';
export let lastProjectFocus: string | null | undefined;

/** The saved focus for the title bar and the phone page; null until it can be read. */
export function projectFocusNow(): ProjectFocusState | null {
  const root = hive.root();
  const state = projectFocusState(root, getValidProjects);
  if (!root || !state?.focus) return state;
  try {
    const workers = readConfig().poolAssignment?.workers ?? {};
    const switches = readProjectSwitches(root);
    if (state.focus && (switches.holdAll || switches.off.includes(state.focus))) return { ...state, note: `${state.focus} is off` };
    // No pool configured: the focus still orders the Boss's work, and there is no worker to miss.
    if (!Object.keys(workers).length) return state;
    const reg = hive.registry();
    const note = unservedProjectNote(state.focus, configuredPoolWorkers(readConfig().poolAssignment, reg.agents, reg.godId).configured, (p) => projectProblem(root, p));
    return note ? { ...state, note } : state;
  } catch (e) {
    console.error('[pool] focus note failed:', e);
    return state;
  }
}

function projectProblem(root: string, project: string): string | undefined {
  const entry = projectEntry(root, project);
  return entry.ok ? undefined : entry.error;
}

/** Lime's own focus change, from the title bar or the phone page; null clears it. */
export function setProjectFocusByLime(project: unknown): { ok: boolean; error?: string } {
  const root = hive.root();
  if (!root) return { ok: false, error: 'no hive root' };
  const check = validateProjectFocus(project, getValidProjects(root));
  if (!check.ok) return check;
  syncProjectFocus(); // a change in the first seconds after a start still has a previous value to log
  try { writeProjectFocus(root, check.project, FOCUS_SET_BY_LIME); }
  catch (e) { return { ok: false, error: `Focus not saved: ${e instanceof Error ? e.message : String(e)}` }; }
  syncProjectFocus();
  return { ok: true };
}

/** Logs a focus change (from the window, the phone or the Boss tool) and re-runs the pool so it applies at once. */
export function syncProjectFocus(): void {
  const root = hive.root();
  if (!root) return;
  const focus = readProjectFocus(root);
  if (lastProjectFocus !== undefined && focus !== lastProjectFocus) {
    hive.appendLog({ kind: 'project-focus', project: focus, previous: lastProjectFocus });
    schedulePoolPass();
  }
  lastProjectFocus = focus;
}

let lastProjectSwitches: ProjectSwitches | undefined;

export function projectSwitchesNow(): ProjectSwitchState | null {
  const root = hive.root();
  return root ? projectSwitchState(root, getValidProjects(root)) : null;
}

/** Lime's own switch, from the title bar or the phone page. No agent tool reaches it. */
export function setProjectSwitchByLime(change: unknown): { ok: boolean; error?: string } {
  const root = hive.root();
  if (!root) return { ok: false, error: 'no hive root' };
  syncProjectSwitches(); // a change in the first seconds after a start still has a previous value to log
  try {
    const set = writeProjectSwitches(root, change, getValidProjects(root), 'lime');
    if ('error' in set) return { ok: false, error: set.error };
  } catch (e) { return { ok: false, error: `Switch not saved: ${e instanceof Error ? e.message : String(e)}` }; }
  syncProjectSwitches();
  return { ok: true };
}

/** Logs a change of the switches and starts whatever it released. */
export function syncProjectSwitches(): void {
  const root = hive.root();
  if (!root) return;
  const now = readProjectSwitches(root);
  const before = lastProjectSwitches;
  lastProjectSwitches = now;
  if (before ? JSON.stringify(before) === JSON.stringify(now) : !now.fault) return;
  hive.appendLog({ kind: 'project-switches', off: [...now.off], previous: before ? [...before.off] : null, ...(now.fault ? { fault: now.fault, holdAll: !!now.holdAll } : {}) });
  hive.rebaseWaitsOnSwitchChange(before, now);
  if (!before) return;
  schedulePoolPass();
  todoNudger.cardsChanged();
  void testsCheckpoint.resumeHeld();
  void designReview.resumePending(tasksOf(hive.tasks())).catch((e) => console.error('[design-review]', e));
  hive.routeOnce();
}

/** Last pacer state runPoolPass logged, so the log gets one row per change rather than one per pass. */
let claudePacerHeld = false;

let poolIdle: PoolIdleReport = EMPTY_IDLE_REPORT;

/** Sends the window the idle reasons when they change. */
function sendPoolIdle(report: PoolIdleReport): void {
  if (JSON.stringify(report) === JSON.stringify(poolIdle)) return;
  poolIdle = report;
  try { liveWebContents()?.send('hive:poolIdle', report); } catch { /* window torn down */ }
}

/** Side work: a failure here is logged and never stops the pool pass. */
function publishPoolIdle(cards: readonly HiveTask[], state: PoolState, skipped: Record<string, 'pinned' | 'keptRunning'>, claimed?: string): void {
  try {
    sendPoolIdle(poolIdleReport(cards, state, { skipped, claimed }));
  } catch (e) {
    console.error('[pool] idle reasons failed:', e);
  }
}

/** An exhausted engine as a reason; a placeholder reset (awaiting restoration) shows no time. */
function spentReason(engine: EngineId, exhaustion: ExhaustionMap, now: number): IdleReason {
  const untilMs = exhaustion[engine]?.untilMs;
  return { code: 'quota', provider: engine, ...(untilMs !== undefined && untilMs - now > 60_000 ? { untilMs } : {}) };
}

/** What limitHeld means for this worker: a model wait, a usage limit, or Camp switching its model. */
function poolQuotaReason(id: string): IdleReason {
  const wait = limitWaits.snapshot()[id];
  if (!wait) return { code: 'switching' };
  if (wait.reason === HARD_MODEL_WAIT) return { code: 'hardWait' };
  if (wait.reason === CARD_ENGINE_WAIT) return { code: 'cardWait' };
  if (wait.provider === 'antigravity' && agySignedOut()) return { code: 'agySignedOut' };
  if (wait.provider === 'unknown') return { code: 'limit' };
  const untilMs = wait.resetAtMs;
  return { code: 'quota', provider: wait.provider, ...(untilMs !== undefined && untilMs > Date.now() ? { untilMs } : {}) };
}

export function runPoolPass(): void {
  const root = hive.root();
  const cfg = readConfig();
  const settings = cfg.poolAssignment;
  if (!root) {
    poolStallWatch.reset();
    sendPoolIdle(EMPTY_IDLE_REPORT);
    return;
  }
  const reg0 = hive.registry();
  const missing = notInPool(reg0.agents, settings?.workers ?? {}, reg0.godId);
  for (const id of missing) {
    if (warnedNotInPool.has(id)) continue;
    warnedNotInPool.add(id);
    console.warn(`[pool] ${id}:notInPool`);
    hive.appendLog({ kind: 'pool-stalled', message: `pool diagnostic: ${id}:notInPool`, reason: `${id}:notInPool` } as Parameters<typeof hive.appendLog>[0]);
  }
  hive.reclaimUnavailablePoolCards();
  void hive.liftDirtyWaits().catch((e) => reportPoolFault('lifting dirty-worktree waits', e));
  void hive.liftBranchHeldWaits().catch((e) => reportPoolFault('lifting branch-held waits', e));
  void hive.sweepBranchReleases().catch((e) => reportPoolFault('freeing released branches', e));
  void hive.liftLowDiskWaits().catch((e) => reportPoolFault('lifting low-disk waits', e));
  // Card 5567: a waiting pool card holding a passed review is closed (landed) or cleared before the pool plans (runs synchronously).
  void hive.settleStalePassedReviews().catch((e) => reportPoolFault('settling passed reviews', e));
  const cards = tasksOf(hive.tasks()) as HiveTask[];
  const queued = cards.filter((card) => card.status === 'todo' && queuedPoolCard(card) && !hive.heldOff(card));
  const reg = hive.registry();
  poolWakeRetry.prune((id) => !!reg.agents[id] && !reg.agents[id].archived);
  const rosterSnapshot = roster.read();
  const rosterWorkers = limitRosterAgents();
  const restorable = new Map(rosterWorkers.dormant.map((view) => [view.id, view]));
  const liveViews = new Map(rosterWorkers.live.map((view) => [view.id, view]));
  const rosterLive = new Set(rosterWorkers.live.map((view) => view.id));
  const keepRunning = new Set([...rosterSnapshot?.agents ?? [], ...rosterSnapshot?.restorable ?? []]
    .flatMap((row) => {
      const agent = row as { id?: unknown; keepRunning?: unknown } | null;
      return agent?.keepRunning === true && typeof agent.id === 'string' ? [agent.id] : [];
    }));
  const now = Date.now();
  const exhaustion = exhaustedEngines(now);
  const readings = engineReadings(now);
  const thresholds = getEngineThresholds(cfg);
  const weekly = engineWindows().claude[1];
  const pacer = claudePacerVerdict(weekly ? { percent: weekly.percent, ...(weekly.resetsAtMs !== undefined ? { resetsAtMs: weekly.resetsAtMs } : {}) } : undefined, now, cfg.claudePacer);
  if (pacer.hold !== claudePacerHeld) {
    claudePacerHeld = pacer.hold;
    hive.appendLog({ kind: 'claude-pacer', hold: pacer.hold, ...(weekly ? { percent: weekly.percent } : {}), ...(pacer.allowedPercent !== undefined ? { allowedPercent: Math.round(pacer.allowedPercent) } : {}), ...(pacer.reason ? { reason: pacer.reason } : {}) });
  }
  const skipped: Record<string, 'pinned' | 'keptRunning'> = {};
  const absent = new Set<string>();
  const doneHeld = (id: string, cardId: string): boolean => hive.doneHeld(id, cardId);
  const state: PoolState = {
    focus: readProjectFocus(root),
    closingTime: allowQuit || closingTime.isActive(),
    restartPending: turnsHeld(),
    doneHeld,
    mergeOnly: mergeOnlyOn(),
    switchedOff: (card) => hive.heldOff(card),
    onMergeOnlySkip: (cardId) => hive.noteMergeOnlySkip(cardId, 'pool-claim'),
    notInPool: missing,
    ...(() => {
      const { configured, problems, repeatMs } = configuredPoolWorkers(settings, reg.agents, reg.godId, projectNames(root));
      return { configured, configProblems: problems, repeatMs };
    })(),
    absent,
    cannotEverStart: (workerId, card) => {
      if (jailRefusals.held(workerId, card.id) || hive.cloneRefusalHeld(workerId, card.id)) return 'refused';
      // Only a set engine can be one a worker may never run; a spent or blocked engine is another code.
      if (typeof card.engine !== 'string' || !card.engine.trim()) return null;
      const worker = state.workers.find((w) => w.id === workerId);
      return worker && launchRefusal(worker, card)?.code === 'otherEngine' ? 'engine' : null;
    },
    projectProblem: (project) => { const entry = projectEntry(root, project); return entry.ok ? undefined : entry.error; },
    warn: (line) => console.warn(`[pool] ${line}`),
    workers: Object.entries(settings?.workers ?? {}).flatMap(([id, access]) => {
      const agent = reg.agents[id];
      const bad = workerNeeds(access?.needs).bad;
      for (const b of bad) {
        const key = `${id}:${b}`;
        if (!warnedBadWorkerNeeds.has(key)) { warnedBadWorkerNeeds.add(key); console.warn(`[pool] worker ${id} config needs "${b}": only unity, network, chrome and libvirt are known; ignored`); }
      }
      const view = restorable.get(id) ?? liveViews.get(id);
      // An SDK worker has no PTY roster row: the SDK scheduler wakes it from its todo cards.
      const sdk = isAgentSdkAgent(id);
      if (!agent || agent.archived || agent.isGod || id === reg.godId || agent.isAssistant ||
          !Array.isArray(access?.kinds) || !isWorkerProjects(access?.projects)) return [];
      if (view?.pinned || keepRunning.has(id)) { skipped[id] = view?.pinned ? 'pinned' : 'keptRunning'; absent.add(id); return []; }
      if (!sdk && !view) {
        // A roster with no rows at all has not been written yet, which says nothing about one worker.
        if (restorable.size + liveViews.size) absent.add(id);
        return [];
      }
      const controlState = control.snapshot(id);
      const pendingWake = existsSync(join(root, 'wake-requests', `${id}.json`));
      const sdkRunning = sdk && agentSdkScheduler.isRunning(id);
      const sdkReserveHeld = sdk && creditsLedger.reserveRefusal('sdk-wake') !== null;
      const idleLive = !sdk && !agent.dormant && !!liveViews.get(id) && todoNudger.isIdleForPool(id, now, workerOnlyWaitsOnLime(id, cards, doneHeld, (card) => hive.heldOff(card))) && !!todoNudgeFacts(id).canClose;
      const dispatchedUntil = explicitWakeDispatches.get(id) ?? 0;
      const startPending = poolStartWatch.observe(id, pendingWake || spawns.active().includes(id) || toolCalls.active().includes(id) ||
        pendingInstallRelaunch.has(id) || pendingCardCloses.has(id) || Date.now() < dispatchedUntil, now);
      const transitionInFlight = startPending || limitHeld(id);
      const holdWhy = sdkReserveHeld ? 'reserve' as const : poolWorkerHoldWhy({
        agentOnHold: !!agent.onHold, paused: controlState.paused, halted: controlState.halted,
        autoDeliveryPaused: controlState.autoDeliveryPaused, breakerLevel: breaker.levelFor(id),
        wakeMode: wakeModeFor(id, true), held: poolWakeRetry.isHeld(id)
      });
      return [{
        id, role: agent.role, kinds: access.kinds, projects: access.projects,
        needs: workerNeeds(access.needs).needs,
        dormant: agent.dormant === true && !sdkRunning, restorable: true,
        live: sdk ? sdkRunning : rosterLive.has(id),
        idle: idleLive,
        startInFlight: idleLive ? transitionInFlight : (startPending || otherLiveSession(id, '', ptyToAgent, livePtyIds()) || liveSessions.has(id) || limitHeld(id) || sdkRunning),
        // A mid-tool-call worker is working, not starting.
        startPending: startPending && !toolCalls.active().includes(id),
        wakingMail: hive.wakingInbox(id).some(mailWakesAgent),
        onHold: holdWhy !== null,
        holdWhy: holdWhy ?? undefined,
        quotaHeld: limitHeld(id),
        quota: limitHeld(id) ? poolQuotaReason(id) : undefined
      }];
    }),
    canLaunch: (worker, card) => launchRefusal(worker, card) === null,
    launchRefusal: (worker, card) => launchRefusal(worker, card)
  };
  const launchRefusal = (worker: PoolWorker, card: PoolCard): IdleReason | null => {
    if (!projectEntry(root, String(card.project)).ok) return { code: 'projectBroken', project: String(card.project) };
    if (jailRefusals.held(worker.id, card.id) || hive.cloneRefusalHeld(worker.id, card.id)) return { code: 'cardRefused' };
    // A credits-only agent runs its anchor whatever engine a card names, as in the picker.
    const cardEng = !creditsOnlyEntry(worker.id) && typeof card.engine === 'string' && card.engine.trim() ? parseModelEntry(card.engine) : null;
    // The SDK scheduler holds its own gates (closing, limits, pause) and picks its model per wake.
    // It runs Claude only, so a card set to another provider is not its to claim; one set to Claude waits while that engine is out.
    if (isAgentSdkAgent(worker.id)) {
      if (!cardEng?.ok) return null;
      if (cardEng.entry.provider !== 'claude') return { code: 'otherEngine' };
      return sdkCardEngineWait(worker.id, card, now, exhaustion) ? spentReason('claude', exhaustion, now) : null;
    }
    const view = restorable.get(worker.id) ?? liveViews.get(worker.id);
    if (!view) return { code: 'noModel' };
    const walk = agentWalk(view, now, true, card);
    if (isLocalOnlyAgent(cfg, worker.id)) {
      return { code: 'noModel' };
    }
    const why = exclusionFor(worker.id, false);
    const pick = pickAgentEntry({
      walk, readings, nowMs: now, thresholds, pin: view.pin,
      cardEngine: cardEng?.ok ? cardEng.entry : null,
      cardEngineRefusal: cardEng?.ok ? why(cardEng.entry) ?? undefined : undefined,
      candidateOf: (entry) => {
        const candidate = candidateFor(entry, worker.id);
        return { ...candidate, blocked: candidate.blocked || isExhausted(exhaustion, candidate.engine, now) ||
          !!why(entry) || (pacer.hold && candidate.engine === 'claude') };
      }
    });
    // The set engine is refused for this worker itself, which no reset ends.
    if (pick.quotaBlocked && pick.cardEngineSkipped?.why === 'refused') return { code: 'otherEngine' };
    if (pick.entry && !pick.quotaBlocked && !isExhausted(exhaustion, engineFor(pick.entry.provider, pick.entry.model), now)) return null;
    const tried = [...(cardEng?.ok ? [cardEng.entry] : []), ...walk.walk.map((w) => w.entry)].map((e) => engineFor(e.provider, e.model));
    if (tried.some((e) => e?.startsWith('agy')) && agySignedOut()) return { code: 'agySignedOut' };
    const out = tried.flatMap((e) => (e && isExhausted(exhaustion, e, now) ? [e] : []))
      .sort((x, y) => exhaustion[x]!.untilMs - exhaustion[y]!.untilMs)[0];
    if (out) return spentReason(out, exhaustion, now);
    return { code: pacer.hold && tried.includes('claude') ? 'pacer' : 'noModel' };
  };
  if (!queued.length) {
    // Cards the pool refuses outright are never queued, so they are reported here too.
    reportUnservable({ cards, state, now, stallMail: poolStallMail, mailBoss: (subject, body) => mailCampBoss(subject, body, { bossKind: 'pool-stalled' }), log: (entry) => hive.appendLog(entry as Parameters<typeof hive.appendLog>[0]) });
    poolStallWatch.reset();
    publishPoolIdle(cards, state, skipped);
    return;
  }
  const proposal = planPoolClaim(cards, state);
  const claimed = settlePoolPass({
    cards, state, proposal, queuedCount: queued.length, now, watch: poolStallWatch, stallMail: poolStallMail,
    mailBoss: (subject, body) => mailCampBoss(subject, body, { bossKind: 'pool-stalled' }),
    claim: (card, assignee, st) => hive.claimPoolTask(card, assignee, st),
    promoteIdle: (assignee, onlyWaitsOnLime) => todoNudger.promoteIdleForPool(assignee, now, onlyWaitsOnLime),
    log: (entry) => hive.appendLog(entry as Parameters<typeof hive.appendLog>[0]),
    warn: (m) => console.warn(m),
    noteTasksChanged
  });
  publishPoolIdle(cards, state, skipped, claimed ? proposal?.assignee : undefined);
}
// Context the agent's live session has re-read over the last 7 days, for the
// card gauge's tooltip. Same transcript path as hive:agentContext.
export const CONTEXT_READ_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
