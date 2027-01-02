// Main process boot state, hook server, restart pending and app lifecycle (split out of index.ts by card 4500)
import { agentStamp } from './agentTime';
import { setMergeEvalEntry } from './mergeEvalHost';
import { installProbeQuitKill } from './mcpProbe';
import { app, powerMonitor, BrowserWindow, globalShortcut, inHiveHost, campPid } from './electronBridge';
import { hostInitSnapshot } from './hostElectron';
import { registerDesktopMode } from './desktop';
import { HeldStarts } from './spawnGate';
import { ToolCallTracker, SpawnTracker, RestartPending, newTurnHeld } from './restartPending';
import { createPromptSubmitWatch } from '../shared/promptSubmit';
import { mergeRepos, hiveScratchRoot, exportWorkspaceRoot } from './workspacePaths';
import { stopAllUnityDisplays } from './unityBroker';
import { exploreCard, runHelperCommand } from './cardExploration';
import { writeFileSync, existsSync, readFileSync, renameSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { PtyManager } from './pty';
import { SpawnStallWatch } from './spawnStall';
import { CampToolsWatch } from './campToolsWatch';
import { LaunchPacer } from './launchPacer';
import { machineIsLoaded, sampleProcessTree } from './startSample';
import { PoolStartupLifecycle, type PoolStartupRecord, type PoolSpawnRecord } from './poolStartupLifecycle';
import { initAutoUpdater } from './updater';
import { initClaudeLimits } from './claudeLimits';
import { type CodexLimits, initCodexLimits } from './codexLimits';
import { initAgyQuota } from './agyQuota';
import type { AgyQuota } from './agyQuotaParse';
import { EngineOutages, FirstTurnWatch } from './engineOutage';
import { readConfigField, readConfig, startConfigWatcher, onConfigWritten, getSpeedSummarySettings } from './config';
import { createSpeedSummary } from './speedSummaryFile';
import { isAlive } from './procKill';
import { HiveManager } from './hive';
import { HookServer } from './hooks';
import { CircuitBreaker } from './breaker';
import { type ActiveTimers, armLive, liveTimings, syncTimers } from './timings';
import type { UsageProvider } from './usage';
import { TelemetryCollector } from './telemetry';
import { analytics } from './analytics';
import { RosterStore, startRosterWatcher } from './roster';
import { ControlRegistry, type ControlWork } from './control';
import { sessionWorkOf } from '../shared/openCards';
import { WorkerWakeWatchdog } from './workerWake';
import { StuckEscalator, ledgerParkDeps } from './stuckEscalation';
import { type NudgeCard, TodoNudger } from './todoNudge';
import { tasksOf } from '../shared/dormantWake';
import { allowQuit, allWindows, persist, syncKeepAwake, syncMissions } from './mainPty';
import { createWindow, installAppMenu, mainWindow } from './mainWindow';
import { breakerToast, liveWebContents, ptyForAgent, runBreakerBeat, slackReplyConfigPath, syncContextTriggers, writeFleetSnapshot } from './mainBeats';
import { enabledWebhookEndpoints, gotInstanceLock, handleHireLink, startSlackServer, startWebhookServer } from './mainSlack';
import { type AgentSpawnOptions, maybeCompactBossAfterDecision, maybeTriggerResidentCompaction, replayHeldStarts } from './mainSpawn';
import { armSnipHotkey, ensurePhoneServer, rescanThemePacks } from './mainIpc';
import { CAMP_FAILURE_DRAIN_MS, drainCampFailureDrops, fileCampFailureCard, mailCampBoss, teardownAndQuit, quitForExternalRestart, campShutdown } from './mainStall';
import { bootResume, checkRestartPending, schedulePoolPass, sendRestartPending, shutdownCampNow, shutdownGate } from './mainPool';
import { campHelperPlanAtEffort, holdForRestart, modelSwitcher, liveSessions, migrateModelTiers, noteCampHelperRefusal, readAgyContext, testsCheckpoint, usableEnginesOf } from './mainEngine';
import { currentEngineOf, engineFailed, runLimitBeat, scheduleLimitBeat } from './mainLimits';
import { gamingModeMonitor } from './mainBrokers';
import { bootstrapHiveServices, campStartupRestart, jobRunner, logCampStartup, releaseWorkerWaits, runAgentSdkBeat, WORKER_WAKE_POLL_MS, externalRestartPath, externalStartupToken } from './mainServices';
import { CODEX_STOP_WRITE_GRACE_MS, noteBossCodexCompact, pollCodexSession, proposeCardClose, PUBLIC_SYNC_BEAT_MS, readCodexContext, recordCardCloseRefusal, reportIgnoredTodoNudge, runHotFileReviewBeat, runPublicSyncBeat, runWorkerWakeBeat, sendBossCompactResume, sendTodoNudge, todoNudgeFacts } from './mainNudges';
import { watchExternalRestart } from './campExternalRestart';
import { startLowDiskGuard } from './mainLowDisk';

/** `worker:need` pairs already logged as unknown, so each pool pass logs a bad worker config once. */
export const warnedBadWorkerNeeds = new Set<string>();

export let LAUNCH_WORKSPACE_ROOT!: string | undefined;

/** Load-time steps of index.ts, run in their original order (index.ts calls installBoot). */
export function installBoot(): void {
  LAUNCH_WORKSPACE_ROOT = process.env.MD_WORKSPACE_ROOT;
  isDev = !!process.env.ELECTRON_RENDERER_URL;

  // Desktop-mode windows live in main (mainShell.ts installs them in host mode).
  if (!inHiveHost) registerDesktopMode({ rendererUrl: isDev ? process.env.ELECTRON_RENDERER_URL : undefined });

  // Keep the main process alive on an unexpected throw/rejection. The harness is a
  // multi-agent supervisor — a single stray throw (e.g. node-pty's ConPTY console
  // helper choking when a fast-exiting agent CLI's console is already gone) must
  // NOT take the whole app and every running agent down with it. Log and continue
  // rather than letting the default handler exit the process.
  // (Restored during the #71 merge — the PR's rebase dropped these handlers.)
  process.on('uncaughtException', (err) => {
    console.error('[main] uncaughtException (kept alive):', err);
  });
  process.on('unhandledRejection', (reason) => {
    console.error('[main] unhandledRejection (kept alive):', reason);
  });
  // A launcher's pipe can close under a running app. Without a listener every log line's
  // EPIPE becomes an uncaughtException, whose own log line fails again: a loop that pins main.
  for (const stream of [process.stdout, process.stderr]) {
    stream.on('error', (e: NodeJS.ErrnoException) => { if (e.code === 'EPIPE') stream.write = () => true; });
  }
  ptyManager = new PtyManager();
  poolStartupLifecycle = new PoolStartupLifecycle({ observationMs: POOL_STARTUP_OBSERVATION_MS });
  engineOutages = new EngineOutages({
    usableEngines: (agentId, nowMs) => usableEnginesOf(agentId, nowMs),
    holdMs: () => liveTimings().engineHoldMs,
    log: (row) => { try { hive.appendLog(row as never); } catch { /* best-effort */ } },
    // Breakers outlive a Camp relaunch (44 app-start rows on 12-12): an engine stays held until a session on it answers.
    persist: {
      load: () => { const root = hive.root(); if (!root) throw new Error('hive root not set'); try { return JSON.parse(readFileSync(join(root, 'engine-outages.json'), 'utf8')); } catch { return null; } },
      save: (state) => { const root = hive.root(); if (!root) return; const p = join(root, 'engine-outages.json'); writeFileSync(p + '.tmp', JSON.stringify(state)); renameSync(p + '.tmp', p); }
    }
  });
  firstTurnWatch = new FirstTurnWatch();
  launchPacer = new LaunchPacer({
    now: () => Date.now(),
    sessionRef: (ptyId) => ptyManager.sessionRef(ptyId),
    toolsUpSince: (agentId, sinceMs) => {
      const root = hive.root();
      try { return !!root && statSync(join(root, 'agents', agentId, 'camp-tools.json')).mtimeMs >= sinceMs; } catch { return false; }
    },
    schedule: (fn, ms) => { setTimeout(fn, ms); },
    log: (row) => hive.appendLog(row)
  });
  campToolsWatch = new CampToolsWatch({
    read: (path) => readFile(path, 'utf8'),
    isBoss: (agentId) => agentId === hive.registry().godId,
    restart: async (agentId, reason) => (await holdForRestart(agentId, modelSwitcher.freshRestart(agentId, reason, { now: true }))).ok,
    mailBoss: (agentId, subject, body) => hive.send({ to: 'god', act: 'inform', subject, body, requires_reply: false }, 'harness'),
    log: (row) => hive.appendLog(row)
  });
  spawnStallWatch = new SpawnStallWatch({
    now: () => Date.now(),
    schedule: (fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return () => clearTimeout(t); },
    isLive: (agentId, ptyId) => ptyForAgent(agentId) === ptyId,
    saveEvidence: (e) => {
      const root = hive.root();
      if (!root) throw new Error('no hive root');
      const proc = ptyManager.list().find((p) => p.id === e.ptyId);
      const lines = [
        `agent ${e.agentId} pty ${e.ptyId} card ${e.card || 'none'} stall #${e.attempt}`,
        `spawned ${agentStamp(e.spawnedAt)} stalled ${agentStamp(e.stalledAt)}`,
        proc ? `process: pid ${proc.pid} alive=${isAlive(proc.pid)} lastOutputAt ${proc.lastOutputAt ? agentStamp(proc.lastOutputAt) : 'never'} hasOutput=${proc.hasOutput}` : 'process: no PTY session (already exited)',
        '', '--- scrollback (raw, last bytes) ---', ptyManager.scrollback(e.ptyId) ?? '(none)'
      ];
      const file = join(root, 'agents', e.agentId, `spawn-stall-${e.stalledAt}.txt`);
      writeFileSync(file, lines.join('\n'), 'utf8');
      return file;
    },
    log: (row) => hive.appendLog(row as never),
    // A CLI that never reached SessionStart is an engine failure: the restart lands on another engine (card 2410).
    restart: (agentId, reason, spawnedAt) => engineFailed(agentId, currentEngineOf(agentId), reason, Date.now(), { sinceMs: spawnedAt }),
    sample: (_agentId, ptyId) => {
      const pid = ptyManager.list().find((p) => p.id === ptyId)?.pid;
      return pid ? sampleProcessTree(pid) : null;
    },
    machineLoaded: () => machineIsLoaded(),
    mailBoss: (agentId, subject, body) => hive.send({ to: 'god', act: 'inform', subject, body, requires_reply: false }, 'harness')
  });
  hive = new HiveManager(
    () => readConfigField('harnessHome'),
    (channel, payload) => {
      const wc = liveWebContents();
      if (!wc) return false;
      try { wc.send(channel, payload); return true; } catch { return false; }
    }
  );
  hive.freezeCachedReads = !app.isPackaged;
  hive.onArchived = (id) => { launchPacer.cancel(id); };
  hive.logSink = createSpeedSummary({
    root: () => hive.root(), settings: () => getSpeedSummarySettings(readConfig()), now: Date.now,
    flushed: () => hive.appends.flush(), log: (row) => hive.appendLog(row)
  }).onLogRow;
  // No repo map here: this runs before the workspace root is known, and the hive reads each merge repo from projects.json.
  hive.setFfMergeDeps({ localOnlyAgents: () => readConfig().localOnlyAgents ?? [], gtSuiteInertPaths: () => readConfig().gtSuiteInertPaths, gtGreenCarryMaxFiles: () => readConfig().gtGreenCarryMaxFiles, gateBuiltFiles: () => readConfig().gateBuiltFiles });
  // Card 3045: the router's merge evaluation and merge preflights run in this child entry, built beside index.js.
  setMergeEvalEntry(join(__dirname, 'mergeEvalChild.js'));
  hive.renameCli = { script: join(__dirname, 'agentRenameCli.js'), userData: app.getPath('userData') };
  hive.oldValueCli = { script: join(__dirname, 'oldValueCli.js'), userData: app.getPath('userData') };
  hive.setUserConfigHome(homedir());
  hive.readStudioHookLimits = () => readConfig().studioHookLimits;
  hive.blindVotesConfig = () => readConfig().visualBlindVotes;
  hive.lowDiskDeps.settings = () => readConfigField('lowDisk');
  control = new ControlRegistry(ev => hive.appendLog(ev));
  control.onChange((agentId, s) => {
    try { liveWebContents()?.send('control:changed', { agentId, paused: s.paused, halted: s.halted, version: s.version }); } catch { /* window tore down */ }
  });
  telemetry = new TelemetryCollector({
    emit: (channel, payload) => { try { liveWebContents()?.send(channel, payload); } catch { /* window tore down */ } },
    resolveCwd: (agentId) => hive.registry().agents[agentId]?.cwd ?? null,
    // D11: scopes the transcript fallback to this agent's own session instead of
    // summing every transcript in a (routinely shared) cwd.
    resolveSessionId: (agentId) => hive.lastSession(agentId)
  });
  usageProvider = telemetry;
  breaker = new CircuitBreaker(() => {
    const c = readConfig();
    return { ...(c.circuitBreaker ?? {}), costCapUsd: c.costCapUsd, costCapTokens: c.costCapTokens, agentTokenCaps: c.agentTokenCaps };
  });
  // Feed the breaker's api_error-storm trip from Oscar's OTel api_error spans —
  // Jim's one breaker input with no on-branch source (telemetry.onApiError seam).
  telemetry.onApiError((agentId) => breaker.recordError(agentId));
  roster = new RosterStore(() => readConfig().harnessHome, () => ({
    repos: Object.values(mergeRepos(hive.root())), scratchRoot: hiveScratchRoot(), bossId: hive.registry().godId
  }));
  workerWake = new WorkerWakeWatchdog();
  toolCalls = new ToolCallTracker();
  spawns = new SpawnTracker();
  heldStarts = new HeldStarts<AgentSpawnOptions, Electron.WebContents>();
  restartPending = new RestartPending({
    root: () => hive.root(),
    // The idle check skips the Boss and parked sessions, so the fire's own check must too.
    fire: (by, _kind, work) => shutdownCampNow(by, {}, true, new Set([...(work.parked ?? []), ...(hive.registry().godId ? [hive.registry().godId as string] : [])])),
    released: () => { shutdownGate.releasePending(() => campShutdown?.label === 'shutdown'); replayHeldStarts(); todoNudger.cardsChanged(); void testsCheckpoint.resumeHeld(); },
    mailBoss: (subject, body) => mailCampBoss(subject, body),
    fileFailure: fileCampFailureCard,
    log: (event) => hive.appendLog(event),
    changed: (state) => sendRestartPending(state)
  });
  todoNudger = new TodoNudger({
    facts: (agentId) => {
      try { return todoNudgeFacts(agentId); } catch (e) { console.error('[todo-nudge] facts failed:', e); return { eligible: false, hasMail: false, cards: [] }; }
    },
    nudge: (agentId, cards) => sendTodoNudge(agentId, cards),
    ignored: (agentId, cards) => reportIgnoredTodoNudge(agentId, cards),
    close: (agentId, cards) => proposeCardClose(agentId, cards),
    refused: (agentId, reason) => recordCardCloseRefusal(agentId, reason),
    newWorkHeld: () => turnsHeld()
  });
  stuckEscalator = new StuckEscalator({
    send: (msg) => hive.send(msg, 'harness'),
    log: (row) => hive.appendLog(row),
    name: (agentId) => hive.registry().agents[agentId]?.name ?? agentId,
    ...ledgerParkDeps(hive),
    store: {
      read: () => {
        const p = stuckEscalationPath();
        return p && existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) as unknown : undefined;
      },
      write: (state) => {
        const p = stuckEscalationPath();
        if (!p) return;
        writeFileSync(p + '.tmp', JSON.stringify(state));
        renameSync(p + '.tmp', p);
      }
    }
  });
  promptSubmits = createPromptSubmitWatch();
  hookServer = new HookServer(
    hive,
    () => liveWebContents(),
    () => readConfig(),
    control,
    breaker,
    (agentId, event, message, source, sessionId, launchId, tool, call) => {
      const live = agentId ? liveSessions.get(agentId) : undefined;
      if (event === 'SessionStart' && agentId) {
        spawnStallWatch.sessionStarted(agentId);
        const ptyId = ptyForAgent(agentId);
        if (ptyId) {
          const record = poolStartupLifecycle.sessionStart({ agentId, ptyId, launchId, sessionId, at: Date.now() });
          if (record) { clearPoolStartupTimer(ptyId); logPoolStartup(record); }
        }
      }
      if (event === 'SessionStart' && live?.provider === 'codex' && sessionId) live.codexThread = sessionId;
      if (event === 'UserPromptSubmit' && agentId) promptSubmits.notify(agentId);
      if (event === 'Stop' && agentId && typeof message === 'string') stuckEscalator.replied(agentId, message);
      workerWake.noteHook(agentId, event, message);
      todoNudger.noteHook(agentId, event, message, source);
      toolCalls.note(agentId, event, tool, Date.now(), call);
      if (agentId && event === 'PostToolUse') hive.noteToolCall(agentId);
      if (agentId) bootResume.noteHookEvent(agentId);
      if (agentId && event !== 'PreToolUse') void campToolsWatch.note(agentId, event, sessionId, hookServer.transcriptPath(agentId), source);
      checkRestartPending();
      if (event === 'Stop') {
        scheduleLimitBeat();
        if (agentId) maybeTriggerResidentCompaction(agentId);
        if (agentId) maybeCompactBossAfterDecision(agentId);
        if (agentId && liveSessions.get(agentId)?.provider === 'codex' && hive.isGod(agentId)) {
          // Codex writes task_complete after the Stop hook returns. The fleet
          // beat also checks the rollout if that write takes longer.
          setTimeout(() => pollCodexSession(agentId), CODEX_STOP_WRITE_GRACE_MS);
        }
      }
      if (agentId && (event === 'PreCompact' || event === 'PostCompact') && hive.isGod(agentId)) {
        if (liveSessions.get(agentId)?.provider === 'codex') noteBossCodexCompact(agentId, event, sessionId);
        else if (event === 'PostCompact') { hive.bossDecisionsSinceCompact = 0; sendBossCompactResume(agentId); }
      }
    },
    (id) => liveSessions.get(id)?.provider === 'codex' ? readCodexContext(id) : readAgyContext(id),
    { plan: campHelperPlanAtEffort, refusal: noteCampHelperRefusal, usage: (agentId, usage) => hive.appendHelperLedger(agentId, usage) }
  );
  hookServer.toolGate = (agentId, sessionId, path) => campToolsWatch.note(agentId, 'PreToolUse', sessionId, path);
  hive.setExplorer((card, cwd, hiveRoot) => exploreCard({ card, cwd, hiveRoot, run: runHelperCommand }));
}
export let isDev!: boolean;
/** Host mode: main's shell runs no installBoot but its windows still need the dev renderer URL. */
export function setBootDev(): void { isDev = !!process.env.ELECTRON_RENDERER_URL; }

export let ptyManager!: PtyManager;
export const POOL_STARTUP_OBSERVATION_MS = 60_000;
export let poolStartupLifecycle!: PoolStartupLifecycle;
export const poolStartupTimers = new Map<string, ReturnType<typeof setTimeout>>();
/** Engines that did not answer (card 2410): held per worker after a failed session, for all while agy's probe says it is down. */
export let engineOutages!: EngineOutages;
export let firstTurnWatch!: FirstTurnWatch;
/** A spawned agent that never fires SessionStart: evidence, one restart, then a Boss mail (main/spawnStall.ts). */
export let spawnStallWatch!: SpawnStallWatch;
export let launchPacer!: LaunchPacer;
export let campToolsWatch!: CampToolsWatch;
export function logPoolStartup(record: PoolStartupRecord): void {
  try { hive.appendLog({ ...record, kind: `pool-startup-${record.kind}` }); }
  catch { console.warn('[pool-startup] diagnostic log append failed'); }
}
export function clearPoolStartupTimer(ptyId: string): void {
  const timer = poolStartupTimers.get(ptyId);
  if (timer) clearTimeout(timer);
  poolStartupTimers.delete(ptyId);
}
export function armPoolStartupTimer(launch: PoolSpawnRecord, delayMs: number): void {
  const timer = setTimeout(() => {
    if (poolStartupTimers.get(launch.ptyId) !== timer) return;
    const record = poolStartupLifecycle.expire({
      agentId: launch.agentId, claimId: launch.claimId, ptyId: launch.ptyId, launchId: launch.launchId, at: Date.now()
    });
    if (record) {
      poolStartupTimers.delete(launch.ptyId);
      logPoolStartup(record);
    } else if (poolStartupLifecycle.hasPending(launch)) {
      armPoolStartupTimer(launch, Math.max(1, launch.at + POOL_STARTUP_OBSERVATION_MS - Date.now()));
    } else {
      poolStartupTimers.delete(launch.ptyId);
    }
  }, delayMs);
  timer.unref?.();
  poolStartupTimers.set(launch.ptyId, timer);
}

/** Live PTY id → its hive agent id, recorded at spawn. The pty:kill handler only
 *  gets the PTY id, so this lets a closed tab archive the right registry agent. */
export const ptyToAgent = new Map<string, string>();
/** Newest PTY id spawned per agent; never deleted, so a late teardown of an older PTY is still seen as superseded after the newer one is gone (5570). */
export const lastPtyOfAgent = new Map<string, string>();
/** PTY id → the spawn it should auto restart-and-continue into once a first-time
 *  CLI install finishes. The missing-CLI short-circuit runs the engine's installer
 *  in this PTY; when it exits cleanly the exit handler re-runs the SAME spawn (with
 *  install disabled) so the freshly-installed CLI launches in the SAME pty/window —
 *  no user click. Cleared the moment it's consumed, so it can never loop installs. */
export const pendingInstallRelaunch = new Map<string, { opts: AgentSpawnOptions; owner: Electron.WebContents | null; bin: string; rung: string }>();
export let hive!: HiveManager;
// #7C — operator control state (pause/gate/steer/halt), read by the HookServer
// when deciding hook returns.
export let control!: ControlRegistry;
/** The card (and pool claim) an agent's session runs now: a halt remembers it, a session start compares against it. */
export const sessionWork = (agentId: string, cardId?: string): ControlWork =>
  sessionWorkOf(agentId, tasksOf(hive.tasks()) as Array<NudgeCard & { claimId?: string }>, cardId);
// Stage 7A — the live observability tap. Receives Claude Code's first-party OTel
// over loopback OTLP/JSON and exposes the locked usage-provider seam. resolveCwd
// lets the transcript fallback find an agent's cwd from the hive registry.
export let telemetry!: TelemetryCollector;
// Usage provider (Seam 1): the telemetry collector is the provider behind the
// getAgentUsage(agentId) pull seam the breaker and cost ledger consume. Its
// transcript fallback covers an agent before any live OTel arrives.
export let usageProvider!: UsageProvider;
// Circuit breaker (Lane A #6.6b) — the REAL policy (replaces Lane C's interim
// glue). POLICY only; the heartbeat beat feeds it signals (via usageProvider) +
// enforces its decisions. Config read live so a settings change applies next beat.
export let breaker!: CircuitBreaker;
// Always-on beats (decoupled from the optional heartbeat): the live fleet snapshot
// Michael reads + the breaker beat, so guardrails + monitoring work even when the
// heartbeat mission is disabled (it ships off).
/** Every config-tunable interval handle; syncTimers re-arms them when config.json changes. */
export const liveTimers: ActiveTimers = {};
// Shared roster on disk (Edit Agent saves land here via persistAgents).
export let roster!: RosterStore;
export let configWatcher: { close: () => void } | null = null;
export let rosterWatcher: { close: () => void } | null = null;
export let watchedRosterHome: string | null = null;
let rosterChangedHook: (() => void) | null = null;
/** Hive host: push the roster to main's cache on every change (hiveInstall.ts). */
export function setRosterChangedHook(fn: (() => void) | null): void { rosterChangedHook = fn; }
export function watchRosterHome(): void {
  const home = readConfig().harnessHome;
  if (home === watchedRosterHome && rosterWatcher) return;
  rosterWatcher?.close();
  watchedRosterHome = home;
  rosterWatcher = home ? startRosterWatcher(home, (event) => {
    try { rosterChangedHook?.(); } catch (e) { console.error('[roster] changed hook', e); }
    for (const w of allWindows) {
      if (!w.isDestroyed() && !w.webContents.isDestroyed()) w.webContents.send('roster:changed', event);
    }
  }) : null;
}
// Worker inbox-wake watchdog (#151): finds idle workers with undrained inbox mail
// and types the same guarded nudge the renderer would have (so a throttled
// background window can't leave a worker parked on an unread inbox forever).
// HookServer feeds it the hook stream so a permission/HITL prompt blocks nudges.
export let workerWake!: WorkerWakeWatchdog;
/** Open tool calls per agent, from the hook stream: a restart never lands mid-call. */
export let toolCalls!: ToolCallTracker;
/** Spawns in flight (fetch, worktree add): no restart lands mid-checkout. */
export let spawns!: SpawnTracker;
/** Starts the restart hold refused; replayed once the hold lifts without a restart. */
export let heldStarts!: HeldStarts<AgentSpawnOptions, Electron.WebContents>;
/** The restart-pending switch: new work waits, then Camp restarts once the floor is idle. */
export let restartPending!: RestartPending;
/** The one check every wake path asks (restartPending.ts newTurnHeld): no new turn starts while a shutdown is pending. */
export function turnsHeld(): boolean {
  return newTurnHeld(restartPending.state());
}
export let todoNudger!: TodoNudger;
/** Card 2401: the third todo nudge for an unchanged card set mails the Boss once and holds that set's nudges. */
export const STUCK_ESCALATION_FILE = 'stuck-escalation.json';
export function stuckEscalationPath(): string | null {
  const root = hive.root();
  return root ? join(root, STUCK_ESCALATION_FILE) : null;
}
export let stuckEscalator!: StuckEscalator;
// HookServer needs BOTH: Oscar's control registry (HITL pause/gate/steer/halt via
// hook returns) AND Jim's breaker (feed recordToolUse on each PostToolUse).
/** Hook-confirmed submits for main-process typing (nudgeWorker); the renderer keeps its own. */
export let promptSubmits!: ReturnType<typeof createPromptSubmitWatch>;
export let hookServer!: HookServer;
export let campFailureDrainTimer: ReturnType<typeof setInterval> | null = null;

/** Latest usage readings for engine choice; set once the readers start. */
export let readCodexLimits: () => CodexLimits | null = () => null;
export let readAgyQuota: () => AgyQuota | null = () => null;
export let workerWakeTimer: ReturnType<typeof setInterval> | null = null;
export let agentSdkWakeTimer: ReturnType<typeof setInterval> | null = null;
export let publicSyncTimer: ReturnType<typeof setInterval> | null = null;
export let hotFileTimer: ReturnType<typeof setInterval> | null = null;

export function armAlwaysOnBeats(): void {
  writeFleetSnapshot();
  if (publicSyncTimer) clearInterval(publicSyncTimer);
  publicSyncTimer = setInterval(runPublicSyncBeat, PUBLIC_SYNC_BEAT_MS);
  setTimeout(runPublicSyncBeat, 60_000);
  if (hotFileTimer) clearInterval(hotFileTimer);
  hotFileTimer = setInterval(runHotFileReviewBeat, PUBLIC_SYNC_BEAT_MS);
  setTimeout(runHotFileReviewBeat, 60_000);
  armLive(liveTimers, 'fleetTimer', writeFleetSnapshot);
  armLive(liveTimers, 'breakerBeatTimer', () => { try { runBreakerBeat(liveTimings().breakerProgressToolWindowMs); } catch (e) { console.error('[breaker beat]', e); } });
  if (workerWakeTimer) clearInterval(workerWakeTimer);
  workerWakeTimer = setInterval(() => { releaseWorkerWaits(false); try { runWorkerWakeBeat(); } catch (e) { console.error('[worker-wake beat]', e); } }, WORKER_WAKE_POLL_MS);
  if (agentSdkWakeTimer) clearInterval(agentSdkWakeTimer);
  agentSdkWakeTimer = setInterval(runAgentSdkBeat, WORKER_WAKE_POLL_MS);
  runAgentSdkBeat();
  runWorkerWakeBeat(); // catch-up on arm — power-resume re-arms and drains the backlog
  armLive(liveTimers, 'limitTimer', () => { void runLimitBeat().catch((e) => console.error('[limit beat]', e)); });
  if (campFailureDrainTimer) clearInterval(campFailureDrainTimer);
  campFailureDrainTimer = setInterval(drainCampFailureDrops, CAMP_FAILURE_DRAIN_MS);
  drainCampFailureDrops();
}

/** Wall-clock instant we last observed the machine suspend or lock, so a resume
 *  can report how long we were out. Best-effort context for the renderer follow-on
 *  (auto-revive); null until the first suspend/lock of the session. */
export let lastSuspendAt: number | null = null;
/** Single pending post-resume PTY health check, so overlapping resume+unlock
 *  events collapse to ONE check (the latest) instead of stacking. */
export let resumeHealthTimer: NodeJS.Timeout | null = null;

/** After the machine wakes, probe each live PTY for liveness and surface any that
 *  didn't survive. macOS can wedge a child `claude` process/socket across a long
 *  sleep while node-pty still holds the fd (its exit event never fired) — so a
 *  dead PTY can linger in our list. `process.kill(pid, 0)` is a pure existence
 *  probe (signal 0 never touches the process); ESRCH means the process is gone.
 *  We only LOG + NOTIFY here (no auto-kill/respawn — true revive is renderer-owned
 *  via pty:spawn) and emit `power:resume` as the integration point for the
 *  follow-on renderer auto-revive card. */
export function healthCheckPtys(reason: string, awayMs: number | null): void {
  const ptys = ptyManager.list();
  const dead: string[] = [];
  for (const p of ptys) {
    if (typeof p.pid === 'number' && p.pid > 0) {
      try { process.kill(p.pid, 0); }   // liveness probe only — never kills
      catch { dead.push(p.id); }        // ESRCH: process gone but PTY still registered
    }
  }
  const away = awayMs != null ? ` (away ~${Math.round(awayMs / 1000)}s)` : '';
  if (dead.length) {
    console.warn(`[power] ${reason}${away}: ${dead.length}/${ptys.length} PTY(s) look wedged (process gone):`, dead.join(', '));
    breakerToast('Agents need a restart', `${dead.length} agent terminal(s) didn't survive sleep — re-open them to resume.`);
  } else {
    console.log(`[power] ${reason}${away}: ${ptys.length} PTY(s) healthy`);
  }
  // Single integration point for the (separate) renderer auto-revive card: it can
  // listen for 'power:resume' and respawn the `dead` PTYs with --resume.
  try { liveWebContents()?.send('power:resume', { reason, awayMs, dead, total: ptys.length }); } catch { /* window gone */ }
}

/** Re-arm everything that runs on a frozen libuv timer after the machine slept,
 *  and surface any PTY that didn't survive. macOS pauses setTimeout/setInterval
 *  during true system sleep (the monotonic clock halts) — on wake they resume
 *  where they paused, shifted by the whole sleep, so missions due during sleep
 *  never fired and never replay. We rebuild the scheduler (syncMissions reuses its
 *  remaining=max(0,…) semantics → each overdue mission fires exactly ONCE then
 *  re-settles, never N replays), re-arm the always-on beats, re-evaluate the
 *  power blocker, then — after a short grace for PTYs to wake their pipes —
 *  health-check the terminals. Idempotent: overlapping resume+unlock events
 *  collapse safely (clear-then-arm everywhere; at most one catch-up fire). */
export function onSystemResume(reason: string): void {
  console.log(`[power] ${reason} — re-arming scheduler, beats, router, keep-awake`);
  try { syncMissions(); } catch (e) { console.error('[power] syncMissions on resume', e); }
  // Same freeze, same catch-up: the context timers honour elapsed-time-since-last-
  // run, so a compact/clear that came due while the machine slept fires ONCE here
  // rather than being lost or replayed N times.
  try { syncContextTriggers(); } catch (e) { console.error('[power] syncContextTriggers on resume', e); }
  try { armAlwaysOnBeats(); } catch (e) { console.error('[power] armAlwaysOnBeats on resume', e); }
  // The hive message router (outbox→inbox drain) is a setInterval that freezes
  // during true system sleep exactly like the beats above — but it was the one
  // always-on timer never re-armed on wake. Symptom: after a long sleep the
  // scheduler→god path recovered (it injects straight into god's inbox), while
  // every agent's outbox silently stopped draining, so god→worker and
  // worker↔worker mail piled up undelivered. Re-arm the poll loop (clear-then-set,
  // idempotent) and immediately drain the backlog that accrued while we were out
  // instead of waiting for the first post-wake tick. The renderer's idle inbox-wake
  // nudge (useHive.ts) then wakes each parked recipient once its mail lands.
  try {
    hive.stopRouter();
    hive.startRouter();
    const drained = hive.routeOnce();
    if (drained > 0) console.log(`[power] ${reason} — flushed ${drained} queued hive message(s)`);
  } catch (e) { console.error('[power] router re-arm on resume', e); }
  try { syncKeepAwake(); } catch (e) { console.error('[power] syncKeepAwake on resume', e); }
  const awayMs = lastSuspendAt != null ? Date.now() - lastSuspendAt : null;
  // Give PTYs a beat to resume their pipes before judging them wedged; reset any
  // pending check so a resume quickly followed by unlock runs the probe just once.
  if (resumeHealthTimer) clearTimeout(resumeHealthTimer);
  resumeHealthTimer = setTimeout(() => {
    resumeHealthTimer = null;
    healthCheckPtys(reason, awayMs);
  }, 15_000);
}

/** Load-time steps of index.ts, run in their original order (index.ts calls installBoot2). */
export function installBoot2(): void {

  app.whenReady().then(() => {
    exportWorkspaceRoot(readConfig(), process.env, LAUNCH_WORKSPACE_ROOT);
    if (!gotInstanceLock) return;
    rescanThemePacks();
    try { migrateModelTiers(); } catch (e) { console.error('[model-tiers] migration failed:', e); }
    ensurePhoneServer();
    armLive(liveTimers, 'phoneServerTimer', ensurePhoneServer);
    // Anonymous product analytics (PostHog) — the full contract lives in
    // TELEMETRY.md. No-op unless a build-time key was injected (official releases
    // only), and gated on DO_NOT_TRACK + the telemetryEnabled config (opt-out).
    analytics.init({
      stateDir: app.getPath('userData'),
      appVersion: app.getVersion(),
      enabled: readConfig().telemetryEnabled !== false
    });

    // A cold-start deep link (Windows/Linux) rides in on OUR argv.
    const startupHireLink = process.argv.find((a) => a.startsWith('munderdifflin://'));
    if (startupHireLink) void handleHireLink(startupHireLink);

    // Hand every spawned agent the path to the Slack reply discovery file via the
    // inherited env (pty merges process.env). The path is stable whether or not the
    // server is running; the FILE only exists while it is, so the helper degrades
    // to "endpoint not running" cleanly. NO secret is in the env — only the path.
    process.env.MD_SLACK_REPLY_CONFIG = slackReplyConfigPath();
    // Open the durable store first — createWindow() reads the saved window bounds.
    // Guarded: a DB failure (e.g. a bad native build) must degrade to defaults,
    // never block app startup.
    try { persist.open(); } catch (e) { console.error('[db] open failed:', e); }
    // Auto-update from GitHub releases (packaged builds only; gated on the
    // `autoUpdate` config flag). Download-in-background + restart-to-apply toast;
    // never restarts on its own. Falls back to a notify-only releases/latest
    // check where native updating isn't possible (win-portable, dev-ish builds).
    // The updater and its IPC live in main (mainShell.ts installs them in host mode).
    if (!inHiveHost) initAutoUpdater(() => liveWebContents());
    initClaudeLimits();
    readCodexLimits = initCodexLimits(() => hive.root(), (e) => { try { hive.appendLog(e); } catch { /* best-effort */ } });
    readAgyQuota = initAgyQuota(() => [readConfig().harnessHome, hive.root()], (e) => {
      try { hive.appendLog(e); } catch { /* best-effort */ }
      if (e.kind === 'agy-quota-probe') engineOutages.agyProbe(e, Date.now());
    });
    // Bootstrap the hive (if harnessHome is configured) and start the message router.
    bootstrapHiveServices();
    if (process.platform === 'linux' && app.isPackaged) {
      try { watchExternalRestart(externalRestartPath, campPid, (request) => { void quitForExternalRestart(request); }); }
      catch (error) { console.error('[camp-restart] watch:', error); }
      // Set at once when a request was already waiting; the quit flag follows the drain.
      if (hive.gateDrainHolds.has('external')) return;
    }
    startLowDiskGuard();
    armSnipHotkey();
    configWatcher = startConfigWatcher({ onReload: (config) => {
      syncTimers(liveTimers, config);
      syncMissions();
      syncContextTriggers();
      watchRosterHome();
      for (const w of allWindows) {
        if (!w.isDestroyed() && !w.webContents.isDestroyed()) w.webContents.send('config:changed', config);
      }
    } });
    // Survive sleep/lock. macOS freezes libuv timers during true system sleep, so a
    // locked/idle/slept Mac stops firing schedules and can wedge PTYs. On wake we
    // re-arm the scheduler (catching up missed missions ONCE) + beats + keep-awake,
    // then health-check terminals. App-lifetime listeners — powerMonitor outlives
    // every window, so there is nothing to tear down on quit.
    powerMonitor.on('resume', () => onSystemResume('resume'));
    powerMonitor.on('unlock-screen', () => onSystemResume('unlock-screen'));
    powerMonitor.on('suspend', () => { lastSuspendAt = Date.now(); console.log('[power] suspend — system sleeping'); });
    powerMonitor.on('lock-screen', () => { lastSuspendAt = Date.now(); console.log('[power] lock-screen'); });
    // Multi-window floors (opt-in): install the menu carrying "New Floor". When
    // off, the app keeps Electron's default menu — zero behavior change.
    if (inHiveHost) {
      // Hive host: main made the menu and the first window before it started this process.
      const handle = hostInitSnapshot().firstWindowHandle;
      if (externalStartupToken && hive.enabled() && typeof handle === 'number') logCampStartup(undefined, handle);
      if (campStartupRestart && hive.enabled()) logCampStartup(campStartupRestart);
    } else {
      if (readConfig().multiWindow) installAppMenu();
      const firstWindow = createWindow();
      if (externalStartupToken && hive.enabled()) {
        logCampStartup(undefined, firstWindow.getNativeWindowHandle().readUInt32LE());
      }
      if (campStartupRestart) firstWindow.once('ready-to-show', () => {
        if (hive.enabled()) logCampStartup(campStartupRestart);
      });
    }
    // Auto-start the Slack webhook server when configured. Best-effort: a tunnel
    // failure (offline) is logged, not fatal. The tunnel URL is ephemeral and
    // changes per restart, so the user re-pastes it via Settings → Start.
    const slackCfg = readConfig();
    if (slackCfg.slackEnabled && slackCfg.slackSigningSecret) {
      void startSlackServer().then((r) => {
        if (!r.ok) console.error('[slack] auto-start failed:', r.error);
        else console.log('[slack] webhook listening', r.url ? `(tunnel: ${r.url})` : '(no tunnel)');
      });
    }
    // Auto-start the generic webhook only for endpoints the user has explicitly
    // enabled (each with its own secret) — never a default-on public surface.
    // Opt-in, like Slack; an install with no enabled endpoint opens no tunnel.
    if (enabledWebhookEndpoints().length > 0) {
      void startWebhookServer().then((r) => {
        if (!r.ok) console.error('[webhook] auto-start failed:', r.error);
        else console.log('[webhook] listening', r.url ? `(tunnel: ${r.url})` : '(no tunnel)');
      });
    }
    if (!inHiveHost) app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  // before-quit covers Cmd-Q / dock-quit; the per-window close handler covers
  // the red close button. Both routes hit the same warning UX.
  // Hive host: main's shell runs this check against the host's pushed PTY count.
  if (!inHiveHost) app.on('before-quit', (e) => {
    if (allowQuit) return;
    const count = ptyManager.list().length;
    if (count === 0) return;
    e.preventDefault();
    if (mainWindow) {
      mainWindow.focus();
      mainWindow.webContents.send('app:closeRequested', { ptyCount: count });
    }
  });

  // Chromium turns SIGTERM into app.quit(), which before-quit cancels while agents run, so Camp
  // hung until SIGKILL and every agent outlived it. A handler set once ready replaces Chromium's
  // (one set earlier never fires). once: a second signal still exits if teardown hangs.
  app.whenReady().then(() => {
    for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) process.once(sig, () => teardownAndQuit('signal'));
  });
  // Hive host: main forwards the signal it got (mainShell.ts).
  if (inHiveHost) (app as unknown as { on(ev: string, fn: () => void): void }).on('camp-signal', () => teardownAndQuit('signal'));

  // Every window loads the config once at start-up, so tell them all when a
  // setting is saved — a floor left out would keep showing what it opened with.
  onConfigWritten((config) => {
    schedulePoolPass();
    for (const w of allWindows) {
      if (w.isDestroyed() || w.webContents.isDestroyed()) continue;
      w.webContents.send('config:changed', config);
    }
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      // Full teardown, not a bare killAll: this path must also stop the proxy
      // sidecars and helper servers — on Windows a child is NOT killed when its
      // parent exits, so anything skipped here outlives the app.
      teardownAndQuit('window-all-closed');
    }
  });

  // Final analytics flush (session_ended + drain the send queue), bounded so a
  // hung network can never wedge quit: preventDefault ONCE, race the flush
  // against a short timeout, then exit hard.
  //
  // finish MUST be app.exit(), not a re-entrant app.quit(): when the quit was
  // initiated while a window was still open (the "kill all & quit" confirm path
  // calls teardownAndQuit → app.quit() and the window closes DURING that quit),
  // Electron is left with its internal is-quitting state set after this
  // preventDefault, and the later app.quit() is silently a no-op — no before-quit,
  // no will-quit, no quit; the main process idles forever with zero windows. On
  // Windows that stranded the whole Electron process group (main + GPU + network
  // service) after every agents-running quit. By this point teardown has already
  // run and the flush has finished or timed out, so an unconditional exit is
  // exactly what's left to do.
  // will-quit flushes the queued hive writes; this catches an exit that skipped it.
  installProbeQuitKill(app, process, () => hive.flushWritesSync());
  app.on('will-quit', (e) => {
    jobRunner.killAll();
    gamingModeMonitor.stop();
    globalShortcut.unregisterAll();
    if (analyticsFlushed) return;
    analyticsFlushed = true;
    e.preventDefault();
    const finish = (): void => app.exit(0);
    Promise.race([
      // A private display also goes when its helper sees our end of its stdin close.
      Promise.all([analytics.endSession(), stopAllUnityDisplays(), hive.flushCommits()]),
      new Promise<void>((r) => setTimeout(r, 1200))
    ]).then(finish, finish);
  });
}
export let analyticsFlushed = false;
