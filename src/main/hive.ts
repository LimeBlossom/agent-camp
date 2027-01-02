/**
 * The Hive - the on-disk multi-agent coordination layer.
 *
 * Lives under `<harnessHome>/hive/` as a single git repo that ONLY this main
 * process commits to (agents never call git - they just write files). See
 * HIVE.md for the full design. Responsibilities:
 *   - per-agent workspace (identity.md, memory.md, inbox/, outbox/, cursor.json)
 *   - hive identity (registry.json: id/role/cwd/session - what agents read),
 *     separate from the UI floor roster (`<harnessHome>/roster.json`)
 *   - shared blackboard (board.md), task ledger, and an append-only event log (log.jsonl)
 *   - a router that drains each agent's outbox into recipients' inboxes
 *
 * Human-in-the-loop is native to each agent's Claude Code session: permission
 * prompts surface in the agent's own terminal (and can be approved remotely via
 * `/remote-control`). The hive keeps no separate approval queue - a message aimed
 * at "human" is routed to the god/orchestrator, the human's proxy on the floor.
 *   - single-committer git with retry/backoff + stale-lock recovery
 *
 * Everything here runs in the Electron main process. HiveManager keeps its fields, wiring and routeOnce;
 * most method bodies live in the hive*.ts modules beside it (card 4500), behind one-line delegates.
 */
import type { AgentBalancerPatch, AgentBalancerState, AgentModelEntry } from '../shared/modelBalance';
import type { WorkerProjects } from '../shared/poolProjects';
import { freeBytesOn, type LowDiskDeps } from './lowDiskGuard';
import { hiveScratchRoot } from './workspacePaths';
import { AppendQueue, LatestWriter } from './asyncFileWriter';
import { nodeAsyncGit, nodeHiveStore, type HiveStore } from './hiveSeams';
import { type ApproveAction, git as approvedGit, patchIds } from './approvedMerge';
import { cardBase } from './cardRange';
import { type GateResolution, resolvedFromChain } from './gateResolution';
import { holdsUnseenCommit, isCleanRebaseOf } from './cleanRebase';
import { AsyncGitReads } from './asyncGitReads';
import type { BossPushRequest, BossPushResult } from './bossPush';
import type { CampRestartRequest, RestartResult } from './campRestart';
import { type CampSuiteEvidence, type CampSuiteResult, runCampMergeSuite } from './campMergeSuite';
import type { CapturePageRequest } from '../shared/pageCapture';
import type { CaptureResult } from './pageCapture';
import type { ChildProcess } from 'node:child_process';
import type { ClearPinRequest, ClearPinResult } from '../shared/agentClearPin';
import type { CreditsCardRunResult, NormalizedCreditsCardRunRequest } from '../shared/creditsCardRun';
import type { CurrentStep } from '../shared/cardSteps';
import { DeferredAskQueue } from './deferredAsks';
import { DoneArchiveIndex } from './doneArchive';
import { DoneTypechecks } from './mergePreflight';
import { DonePrechecks } from './donePrecheck';
import { MainCopyMemory } from './mainCopies';
import { type EscalationTarget, type ModelTiers, escalationTarget } from '../shared/modelTiers';
import type { ExplorationCard, ExplorationResult } from './cardExploration';
import type { HelperRun } from './claudeHelper';
import type { FreezeOrder, InterruptResult } from './agentInterrupt';
import { type GateAgent, type GateGit, carryGateResolution, claudeGateAgent, resolveGateConflict } from './gateConflict';
import { GateHoldTable } from './gateHolds';
import type { HarnessFfMergeDeps, HarnessFfMergeOutcome } from './harnessFfMerge';
import { HiveCommitMonitor } from './hiveCommitGuard';
import { type McpProbe, McpProbeCache } from './mcpProbe';
import { MergeEvalHost } from './mergeEvalHost';
import type { AppliedClaim } from './outboxClaim';
import type { MergeReviewer } from './mergeReview';
import { NudgeLedger } from './nudgeLedger';
import { type RedOnBaseResult, redOnBase, redOnBaseFor } from './redOnBase';
import { type FixInHead, noRedSeenHelp } from './testsCheckpoint';
import { campToolEngine } from '../shared/campToolCall';
import type { RelatedNotice } from '../shared/cardRelations';
import type { ReviewPassed } from './reviewPassedMerge';
import type { StartWork } from '../shared/dormantWake';
import { TurnTracker } from '../shared/focusedTime';
import { chmodSync, existsSync, readFileSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, isAbsolute, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { joinNote } from './taskPatch';
import type { CardEngineBlock } from './taskPatchShared';
import { loadMessageTemplate } from './messageTemplates';
import { pruneApprovedScratch } from './approvedMerge';
import { observeMemory } from './memoryGuard';
import { retireSupersededAsks } from '../shared/taskLedger';
import { runGtCoreCheck, runGtMergeSuite } from './gtMergeSuite';
import { GT_CARRY_CHECK_TIMEOUT_MS } from './gtCarryCheck';
import { warnOnce } from './cardClone';
import type { LockOptions } from './worktreeLocks';
import { BATCH_REVIEW_HOLD_MS, CAMP_BATCH_LAND_AT, HELD_ASK_SWEEP_MS, CAMP_MCP_CHECK_DELAY_MS, CAMP_SUITE_JOB_BOUND_MS, GT_SUITE_JOB_BOUND_MS, MEMORY_OBSERVE_MS, RED_ON_BASE_DEADLINE_MS, writeIfChanged, writeIfChangedIn, type AgentMeta, type FfEvalRun, type GateConflictStack, type HeldDone, type HiveMessage, type HiveTask, type MergeNotice, type PieceHeldDone, type Registry, type ReviewHeldDone } from './hiveTypes';
import type { VisualBlindHeard } from './visualVerdict';
import * as hiveSetup from './hiveSetup';
import * as branchRelease from './branchRelease';
import { readProcEntries, type ProcEntry } from './agentJobs';
import * as hivePrompts from './hivePrompts';
import * as hiveRouting from './hiveRouting';
import * as hivePool from './hivePool';
import * as hiveSwitches from './hiveSwitches';
import * as hiveMerge from './hiveMerge';
import type { SuiteLaneRun } from './suiteLaneRuns';
import type { MergeFinishedInput, MergeRunningInput } from '../shared/mergeProgress';
import * as hiveSuiteLanding from './hiveSuiteLanding';
import * as hiveInfraHold from './hiveInfraHold';
import * as hiveRework from './hiveRework';
import * as flakeCard from './flakeCard';
import * as redBaselineCard from './redBaselineCard';
import * as hiveModelRuns from './hiveModelRuns';
import * as hiveDoneGates from './hiveDoneGates';
import * as hiveReview from './hiveReview';
import * as hiveClaudeChange from './hiveClaudeChange';
import * as friction from './friction';
import * as reviewWaitRoute from './reviewWaitRoute';
import * as hiveAutoMerge from './hiveAutoMerge';
import * as hiveQueueReview from './hiveQueueReview';
import * as landedClose from './landedClose';
import * as playerTextGate from './playerTextGate';
import * as hiveSizeSkip from './hiveSizeSkip';
import * as hiveVerdictOnly from './hiveVerdictOnly';
import * as hiveTaskMessages from './hiveTaskMessages';
import * as hiveVisualPass from './hiveVisualPass';
import * as hiveContext from './hiveContext';
import * as pendingGateBackfill from './pendingGateBackfill';
import * as hiveBossHold from './hiveBossHold';
import * as mergeWait from './mergeWait';
import * as hiveIo from './hiveIo';
import * as hiveCampMcp from './hiveCampMcp';
import * as hivePromptFiles from './hivePromptFiles';
import * as hivePaths from './hivePaths';
import * as hiveEmit from './hiveEmit';
import * as hiveRoutePass from './hiveRoutePass';
import { sweepConfigChanges } from './claudeConfigApply';
import { MergeOnlySkipLog } from '../shared/mergeOnly';
import type { UnityLimitSource } from './unityBrokerConfig';

export { BOSS_DIGEST_FILE, FOCUS_BACKFILL_DELAY_MS, HIVE_COMMIT_MAX_DELAY_MS, HIVE_COMMIT_PATHSPECS, HIVE_COMMIT_QUIET_MS, RESULTS_MIGRATION_FILE, REVIEW_ESCALATE_AT, REVIEW_LOOP_LIMIT, REVIEW_LOOP_WINDOW_MS, REVIEW_SEND_BACK_BOSS_AT, REVIEW_SEND_BACK_CAP, STALE_WRAPUP_MAX_AGE_MS, combinedCommitMessage, livePathspecs, readTailLines, redactSecrets, reviewEscalation, suiteDeclineDetail, takeHandoff } from './hiveTypes';
export type { AgentMeta, HiveMessage, HiveTask, HumanQA, MessageAct, Registry, RegistryAgent, SpawnInjection } from './hiveTypes';
export { HOOK_SHIM_SOURCES, protocolBossMarkdown } from './hiveDocs';

export class HiveManager {
  /**
   * @param getHome  Lazily resolve harnessHome so the hive follows config changes.
   * @param emit     Optional sink for renderer-facing events (set by the main
   *                 process to `webContents.send`). Used to animate routed
   *                 messages on the office floor; a no-op in tests/headless.
   */
  constructor(
    public getHome: () => string | null,
    public emit?: (channel: string, payload: unknown) => boolean | void,
    /** The process table a git lock's holder is looked for in (worktreeLocks.LockOptions.procs). */
    public procs?: LockOptions['procs']
  ) {}

  routerTimer: NodeJS.Timeout | null = null;

  /** The home whose per-user agy and grok hook files this hive owns. Unset, those
   *  installers write nothing: one file serves every hive on the machine, so only the
   *  running app may claim it. */
  userConfigHome: string | null = null;
  setUserConfigHome(home: string | null): void { this.userConfigHome = home; }

  /** The studioHookLimits setting, read at each spawn (studioHookLimits.ts checks it). */
  readStudioHookLimits: () => unknown = () => undefined;
  /** The built agentRenameCli.js and Camp's data folder, for the hive-rename-agent script. */
  renameCli: { script: string; userData: string } | null = null;
  /** The built oldValueCli.js and Camp's data folder, for the hive-old-value script. */
  oldValueCli: { script: string; userData: string } | null = null;

  mcpProbes = new McpProbeCache(() => { const r = this.root(); return r ? join(r, 'mcp-probe.json') : null; });

  /** Quit: end any MCP probe server still running. */
  stopMcpProbes(): void { this.mcpProbes.stop(); }

  /** Replace the default-MCP startup check (tests). */
  setMcpProbe(probe: McpProbe): void { this.mcpProbes.setProbe(probe); }

  /** The embedded OTLP collector's loopback URL, set by the main process once the
   *  collector is bound (telemetry.ts). null = telemetry off → no OTel env is
   *  injected at spawn (the transcript reconciler remains the cost source). */
  _otelEndpoint: string | null = null;
  /** Point newly-spawned agents at the live telemetry collector. Call after the
   *  collector starts; only affects spawns made afterwards. */
  setOtelEndpoint(url: string | null): void {
    this._otelEndpoint = url;
  }
  /** The collector URL agents are pointed at, or null when telemetry is off. */
  otelEndpoint(): string | null {
    return this._otelEndpoint;
  }

  /** What the app running this hive actually IS: its version, and whether it is a
   *  packaged build or a local dev run.
   *
   *  Agents could not see this before, and it cost real time. A multi-agent
   *  investigation into anomalous file modes ran for hours before the explanation
   *  turned out to be that the operator had quit a downloaded build and started a
   *  local one, which inherits the launching shell's umask instead of Finder's
   *  022. No agent could observe that, several published conclusions had to be
   *  withdrawn, and log.jsonl carried no app-start marker to notice the switch
   *  from either. */
  _runtime: { version: string; packaged: boolean; appPath?: string } | null = null;
  setRuntimeInfo(info: { version: string; packaged: boolean; appPath?: string } | null): void {
    this._runtime = info;
  }
  runtimeInfo(): { version: string; packaged: boolean; appPath?: string } | null {
    return this._runtime;
  }

  /** Whether config.orchestratorMaySpawn is on, mirrored here so the prompt
   *  builder can decide whether to tell god the spawn queue is available. Set at
   *  bootstrap and on every config write; hive.ts deliberately does not import
   *  the config module. */
  _maySpawn = false;
  setOrchestratorMaySpawn(on: boolean): void {
    this._maySpawn = on;
  }
  orchestratorMaySpawn(): boolean {
    return this._maySpawn;
  }

  /** The run cap and start spacing the Unity broker reads, so the prompt states the limits it applies. */
  _unityLimits: UnityLimitSource = {};
  setUnityLimits(source: UnityLimitSource): void {
    this._unityLimits = source;
  }

  /** Outside script path for camp MCP server; unset falls back to bundled script. */
  _campMcpServerPath: string | null = null;
  setCampMcpServerPath(path: string | null): void {
    this._campMcpServerPath = path;
  }
  campMcpServerPath(): string | null {
    return this._campMcpServerPath;
  }
    campMcpServerScript(...a: Parameters<typeof hiveCampMcp.campMcpServerScript>) { return hiveCampMcp.campMcpServerScript.call(this, ...a); }

    campMcpEntry(...a: Parameters<typeof hiveCampMcp.campMcpEntry>) { return hiveCampMcp.campMcpEntry.call(this, ...a); }

    bossMcpServers(...a: Parameters<typeof hiveCampMcp.bossMcpServers>) { return hiveCampMcp.bossMcpServers.call(this, ...a); }

    installAgyCampMcp(...a: Parameters<typeof hiveCampMcp.installAgyCampMcp>) { return hiveCampMcp.installAgyCampMcp.call(this, ...a); }

  _campMcpCheckDelayMs = CAMP_MCP_CHECK_DELAY_MS;
  readonly campMcpSpawnedAt = new Map<string, number>();
  readonly campMcpTimers = new Map<string, ReturnType<typeof setTimeout>>();
  setCampMcpCheckDelayMs(ms: number): void { this._campMcpCheckDelayMs = ms; }
  cancelCampMcpChecks(...a: Parameters<typeof hiveCampMcp.cancelCampMcpChecks>) { return hiveCampMcp.cancelCampMcpChecks.call(this, ...a); }

    campMcpHealth(...a: Parameters<typeof hiveCampMcp.campMcpHealth>) { return hiveCampMcp.campMcpHealth.call(this, ...a); }

  scheduleCampMcpCheck(...a: Parameters<typeof hiveCampMcp.scheduleCampMcpCheck>) { return hiveCampMcp.scheduleCampMcpCheck.call(this, ...a); }

    bossSystemPrompt(...a: Parameters<typeof hivePromptFiles.bossSystemPrompt>) { return hivePromptFiles.bossSystemPrompt.call(this, ...a); }

    loadPromptTemplate(...a: Parameters<typeof hivePromptFiles.loadPromptTemplate>) { return hivePromptFiles.loadPromptTemplate.call(this, ...a); }

    loadPromptSection(...a: Parameters<typeof hivePromptFiles.loadPromptSection>) { return hivePromptFiles.loadPromptSection.call(this, ...a); }

  /** Read a message template from <hive>/prompts/messages/<key>.md afresh per send; null preserves bundled text. */
  loadMessageTemplate(key: string, values: Record<string, string | number | undefined | null> = {}): string | null {
    return loadMessageTemplate(this.root(), key, values);
  }


    root(...a: Parameters<typeof hivePaths.root>) { return hivePaths.root.call(this, ...a); }
  enabled(): boolean {
    return this.root() !== null;
  }
  agentDir(...a: Parameters<typeof hivePaths.agentDir>) { return hivePaths.agentDir.call(this, ...a); }
    sockPath(...a: Parameters<typeof hivePaths.sockPath>) { return hivePaths.sockPath.call(this, ...a); }
  shimPath(...a: Parameters<typeof hivePaths.shimPath>) { return hivePaths.shimPath.call(this, ...a); }
    proxyShimPath(...a: Parameters<typeof hivePaths.proxyShimPath>) { return hivePaths.proxyShimPath.call(this, ...a); }

    nodeLauncherPath(...a: Parameters<typeof hivePaths.nodeLauncherPath>) { return hivePaths.nodeLauncherPath.call(this, ...a); }

    writeNodeLauncher(...a: Parameters<typeof hivePaths.writeNodeLauncher>) { return hivePaths.writeNodeLauncher.call(this, ...a); }

    nodeLauncher(...a: Parameters<typeof hivePaths.nodeLauncher>) { return hivePaths.nodeLauncher.call(this, ...a); }

    nodeCommand(...a: Parameters<typeof hivePaths.nodeCommand>) { return hivePaths.nodeCommand.call(this, ...a); }

  /**
   * `<root>/bin/runtime` — the same bundled-node trick as `hive-node`, but the
   * wrapper is NAMED `node`, so anything that resolves `node` off PATH finds one.
   *
   * `hive-node` only covers commands WE generate. It does nothing for node that
   * the agent's own work needs at runtime: an MCP server declared as
   * `node ./server.js`, a provider CLI that shells out to node, a `.cjs` helper an
   * agent wrote itself. On a machine with no system node those all die with 127
   * exactly like the hooks did.
   *
   * This dir is APPENDED to the agent's PATH (see pty.spawn), never prepended: a
   * user who has their own node keeps their own version — we are strictly the
   * fallback. Prepending would silently swap every agent's node for Electron's
   * (20.18.1 as of Electron 32.3.3) underneath the user's own projects.
   *
   * NOTE: `node` only — deliberately no `npm`/`npx`. Electron bundles the Node
   * RUNTIME, not the npm CLI (which is ~12MB of JS we do not ship), so an `npm`
   * wrapper here could only be a stub that fails confusingly. A missing `npm` is
   * the honest signal; the install ladder (main/cliInstall.ts) detects it and
   * installs a REAL system Node — which brings npm with it. This shim is only the
   * last resort for when that install could not run (offline, or a platform with
   * no official installer).
   */
  runtimeBinDir(): string | null {
    const root = this.root();
    return root ? join(root, 'bin', 'runtime') : null;
  }
  writeRuntimeShims(...a: Parameters<typeof hiveSetup.writeRuntimeShims>) { return hiveSetup.writeRuntimeShims.call(this, ...a); }
  nodeRun(...a: Parameters<typeof hiveSetup.nodeRun>) { return hiveSetup.nodeRun.call(this, ...a); }
  nodeRunUnquoted(...a: Parameters<typeof hiveSetup.nodeRunUnquoted>) { return hiveSetup.nodeRunUnquoted.call(this, ...a); }

  /** One proxy sidecar per live proxy-tier agent, keyed by agentId. Spawned in
   *  ensureAgent, killed on PTY exit / removeAgent / app quit (index.ts) — so a
   *  dead agent never leaks an orphan loopback listener. */
  proxyChildren = new Map<string, ChildProcess>();
  ensureHive(...a: Parameters<typeof hiveSetup.ensureHive>) { return hiveSetup.ensureHive.call(this, ...a); }

  /** Per hive root, the protocol files' on-disk stamp after this process last reconciled them (card 3997). */
  protocolStamp = new Map<string, string>();
  protocolFilesStamp(...a: Parameters<typeof hiveSetup.protocolFilesStamp>) { return hiveSetup.protocolFilesStamp.call(this, ...a); }
  ensureProtocolFiles(...a: Parameters<typeof hiveSetup.ensureProtocolFiles>) { return hiveSetup.ensureProtocolFiles.call(this, ...a); }
  ensureHiveOnce(...a: Parameters<typeof hiveSetup.ensureHiveOnce>) { return hiveSetup.ensureHiveOnce.call(this, ...a); }
  ensureDispatcher(...a: Parameters<typeof hiveSetup.ensureDispatcher>) { return hiveSetup.ensureDispatcher.call(this, ...a); }

  ensuredHiveRoot: string | null = null;
  refreshInvalidCwd(...a: Parameters<typeof hiveSetup.refreshInvalidCwd>) { return hiveSetup.refreshInvalidCwd.call(this, ...a); }
  cwdValidity(...a: Parameters<typeof hiveSetup.cwdValidity>) { return hiveSetup.cwdValidity.call(this, ...a); }
  ensureAgent(...a: Parameters<typeof hiveSetup.ensureAgent>) { return hiveSetup.ensureAgent.call(this, ...a); }
  patchAgentRole(...a: Parameters<typeof hiveSetup.patchAgentRole>) { return hiveSetup.patchAgentRole.call(this, ...a); }
  recordSpawnedFor(...a: Parameters<typeof hiveSetup.recordSpawnedFor>) { return hiveSetup.recordSpawnedFor.call(this, ...a); }
  spawnedWorkersList(...a: Parameters<typeof hiveSetup.spawnedWorkersList>) { return hiveSetup.spawnedWorkersList.call(this, ...a); }
  archiveSpawnedOnClose(...a: Parameters<typeof hiveSetup.archiveSpawnedOnClose>) { return hiveSetup.archiveSpawnedOnClose.call(this, ...a); }
  dormancyPlan(...a: Parameters<typeof hiveSetup.dormancyPlan>) { return hiveSetup.dormancyPlan.call(this, ...a); }
  holdUnarchived(...a: Parameters<typeof hiveSetup.holdUnarchived>) { return hiveSetup.holdUnarchived.call(this, ...a); }
  clearUnarchiveHold(...a: Parameters<typeof hiveSetup.clearUnarchiveHold>) { return hiveSetup.clearUnarchiveHold.call(this, ...a); }
  /** Main's hook for an archived agent: its queued launch is cancelled. */
  onArchived: ((id: string) => void) | null = null;
  setArchived(...a: Parameters<typeof hiveSetup.setArchived>) {
    const changed = hiveSetup.setArchived.call(this, ...a);
    if (a[1] && this.registry().agents[a[0]]?.archived) this.onArchived?.(a[0]);
    return changed;
  }
  archiveOnExit(...a: Parameters<typeof hiveSetup.archiveOnExit>) { return hiveSetup.archiveOnExit.call(this, ...a); }
  setDormancy(...a: Parameters<typeof hiveSetup.setDormancy>) { return hiveSetup.setDormancy.call(this, ...a); }
  /** Card 639: what an agent has done since its last prompt that lets a Stop pass with a card still doing. */
  private readonly exitEntries = new Map<string, Map<string, { cardId: string | null; kind: string; answered?: boolean }>>();
  private readonly exitSessions = new Map<string, string>();
  /** Stop blocks sent since the last prompt or tool call (the gate blocks once, then lets the turn end). */
  readonly workerStopBlocks = new Map<string, number>();
  exitSignals(agentId: string): Array<{ cardId: string | null; kind: string }> { return [...(this.exitEntries.get(agentId)?.values() ?? [])].map(({ cardId, kind }) => ({ cardId, kind })); }
  /** The harness accepted an ask or a done: this agent has spoken for the card (null covers every doing card). */
  recordExit(agentId: string, cardId: string | null, kind: string): void {
    let set = this.exitEntries.get(agentId);
    if (!set) this.exitEntries.set(agentId, set = new Map());
    set.set(`${cardId ?? ''}\u0000${kind}`, { cardId, kind });
  }
  /** A prompt reached the agent (hook or harness delivery): the turn it starts owes a fresh exit. */
  onPromptDelivered(agentId: string, sessionId?: string): void {
    this.exitEntries.delete(agentId); this.workerStopBlocks.delete(agentId);
    if (sessionId) this.exitSessions.set(agentId, sessionId);
  }
  /** A new session id is a new run: earlier exits do not carry over. */
  noteSession(agentId: string, sessionId?: string): void {
    if (!sessionId) return;
    const prior = this.exitSessions.get(agentId);
    if (prior === undefined) this.exitSessions.set(agentId, sessionId);
    else if (prior !== sessionId) this.onPromptDelivered(agentId, sessionId);
  }
  /** The Boss answered this agent's ask about a card. Its entry keeps covering the Stop while another ask is still open;
   *  once every ask is answered the set is empty and the next Stop is gated again. */
  answerAsk(agentId: string, cardId: string): void {
    const set = this.exitEntries.get(agentId); if (!set) return;
    for (const e of set.values()) if (e.cardId === cardId) e.answered = true;
    if ([...set.values()].every((e) => e.answered)) this.exitEntries.delete(agentId);
  }
  setOnHold(id: string, hold: boolean) { return this.setAgentHold(id, hold); }
  setAgentHold(...a: Parameters<typeof hiveSetup.setAgentHold>) { return hiveSetup.setAgentHold.call(this, ...a); }
  codexSandboxOf(...a: Parameters<typeof hiveSetup.codexSandboxOf>) { return hiveSetup.codexSandboxOf.call(this, ...a); }
  setCodexSandbox(...a: Parameters<typeof hiveSetup.setCodexSandbox>) { return hiveSetup.setCodexSandbox.call(this, ...a); }
  workspaceOf(...a: Parameters<typeof hiveSetup.workspaceOf>) { return hiveSetup.workspaceOf.call(this, ...a); }
  capabilitiesOf(...a: Parameters<typeof hiveSetup.capabilitiesOf>) { return hiveSetup.capabilitiesOf.call(this, ...a); }
  brokerAgent(...a: Parameters<typeof hiveSetup.brokerAgent>) { return hiveSetup.brokerAgent.call(this, ...a); }
  setWorkspace(...a: Parameters<typeof hiveSetup.setWorkspace>) { return hiveSetup.setWorkspace.call(this, ...a); }
  cancelRename(...a: Parameters<typeof hiveSetup.cancelRename>) { return hiveSetup.cancelRename.call(this, ...a); }
  renameAgent(...a: Parameters<typeof hiveSetup.renameAgent>) { return hiveSetup.renameAgent.call(this, ...a); }
  recordSession(...a: Parameters<typeof hiveSetup.recordSession>) { return hiveSetup.recordSession.call(this, ...a); }
  lastSession(...a: Parameters<typeof hiveSetup.lastSession>) { return hiveSetup.lastSession.call(this, ...a); }
  sandboxWritableDirs(...a: Parameters<typeof hiveSetup.sandboxWritableDirs>) { return hiveSetup.sandboxWritableDirs.call(this, ...a); }
  hookSettings(...a: Parameters<typeof hiveSetup.hookSettings>) { return hiveSetup.hookSettings.call(this, ...a); }
  startableCatalogMcp(...a: Parameters<typeof hiveSetup.startableCatalogMcp>) { return hiveSetup.startableCatalogMcp.call(this, ...a); }
  copyBundledSkills(...a: Parameters<typeof hiveSetup.copyBundledSkills>) { return hiveSetup.copyBundledSkills.call(this, ...a); }
  startProxyBridgeWithRetry(...a: Parameters<typeof hiveSetup.startProxyBridgeWithRetry>) { return hiveSetup.startProxyBridgeWithRetry.call(this, ...a); }
  startProxyBridge(...a: Parameters<typeof hiveSetup.startProxyBridge>) { return hiveSetup.startProxyBridge.call(this, ...a); }
  stopProxyBridge(...a: Parameters<typeof hivePrompts.stopProxyBridge>) { return hivePrompts.stopProxyBridge.call(this, ...a); }
  stopAllProxyBridges(...a: Parameters<typeof hivePrompts.stopAllProxyBridges>) { return hivePrompts.stopAllProxyBridges.call(this, ...a); }
  drainForStop(...a: Parameters<typeof hivePrompts.drainForStop>) { return hivePrompts.drainForStop.call(this, ...a); }
  identityText(...a: Parameters<typeof hivePrompts.identityText>) { return hivePrompts.identityText.call(this, ...a); }
  toolsLineFor(...a: Parameters<typeof hivePrompts.toolsLineFor>) { return hivePrompts.toolsLineFor.call(this, ...a); }
  injectedPrompt(...a: Parameters<typeof hivePrompts.injectedPrompt>) { return hivePrompts.injectedPrompt.call(this, ...a); }
  injectedPromptParts(...a: Parameters<typeof hivePrompts.injectedPromptParts>) { return hivePrompts.injectedPromptParts.call(this, ...a); }

  /** The Boss's wake-request reasons, consumed by the next spawn of that agent. */
  wakeReasons = new Map<string, string>();
  /** Card snip-20261207-151431: which inbox ids each session was already told about. */
  readonly nudges = new NudgeLedger();
  /** tasks.json mtime the my-tasks.md views were last built from. */
  taskViewsMtime = -1;

  /** The card each agent's last fresh-start model pick was made for, consumed by its next start prompt (card 2271). */
  pickedCards = new Map<string, string>();

  /** The card each agent's current session was started on (card 2273): the floor's "working on" card reads this. */
  sessionCardIds = new Map<string, string>();
  /** Cards already `doing` for each agent when its current session began, so pre-existing doing cards do not log as mid-session switches. */
  sessionBaselineDoing = new Map<string, Set<string>>();
  sessionSeq = new Map<string, number>();
  switchLogged = new Set<string>();
  sessionCardOf(...a: Parameters<typeof hivePrompts.sessionCardOf>) { return hivePrompts.sessionCardOf.call(this, ...a); }
  sessionCardMap(...a: Parameters<typeof hivePrompts.sessionCardMap>) { return hivePrompts.sessionCardMap.call(this, ...a); }
  notePickedCard(...a: Parameters<typeof hivePrompts.notePickedCard>) { return hivePrompts.notePickedCard.call(this, ...a); }
  sessionCard(...a: Parameters<typeof hivePrompts.sessionCard>) { return hivePrompts.sessionCard.call(this, ...a); }
  launchCard(...a: Parameters<typeof hivePrompts.launchCard>) { return hivePrompts.launchCard.call(this, ...a); }
  forgetSession(...a: Parameters<typeof hivePrompts.forgetSession>) { return hivePrompts.forgetSession.call(this, ...a); }
  noteWakeReason(...a: Parameters<typeof hivePrompts.noteWakeReason>) { return hivePrompts.noteWakeReason.call(this, ...a); }
  ledgerTasks(...a: Parameters<typeof hivePrompts.ledgerTasks>) { return hivePrompts.ledgerTasks.call(this, ...a); }
  startPrompt(...a: Parameters<typeof hivePrompts.startPrompt>) { return hivePrompts.startPrompt.call(this, ...a); }
  pickStartCards(...a: Parameters<typeof hivePrompts.pickStartCards>) { return hivePrompts.pickStartCards.call(this, ...a); }
  repickStart<S extends { text: string; input: StartWork; cardId?: string }>(meta: AgentMeta, start: S): S { return hivePrompts.repickStart.call(this, meta, start) as S; }

  /** Runs the visual gate's blind naming session (card 582); unset uses the headless claude CLI. */
  blindRun: HelperRun | null = null;
  blindInFlight = new Map<string, Promise<VisualBlindHeard>>();
  blindVotesConfig: () => { count?: number; need?: number } | undefined = () => undefined;
  explorer: ((card: ExplorationCard, cwd: string, hiveRoot: string | null) => Promise<ExplorationResult | null>) | null = null;
  setExplorer(...a: Parameters<typeof hivePrompts.setExplorer>) { return hivePrompts.setExplorer.call(this, ...a); }
  withStartPacket<S extends { text: string; input: StartWork }>(meta: AgentMeta, start: S, cwd: string): Promise<S> { return hivePrompts.withStartPacket.call(this, meta, start, cwd) as Promise<S>; }
  withExploration<S extends { text: string; input: StartWork }>(meta: AgentMeta, start: S, cwd: string): Promise<S> { return hiveRouting.withExploration.call(this, meta, start, cwd) as Promise<S>; }
  appendHelperLedger(...a: Parameters<typeof hiveRouting.appendHelperLedger>) { return hiveRouting.appendHelperLedger.call(this, ...a); }
  claimNudgeIds(...a: Parameters<typeof hiveRouting.claimNudgeIds>) { return hiveRouting.claimNudgeIds.call(this, ...a); }
  releaseNudgeIds(...a: Parameters<typeof hiveRouting.releaseNudgeIds>) { return hiveRouting.releaseNudgeIds.call(this, ...a); }
  taskRepos(...a: Parameters<typeof hiveRouting.taskRepos>) { return hiveRouting.taskRepos.call(this, ...a); }
  refreshTaskViews(...a: Parameters<typeof hiveRouting.refreshTaskViews>) { return hiveRouting.refreshTaskViews.call(this, ...a); }
  logCardSwitch(...a: Parameters<typeof hiveRouting.logCardSwitch>) { return hiveRouting.logCardSwitch.call(this, ...a); }
  normalize(...a: Parameters<typeof hiveRouting.normalize>) { return hiveRouting.normalize.call(this, ...a); }
  deliver(...a: Parameters<typeof hiveRouting.deliver>) { return hiveRouting.deliver.call(this, ...a); }
  send(...a: Parameters<typeof hiveRouting.send>) { return hiveRouting.send.call(this, ...a); }
  isWorkMailToCardWorker(...a: Parameters<typeof hiveRouting.isWorkMailToCardWorker>) { return hiveRouting.isWorkMailToCardWorker.call(this, ...a); }
  routeMessage(...a: Parameters<typeof hiveRouting.routeMessage>) { return hiveRouting.routeMessage.call(this, ...a); }
  digestForBoss(...a: Parameters<typeof hiveRouting.digestForBoss>) { return hiveRouting.digestForBoss.call(this, ...a); }
  fileBossDigest(...a: Parameters<typeof hiveRouting.fileBossDigest>) { return hiveRouting.fileBossDigest.call(this, ...a); }
  removeDigestLines(...a: Parameters<typeof hiveRouting.removeDigestLines>) { return hiveRouting.removeDigestLines.call(this, ...a); }
  readDigestLines(...a: Parameters<typeof hiveRouting.readDigestLines>) { return hiveRouting.readDigestLines.call(this, ...a); }
  bossDigest(...a: Parameters<typeof hiveRouting.bossDigest>) { return hiveRouting.bossDigest.call(this, ...a); }
  takeBossDigest(...a: Parameters<typeof hiveRouting.takeBossDigest>) { return hiveRouting.takeBossDigest.call(this, ...a); }
  writeSendReceipt(...a: Parameters<typeof hiveRouting.writeSendReceipt>) { return hiveRouting.writeSendReceipt.call(this, ...a); }

  /** Decision mail delivered to Pikachu since its last compaction (mainBoot compacts after a decision). */
  bossDecisionsSinceCompact = 0;
  /** Set by the app boot: only then does the hive seat Pichu (tests build a single-Boss hive unless they call it). */
  standingDispatcher = false;
    dispatcherId(...a: Parameters<typeof hivePaths.dispatcherId>) { return hivePaths.dispatcherId.call(this, ...a); }

  /** Observer invoked for EVERY routed message with its resolved targets.
   *  Used by main-process features that react to hive traffic (closing time). */
  routedObserver: ((msg: HiveMessage, targets: string[], meta?: { doneAlreadyReported?: boolean }) => void) | null = null;
  setRoutedObserver(cb: ((msg: HiveMessage, targets: string[], meta?: { doneAlreadyReported?: boolean }) => void) | null): void {
    this.routedObserver = cb;
  }

  /** Observer invoked when a worker's done enters the suite hold before routing. */
  doneReportedObserver: ((agentId: string) => void) | null = null;
  setDoneReportedObserver(cb: ((agentId: string) => void) | null): void {
    this.doneReportedObserver = cb;
  }

  /** Ids of agents with a live PTY, which broadcast fan-out is limited to. Main
   *  supplies it; unset, the registry `dormant` flag decides who is asleep. */
  liveAgentSource: (() => string[]) | null = null;
  livePtyCheck: ((agentId: string) => boolean) | null = null;
  /** Main supplies whether an agent has a live PTY; unset, no archive is refused for one (card 5570-2). */
  setLivePtyCheck(fn: ((agentId: string) => boolean) | null): void { this.livePtyCheck = fn; }
  hasLivePty(agentId: string): boolean { try { return this.livePtyCheck?.(agentId) === true; } catch { return false; } }
  /** True when a live session has ended its turn: it is waiting, not working on any card. */
  agentIdleSource: ((agentId: string) => boolean) | null = null;
  /** Main's at-rest check (between turns); unset, a live agent counts as mid-turn. */
  agentAtRestSource: ((agentId: string) => boolean) | null = null;
  closingTimeSource: (() => boolean) | null = null;
  /** Main's end of the keeper's session once its verdict is recorded (mainServices). */
  vaultKeeperParker: ((agentId: string) => void) | null = null;
  /** Merge-only floor mode (config mergeOnly), read live so a toggle holds the next start. */
  mergeOnlySource: (() => boolean) | null = null;
  mergeOnlySkips = new MergeOnlySkipLog();
  poolWorkerCountSource?: () => number;
  poolWorkerConfigSource?: (id: string) => { projects: WorkerProjects; kinds: readonly string[]; needs?: readonly string[] } | undefined;
  poolWorkerNeedsSource?: (id: string) => readonly string[] | undefined;
  poolEnrollSink?: (id: string, role: string, quiet?: boolean) => void;
  /** Told each log row's kind after it is queued for log.jsonl. */
  logSink?: (kind: unknown) => void;
  closingSessionInfo: { active: boolean; startedAt: number; generation: number } = {
    active: false,
    startedAt: 0,
    generation: 0
  };
  closingSessionSource: (() => { active: boolean; startedAt: number; generation: number }) | null = null;
  /** Cards whose worker testsReady is being run against the merge base (card 2050), by card id to worker. */
  redOnBasePending = new Map<string, string>();
  /** One merge head per small card is decided at a time (card 2237); the key lives only while its verdict runs. */
  readonly smallCloseInFlight = new Set<string>();
  /** Card held-done-autoaccept: cardId -> the dones refused while that card's base check ran; the verdict replays or drops them. */
  heldDones = new Map<string, HeldDone[]>();
  /** Card 2186: the one done held per card for a missing piece (tokens, testsReady, a typechecking worktree), by card id. */
  pieceHeldDones = new Map<string, PieceHeldDone>();
  pieceHeldLoaded = false;
  /** Outbox files of dones just replayed from a piece hold: the worker already knows they are held, so a base-check hold mails nothing. */
  pieceReplayedFiles = new Set<string>();
  /** Card 2182: the done held at "awaits Boss review", by card id; the Boss's reviewPassed at its head replays it. */
  reviewHeldDones = new Map<string, ReviewHeldDone>();
  lastAwaitsReview: string | null = null;
  /** The card this done was just asked to be redone on: routing opens no review of the head that was refused. */
  freshDoneAsked: string | null = null;
  /** Card 453: the card whose reviewer verdict is being applied; its review card closing then is the verdict, not a dead record. */
  verdictInFlight: string | null = null;
  /** Set while a done's merge attempt skipped on an approval hold, so the done still opens its code review. */
  lastApprovalHeld = false;
  /** The done the router is working on, so an approval mail sent meanwhile carries it. */
  routingDone: HiveMessage | null = null;
  /** The last approval mail that reached the Boss, so a merge refusal knows whether its reason was in one. */
  lastApprovalMail: { cardId: string; body: string } | null = null;
  /** The card whose review opens once the merge evaluation of its done returns; its approval hold waits for that review. */
  reviewOpening: string | null = null;
  /** Card 2441: set when the last autoFfMergeOnDone took the done into the merge path (its merge review runs or ran). */
  lastMergeFlowStarted = false;
  /** The card of the done the last autoFfMergeOnDone queued for the Camp suite. */
  lastPendingCard: string | null = null;
  /** Card 826: why the last pendingSuite answer re-queues a gated done (stale evidence), for the suite-requeued row. */
  lastRequeueReason: string | null = null;
  /** Card 826: the suite job running in each lane (GT = true), resolved once its run and its landing settle. */
  readonly suiteJobInFlight = new Map<boolean, Set<{ branch: string; done: Promise<unknown> }>>();
  /** Held done file -> the card marked verifying while it waits at the Camp gate. */
  readonly campSuiteCards = new Map<string, string>();
  /** Card 2182: cards whose held done was replayed on the Boss's reviewPassed; their merge closes the card. */
  replayedReviewDones = new Set<string>();
  /** SHA-256 of each review-accepted-<card>.json the harness wrote, by path, persisted in replay-hashes.json: a file of that name with other content was hand-written. */
  readonly replayFileHashes = new Map<string, string>();
  replayHashesLoaded = false;
  redOnBaseRuns = new Set<Promise<void>>();
  /** Agents whose session waits on a base check run and its checkpoint (hivePool.awaitsBaseCheck). */
  baseCheckSessions = new Set<{ agentId: string }>();
  redOnBaseDeps: { run: (worktree: string, head: string, cardId?: string, kind?: string) => Promise<RedOnBaseResult | null>; deadlineMs: number } = { run: (w, h, c, k) => redOnBaseFor({ worktree: w, head: h, kind: k }, c, redOnBase), deadlineMs: RED_ON_BASE_DEADLINE_MS };
  testsReadyObserver: ((sender: string, cardId: string, ready: NonNullable<HiveTask['testsReady']>) => void | Promise<{ fired: boolean }>) | null = null;
  stepObserver: ((sender: string, cardId: string, from: CurrentStep, to: CurrentStep) => void) | null = null;
  /** Card 2228: runs Camp's design review once a design stepDone records it pending. */
  designReviewObserver: ((cardId: string) => void) | null = null;
  /** config.json claudeWritableDirs, read at each use (unset: the default list). */
  claudeWritableSetting: () => unknown = () => undefined;
  /** The live claude-config repo; unset, no done changes it. */
  claudeConfigDir: string | null = null;
  restartAgentHook: Parameters<HiveManager['setRestartAgentHook']>[0] = null;
  interruptAgentHook: ((sender: string, body: Record<string, unknown>) => Promise<InterruptResult>) | null = null;
  freezeInterruptHook: ((order: FreezeOrder) => void) | null = null;
  restartCampHook: Parameters<HiveManager['setRestartCampHook']>[0] = null;
  bossPushHook: ((request: BossPushRequest) => BossPushResult) | null = null;
  archiveAgentGuard: ((id: string, endSession: boolean) => string | null) | null = null;
  archiveSessionEnder: ((id: string) => void) | null = null;
  freshStartHook: ((agentId: string, cardId: string, repick?: boolean) => void) | null = null;
  cardPatchGate: ((sender: string, cardId: string, patch: Record<string, unknown>, ledger: readonly unknown[]) => string | null) | null = null;
  /** Called when a card is delivered to an agent whose session is live and idle: main ends it through the handoff path and starts a fresh one. */
  /** Main's restart of a hung agent; called with the authenticated sender after the Boss-only checks pass. */
  setRestartAgentHook(cb: ((sender: string, body: Record<string, unknown>) => Promise<{ ok: boolean; error?: string; warnings?: string[] }> | { ok: boolean; error?: string }) | null): void {
    this.restartAgentHook = cb;
  }
  /** Main's Boss interrupt of an agent; called with the authenticated sender after the Boss-only checks pass. */
  setInterruptAgentHook(cb: ((sender: string, body: Record<string, unknown>) => Promise<InterruptResult>) | null): void {
    this.interruptAgentHook = cb;
  }
  /** Main interrupts the assignee of a doing card that a Boss or Lime edit froze (freezeOrder). */
  setFreezeInterruptHook(cb: ((order: FreezeOrder) => void) | null): void {
    this.freezeInterruptHook = cb;
  }
  /** Main's brokered Boss push (card 2506): checks the owner and pushes with Camp's own credentials. */
  setBossPushHook(cb: ((request: BossPushRequest) => BossPushResult) | null): void {
    this.bossPushHook = cb;
  }
  setRestartCampHook(cb: ((sender: string, request: CampRestartRequest) => RestartResult | Promise<RestartResult>) | null): void {
    this.restartCampHook = cb;
  }
  /** Main's veto on a Boss archive request: a reason string refuses it (e.g. a live session). */
  setArchiveAgentGuard(cb: ((id: string, endSession: boolean) => string | null) | null): void {
    this.archiveAgentGuard = cb;
  }
  /** Main's hook that stops the agent's process and closes its tab; runs only after the guard allowed an endSession archive. */
  setArchiveSessionEnder(cb: ((id: string) => void) | null): void {
    this.archiveSessionEnder = cb;
  }
  clearPinHook: ((sender: string, request: ClearPinRequest) => ClearPinResult) | null = null;
  /** Main's handler for a Boss clear-pin request; runs through the same path as /api/clear-pin. */
  setClearPinHook(cb: ((sender: string, request: ClearPinRequest) => ClearPinResult) | null): void {
    this.clearPinHook = cb;
  }
  creditsCardHook: ((sender: string, request: NormalizedCreditsCardRunRequest, onStarted: () => void) => Promise<CreditsCardRunResult>) | null = null;
  /** Main's handler for a Boss run-credits-card request. */
  setCreditsCardHook(cb: ((sender: string, request: NormalizedCreditsCardRunRequest, onStarted: () => void) => Promise<CreditsCardRunResult>) | null): void {
    this.creditsCardHook = cb;
  }
  capturePageHook: ((request: CapturePageRequest) => Promise<CaptureResult>) | null = null;
  /** Main's in-process page capture (pageCapture.ts) for a capture-page act from any agent. */
  setCapturePageHook(cb: ((request: CapturePageRequest) => Promise<CaptureResult>) | null): void {
    this.capturePageHook = cb;
  }
  setFreshStartHook(cb: ((agentId: string, cardId: string, repick?: boolean) => void) | null): void {
    this.freshStartHook = cb;
  }
  setAgentIdleSource(cb: ((agentId: string) => boolean) | null): void {
    this.agentIdleSource = cb;
  }

  setLiveAgentSource(cb: (() => string[]) | null): void {
    this.liveAgentSource = cb;
  }
  setAgentAtRestSource(cb: ((agentId: string) => boolean) | null): void {
    this.agentAtRestSource = cb;
  }

  /** Main's ClosingTimeController.isActive, which outbox card edits are checked against. */
  modelTiersSource: (() => ModelTiers) | null = null;
  /** The camp tier lists (config.json modelTiers), for the walk agent-config reports. */
  setModelTiersSource(cb: (() => ModelTiers) | null): void {
    this.modelTiersSource = cb;
  }

  currentEntrySource: ((agentId: string) => AgentModelEntry | undefined) | null = null;
  /** The engine an agent's session runs on now, which an escalation steps up from. */
  setCurrentEntrySource(cb: ((agentId: string) => AgentModelEntry | undefined) | null): void {
    this.currentEntrySource = cb;
  }

  /** Where escalating a card of `assignee` moves it: one tier above its current engine. */
  escalationTargetFor(assignee: unknown): EscalationTarget | undefined {
    const tiers = this.modelTiersSource?.();
    if (!tiers) return undefined;
    return escalationTarget(tiers, typeof assignee === 'string' ? this.currentEntrySource?.(assignee) : undefined);
  }

  setClosingTimeSource(cb: (() => boolean) | null): void {
    this.closingTimeSource = cb;
  }

  setMergeOnlySource(cb: (() => boolean) | null): void {
    this.mergeOnlySource = cb;
  }

  /** Logs a card merge-only held, at most once per interval for all cards. */
  noteMergeOnlySkip(cardId: string, where: string): void {
    const ids = this.mergeOnlySkips.note(cardId, Date.now());
    if (ids) this.appendLog({ kind: 'merge-only-skip', where, cards: ids });
  }

  /** The cards a headless SDK wake of this agent is running on, lead first; [] when none runs (card 1899). */
  setWakeCardsOf(cards: (agentId: string, atMs: number) => readonly string[]): void {
    this.wakeCardsOf = cards;
  }

  wakeCardsOf?: (agentId: string, atMs: number) => readonly string[];
  setPoolOwnerSettled(...a: Parameters<typeof hivePool.setPoolOwnerSettled>) { return hivePool.setPoolOwnerSettled.call(this, ...a); }
  setOwnerQuotaBlocked(...a: Parameters<typeof hivePool.setOwnerQuotaBlocked>) { return hivePool.setOwnerQuotaBlocked.call(this, ...a); }
  setAgentOff(...a: Parameters<typeof hivePool.setAgentOff>) { return hivePool.setAgentOff.call(this, ...a); }
  setCardEngineBlock(...a: Parameters<typeof hivePool.setCardEngineBlock>) { return hivePool.setCardEngineBlock.call(this, ...a); }
  setPoolWorkerUnavailableSource(...a: Parameters<typeof hivePool.setPoolWorkerUnavailableSource>) { return hivePool.setPoolWorkerUnavailableSource.call(this, ...a); }
  setPoolOwnerFence(...a: Parameters<typeof hivePool.setPoolOwnerFence>) { return hivePool.setPoolOwnerFence.call(this, ...a); }
  setPoolWorkerConfigSource(...a: Parameters<typeof hivePool.setPoolWorkerConfigSource>) { return hivePool.setPoolWorkerConfigSource.call(this, ...a); }
  setPoolWorkerNeedsSource(...a: Parameters<typeof hivePool.setPoolWorkerNeedsSource>) { return hivePool.setPoolWorkerNeedsSource.call(this, ...a); }
  setPoolWorkerCountSource(...a: Parameters<typeof hivePool.setPoolWorkerCountSource>) { return hivePool.setPoolWorkerCountSource.call(this, ...a); }
  setPoolEnrollSink(...a: Parameters<typeof hivePool.setPoolEnrollSink>) { return hivePool.setPoolEnrollSink.call(this, ...a); }
  setPoolBrokerRunSource(...a: Parameters<typeof hivePool.setPoolBrokerRunSource>) { return hivePool.setPoolBrokerRunSource.call(this, ...a); }
  setPoolOwnerRestartSource(...a: Parameters<typeof hivePool.setPoolOwnerRestartSource>) { return hivePool.setPoolOwnerRestartSource.call(this, ...a); }
  onPoolLedgerChange(...a: Parameters<typeof hivePool.onPoolLedgerChange>) { return hivePool.onPoolLedgerChange.call(this, ...a); }

  poolOwnerSettled?: (id: string) => true | string;
  ownerQuotaBlocked?: (id: string) => boolean;
  agentOff?: (id: string) => boolean;
  cardEngineBlock?: CardEngineBlock;
  poolWorkerUnavailableSource?: (id: string) => boolean;
  poolLedgerChanged?: () => void;
  poolOwnerPaused?: (id: string) => boolean;
  poolOwnerRestarting?: (id: string) => boolean;
  poolBrokerRun?: (id: string, cardId: string) => boolean;
  poolOwnerFence?: (id: string) => void;
  isAgentUnavailable(...a: Parameters<typeof hivePool.isAgentUnavailable>) { return hivePool.isAgentUnavailable.call(this, ...a); }
  isAgentUnavailableOrOff(...a: Parameters<typeof hivePool.isAgentUnavailableOrOff>) { return hivePool.isAgentUnavailableOrOff.call(this, ...a); }
  isPoolOwnerRestarting(...a: Parameters<typeof hivePool.isPoolOwnerRestarting>) { return hivePool.isPoolOwnerRestarting.call(this, ...a); }
  isPoolCardOffItsWorker(...a: Parameters<typeof hivePool.isPoolCardOffItsWorker>) { return hivePool.isPoolCardOffItsWorker.call(this, ...a); }
  unfinishedWorkHold(...a: Parameters<typeof hivePool.unfinishedWorkHold>) { return hivePool.unfinishedWorkHold.call(this, ...a); }
  hasStartedOnSendBack(...a: Parameters<typeof hivePool.hasStartedOnSendBack>) { return hivePool.hasStartedOnSendBack.call(this, ...a); }
  isPoolAssigneeNotFree(...a: Parameters<typeof hivePool.isPoolAssigneeNotFree>) { return hivePool.isPoolAssigneeNotFree.call(this, ...a); }
  doneHeld(...a: Parameters<typeof hivePool.doneHeld>) { return hivePool.doneHeld.call(this, ...a); }
  heldOff(card: unknown) { return hiveSwitches.heldOff.call(this, card); }
  holdsHeldCard(agentId: string) { return hiveSwitches.holdsHeldCard.call(this, agentId); }
  heldOffId(cardId: string) { return hiveSwitches.heldOffId.call(this, cardId); }
  resumableCardIds(agentId: string) { return hiveSwitches.resumableCardIds.call(this, agentId); }
  heldOffCards(agentId?: string) { return hiveSwitches.heldOffCards.call(this, agentId); }
  wakingInbox(...a: Parameters<typeof hiveSwitches.wakingInbox>) { return hiveSwitches.wakingInbox.call(this, ...a); }
  offerCards<T extends { id?: unknown }>(agentId: string, open: readonly T[]) { return hivePool.offerCards.call(this, agentId, open) as { cards: T[]; heldCards?: T[]; awaitingCheck?: true }; }
  awaitsBaseCheck(...a: Parameters<typeof hivePool.awaitsBaseCheck>) { return hivePool.awaitsBaseCheck.call(this, ...a); }
  ownWorkReason(...a: Parameters<typeof hivePool.ownWorkReason>) { return hivePool.ownWorkReason.call(this, ...a); }
  requeuePoolCard(...a: Parameters<typeof hivePool.requeuePoolCard>) { return hivePool.requeuePoolCard.call(this, ...a); }
  fallbackWorkerFor(...a: Parameters<typeof hivePool.fallbackWorkerFor>) { return hivePool.fallbackWorkerFor.call(this, ...a); }
  reclaimUnavailablePoolCards(...a: Parameters<typeof hivePool.reclaimUnavailablePoolCards>) { return hivePool.reclaimUnavailablePoolCards.call(this, ...a); }

  knownPoolWorkers(): Set<string> {
    const reg = this.registry();
    return new Set(Object.entries(reg.agents)
      .filter(([id, agent]) => id !== reg.godId && !agent.isGod && !agent.isAssistant)
      .map(([id]) => id));
  }

  setClosingSessionSource(cb: (() => { active: boolean; startedAt: number; generation: number }) | null): void {
    this.closingSessionSource = cb;
  }

  setClosingSessionInfo(info: Partial<{ active: boolean; startedAt: number; generation: number }>): void {
    this.closingSessionInfo = { ...this.closingSessionInfo, ...info };
  }

  isClosingActive(): boolean {
    if (this.closingTimeSource) {
      try { return !!this.closingTimeSource(); } catch { return false; }
    }
    if (this.closingSessionSource) {
      try { return !!this.closingSessionSource().active; } catch { return false; }
    }
    return this.closingSessionInfo.active;
  }

  getClosingSessionStartedAt(): number {
    if (this.closingSessionSource) {
      try { return this.closingSessionSource().startedAt; } catch { return 0; }
    }
    return this.closingSessionInfo.startedAt;
  }

  getClosingGeneration(): number {
    if (this.closingSessionSource) {
      try { return this.closingSessionSource().generation; } catch { return 0; }
    }
    return this.closingSessionInfo.generation;
  }

  /** A worker's card patch, checked against the pre-edit ledger: a refusal reason, or
   *  null to apply it. Main refuses a card the worker's session was not started for. */
  /** Called after a worker's testsReady lands on its card. */
  setTestsReadyObserver(cb: ((sender: string, cardId: string, ready: NonNullable<HiveTask['testsReady']>) => void | Promise<{ fired: boolean }>) | null): void {
    this.testsReadyObserver = cb;
  }

  /** Called after a design stepDone queues a design review (card 2228). */
  setDesignReviewObserver(cb: ((cardId: string) => void) | null): void {
    this.designReviewObserver = cb;
  }

  /** Card 2228: a blocking design review sends the step back the way a merge-review send-back does. */
  sendDesignBack(cardId: string, worker: string, subject: string, body: string): { ok: boolean; reason?: string } {
    const out = this.applyRework('harness', { id: 'design-review', from: 'harness', to: worker, act: 'request', subject, body, rework: cardId, escalate: false, designRound: true, timestamp: new Date().toISOString() } as unknown as HiveMessage);
    return { ok: out.ok, ...(out.reason ? { reason: out.reason } : {}) };
  }

  /** DESIGN_REVIEW_ROUND_CAP: the card waits in boss-triage and the Boss decides; its rework clears the hold. */
  holdDesignForBoss(cardId: string, round: number, findings: string[]): void {
    const card = ((this.readLedger() ?? []) as Array<HiveTask | null>).find((t) => t?.id === cardId);
    this.patchTask(cardId, { bossTriage: { at: new Date().toISOString(), reason: `design review still blocking after ${round} rounds`, waitingOn: 'boss' } });
    this.appendLog({ kind: 'design-round-capped', id: cardId, round });
    this.bossException(cardId, 'design-round-cap', `design-round-cap:${round}`, `${cardId}: design review still blocking after ${round} rounds, decide what happens`, [
      `${cardId} (${card?.title ?? ''}) has had ${round} design reviews and the last one still blocks, so Camp held it instead of sending the design back again.`,
      'Decide: rework it yourself with patch_card rework (that allows one more review round), rescope or split it, or close it.',
      'Blocking findings of this round:', ...findings.slice(0, 10).map((f) => `- ${f}`)
    ].join('\n'));
  }

  /** Called after a stepDone moves a card to its next step. */
  setStepObserver(cb: ((sender: string, cardId: string, from: CurrentStep, to: CurrentStep) => void) | null): void {
    this.stepObserver = cb;
  }

  /** Called after any sender's card patch lands, the Boss's included (the card patch gate sees only non-Boss patches). */
  cardPatchedObserver: ((sender: string, cardId: string) => void) | null = null;
  setCardPatchedObserver(cb: ((sender: string, cardId: string) => void) | null): void {
    this.cardPatchedObserver = cb;
  }

  /** Record the checkpoint on the card as done, note the outcome and hand a blocked card back to its assignee as todo. The "implement now" mail is sendCheckpointMail's, sent once the fresh session exists. */
  /** The third argument is the outcome (CheckpointOutcome) or, from older callers, the head; head defaults to the card's testsReady head. */
  settleTestsCheckpoint(cardId: string, note: string, outcomeOrHead?: string, headArg?: string, fixInHead?: FixInHead): void {
    const card = (this.readLedger() ?? []).find((t) => !!t && typeof t === 'object' && (t as HiveTask).id === cardId) as HiveTask | undefined;
    if (!card) return;
    const outcome = outcomeOrHead === 'restart' || outcomeOrHead === 'no-restart' || outcomeOrHead === 'test-fix' ? outcomeOrHead : undefined;
    const head = headArg ?? (outcome ? undefined : outcomeOrHead) ?? card.testsReady?.head;
    const now = new Date().toISOString();
    this.patchTask(cardId, {
      ...(card.status === 'blocked' ? { status: 'todo' as const } : {}),
      testsCheckpoint: { state: 'done', askedAt: now, resolvedAt: now, outcome: outcome ?? (/^Checkpoint: failing tests committed;/.test(note) ? 'restart' : 'no-restart'), ...(fixInHead ? { fixInHead } : {}), head, ...(card.assignee ? { assignee: card.assignee } : {}) },
      notes: joinNote((card as { notes?: unknown }).notes, note) ?? (card as { notes?: unknown }).notes,
      updatedAt: now
    } as Partial<Omit<HiveTask, 'id'>>);
    this.appendLog({ kind: 'tests-checkpoint-settled', id: cardId });
    // A done held at the tests step (refuseDoneAtTestsStep) waits in the outbox for this settle.
    setTimeout(() => { try { this.routeOnce(); } catch { /* the routing loop retries */ } }, 0);
  }

  /** Clear a checkpoint settled for `agentId` (its fresh restart failed), so the next testsReady signal retries. Leaves another assignee's checkpoint alone. */
  unsettleTestsCheckpoint(cardId: string, agentId: string): void {
    const card = (this.readLedger() ?? []).find((t) => !!t && typeof t === 'object' && (t as HiveTask).id === cardId);
    const cp = (card as { testsCheckpoint?: { assignee?: string } } | undefined)?.testsCheckpoint;
    if (!card || !cp || (cp.assignee !== undefined && cp.assignee !== agentId)) return;
    this.patchTask(cardId, { testsCheckpoint: undefined, updatedAt: new Date().toISOString() } as Partial<Omit<HiveTask, 'id'>>);
    this.appendLog({ kind: 'tests-checkpoint-unsettled', id: cardId });
  }

  /** Tell the card's assignee to implement, after the restart so only the fresh session reads it. */
  sendCheckpointMail(cardId: string, agentId: string): void {
    const card = (this.readLedger() ?? []).find((t) => !!t && typeof t === 'object' && (t as HiveTask).id === cardId) as HiveTask | undefined;
    if (!card?.assignee || card.assignee !== agentId) return;
    if (card.testsCheckpoint?.fixInHead === 'unknown') {
      const head = card.testsReady?.head ?? card.testsCheckpoint.head ?? '';
      this.send({ to: card.assignee, act: 'inform', subject: `CHECKPOINT on ${cardId}: implement, unless nothing is left`, body: `You are in the fresh session; your handoff note holds the context. Set ${cardId} doing first. The tests are on ${card.testsReady?.branch ?? 'your branch'}. ${noRedSeenHelp(head, campToolEngine(this.registry().agents[agentId]?.provider))}` }, 'harness');
      return;
    }
    this.send({ to: card.assignee, act: 'inform', subject: `CHECKPOINT passed on ${cardId}: implement now`, body: `Checkpoint: failing tests committed; you are in the fresh session.\nYour handoff note holds the context. The failing tests are on ${card.testsReady?.branch ?? 'your branch'} @ ${card.testsReady?.head?.slice(0, 8) ?? '?'}. Implement ${cardId} now; set it doing first.` }, 'harness');
  }

  setCardPatchGate(cb: ((sender: string, cardId: string, patch: Record<string, unknown>, ledger: readonly unknown[]) => string | null) | null): void {
    this.cardPatchGate = cb;
  }

  /** Disk seam for the json, message and merge-state files; the real fs unless a unit test swaps in memoryHiveStore. */
  store: HiveStore = nodeHiveStore;
  setStore(store?: HiveStore): void { this.store = store ?? nodeHiveStore; }
  /** Async git seam for the merge path's tip reads and the gate-conflict resolver; the real git unless a unit test swaps in fakeAsyncGit. */
  asyncGit: GateGit = nodeAsyncGit;
  setAsyncGit(git?: GateGit): void { this.asyncGit = git ?? nodeAsyncGit; }
  ffMergeDeps?: HarnessFfMergeDeps;
  setFfMergeDeps(deps?: HarnessFfMergeDeps): void {
    this.ffMergeDeps = deps ? { ...deps, land: deps.land ?? this.ffLandDeps() } : deps;
  }

  mergeReviewer?: MergeReviewer;
  setMergeReviewer(reviewer?: MergeReviewer): void {
    this.mergeReviewer = reviewer;
  }

  agentBalancerAdapter: {
    readAgents?: () => Record<string, AgentBalancerState>;
    apply: (patches: AgentBalancerPatch[]) => { ok: boolean; reason?: string };
  } | null = null;

  /** Wire the main-process balancer store (RosterStore + config.json for the Boss +
   *  renderer IPC sync). When unset (unit tests), HiveManager falls back to
   *  RosterStore(getHome) + registry.json directly. */
  setAgentBalancerAdapter(
    adapter: {
      readAgents?: () => Record<string, AgentBalancerState>;
      apply: (patches: AgentBalancerPatch[]) => { ok: boolean; reason?: string };
    } | null
  ): void {
    this.agentBalancerAdapter = adapter;
  }

    emitMessage(...a: Parameters<typeof hiveEmit.emitMessage>) { return hiveEmit.emitMessage.call(this, ...a); }

    emitTerminalHandoff(...a: Parameters<typeof hiveEmit.emitTerminalHandoff>) { return hiveEmit.emitTerminalHandoff.call(this, ...a); }

    startRouter(...a: Parameters<typeof hiveEmit.startRouter>) { return hiveEmit.startRouter.call(this, ...a); }
  memoryObservedAt = 0;
  identitiesObservedAt = 0;
  observeAgentIdentities(...a: Parameters<typeof hiveEmit.observeAgentIdentities>) { return hiveEmit.observeAgentIdentities.call(this, ...a); }
    observeMemoryFiles(...a: Parameters<typeof hiveEmit.observeMemoryFiles>) { return hiveEmit.observeMemoryFiles.call(this, ...a); }
  /** Agent id -> the last observeMemoryFiles error logged for it, so a lasting fault is logged once. */
  memoryObserveFailed = new Map<string, string>();
  stopRouter(...a: Parameters<typeof hiveEmit.stopRouter>) { return hiveEmit.stopRouter.call(this, ...a); }

  /** While routeOnce drains outboxes, card edits apply to this in-memory ledger and
   *  tasks.json is written once at the end: one parse and one write per tick, not per
   *  patch (a 172-card retag rewrote the 1.2 MB file 172 times on the main thread). */
  /** Last 'cannot start card' notice per agent and card: a repeated refusal for the same cause is not mailed again. */
  spawnRefusalSeen = new Map<string, string>();
  /** A persistent submodule warning is logged once per worktree and message, not on every wake. */
  submoduleWarned = warnOnce();
  /** Agent id -> card whose start a failed park refused; retrying cannot help, so wakes wait. */
  cloneHolds = new Map<string, string>();
  /** The low-disk settings and the free-space reading a checkout decides from. Off until mainBoot gives it config.json's lowDisk. */
  lowDiskDeps: LowDiskDeps = { settings: () => ({ enabled: false }), readFree: () => freeBytesOn(hiveScratchRoot()) };
  /** Agent id -> the card clone refusal that last stopped its fresh start (cleared when a clone succeeds); the pick loop detector names it. */
  lastCloneRefusal = new Map<string, { card: string; error: string; kind: 'dirty' | 'live' | 'held' | 'low-disk'; at: string }>();
  cloneRefusalHeld(...a: Parameters<typeof hiveMerge.cloneRefusalHeld>) { return hiveMerge.cloneRefusalHeld.call(this, ...a); }
  releaseCloneHold(...a: Parameters<typeof hiveMerge.releaseCloneHold>) { return hiveMerge.releaseCloneHold.call(this, ...a); }
  ledgerBatch: {
    tasks: unknown[];
    dirty: boolean;
    /** The ledger array this batch was copied from. */
    source: unknown[];
    relationNotices?: RelatedNotice[];
    todoStarts?: Map<string, string>;
    flushDeferredAsks?: true;
  } | null = null;
  /** Claimed outbox files whose card change is in ledgerBatch: archived once the ledger is written, so a crash before that replays them. */
  readonly appliedClaims: AppliedClaim[] = [];
  /** The agents folders whose leftover claims this process has already put back (outboxClaim.ts). */
  readonly claimsRecovered = new Set<string>();
  /** Slow work (a worktree removal) held until the pass has answered every edit; routeOnce runs it. */
  readonly afterPassWork: Array<() => void> = [];
  afterPass(...a: Parameters<typeof hiveRoutePass.afterPass>) { return hiveRoutePass.afterPass.call(this, ...a); }
  /** The copy a pass made of the ledger and then changed no card of, with the ledger array it came from: the next pass
   *  over the same array takes it instead of copying the ledger (past 25 MB) again. A write always starts a new copy. */
  cleanBatchCopy: { of: unknown[]; tasks: unknown[] } | null = null;
  openLedgerBatch(...a: Parameters<typeof hiveMerge.openLedgerBatch>) { return hiveMerge.openLedgerBatch.call(this, ...a); }
  /** Leave done files in the outbox until verification finishes so a restart can retry them. */
  readonly campSuiteOutbox = new Map<string, CampSuiteEvidence | null>();
  readonly campSuiteRetries = new Map<string, number>();
  /** Green suite verdicts by base commit and candidate tree, persisted in suite-green.json: a Camp restart replays every
   *  accepted done, and the same code on the same base is not tested twice. Reds are never kept, so a red always reruns. */
  savedGreenSuites: Record<string, { line: string; at: string }> | null = null;
  savedGreenSuitesFile(...a: Parameters<typeof hiveMerge.savedGreenSuitesFile>) { return hiveMerge.savedGreenSuitesFile.call(this, ...a); }
  savedGreenKey(...a: Parameters<typeof hiveMerge.savedGreenKey>) { return hiveMerge.savedGreenKey.call(this, ...a); }
  loadSavedGreenSuites(...a: Parameters<typeof hiveMerge.loadSavedGreenSuites>) { return hiveMerge.loadSavedGreenSuites.call(this, ...a); }
  savedGreenLine(...a: Parameters<typeof hiveMerge.savedGreenLine>) { return hiveMerge.savedGreenLine.call(this, ...a); }
  saveGreenSuite(...a: Parameters<typeof hiveMerge.saveGreenSuite>) { return hiveMerge.saveGreenSuite.call(this, ...a); }

  /** Dones whose Camp suite could not judge the branch (leak, timeout, broken prep): held for a retry, persisted in gate-holds.json. */
  readonly gateHolds = Object.assign(new GateHoldTable(), { lazyLoad: () => this.loadGateHolds() });
  gateHoldsLoaded = false;
  gateHoldsFile(...a: Parameters<typeof hiveMerge.gateHoldsFile>) { return hiveMerge.gateHoldsFile.call(this, ...a); }
  loadGateHolds(...a: Parameters<typeof hiveMerge.loadGateHolds>) { return hiveMerge.loadGateHolds.call(this, ...a); }
  saveGateHolds(...a: Parameters<typeof hiveMerge.saveGateHolds>) { return hiveMerge.saveGateHolds.call(this, ...a); }
  endGateHold(...a: Parameters<typeof hiveMerge.endGateHold>) { return hiveMerge.endGateHold.call(this, ...a); }
  gateMachineBusy(...a: Parameters<typeof hiveMerge.gateMachineBusy>) { return hiveMerge.gateMachineBusy.call(this, ...a); }
  gateHoldWaits(...a: Parameters<typeof hiveMerge.gateHoldWaits>) { return hiveMerge.gateHoldWaits.call(this, ...a); }
  /** Camp suite jobs judge in two slots and route one at a time on campMergeLane (card 3459). WWR gate jobs (Unity, often
   *  15 to 30 minutes) merge into another repo than Camp's, so they get their own serial lane and never hold Camp merges. */
  campSuiteLane: Promise<unknown> = Promise.resolve();
  campSuiteLane2: Promise<unknown> = Promise.resolve();
  /** Jobs linked onto each Camp slot and not yet run: a new job joins the emptier slot. */
  readonly campSuiteLinks: [number, number] = [0, 0];
  /** Camp routing and merging, one job at a time; campMergeTurn chains onto it. */
  campMergeLane: Promise<unknown> = Promise.resolve();
  /** repo\0target of each Camp job running in a slot: the other slot takes only a job on another repo or target, since
   *  a batch gate already covers a target's queue and a landed merge would make a same-target suite rerun anyway. */
  readonly campRunningKeys = new Map<object, string>();
  /** The suites running now, one entry each, for the merge queue's progress strip; cards is the batch the gate combined. */
  readonly runningSuites = new Set<MergeRunningInput>();
  /** Finished suite runs, oldest first: read from log.jsonl once, then fed as runs end. */
  suiteRunHistory: MergeFinishedInput[] | null = null;
  mergeProgress(...a: Parameters<typeof hiveMerge.mergeProgress>) { return hiveMerge.mergeProgress.call(this, ...a); }
  /** Settles when a running Camp job ends, so a slot that found only same-target jobs waiting looks again. */
  campRunEnd: (() => void) | null = null;
  campRunEnded: Promise<void> = new Promise<void>((resolve) => { this.campRunEnd = resolve; });
  gtSuiteLane: Promise<unknown> = Promise.resolve();
  /** Settles when every job queued so far in every lane has run and routed. Assigning chains onto the first Camp slot. */
  campSuiteBoth: { lanes: Promise<unknown>[]; both: Promise<unknown> } | null = null;
  /** The same promise until a lane gains a link, so a caller can tell by identity that nothing was queued meanwhile. */
  get campSuiteQueue(): Promise<unknown> {
    const lanes = (): Promise<unknown>[] => [this.campSuiteLane, this.campSuiteLane2, this.gtSuiteLane, this.campMergeLane];
    const now = lanes();
    const c = this.campSuiteBoth;
    if (c && c.lanes.every((p, i) => p === now[i])) return c.both;
    // A slot link settles only after its job's merge turn, so one snapshot covers the turns its jobs link later.
    const both = Promise.all(now);
    this.campSuiteBoth = { lanes: now, both };
    return both;
  }
  /** Holds every Camp slot behind next (tests hold the gate this way). */
  set campSuiteQueue(next: Promise<unknown>) { this.campSuiteLane = next; this.campSuiteLane2 = next; }
  campSuitePending = 0;
  /** Per lane (true: WWR), the merges still landing; the lane's next job waits for them before it reads its target. */
  readonly suiteLaneLanding = new Map<boolean, Promise<unknown>>();
  holdSuiteLaneFor(...a: Parameters<typeof hiveMerge.holdSuiteLaneFor>) { return hiveMerge.holdSuiteLaneFor.call(this, ...a); }
  /** Suite jobs waiting for their turn in their lane; each lane link runs the lane's best one (see nextCampSuiteJob). */
  /** Settles when every early conflict run started so far has finished. */
  earlyConflictChain: Promise<void> = Promise.resolve();
  /** Card 853: early conflict runs go on these, apart from the gate lanes (see conflictStackFor). */
  conflictStacks: GateConflictStack[] = [];
  conflictResolvesActive = 0;
  readonly conflictResolveWaiters: (() => void)[] = [];
  conflictStackFor(...a: Parameters<typeof hiveMerge.conflictStackFor>) { return hiveMerge.conflictStackFor.call(this, ...a); }
  withConflictSlot<T>(run: () => Promise<T>): Promise<T> { return hiveMerge.withConflictSlot.call(this, run) as Promise<T>; }
  readonly campSuiteJobs: { cardId?: string; /** The outbox done it judges; a Boss close has none. */ full?: string; run: (opts?: { conflictOnly?: boolean; stack?: GateConflictStack; /** Why a forming batch left this job out (suiteHoldAhead.ts): the run only hands the done back to the router. */ held?: string }) => Promise<void>; /** Card 853: a batch pass already judged this job's conflict. */ conflictHandled?: boolean; position: number; branch: string; target: string; agentId?: string; repo?: string; /** Set on a WWR gate job: its repo. */ gtRepo?: string; /** How many later jobs ran ahead of it (SUITE_JOB_PASSED_OVER_MAX). */ passedOver?: number }[] = [];
  cardForSuiteBranch(...a: Parameters<typeof hiveMerge.cardForSuiteBranch>) { return hiveMerge.cardForSuiteBranch.call(this, ...a); }
  nextCampSuiteJob(...a: Parameters<typeof hiveMerge.nextCampSuiteJob>) { return hiveMerge.nextCampSuiteJob.call(this, ...a); }
  suiteOrderInputs(...a: Parameters<typeof hiveMerge.suiteOrderInputs>) { return hiveMerge.suiteOrderInputs.call(this, ...a); }
  /** How long one job in the suite queue (a suite, or a chained merge review) may run before it is abandoned. */
  campSuiteJobBoundMs = CAMP_SUITE_JOB_BOUND_MS;
  /** How long one WWR gate job (Core fast, compile, EditMode) may run before it is abandoned. */
  gtSuiteJobBoundMs = GT_SUITE_JOB_BOUND_MS;
  /** The last decline of a Boss close, set while that close's merge runs so the close answers with it. */
  lastCloseDecline: { id?: string; reason: string; cause: string; outcome?: HarnessFfMergeOutcome } | null = null;
  /** A close whose merge was refused or skipped (not already integrated): the card stays open. */
  lastCloseRefusal: { reason: string; landed?: boolean } | null = null;
  /** The merge a close actually landed (or found already integrated): the queued outcome is 'merged' only with this. */
  lastCloseMerged: { sha: string } | null = null;
  markVerifying(...a: Parameters<typeof hiveMerge.markVerifying>) { return hiveMerge.markVerifying.call(this, ...a); }
  clearVerifying(...a: Parameters<typeof hiveMerge.clearVerifying>) { return hiveMerge.clearVerifying.call(this, ...a); }
  returnDeclinedToPool(...a: Parameters<typeof hiveMerge.returnDeclinedToPool>) { return hiveMerge.returnDeclinedToPool.call(this, ...a); }

  /** Runs one suite on a prepared plan; tests replace it to count runs. */
  campSuiteRunner: typeof runCampMergeSuite = runCampMergeSuite;
  /** Runs the WWR gate (card 3987) on a prepared GT plan; tests replace it. */
  gtSuiteRunner: typeof runGtMergeSuite = runGtMergeSuite;
  /** Builds Core on a commit a carried WWR green would land, within the time limit (gtCarryCheck.ts); tests replace both. */
  gtCoreCheckRunner: typeof runGtCoreCheck = runGtCoreCheck;
  gtCoreCheckTimeoutMs = GT_CARRY_CHECK_TIMEOUT_MS;
  /** Verdicts of a batch gate (WWR or Camp), by repo and candidate tree, each for the queued done it covers; used once. */
  readonly gtBatchVerdicts = new Map<string, CampSuiteResult>();
  /** Batch gate runs by lane, repo, base, combined tree and files, saved with the verdicts so a restart resumes a bisect. */
  readonly batchRunCache = new Map<string, CampSuiteResult>();
  /** Per lane, repo and target: the tips a batch left unjudged after a red, and the test files it was red in (saved with the verdicts). */
  readonly batchSuspects = new Map<string, { tips: string[]; files: string[] }>();
  /** Greens after a red that end a bisect; tests lower it. */
  batchLandAt = CAMP_BATCH_LAND_AT;
  /** Repo, tip and base of each done a batch declined with named failures; later batches on that base leave that tip out. */
  readonly batchDeclinedTips = new Set<string>();
  /** Suite process runs in flight on either lane; a capped drain ends them. */
  readonly suiteLaneRuns = new Set<SuiteLaneRun>();
  /** Card 857: both lanes' gates in flight, one per running gate (3459: two Camp suites can run at once). */
  readonly batchGateRuns = new Set<hiveMerge.BatchGateRun>();
  /** The gates with a suite run in flight, oldest first. A batch paused between runs for a drain is not one. */
  runningGates(): hiveMerge.BatchGateRun[] { return [...this.batchGateRuns].filter((r) => !r.paused).sort((a, b) => a.since - b.since); }
  /** The oldest gate in flight, or null once none runs; a restart or close drain waits for it. */
  get batchGateRun(): hiveMerge.BatchGateRun | null { return this.runningGates()[0] ?? null; }
  /** Owners holding both suite lanes before a quit: no suite job starts while this is non-empty. */
  readonly gateDrainHolds = new Set<hiveMerge.GateDrainOwner>();
  /** Settles when the last hold is released; null while nothing holds the lanes. */
  gateDrainWait: Promise<void> | null = null;
  gateDrainRelease: (() => void) | null = null;
  gateHeldSince: number | null = null;
  gateHeldEndedMs = 0;
  /** How long the lanes have been held in all, the hold now on them included. */
  gateHeldMs(): number { return this.gateHeldEndedMs + (this.gateHeldSince === null ? 0 : Date.now() - this.gateHeldSince); }
  /** Set once Camp is quitting: a gate the quit kills records no verdict, and batch-verdicts.json is not written. */
  quitting = false;
  batchVerdictsLoaded = false;
  withBatchGateRun<T>(branch: string, run: (gate: hiveMerge.BatchGateRun) => Promise<T>): Promise<T> { return hiveMerge.withBatchGateRun.call(this, branch, run) as Promise<T>; }
  holdGateDrain(...a: Parameters<typeof hiveMerge.holdGateDrain>) { return hiveMerge.holdGateDrain.call(this, ...a); }
  releaseGateDrain(...a: Parameters<typeof hiveMerge.releaseGateDrain>) { return hiveMerge.releaseGateDrain.call(this, ...a); }
  loadBatchVerdicts(...a: Parameters<typeof hiveMerge.loadBatchVerdicts>) { return hiveMerge.loadBatchVerdicts.call(this, ...a); }
  saveBatchVerdicts(...a: Parameters<typeof hiveMerge.saveBatchVerdicts>) { return hiveMerge.saveBatchVerdicts.call(this, ...a); }
  /** Per lane (true: WWR), the dones a batch passed, in the order its verdicts assume they land; nextCampSuiteJob runs them before anything else. */
  readonly batchLandingOrder = new Map<boolean, string[]>();
  /** Per lane and repo: how many dones the next batch gate may combine (CAMP_BATCH_SIZE_MAX). */
  readonly batchWindow = new Map<string, number>();
  /** Per lane and repo: why the last batch gate judged none of its dones (a crash, a timeout); the next window is then built by rank. A batch that judges one clears it. */
  readonly batchVoided = new Map<string, string>();
  runGtGate(...a: Parameters<typeof hiveMerge.runGtGate>) { return hiveMerge.runGtGate.call(this, ...a); }
  batchedGateResult(...a: Parameters<typeof hiveMerge.batchedGateResult>) { return hiveMerge.batchedGateResult.call(this, ...a); }
  gtQueuedResult(...a: Parameters<typeof hiveMerge.gtQueuedResult>) { return hiveMerge.gtQueuedResult.call(this, ...a); }
  logSuiteLock(...a: Parameters<typeof hiveMerge.logSuiteLock>) { return hiveMerge.logSuiteLock.call(this, ...a); }

  /** The subagents and the loop that resolve a real rebase conflict at the gate; tests replace them. */
  gateConflictAgent: GateAgent = claudeGateAgent();
  gateConflictResolver: typeof resolveGateConflict = resolveGateConflict;
  gateResolutionCarrier: typeof carryGateResolution = carryGateResolution;
  resolveConflictAtGate(...a: Parameters<typeof hiveMerge.resolveConflictAtGate>) { return hiveMerge.resolveConflictAtGate.call(this, ...a); }
  gateJudgment(...a: Parameters<typeof hiveMerge.gateJudgment>) { return hiveMerge.gateJudgment.call(this, ...a); }
  queueCampSuite(...a: Parameters<typeof hiveMerge.queueCampSuite>) { return hiveMerge.queueCampSuite.call(this, ...a); }
  /** Card 931: per done outbox file, the wait that holds its lane until its merge lands or is declined. */
  readonly suiteLandingWaits = new Map<string, hiveSuiteLanding.SuiteLandingWaitEntry>();
  /** The landing context of each queued done file, so a settle with no open wait still drops or keeps its queue state. */
  readonly suiteLandingCtx = new Map<string, hiveSuiteLanding.SuiteLandingCtx>();
  suiteLandingToken = 0;
  /** Queued dones the gate gave back to the router to hold (suiteHoldAhead.ts), by outbox file, with when; the hold ends the entry. */
  readonly suiteHeldReleases = new Map<string, number>();
  /** A batch head in review while the dones its batch covered wait behind it, by card and branch. */
  readonly batchReviewHolds = new Map<string, hiveSuiteLanding.BatchReviewHold>();
  batchReviewHoldMs = BATCH_REVIEW_HOLD_MS;
  /** The clock the landing waits and review holds arm their bounds on. */
  landingTimers: hiveSuiteLanding.LandingTimers = hiveSuiteLanding.realLandingTimers;
  /** Queue places by repo, target and branch: a re-queued done goes back to its earlier place. */
  readonly campSuiteSeqByBranch = new Map<string, { seq: number; cardId?: string; head: string }>();
  campSuiteSeq = 0;
  /** What each covered done's batch expected at its turn, by lane ('camp' or 'gt'), repo and branch. */
  readonly gtBatchExpect = new Map<string, hiveSuiteLanding.BatchExpect>();
  /** The card state each queued done's queue state was recorded under, by card and branch. */
  readonly queuedBranchCards = new Map<string, hiveSuiteLanding.QueuedBranchCard>();
  suiteLandingWait(...a: Parameters<typeof hiveSuiteLanding.suiteLandingWait>) { return hiveSuiteLanding.suiteLandingWait.call(this, ...a); }
  settleSuiteLanding(...a: Parameters<typeof hiveSuiteLanding.settleSuiteLanding>) { return hiveSuiteLanding.settleSuiteLanding.call(this, ...a); }
  settleReviewedLanding(...a: Parameters<typeof hiveSuiteLanding.settleReviewedLanding>) { return hiveSuiteLanding.settleReviewedLanding.call(this, ...a); }
  releaseReviewHold(...a: Parameters<typeof hiveSuiteLanding.releaseReviewHold>) { return hiveSuiteLanding.releaseReviewHold.call(this, ...a); }
  clearBranchQueueState(...a: Parameters<typeof hiveSuiteLanding.clearBranchQueueState>) { return hiveSuiteLanding.clearBranchQueueState.call(this, ...a); }
  noteSuiteQueued(...a: Parameters<typeof hiveSuiteLanding.noteSuiteQueued>) { return hiveSuiteLanding.noteSuiteQueued.call(this, ...a); }
  savedGreenHead(...a: Parameters<typeof hiveSuiteLanding.savedGreenHead>) { return hiveSuiteLanding.savedGreenHead.call(this, ...a); }
  greenHeadRow(...a: Parameters<typeof hiveSuiteLanding.greenHeadRow>) { return hiveSuiteLanding.greenHeadRow.call(this, ...a); }
  batchVerdictMissReason(...a: Parameters<typeof hiveSuiteLanding.batchVerdictMissReason>) { return hiveSuiteLanding.batchVerdictMissReason.call(this, ...a); }
  sweepSuiteQueueState(...a: Parameters<typeof hiveSuiteLanding.sweepSuiteQueueState>) { return hiveSuiteLanding.sweepSuiteQueueState.call(this, ...a); }
  campMergeTurn(...a: Parameters<typeof hiveMerge.campMergeTurn>) { return hiveMerge.campMergeTurn.call(this, ...a); }

  /** log.jsonl and cost-ledger.jsonl appends and the fleet.json snapshot run off the
   *  main thread: see asyncFileWriter.ts. */
  readonly appends = new AppendQueue();
  /** Last cost-ledger row written per root+agent+session, minus its ts. */
  readonly lastLedgerFingerprint = new Map<string, string>();
  readonly snapshots = new LatestWriter();

    routeSettled(...a: Parameters<typeof hiveRoutePass.routeSettled>) { return hiveRoutePass.routeSettled.call(this, ...a); }
    /** Card 650: finish, report and push the ~/.claude changes approved so far (Camp start and the credits timer). */
    async configApplySweep(): Promise<void> { try { sweepConfigChanges(this); } catch (e) { console.error('[claude-config sweep]', e); } }
    /** Card 650: resolves once the config-change work started so far has settled (it is synchronous today). */
    configApplyIdle(): Promise<void> { return Promise.resolve(); }

  routeOnce(...a: Parameters<typeof hiveRoutePass.routeOnce>) { return hiveRoutePass.routeOnce.call(this, ...a); }
  routeDepth = 0;
  /** root() and registry() within one router pass (card 4830): every gate asks both for every held done, and each
   *  ask read config and registry.json afresh. A registry write drops the registry answer (forgetCachedParse). */
  passMemo: { root?: string | null; registry?: Registry } | null = null;
  /** reviewerId answers within one router pass, for one ledger array and registry: every done asks it, and each
   *  answer checks every agent's availability. */
  reviewerMemo: { ledger: unknown; registry: unknown; byProject: Map<string, string | undefined> } | null = null;

  routePass(...a: Parameters<typeof hiveRoutePass.routePass>) { return hiveRoutePass.routePass.call(this, ...a); }
  tellSenderOfDrop(...a: Parameters<typeof hiveRouting.tellSenderOfDrop>) { return hiveRouting.tellSenderOfDrop.call(this, ...a); }
  tellSenderOfNoInboxDrop(...a: Parameters<typeof hiveRouting.tellSenderOfNoInboxDrop>) { return hiveRouting.tellSenderOfNoInboxDrop.call(this, ...a); }
  outboxStillWriting(...a: Parameters<typeof hiveRouting.outboxStillWriting>) { return hiveRouting.outboxStillWriting.call(this, ...a); }
  drainOutboxes(...a: Parameters<typeof hiveRouting.drainOutboxes>) { return hiveRouting.drainOutboxes.call(this, ...a); }
  dropInertNetworkFlags(...a: Parameters<typeof hiveRouting.dropInertNetworkFlags>) { return hiveRouting.dropInertNetworkFlags.call(this, ...a); }
  migrateWorkerCwds(...a: Parameters<typeof hiveRouting.migrateWorkerCwds>) { return hiveRouting.migrateWorkerCwds.call(this, ...a); }
  registry(...a: Parameters<typeof hiveRouting.registry>) { return hiveRouting.registry.call(this, ...a); }
  board(...a: Parameters<typeof hiveRouting.board>) { return hiveRouting.board.call(this, ...a); }
  // Card 5368: done cards move to tasks-archive.jsonl (doneArchive.ts; design in hive/research/task-20261212070727-5368):
  archiveIdx: DoneArchiveIndex | null = null;
  /** Set when a migration's verify failed: sweeps stay off until the next Camp start. */
  archiveDisabled = false;
  /** While a migration holds the ledger, patches and adds queue here and land after it. */
  archiveHold: Array<() => void> | null = null;
  archiveTimer: NodeJS.Timeout | null = null;
  doneArchiveIndex(...a: Parameters<typeof hiveRouting.doneArchiveIndex>) { return hiveRouting.doneArchiveIndex.call(this, ...a); }
  archivedCard(...a: Parameters<typeof hiveRouting.archivedCard>) { return hiveRouting.archivedCard.call(this, ...a); }
  olderInArchiveCount(...a: Parameters<typeof hiveRouting.olderInArchiveCount>) { return hiveRouting.olderInArchiveCount.call(this, ...a); }
  restoredFromArchive(...a: Parameters<typeof hiveRouting.restoredFromArchive>) { return hiveRouting.restoredFromArchive.call(this, ...a); }
  restoreArchived(...a: Parameters<typeof hiveRouting.restoreArchived>) { return hiveRouting.restoreArchived.call(this, ...a); }
  withPinnedRestored(...a: Parameters<typeof hiveRouting.withPinnedRestored>) { return hiveRouting.withPinnedRestored.call(this, ...a); }
  sweepDoneArchive(...a: Parameters<typeof hiveRouting.sweepDoneArchive>) { return hiveRouting.sweepDoneArchive.call(this, ...a); }
  sweepUnderLock(...a: Parameters<typeof hiveRouting.sweepUnderLock>) { return hiveRouting.sweepUnderLock.call(this, ...a); }
  migrateDoneArchive(...a: Parameters<typeof hiveRouting.migrateDoneArchive>) { return hiveRouting.migrateDoneArchive.call(this, ...a); }
  migrateUnderLocks(...a: Parameters<typeof hiveRouting.migrateUnderLocks>) { return hiveRouting.migrateUnderLocks.call(this, ...a); }
  startDoneArchive(...a: Parameters<typeof hiveRouting.startDoneArchive>) { return hiveRouting.startDoneArchive.call(this, ...a); }
  tasksSince(...a: Parameters<typeof hiveRouting.tasksSince>) { return hiveRouting.tasksSince.call(this, ...a); }
  tasks(...a: Parameters<typeof hiveRouting.tasks>) { return hiveRouting.tasks.call(this, ...a); }
  writeTasks(...a: Parameters<typeof hiveRouting.writeTasks>) { return hiveRouting.writeTasks.call(this, ...a); }
  mailRelatedChanges(...a: Parameters<typeof hiveRouting.mailRelatedChanges>) { return hiveRouting.mailRelatedChanges.call(this, ...a); }
  routeHumanAnswer(...a: Parameters<typeof hiveRework.routeHumanAnswer>) { return hiveRework.routeHumanAnswer.call(this, ...a); }
  suiteFlakeSeen(...a: Parameters<typeof flakeCard.suiteFlakeSeen>) { return flakeCard.suiteFlakeSeen.call(this, ...a); }
  redBaselineSeen(...a: Parameters<typeof redBaselineCard.redBaselineSeen>) { return redBaselineCard.redBaselineSeen.call(this, ...a); }
  originSource(...a: Parameters<typeof flakeCard.originSource>) { return flakeCard.originSource.call(this, ...a); }
  fileKnownRedFixCard(...a: Parameters<typeof flakeCard.fileKnownRedFixCard>) { return flakeCard.fileKnownRedFixCard.call(this, ...a); }
  isLive(...a: Parameters<typeof hiveRework.isLive>) { return hiveRework.isLive.call(this, ...a); }
  cardMove(...a: Parameters<typeof hiveRework.cardMove>) { return hiveRework.cardMove.call(this, ...a); }
  askForFreshDone(...a: Parameters<typeof hiveRework.askForFreshDone>) { return hiveRework.askForFreshDone.call(this, ...a); }
  workerFitsPoolCard(...a: Parameters<typeof hiveRework.workerFitsPoolCard>) { return hiveRework.workerFitsPoolCard.call(this, ...a); }
  freeWorkerFor(...a: Parameters<typeof hiveRework.freeWorkerFor>) { return hiveRework.freeWorkerFor.call(this, ...a); }
  startFresh(...a: Parameters<typeof hiveRework.startFresh>) { return hiveRework.startFresh.call(this, ...a); }
  startFreshIfFree(...a: Parameters<typeof hiveRework.startFreshIfFree>) { return hiveRework.startFreshIfFree.call(this, ...a); }
  unreadRework(...a: Parameters<typeof hiveRework.unreadRework>) { return hiveRework.unreadRework.call(this, ...a); }
  markReworksRead(...a: Parameters<typeof hiveRework.markReworksRead>) { return hiveRework.markReworksRead.call(this, ...a); }
  restartForUnreadReworks(...a: Parameters<typeof hiveRework.restartForUnreadReworks>) { return hiveRework.restartForUnreadReworks.call(this, ...a); }
  startOrRequeueTodoCard(...a: Parameters<typeof hiveRework.startOrRequeueTodoCard>) { return hiveRework.startOrRequeueTodoCard.call(this, ...a); }
  buildReworkPatch(...a: Parameters<typeof hiveRework.buildReworkPatch>) { return hiveRework.buildReworkPatch.call(this, ...a); }
  reviewEscalatedNote(...a: Parameters<typeof hiveRework.reviewEscalatedNote>) { return hiveRework.reviewEscalatedNote.call(this, ...a); }
  reworkWorkHead(...a: Parameters<typeof hiveRework.reworkWorkHead>) { return hiveRework.reworkWorkHead.call(this, ...a); }
  refuseRework(...a: Parameters<typeof hiveRework.refuseRework>) { return hiveRework.refuseRework.call(this, ...a); }
  applyRework(...a: Parameters<typeof hiveRework.applyRework>) { return hiveRework.applyRework.call(this, ...a); }
  sendBackCapHold(...a: Parameters<typeof hiveRework.sendBackCapHold>) { return hiveRework.sendBackCapHold.call(this, ...a); }
  mailRefusedSendBack(...a: Parameters<typeof hiveRework.mailRefusedSendBack>) { return hiveRework.mailRefusedSendBack.call(this, ...a); }
  busyCardOf(...a: Parameters<typeof hiveRework.busyCardOf>) { return hiveRework.busyCardOf.call(this, ...a); }
  releaseHeldAnswer(...a: Parameters<typeof hiveRework.releaseHeldAnswer>) { return hiveRework.releaseHeldAnswer.call(this, ...a); }
  reopenResultCard(...a: Parameters<typeof hiveRework.reopenResultCard>) { return hiveRework.reopenResultCard.call(this, ...a); }
  mailDismissedAsks(...a: Parameters<typeof hiveRework.mailDismissedAsks>) { return hiveRework.mailDismissedAsks.call(this, ...a); }
  findResult(...a: Parameters<typeof hiveRework.findResult>) { return hiveRework.findResult.call(this, ...a); }
  replyToResult(...a: Parameters<typeof hiveRework.replyToResult>) { return hiveRework.replyToResult.call(this, ...a); }
  followUpFromResult(...a: Parameters<typeof hiveRework.followUpFromResult>) { return hiveRework.followUpFromResult.call(this, ...a); }
  followUpFromDesignReview(...a: Parameters<typeof hiveRework.followUpFromDesignReview>) { return hiveRework.followUpFromDesignReview.call(this, ...a); }

  /** Answers already mailed to the Boss, by card id + the answer's answeredAt: the held merge's later steps (review wait,
   *  send-back, rebase request, retry) route the same answer again and must not mail it again. */
  readonly bossMailedAnswers = new Set<string>();
  mailBossAnswer(...a: Parameters<typeof hiveRework.mailBossAnswer>) { return hiveRework.mailBossAnswer.call(this, ...a); }

  approvedMergeDeps: { scratchRoot?: string; cleanup?: () => boolean; rebaseTimeoutMs?: number } = {};
  setApprovedMergeDeps(...a: Parameters<typeof hiveMerge.setApprovedMergeDeps>) { return hiveMerge.setApprovedMergeDeps.call(this, ...a); }

  /** Card id -> the timer that hands a held approved merge to the Boss when no done follows. */
  readonly rebaseTimers = new Map<string, ReturnType<typeof setTimeout>>();
  armRebaseTimeout(...a: Parameters<typeof hiveMerge.armRebaseTimeout>) { return hiveMerge.armRebaseTimeout.call(this, ...a); }
  clearRebaseTimeout(...a: Parameters<typeof hiveMerge.clearRebaseTimeout>) { return hiveMerge.clearRebaseTimeout.call(this, ...a); }
  renewRebaseWait(...a: Parameters<typeof hiveMerge.renewRebaseWait>) { return hiveMerge.renewRebaseWait.call(this, ...a); }
  renewRebaseWaitOnRefusal(...a: Parameters<typeof hiveDoneGates.renewRebaseWaitOnRefusal>) { return hiveDoneGates.renewRebaseWaitOnRefusal.call(this, ...a); }
  resumeApprovedRebaseTimers(...a: Parameters<typeof hiveMerge.resumeApprovedRebaseTimers>) { return hiveMerge.resumeApprovedRebaseTimers.call(this, ...a); }
  expireApprovedRebase(...a: Parameters<typeof hiveMerge.expireApprovedRebase>) { return hiveMerge.expireApprovedRebase.call(this, ...a); }
  rebaseWaitsOnSwitchChange(...a: Parameters<typeof hiveSwitches.rebaseWaitsOnSwitchChange>) { return hiveSwitches.rebaseWaitsOnSwitchChange.call(this, ...a); }

  /** Approved merges whose cherry-picked scoped tests are still running, keyed by target repo: the repo is held
   *  until each settles, so no other approved merge touches it meanwhile. */
  approvedRuns = new Map<string, { cardId: string; settled: Promise<void> }>();
  approvedRunsIdle(...a: Parameters<typeof hiveMerge.approvedRunsIdle>) { return hiveMerge.approvedRunsIdle.call(this, ...a); }
  mergeApprovedCard(...a: Parameters<typeof hiveMerge.mergeApprovedCard>) { return hiveMerge.mergeApprovedCard.call(this, ...a); }
  mergeReviewLookup(...a: Parameters<typeof hiveMerge.mergeReviewLookup>) { return hiveMerge.mergeReviewLookup.call(this, ...a); }

  /** Approved merges waiting on a merge review, by card, with the head each waits for: a second approve of the same
   *  head neither mails the Boss nor starts a second review. */
  reviewWaits = new Map<string, string>();
  holdForMergeReview(...a: Parameters<typeof hiveMerge.holdForMergeReview>) { return hiveMerge.holdForMergeReview.call(this, ...a); }

  /** Approved merges held because no engine could run their review, by card. Not a failed review: the merge waits and
   *  retryUnrunnableReviews asks again until an engine can run it. */
  unrunnableReviews = new Map<string, { head: string; action: ApproveAction; answer: string; at: number; running: boolean }>();
  holdForUnrunnableReview(...a: Parameters<typeof hiveMerge.holdForUnrunnableReview>) { return hiveMerge.holdForUnrunnableReview.call(this, ...a); }
  retryUnrunnableReviews(...a: Parameters<typeof hiveMerge.retryUnrunnableReviews>) { return hiveMerge.retryUnrunnableReviews.call(this, ...a); }
  /** Card 5370: approved merges held by an infrastructure failure (approveAction.infraHold) and their retry scan. */
  retryInfraHolds(...a: Parameters<typeof hiveInfraHold.retryInfraHolds>) { return hiveInfraHold.retryInfraHolds.call(this, ...a); }
  /** Card 658: approved merges this process has attempted, as id@head. resumeApprovedMerges tries only the others, so a
   *  merge that landed but could not close its card is not attempted, and the Boss not mailed, on every scan. */
  approvedMergeTries = new Set<string>();
  resumeApprovedMerges(...a: Parameters<typeof hiveInfraHold.resumeApprovedMerges>) { return hiveInfraHold.resumeApprovedMerges.call(this, ...a); }
  holdInfraMerge(...a:Parameters<typeof hiveInfraHold.holdInfraMerge>) { return hiveInfraHold.holdInfraMerge.call(this, ...a); }
  capInfraHold(...a: Parameters<typeof hiveInfraHold.capInfraHold>) { return hiveInfraHold.capInfraHold.call(this, ...a); }
  infraRetryGate(...a: Parameters<typeof hiveInfraHold.infraRetryGate>) { return hiveInfraHold.infraRetryGate.call(this, ...a); }
  pullInfraHoldOnDone(...a: Parameters<typeof hiveInfraHold.pullInfraHoldOnDone>) { return hiveInfraHold.pullInfraHoldOnDone.call(this, ...a); }
  sendBackForMergeReview(...a: Parameters<typeof hiveMerge.sendBackForMergeReview>) { return hiveMerge.sendBackForMergeReview.call(this, ...a); }
  holdApprovedRun(...a: Parameters<typeof hiveMerge.holdApprovedRun>) { return hiveMerge.holdApprovedRun.call(this, ...a); }
  recordApprovalFromAnswer(...a: Parameters<typeof hiveMerge.recordApprovalFromAnswer>) { return hiveMerge.recordApprovalFromAnswer.call(this, ...a); }
  replayRecordedApprovals(...a: Parameters<typeof hiveMerge.replayRecordedApprovals>) { return hiveMerge.replayRecordedApprovals.call(this, ...a); }
  recordLimeApproval(...a: Parameters<typeof hiveMerge.recordLimeApproval>) { return hiveMerge.recordLimeApproval.call(this, ...a); }
  settleApprovedMerge(...a: Parameters<typeof hiveMerge.settleApprovedMerge>) { return hiveMerge.settleApprovedMerge.call(this, ...a); }
  pushApprovedTarget(...a: Parameters<typeof hiveMerge.pushApprovedTarget>) { return hiveMerge.pushApprovedTarget.call(this, ...a); }
  ffLandDeps(...a: Parameters<typeof hiveMerge.ffLandDeps>) { return hiveMerge.ffLandDeps.call(this, ...a); }
  /** Card stickyappr: the merge deps also carry liftNetHold, so a done that measures no prompt growth drops the harness hold. */
  ffRepoDeps(...a: Parameters<typeof hiveMerge.ffRepoDeps>): HarnessFfMergeDeps { return { ...hiveMerge.ffRepoDeps.call(this, ...a), liftNetHold: (id: string) => this.liftNetHold(id) }; }
  ffDeps(...a: Parameters<typeof hiveMerge.ffDeps>) { return hiveMerge.ffDeps.call(this, ...a); }

  /** Card stickyappr: drop a harness net-higher hold (never a Boss-set approvalRequired) once a done measures no prompt growth. */
  liftNetHold(id: string): void {
    const card = (this.readLedger() ?? []).find((t) => (t as HiveTask | null)?.id === id) as HiveTask | undefined;
    if (!card || card.netHigherHeld !== true || card.approvalRequired !== true) return;
    if (this.patchTask(id, { approvalRequired: undefined, netHigherHeld: undefined } as Partial<Omit<HiveTask, 'id'>>)) {
      this.appendLog({ kind: 'net-hold-lifted', cardId: id });
    }
  }

  /** Card 3045: the merge evaluation's git runs in this child, never on Camp's main thread. */
  readonly mergeEval = new MergeEvalHost();
  /** A done's merge evaluation in the child, by outbox file; the done stays in the outbox until it settles. */
  readonly ffEvals = new Map<string, FfEvalRun>();
  /** The settled evaluation the next autoFfMergeOnDone of a routed done takes in place of evaluating in place. */
  presetFfResult: { result: HarnessFfMergeOutcome | null } | null = null;
  ffEvalInPlace(...a: Parameters<typeof hiveMerge.ffEvalInPlace>) { return hiveMerge.ffEvalInPlace.call(this, ...a); }
  ffMergeInput(...a: Parameters<typeof hiveMerge.ffMergeInput>) { return hiveMerge.ffMergeInput.call(this, ...a); }
  replayLand(...a: Parameters<typeof hiveMerge.replayLand>) { return hiveMerge.replayLand.call(this, ...a); }
  ffMergeOffMain(...a: Parameters<typeof hiveMerge.ffMergeOffMain>) { return hiveMerge.ffMergeOffMain.call(this, ...a); }
  prepareSuiteOffMain(...a: Parameters<typeof hiveMerge.prepareSuiteOffMain>) { return hiveMerge.prepareSuiteOffMain.call(this, ...a); }
  ffMergeGate(...a: Parameters<typeof hiveMerge.ffMergeGate>) { return hiveMerge.ffMergeGate.call(this, ...a); }
  fileEngineLedgerAsk(...a: Parameters<typeof hiveMerge.fileEngineLedgerAsk>) { return hiveMerge.fileEngineLedgerAsk.call(this, ...a); }

  /** Push failures already mailed to the Boss (no card, or the card patch refused), keyed by card and first line, valued by repo and target; a later successful push of that pair clears it. */
  pushFailMailed = new Map<string, string>();
  landDeps(...a: Parameters<typeof hiveMerge.landDeps>) { return hiveMerge.landDeps.call(this, ...a); }
  landPush(...a: Parameters<typeof hiveMerge.landPush>) { return hiveMerge.landPush.call(this, ...a); }

  deferredAsks = new DeferredAskQueue(() => { const r = this.root(); return r ? join(r, 'deferred-asks.json') : null; });
  /** True while a Boss close patch is mid-flight: its merge's ASK ME is flushed by that patch's own path, after its last card write. */
  closeRouteOpen = false;
  flushDeferredAsks(...a: Parameters<typeof hiveMerge.flushDeferredAsks>) { return hiveMerge.flushDeferredAsks.call(this, ...a); }

  /** The shared post-merge closeout with this floor's flag, ledger and agents; the outcome
   *  (removed, refused or switched off) is always logged under `kind`. */
  /** Told of every merge Camp lands, once; the review hook is only asked where a post-merge review is due. */
  mergeListener?: (m: MergeNotice) => void;
  mergeReviewListener?: (m: MergeNotice) => void;
  readonly notifiedMerges = new Set<string>();
  setMergeListener(...a: Parameters<typeof hiveModelRuns.setMergeListener>) { return hiveModelRuns.setMergeListener.call(this, ...a); }
  setMergeReviewListener(...a: Parameters<typeof hiveModelRuns.setMergeReviewListener>) { return hiveModelRuns.setMergeReviewListener.call(this, ...a); }
  notifyMerged(...a: Parameters<typeof hiveModelRuns.notifyMerged>) { return hiveModelRuns.notifyMerged.call(this, ...a); }
  recordCardModelRun(...a: Parameters<typeof hiveModelRuns.recordCardModelRun>) { return hiveModelRuns.recordCardModelRun.call(this, ...a); }
  openPtyModelRun(...a: Parameters<typeof hiveModelRuns.openPtyModelRun>) { return hiveModelRuns.openPtyModelRun.call(this, ...a); }

  /** Tool calls seen per PTY session since its run opened (each is one model call); flushed onto the run when it closes. */
  sessionCalls = new Map<string, number>();
  callSessionOfAgent = new Map<string, string>();
  noteToolCall(...a: Parameters<typeof hiveModelRuns.noteToolCall>) { return hiveModelRuns.noteToolCall.call(this, ...a); }
  drainAgentCalls(...a: Parameters<typeof hiveModelRuns.drainAgentCalls>) { return hiveModelRuns.drainAgentCalls.call(this, ...a); }
  takeSessionCalls(...a: Parameters<typeof hiveModelRuns.takeSessionCalls>) { return hiveModelRuns.takeSessionCalls.call(this, ...a); }

  /** Card 2393: live turn timing from the same rows log.jsonl gets (model-pick, spawn, hook-event, stall-ladder). */
  turnTracker = new TurnTracker();
  focusWith(...a: Parameters<typeof hiveModelRuns.focusWith>) { return hiveModelRuns.focusWith.call(this, ...a); }
  recordFocusedTurn(...a: Parameters<typeof hiveModelRuns.recordFocusedTurn>) { return hiveModelRuns.recordFocusedTurn.call(this, ...a); }
  backfillFocusFromLog(...a: Parameters<typeof hiveModelRuns.backfillFocusFromLog>) { return hiveModelRuns.backfillFocusFromLog.call(this, ...a); }
  backfillFocusOnStartup(...a: Parameters<typeof hiveModelRuns.backfillFocusOnStartup>) { return hiveModelRuns.backfillFocusOnStartup.call(this, ...a); }
  closePtyModelRun(...a: Parameters<typeof hiveModelRuns.closePtyModelRun>) { return hiveModelRuns.closePtyModelRun.call(this, ...a); }
  recordOwedFindings(...a: Parameters<typeof hiveModelRuns.recordOwedFindings>) { return hiveModelRuns.recordOwedFindings.call(this, ...a); }
  recordLandedFindings(...a: Parameters<typeof hiveModelRuns.recordLandedFindings>) { return hiveModelRuns.recordLandedFindings.call(this, ...a); }
  sendBackForLandedFindings(...a: Parameters<typeof hiveModelRuns.sendBackForLandedFindings>) { return hiveModelRuns.sendBackForLandedFindings.call(this, ...a); }
  owedMailBlock(...a: Parameters<typeof hiveModelRuns.owedMailBlock>) { return hiveModelRuns.owedMailBlock.call(this, ...a); }
  recordCardMerge(...a: Parameters<typeof hiveModelRuns.recordCardMerge>) { return hiveModelRuns.recordCardMerge.call(this, ...a); }
  postMergeCloseout(...a: Parameters<typeof hiveDoneGates.postMergeCloseout>) { return hiveDoneGates.postMergeCloseout.call(this, ...a); }
  closeoutNow(...a: Parameters<typeof hiveDoneGates.closeoutNow>) { return hiveDoneGates.closeoutNow.call(this, ...a); }
  retryInUseCleanups(...a: Parameters<typeof hiveDoneGates.retryInUseCleanups>) { return hiveDoneGates.retryInUseCleanups.call(this, ...a); }
  rebaseDoneWaiting(...a: Parameters<typeof hiveDoneGates.rebaseDoneWaiting>) { return hiveDoneGates.rebaseDoneWaiting.call(this, ...a); }
  retryApprovedMergeOnDone(...a: Parameters<typeof hiveDoneGates.retryApprovedMergeOnDone>) { return hiveDoneGates.retryApprovedMergeOnDone.call(this, ...a); }
  mergeReviewPassedOnDone(...a: Parameters<typeof hiveDoneGates.mergeReviewPassedOnDone>) { return hiveDoneGates.mergeReviewPassedOnDone.call(this, ...a); }
  holdReviewPassedRun(...a: Parameters<typeof hiveDoneGates.holdReviewPassedRun>) { return hiveDoneGates.holdReviewPassedRun.call(this, ...a); }
  fileRepliedInbox(...a: Parameters<typeof hiveDoneGates.fileRepliedInbox>) { return hiveDoneGates.fileRepliedInbox.call(this, ...a); }
  finishReviewPassed(...a: Parameters<typeof hiveDoneGates.finishReviewPassed>) { return hiveDoneGates.finishReviewPassed.call(this, ...a); }

  /** The cards a done was sent from: the sender's SDK wake cards, snapshotted when the done is first routed, so the
   *  auto-block and every auto-merge step (some run later, after the wake ended) resolve the same card. */
  /** A done's file time, set once at intake: every routing step of that done reads this, never a routing-time clock. */
  readonly doneWrittenAtMs = new WeakMap<HiveMessage, number>();
  writtenAtOf(...a: Parameters<typeof hiveDoneGates.writtenAtOf>) { return hiveDoneGates.writtenAtOf.call(this, ...a); }
  wakeCardsForDone(...a: Parameters<typeof hiveDoneGates.wakeCardsForDone>) { return hiveDoneGates.wakeCardsForDone.call(this, ...a); }
  readonly doneWakeCards = new WeakMap<HiveMessage, readonly string[]>();
  /** Worker done typechecks run off the main thread; the router polls them (see refuseDoneOnTypeError). */
  readonly doneTypechecks = new DoneTypechecks();
  /** Outbox dones whose typecheck is still running, by file: the drain skips them until it settles. */
  readonly typecheckWaits = new Map<string, { worktree: string; head: string }>();
  /** Worker done prechecks (rebase onto the target, then the changed tests) run off the main thread; see refuseDoneOnPrecheck. */
  readonly donePrechecks = new DonePrechecks(undefined, undefined, () => { if (this.root()) this.routeOnce(); });
  /** Outbox dones whose precheck is still running, by file, to its cache key: the drain skips them until it settles. */
  readonly precheckWaits = new Map<string, string>();
  /** Card 3045: the router's git reads run as async children; a backlog of dones on one worktree shares one read. */
  readonly gitReads = new AsyncGitReads(() => {
    if (this.root()) try { this.routeOnce(); } catch (e) { console.error('[git read] route', e); }
  });
  /** Set while a router step reads git through gitReads: results no older than notBefore; on a miss 'pend' throws
   *  GitReadPending (the step leaves its done for a later pass) and 'sync' reads in place. */
  gitScope: { notBefore: number; onMiss: 'pend' | 'sync'; wake: boolean } | null = null;
  passStartedAt = 0;
  heldReadsSince = 0;
  gitRead(...a: Parameters<typeof hiveDoneGates.gitRead>) { return hiveDoneGates.gitRead.call(this, ...a); }
  withGitScope<T>(scope: NonNullable<HiveManager['gitScope']>, fn: () => T): T { return hiveDoneGates.withGitScope.call(this, scope, fn) as T; }
  gitPends(...a: Parameters<typeof hiveDoneGates.gitPends>) { return hiveDoneGates.gitPends.call(this, ...a); }
  withGitReads<T>(notBefore: number, fn: () => T): T { return hiveDoneGates.withGitReads.call(this, notBefore, fn) as T; }
  isOpenCard(...a: Parameters<typeof hiveDoneGates.isOpenCard>) { return hiveDoneGates.isOpenCard.call(this, ...a); }
  stampDoneCard(...a: Parameters<typeof hiveDoneGates.stampDoneCard>) { return hiveDoneGates.stampDoneCard.call(this, ...a); }
  refuseDoneWithoutTokens(...a: Parameters<typeof hiveDoneGates.refuseDoneWithoutTokens>) { return hiveDoneGates.refuseDoneWithoutTokens.call(this, ...a); }
  noteSupersededHeldDone(...a: Parameters<typeof hiveDoneGates.noteSupersededHeldDone>) { return hiveDoneGates.noteSupersededHeldDone.call(this, ...a); }
  holdDoneForPiece(...a: Parameters<typeof hiveDoneGates.holdDoneForPiece>) { return hiveDoneGates.holdDoneForPiece.call(this, ...a); }
  pieceHeldFile(...a: Parameters<typeof hiveDoneGates.pieceHeldFile>) { return hiveDoneGates.pieceHeldFile.call(this, ...a); }
  loadPieceHeldDones(...a: Parameters<typeof hiveDoneGates.loadPieceHeldDones>) { return hiveDoneGates.loadPieceHeldDones.call(this, ...a); }
  savePieceHeldDones(...a: Parameters<typeof hiveDoneGates.savePieceHeldDones>) { return hiveDoneGates.savePieceHeldDones.call(this, ...a); }
  cardWorkHead(...a: Parameters<typeof hiveDoneGates.cardWorkHead>) { return hiveDoneGates.cardWorkHead.call(this, ...a); }
  headAtOrBefore(...a: Parameters<typeof hiveDoneGates.headAtOrBefore>) { return hiveDoneGates.headAtOrBefore.call(this, ...a); }
  refuseDoneAtSentBackWorkHead(...a: Parameters<typeof hiveDoneGates.refuseDoneAtSentBackWorkHead>) { return hiveDoneGates.refuseDoneAtSentBackWorkHead.call(this, ...a); }
  refuseDoneAtTestsStep(...a: Parameters<typeof hiveDoneGates.refuseDoneAtTestsStep>) { return hiveDoneGates.refuseDoneAtTestsStep.call(this, ...a); }
  worktreeHead(...a: Parameters<typeof hiveDoneGates.worktreeHead>) { return hiveDoneGates.worktreeHead.call(this, ...a); }
  pieceLanded(...a: Parameters<typeof hiveDoneGates.pieceLanded>) { return hiveDoneGates.pieceLanded.call(this, ...a); }
  keepPieceHoldInTodo(...a: Parameters<typeof hiveDoneGates.keepPieceHoldInTodo>) { return hiveDoneGates.keepPieceHoldInTodo.call(this, ...a); }
  replayPieceHeldDones(...a: Parameters<typeof hiveDoneGates.replayPieceHeldDones>) { return hiveDoneGates.replayPieceHeldDones.call(this, ...a); }
  refuseDoneOnRequeuedCard(...a: Parameters<typeof hiveDoneGates.refuseDoneOnRequeuedCard>) { return hiveDoneGates.refuseDoneOnRequeuedCard.call(this, ...a); }
  refuseDoneWithReworkUnread(...a: Parameters<typeof hiveDoneGates.refuseDoneWithReworkUnread>) { return hiveDoneGates.refuseDoneWithReworkUnread.call(this, ...a); }
  refuseDoneWithoutCard(...a: Parameters<typeof hiveDoneGates.refuseDoneWithoutCard>) { return hiveDoneGates.refuseDoneWithoutCard.call(this, ...a); }
  markLandedDone(...a: Parameters<typeof hiveDoneGates.markLandedDone>) { return hiveDoneGates.markLandedDone.call(this, ...a); }
  refuseDoneDuringBaseCheck(...a: Parameters<typeof hiveDoneGates.refuseDoneDuringBaseCheck>) { return hiveDoneGates.refuseDoneDuringBaseCheck.call(this, ...a); }
  refuseDoneWithoutTestsReady(...a: Parameters<typeof hiveDoneGates.refuseDoneWithoutTestsReady>) { return hiveDoneGates.refuseDoneWithoutTestsReady.call(this, ...a); }
  refuseDoneOnTypeError(...a: Parameters<typeof hiveDoneGates.refuseDoneOnTypeError>) { return hiveDoneGates.refuseDoneOnTypeError.call(this, ...a); }
  refuseDoneOnPrecheck(...a: Parameters<typeof hiveDoneGates.refuseDoneOnPrecheck>) { return hiveDoneGates.refuseDoneOnPrecheck.call(this, ...a); }
  reviewerId(...a: Parameters<typeof hiveReview.reviewerId>) { return hiveReview.reviewerId.call(this, ...a); }
  pickReviewerNow(...a: Parameters<typeof hiveReview.pickReviewerNow>) { return hiveReview.pickReviewerNow.call(this, ...a); }
  isReviewerAgent(...a: Parameters<typeof hiveReview.isReviewerAgent>) { return hiveReview.isReviewerAgent.call(this, ...a); }
  reviewerLive(...a: Parameters<typeof hiveReview.reviewerLive>) { return hiveReview.reviewerLive.call(this, ...a); }
  reviewerLoad(...a: Parameters<typeof hiveReview.reviewerLoad>) { return hiveReview.reviewerLoad.call(this, ...a); }
  mergeReviewRunOptions(...a: Parameters<typeof hiveReview.mergeReviewRunOptions>) { return hiveReview.mergeReviewRunOptions.call(this, ...a); }
  requeueReviewCards(...a: Parameters<typeof hiveReview.requeueReviewCards>) { return hiveReview.requeueReviewCards.call(this, ...a); }
  validReviewWait(...a: Parameters<typeof reviewWaitRoute.validReviewWait>) { return reviewWaitRoute.validReviewWait.call(this, ...a); }
  routeReviewWait(...a: Parameters<typeof reviewWaitRoute.routeReviewWait>) { return reviewWaitRoute.routeReviewWait.call(this, ...a); }
  revalidateReviewWait(...a: Parameters<typeof reviewWaitRoute.revalidateReviewWait>) { return reviewWaitRoute.revalidateReviewWait.call(this, ...a); }
  clearReviewWait(...a: Parameters<typeof reviewWaitRoute.clearReviewWait>) { return reviewWaitRoute.clearReviewWait.call(this, ...a); }
  withdrawReviewWaitAsk(...a: Parameters<typeof reviewWaitRoute.withdrawReviewWaitAsk>) { return reviewWaitRoute.withdrawReviewWaitAsk.call(this, ...a); }
  rerouteBareReviews(...a: Parameters<typeof reviewWaitRoute.rerouteBareReviews>) { return reviewWaitRoute.rerouteBareReviews.call(this, ...a); }
  reviewFlowOn(...a: Parameters<typeof hiveReview.reviewFlowOn>) { return hiveReview.reviewFlowOn.call(this, ...a); }
  reviewLedger(...a: Parameters<typeof hiveReview.reviewLedger>) { return hiveReview.reviewLedger.call(this, ...a); }
  /** Per ledger array: writes replace the array, so an entry never outlives the ledger it was filtered from. */
  readonly reviewLedgers = new WeakMap<object, HiveTask[]>();
  readonly reviewLoads = new WeakMap<object, Map<string, number>>();
  openReviewCardsOf(...a: Parameters<typeof hiveReview.openReviewCardsOf>) { return hiveReview.openReviewCardsOf.call(this, ...a); }
  reviewRoutedCard(...a: Parameters<typeof hiveReview.reviewRoutedCard>) { return hiveReview.reviewRoutedCard.call(this, ...a); }
  storedDone(...a: Parameters<typeof hiveReview.storedDone>) { return hiveReview.storedDone.call(this, ...a); }
  bossException(...a: Parameters<typeof hiveReview.bossException>) { return hiveReview.bossException.call(this, ...a); }

  noReviewerMailed = false;
  cleanupRetryAt = 0;
  /** What the closeouts know of each worktree's copies of main's files; read in the background, never on this thread. */
  readonly mainCopies = new MainCopyMemory();
  /** Card id to when its passed-review closeout was last kept. */
  readonly keptCloseoutAt = new Map<string, number>();
  harnessCardId(...a: Parameters<typeof hiveReview.harnessCardId>) { return hiveReview.harnessCardId.call(this, ...a); }
  finishedTestsHeadCard(...a: Parameters<typeof hiveReview.finishedTestsHeadCard>) { return hiveReview.finishedTestsHeadCard.call(this, ...a); }
  reportUnreviewedHold(...a: Parameters<typeof hiveReview.reportUnreviewedHold>) { return hiveReview.reportUnreviewedHold.call(this, ...a); }
  recoverStuckTestsHeadDones(...a: Parameters<typeof hiveReview.recoverStuckTestsHeadDones>) { return hiveReview.recoverStuckTestsHeadDones.call(this, ...a); }
  openReviewCard(...a: Parameters<typeof hiveReview.openReviewCard>) { return hiveReview.openReviewCard.call(this, ...a); }
  reviewerAcceptStands(...a: Parameters<typeof hiveReview.reviewerAcceptStands>) { return hiveReview.reviewerAcceptStands.call(this, ...a); }
  reviewerPassedAtTip(...a:Parameters<typeof hiveReview.reviewerPassedAtTip>) { return hiveReview.reviewerPassedAtTip.call(this, ...a); }
  refuseReviewerInform(...a: Parameters<typeof hiveReview.refuseReviewerInform>) { return hiveReview.refuseReviewerInform.call(this, ...a); }
  handleReviewerDone(...a: Parameters<typeof hiveReview.handleReviewerDone>) { return hiveReview.handleReviewerDone.call(this, ...a); }
  reportVerdicts(...a: Parameters<typeof hiveReview.reportVerdicts>) { return hiveReview.reportVerdicts.call(this, ...a); }
  recordReviewerVerdicts(...a: Parameters<typeof hiveReview.recordReviewerVerdicts>) { return hiveReview.recordReviewerVerdicts.call(this, ...a); }
  fileReviewLeftovers(...a: Parameters<typeof hiveReview.fileReviewLeftovers>) { return hiveReview.fileReviewLeftovers.call(this, ...a); }
  reviewSendBack(...a: Parameters<typeof hiveReview.reviewSendBack>) { return hiveReview.reviewSendBack.call(this, ...a); }
  reviewAccept(...a: Parameters<typeof hiveReview.reviewAccept>) { return hiveReview.reviewAccept.call(this, ...a); }
  reapplyStoredAccept(...a: Parameters<typeof hiveReview.reapplyStoredAccept>) { return hiveReview.reapplyStoredAccept.call(this, ...a); }
  settleReviewReplay(...a: Parameters<typeof hiveReview.settleReviewReplay>) { return hiveReview.settleReviewReplay.call(this, ...a); }
  archiveStaleReplays(...a: Parameters<typeof hiveReview.archiveStaleReplays>) { return hiveReview.archiveStaleReplays.call(this, ...a); }
  doneNamesUnmergedBranch(...a: Parameters<typeof hiveReview.doneNamesUnmergedBranch>) { return hiveReview.doneNamesUnmergedBranch.call(this, ...a); }
  unmergedDoneClaims(...a: Parameters<typeof hiveReview.unmergedDoneClaims>) { return hiveReview.unmergedDoneClaims.call(this, ...a); }
  loadReplayHashes(...a: Parameters<typeof hiveReview.loadReplayHashes>) { return hiveReview.loadReplayHashes.call(this, ...a); }
  recordReplayHash(...a: Parameters<typeof hiveReview.recordReplayHash>) { return hiveReview.recordReplayHash.call(this, ...a); }
  isOwnReplayFile(...a: Parameters<typeof hiveReview.isOwnReplayFile>) { return hiveReview.isOwnReplayFile.call(this, ...a); }
  isHarnessReplayText(...a: Parameters<typeof hiveReview.isHarnessReplayText>) { return hiveReview.isHarnessReplayText.call(this, ...a); }
  replayReviewedDone(...a: Parameters<typeof hiveReview.replayReviewedDone>) { return hiveReview.replayReviewedDone.call(this, ...a); }
  claudeChangeStep(...a: Parameters<typeof hiveClaudeChange.claudeChangeStep>) { return hiveClaudeChange.claudeChangeStep.call(this, ...a); }
  claudeOnClose(...a: Parameters<typeof hiveClaudeChange.claudeOnClose>) { return hiveClaudeChange.claudeOnClose.call(this, ...a); }
  resumeClaudeChanges() { return hiveClaudeChange.resumeClaudeChanges.call(this); }
  resumeReviewWaits(...a: Parameters<typeof hiveReview.resumeReviewWaits>) { return hiveReview.resumeReviewWaits.call(this, ...a); }
  reviewWaitingOnMerge(...a: Parameters<typeof hiveReview.reviewWaitingOnMerge>) { return hiveReview.reviewWaitingOnMerge.call(this, ...a); }
  reviewInfoOf(...a: Parameters<typeof hiveReview.reviewInfoOf>) { return hiveReview.reviewInfoOf.call(this, ...a); }
  gitAncestor(...a: Parameters<typeof hiveReview.gitAncestor>) { return hiveReview.gitAncestor.call(this, ...a); }
  cardRepoBranch(...a: Parameters<typeof hiveReview.cardRepoBranch>) { return hiveReview.cardRepoBranch.call(this, ...a); }
  reviewMergeInfo(...a: Parameters<typeof hiveReview.reviewMergeInfo>) { return hiveReview.reviewMergeInfo.call(this, ...a); }
  /** True when every commit of the branch tip (over its merge-base with the target) has a patch id in the passed review's commits; a base-only rebase and a conflict the gate resolved stay covered. */
  reviewPassedCoversTip(rp: ReviewPassed, info: { repo?: string; head?: string; target?: string; worktree?: string }, resolutions: readonly GateResolution[] = []): boolean {
    const cwd = info.worktree ?? info.repo;
    if (!cwd || !info.head || !info.target || !rp.head) return true; // nothing to compare: leave the old routing
    if (info.head === rp.head) return true;
    // The reviewed head lives in the shared object store, so read it from the same repo: a removed rp.worktree must not hide it.
    const rpCwd = cwd;
    const baseOf = (dir: string, head: string) => cardBase(dir, info.target as string, head, (d, a) => this.gitRead(d, a));
    const idsOf = (dir: string, head: string) => { const base = baseOf(dir, head); return base ? patchIds(dir, `${base}..${head}`) : null; };
    const reviewed = idsOf(rpCwd, rp.head);
    if (!reviewed) return false; // unreadable: treat the pass as stale so a review card opens
    const seen = new Set(reviewed);
    return [info.head, ...resolvedFromChain(resolutions, info.head)].some((head) => idsOf(cwd, head)?.every((id) => seen.has(id)))
      || (isCleanRebaseOf(cwd, rp.head, info.head, info.target, approvedGit) && !holdsUnseenCommit(cwd, rp.head, info.head, info.target, approvedGit));
  }
  cancelMergeForSendBack(...a: Parameters<typeof hiveReview.cancelMergeForSendBack>) { return hiveReview.cancelMergeForSendBack.call(this, ...a); }
  refuseDoneAtSentBackHead(...a: Parameters<typeof hiveReview.refuseDoneAtSentBackHead>) { return hiveReview.refuseDoneAtSentBackHead.call(this, ...a); }
  autoBlockOnDone(...a: Parameters<typeof hiveReview.autoBlockOnDone>) { return hiveReview.autoBlockOnDone.call(this, ...a); }
  resolveBranchHead(...a: Parameters<typeof hiveReview.resolveBranchHead>) { return hiveReview.resolveBranchHead.call(this, ...a); }
  testsStepHeadHeld(...a: Parameters<typeof hiveReview.testsStepHeadHeld>) { return hiveReview.testsStepHeadHeld.call(this, ...a); }
  recordAutoMergeSuccess(...a: Parameters<typeof hiveReview.recordAutoMergeSuccess>) { return hiveReview.recordAutoMergeSuccess.call(this, ...a); }
  recordAutoMergeSuccessInner(...a: Parameters<typeof hiveReview.recordAutoMergeSuccessInner>) { return hiveReview.recordAutoMergeSuccessInner.call(this, ...a); }
  closeReplayedReviewDone(...a: Parameters<typeof hiveReview.closeReplayedReviewDone>) { return hiveReview.closeReplayedReviewDone.call(this, ...a); }
  suiteRan(...a: Parameters<typeof hiveReview.suiteRan>) { return hiveReview.suiteRan.call(this, ...a); }
  clearSuiteRuns(...a: Parameters<typeof hiveReview.clearSuiteRuns>) { return hiveReview.clearSuiteRuns.call(this, ...a); }
  replayConcluded(...a: Parameters<typeof hiveReview.replayConcluded>) { return hiveReview.replayConcluded.call(this, ...a); }
  reviewFindingIdsOf(...a: Parameters<typeof hiveAutoMerge.reviewFindingIdsOf>) { return hiveAutoMerge.reviewFindingIdsOf.call(this, ...a); }
  closeVerdictOf(...a: Parameters<typeof hiveAutoMerge.closeVerdictOf>) { return hiveAutoMerge.closeVerdictOf.call(this, ...a); }
  closeAfterMerge(...a: Parameters<typeof hiveAutoMerge.closeAfterMerge>) { return hiveAutoMerge.closeAfterMerge.call(this, ...a); }
  closeSmallAfterMerge(...a: Parameters<typeof hiveAutoMerge.closeSmallAfterMerge>) { return hiveAutoMerge.closeSmallAfterMerge.call(this, ...a); }
  /** Card 1485: the live size skip of each card (a small done routed with no review card), pinned to head and sender. */
  readonly skippedDones = new Map<string, hiveSizeSkip.SkippedDone>();
  /** Cards the size skip measured this session: their merge closes without review only from a live skip. */
  readonly sizeMeasured = new Set<string>();
  sizeSkipDeps: hiveSizeSkip.SizeSkipDeps = {};
  skippedDoneOf(...a: Parameters<typeof hiveSizeSkip.skippedDoneOf>) { return hiveSizeSkip.skippedDoneOf.call(this, ...a); }
  setSizeSkipDeps(...a: Parameters<typeof hiveSizeSkip.setSizeSkipDeps>) { return hiveSizeSkip.setSizeSkipDeps.call(this, ...a); }
  revokeSizeSkip(...a: Parameters<typeof hiveSizeSkip.revokeSizeSkip>) { return hiveSizeSkip.revokeSizeSkip.call(this, ...a); }
  sizeSkipCtx(...a: Parameters<typeof hiveSizeSkip.sizeSkipCtx>) { return hiveSizeSkip.sizeSkipCtx.call(this, ...a); }
  verdictOnlyStep(...a: Parameters<typeof hiveVerdictOnly.verdictOnlyStep>) { return hiveVerdictOnly.verdictOnlyStep.call(this, ...a); }
  holdCheck(...a: Parameters<typeof hiveVerdictOnly.holdCheck>) { return hiveVerdictOnly.holdCheck.call(this, ...a); }
  sizeSkipStep(...a: Parameters<typeof hiveSizeSkip.sizeSkipStep>) { return hiveSizeSkip.sizeSkipStep.call(this, ...a); }
  revokeOrphanSizeSkip(...a: Parameters<typeof hiveSizeSkip.revokeOrphanSizeSkip>) { return hiveSizeSkip.revokeOrphanSizeSkip.call(this, ...a); }
  liveSizeSkip(...a: Parameters<typeof hiveSizeSkip.liveSizeSkip>) { return hiveSizeSkip.liveSizeSkip.call(this, ...a); }
  sizeSkipCloseGate(...a: Parameters<typeof hiveSizeSkip.sizeSkipCloseGate>) { return hiveSizeSkip.sizeSkipCloseGate.call(this, ...a); }
  decideSmallClose(...a: Parameters<typeof hiveAutoMerge.decideSmallClose>) { return hiveAutoMerge.decideSmallClose.call(this, ...a); }
  smallCloseVerdict(...a: Parameters<typeof hiveAutoMerge.smallCloseVerdict>) { return hiveAutoMerge.smallCloseVerdict.call(this, ...a); }
  measureMergeNet(...a: Parameters<typeof hiveAutoMerge.measureMergeNet>) { return hiveAutoMerge.measureMergeNet.call(this, ...a); }
  holdSmallClose(...a: Parameters<typeof hiveAutoMerge.holdSmallClose>) { return hiveAutoMerge.holdSmallClose.call(this, ...a); }

  /** One review in flight per repo+branch: a second done or the Boss's close while it runs starts nothing. */
  readonly preMergeInFlight = new Set<string>();
  /** A Boss close that arrived during a review: the review then merges its reviewed head instead of sending a rework. */
  readonly preMergeCloseRequested = new Set<string>();
  /** Reviews running before the queue, per repo+branch, and the head (with its patches) each branch last passed one at. */
  readonly queueReviews = new Map<string, hiveQueueReview.QueueReview>();
  readonly mergeReviewed = new Map<string, { head: string; patch?: string }>();
  clearForQueue(...a: Parameters<typeof hiveQueueReview.clearForQueue>) { return hiveQueueReview.clearForQueue.call(this, ...a); }
  clearForBossClose(...a: Parameters<typeof hiveQueueReview.clearForBossClose>) { return hiveQueueReview.clearForBossClose.call(this, ...a); }
  mergeReviewedAt(...a: Parameters<typeof hiveQueueReview.mergeReviewedAt>) { return hiveQueueReview.mergeReviewedAt.call(this, ...a); }
  reviewBeforeQueue(...a: Parameters<typeof hiveQueueReview.reviewBeforeQueue>) { return hiveQueueReview.reviewBeforeQueue.call(this, ...a); }
  holdForBoss(...a: Parameters<typeof hiveAutoMerge.holdForBoss>) { return hiveAutoMerge.holdForBoss.call(this, ...a); }
  runPreMergeReviewAndFinish(...a: Parameters<typeof hiveAutoMerge.runPreMergeReviewAndFinish>) { return hiveAutoMerge.runPreMergeReviewAndFinish.call(this, ...a); }
  followDoneBranch(...a: Parameters<typeof hiveAutoMerge.followDoneBranch>) { return hiveAutoMerge.followDoneBranch.call(this, ...a); }
  recordResolvedCampBranch(...a: Parameters<typeof hiveAutoMerge.recordResolvedCampBranch>) { return hiveAutoMerge.recordResolvedCampBranch.call(this, ...a); }
  autoFfMergeOnDone(...a: Parameters<typeof hiveAutoMerge.autoFfMergeOnDone>) { return hiveAutoMerge.autoFfMergeOnDone.call(this, ...a); }
  suiteDeclineBranchHead(...a: Parameters<typeof hiveAutoMerge.suiteDeclineBranchHead>) { return hiveAutoMerge.suiteDeclineBranchHead.call(this, ...a); }
  declineToCard(...a: Parameters<typeof hiveAutoMerge.declineToCard>) { return hiveAutoMerge.declineToCard.call(this, ...a); }
  recordSuiteDecline(...a: Parameters<typeof hiveAutoMerge.recordSuiteDecline>) { return hiveAutoMerge.recordSuiteDecline.call(this, ...a); }
  holdMergeAskForReview(...a: Parameters<typeof hiveAutoMerge.holdMergeAskForReview>) { return hiveAutoMerge.holdMergeAskForReview.call(this, ...a); }

  /** Cards whose held merge ask is waiting on a review run this process started. */
  heldAskRuns = new Set<string>();
  heldAskSweptAt = 0;
  playerTextSweptAt = 0;
  holdPlayerText(...a: Parameters<typeof playerTextGate.holdPlayerText>) { return playerTextGate.holdPlayerText.call(this, ...a); }
  answerPlayerTextHold(...a: Parameters<typeof playerTextGate.answerPlayerTextHold>) { return playerTextGate.answerPlayerTextHold.call(this, ...a); }
  sweepPlayerTextHolds(...a: Parameters<typeof playerTextGate.sweepPlayerTextHolds>) { return playerTextGate.sweepPlayerTextHolds.call(this, ...a); }
  driveHeldAsk(...a: Parameters<typeof hiveAutoMerge.driveHeldAsk>) { return hiveAutoMerge.driveHeldAsk.call(this, ...a); }
  releaseHeldAsk(...a: Parameters<typeof hiveAutoMerge.releaseHeldAsk>) { return hiveAutoMerge.releaseHeldAsk.call(this, ...a); }
  sweepHeldAsks(...a: Parameters<typeof hiveAutoMerge.sweepHeldAsks>) { return hiveAutoMerge.sweepHeldAsks.call(this, ...a); }
  noteCarriedApproval(...a: Parameters<typeof hiveAutoMerge.noteCarriedApproval>) { return hiveAutoMerge.noteCarriedApproval.call(this, ...a); }
  markCardMerged(...a: Parameters<typeof hiveAutoMerge.markCardMerged>) { return hiveAutoMerge.markCardMerged.call(this, ...a); }
  closeIfLanded(...a: Parameters<typeof landedClose.closeIfLanded>) { return landedClose.closeIfLanded.call(this, ...a); }
  dirtyCardFiles(...a: Parameters<typeof hiveAutoMerge.dirtyCardFiles>) { return hiveAutoMerge.dirtyCardFiles.call(this, ...a); }
  setRedOnBaseDeps(...a: Parameters<typeof hiveAutoMerge.setRedOnBaseDeps>) { return hiveAutoMerge.setRedOnBaseDeps.call(this, ...a); }
  checkRedOnBase(...a: Parameters<typeof hiveAutoMerge.checkRedOnBase>) { return hiveAutoMerge.checkRedOnBase.call(this, ...a); }
  endBaseCheck(...a: Parameters<typeof hiveDoneGates.endBaseCheck>) { return hiveDoneGates.endBaseCheck.call(this, ...a); }
  clearStaleBaseChecks(...a: Parameters<typeof hiveDoneGates.clearStaleBaseChecks>) { return hiveDoneGates.clearStaleBaseChecks.call(this, ...a); }
  heldStateFile(...a: Parameters<typeof hiveDoneGates.heldStateFile>) { return hiveDoneGates.heldStateFile.call(this, ...a); }
  saveHeldState(...a: Parameters<typeof hiveDoneGates.saveHeldState>) { return hiveDoneGates.saveHeldState.call(this, ...a); }
  restoreHeldState(...a: Parameters<typeof hiveDoneGates.restoreHeldState>) { return hiveDoneGates.restoreHeldState.call(this, ...a); }
  replayReviewHeldDone(...a: Parameters<typeof hiveDoneGates.replayReviewHeldDone>) { return hiveDoneGates.replayReviewHeldDone.call(this, ...a); }
  takeHeldDones(...a: Parameters<typeof hiveDoneGates.takeHeldDones>) { return hiveDoneGates.takeHeldDones.call(this, ...a); }
  replayHeldDones(...a: Parameters<typeof hiveDoneGates.replayHeldDones>) { return hiveDoneGates.replayHeldDones.call(this, ...a); }
  dropHeldDones(...a: Parameters<typeof hiveDoneGates.dropHeldDones>) { return hiveDoneGates.dropHeldDones.call(this, ...a); }
  redOnBaseSettled(...a: Parameters<typeof hiveTaskMessages.redOnBaseSettled>) { return hiveTaskMessages.redOnBaseSettled.call(this, ...a); }
  childrenSettled(...a: Parameters<typeof hiveTaskMessages.childrenSettled>) { return hiveTaskMessages.childrenSettled.call(this, ...a); }
  closeDroppedWorktree(...a: Parameters<typeof hiveTaskMessages.closeDroppedWorktree>) { return hiveTaskMessages.closeDroppedWorktree.call(this, ...a); }
  notifyTestsReady(...a: Parameters<typeof hiveTaskMessages.notifyTestsReady>) { return hiveTaskMessages.notifyTestsReady.call(this, ...a); }
  baseCheckHold(...a: Parameters<typeof hiveTaskMessages.baseCheckHold>) { return hiveTaskMessages.baseCheckHold.call(this, ...a); }
  bossId(...a: Parameters<typeof hiveTaskMessages.bossId>) { return hiveTaskMessages.bossId.call(this, ...a); }
  isBossActor(...a: Parameters<typeof hiveTaskMessages.isBossActor>) { return hiveTaskMessages.isBossActor.call(this, ...a); }
  isBossLaneActor(...a: Parameters<typeof hiveTaskMessages.isBossLaneActor>) { return hiveTaskMessages.isBossLaneActor.call(this, ...a); }
  previewTaskMessage(...a: Parameters<typeof hiveTaskMessages.previewTaskMessage>) { return hiveTaskMessages.previewTaskMessage.call(this, ...a); }
  withProposalShelving(...a: Parameters<typeof hiveTaskMessages.withProposalShelving>) { return hiveTaskMessages.withProposalShelving.call(this, ...a); }
  planTaskEdit(...a: Parameters<typeof hiveTaskMessages.planTaskEdit>) { return hiveTaskMessages.planTaskEdit.call(this, ...a); }
  reworkFromPatch(...a: Parameters<typeof hiveTaskMessages.reworkFromPatch>) { return hiveTaskMessages.reworkFromPatch.call(this, ...a); }
  applyTaskMessage(...a: Parameters<typeof hiveTaskMessages.applyTaskMessage>) { return hiveTaskMessages.applyTaskMessage.call(this, ...a); }
  deliverTaskRefusalMail(...a: Parameters<typeof hiveTaskMessages.deliverTaskRefusalMail>) { return hiveTaskMessages.deliverTaskRefusalMail.call(this, ...a); }
  writeEditReceipt(...a: Parameters<typeof hiveTaskMessages.writeEditReceipt>) { return hiveTaskMessages.writeEditReceipt.call(this, ...a); }
  currentAgentBalancerStates(...a: Parameters<typeof hiveTaskMessages.currentAgentBalancerStates>) { return hiveTaskMessages.currentAgentBalancerStates.call(this, ...a); }
  applyArchiveAgentMessage(...a: Parameters<typeof hiveTaskMessages.applyArchiveAgentMessage>) { return hiveTaskMessages.applyArchiveAgentMessage.call(this, ...a); }
  applyUnarchiveAgentMessage(...a: Parameters<typeof hiveTaskMessages.applyUnarchiveAgentMessage>) { return hiveTaskMessages.applyUnarchiveAgentMessage.call(this, ...a); }
  applyReviewVerdictsMessage(...a: Parameters<typeof hiveTaskMessages.applyReviewVerdictsMessage>) { return hiveTaskMessages.applyReviewVerdictsMessage.call(this, ...a); }
  applyVaultPassMessage(...a: Parameters<typeof hiveTaskMessages.applyVaultPassMessage>) { return hiveTaskMessages.applyVaultPassMessage.call(this, ...a); }
  applyVisualVerdictMessage(...a: Parameters<typeof hiveTaskMessages.applyVisualVerdictMessage>) { return hiveTaskMessages.applyVisualVerdictMessage.call(this, ...a); }
  voidVisualVerdict(...a: Parameters<typeof hiveTaskMessages.voidVisualVerdict>) { return hiveTaskMessages.voidVisualVerdict.call(this, ...a); }
  recordCarriedVisualPass(...a: Parameters<typeof hiveVisualPass.recordCarriedVisualPass>) { return hiveVisualPass.recordCarriedVisualPass.call(this, ...a); }
  visualPassAtHead(...a: Parameters<typeof hiveVisualPass.visualPassAtHead>) { return hiveVisualPass.visualPassAtHead.call(this, ...a); }
  vaultPassStartText(...a: Parameters<typeof hiveTaskMessages.vaultPassStartText>) { return hiveTaskMessages.vaultPassStartText.call(this, ...a); }
  pumpVaultPasses(...a: Parameters<typeof hiveTaskMessages.pumpVaultPasses>) { return hiveTaskMessages.pumpVaultPasses.call(this, ...a); }
  vaultKeeperId(...a: Parameters<typeof hiveTaskMessages.vaultKeeperId>) { return hiveTaskMessages.vaultKeeperId.call(this, ...a); }
  applyClearPinMessage(...a: Parameters<typeof hiveTaskMessages.applyClearPinMessage>) { return hiveTaskMessages.applyClearPinMessage.call(this, ...a); }
  applyCapturePageMessage(...a: Parameters<typeof hiveTaskMessages.applyCapturePageMessage>) { return hiveTaskMessages.applyCapturePageMessage.call(this, ...a); }

  captureRunning = 0;
  captureWaiting: Array<() => void> = [];
  runCaptureQueued(...a: Parameters<typeof hiveTaskMessages.runCaptureQueued>) { return hiveTaskMessages.runCaptureQueued.call(this, ...a); }
  applyRunCreditsCardMessage(...a: Parameters<typeof hiveTaskMessages.applyRunCreditsCardMessage>) { return hiveTaskMessages.applyRunCreditsCardMessage.call(this, ...a); }
  applyBossPushMessage(...a: Parameters<typeof hiveTaskMessages.applyBossPushMessage>) { return hiveTaskMessages.applyBossPushMessage.call(this, ...a); }
  applyRestartCampMessage(...a: Parameters<typeof hiveTaskMessages.applyRestartCampMessage>) { return hiveTaskMessages.applyRestartCampMessage.call(this, ...a); }
  applyRestartAgentMessage(...a: Parameters<typeof hiveTaskMessages.applyRestartAgentMessage>) { return hiveTaskMessages.applyRestartAgentMessage.call(this, ...a); }
  applyInterruptAgentMessage(...a: Parameters<typeof hiveTaskMessages.applyInterruptAgentMessage>) { return hiveTaskMessages.applyInterruptAgentMessage.call(this, ...a); }
  applyAgentConfigMessage(...a: Parameters<typeof hiveTaskMessages.applyAgentConfigMessage>) { return hiveTaskMessages.applyAgentConfigMessage.call(this, ...a); }
  readLedger(...a: Parameters<typeof hiveTaskMessages.readLedger>) { return hiveTaskMessages.readLedger.call(this, ...a); }
  /** The card list of each parsed tasks.json: one array per file version, so the caches keyed on the ledger array
   *  (ledgerIndex, reviewLoads, the clean batch copy) hold until the file changes. Read-only, as the cards in it are. */
  readonly ledgerLists = new WeakMap<object, unknown[]>();
  /** Cards whose every value survives a JSON round trip unchanged: parsed from tasks.json, or cleaned on a write. */
  readonly jsonCleanCards = new WeakSet<object>();
  settleStalePassedReviews(...a: Parameters<typeof hivePool.settleStalePassedReviews>) { return hivePool.settleStalePassedReviews.call(this, ...a); }
  passedReviewTarget(...a: Parameters<typeof hivePool.passedReviewTarget>) { return hivePool.passedReviewTarget.call(this, ...a); }
  settlePassedReviewCloseouts(...a: Parameters<typeof hivePool.settlePassedReviewCloseouts>) { return hivePool.settlePassedReviewCloseouts.call(this, ...a); }
  claimPoolTask(...a: Parameters<typeof hivePool.claimPoolTask>) { return hivePool.claimPoolTask.call(this, ...a); }
  poolEditSources() { return hiveTaskMessages.poolEditSources.call(this); }
  addTask(...a: Parameters<typeof hiveTaskMessages.addTask>) { return hiveTaskMessages.addTask.call(this, ...a); }
  cardRecord(...a: Parameters<typeof hiveTaskMessages.cardRecord>) { return hiveTaskMessages.cardRecord.call(this, ...a); }
  activeCardsOf(...a: Parameters<typeof hiveTaskMessages.activeCardsOf>) { return hiveTaskMessages.activeCardsOf.call(this, ...a); }
  markJobWaiting(...a: Parameters<typeof hiveTaskMessages.markJobWaiting>) { return hiveTaskMessages.markJobWaiting.call(this, ...a); }
  recordJobResult(...a: Parameters<typeof hiveTaskMessages.recordJobResult>) { return hiveTaskMessages.recordJobResult.call(this, ...a); }
  returnAnsweredParks(...a: Parameters<typeof hivePool.returnAnsweredParks>) { return hivePool.returnAnsweredParks.call(this, ...a); }
  releaseOwnRestartPark(...a: Parameters<typeof hiveTaskMessages.releaseOwnRestartPark>) { return hiveTaskMessages.releaseOwnRestartPark.call(this, ...a); }
  recordUnityWait(...a: Parameters<typeof hiveTaskMessages.recordUnityWait>) { return hiveTaskMessages.recordUnityWait.call(this, ...a); }
  startedSessionOn(...a: Parameters<typeof hiveTaskMessages.startedSessionOn>) { return hiveTaskMessages.startedSessionOn.call(this, ...a); }
  blockCardWithNote(...a: Parameters<typeof hiveTaskMessages.blockCardWithNote>) { return hiveTaskMessages.blockCardWithNote.call(this, ...a); }
  patchTask(...a: Parameters<typeof hiveTaskMessages.patchTask>) { return hiveTaskMessages.patchTask.call(this, ...a); }
  closeTask(...a: Parameters<typeof hiveTaskMessages.closeTask>) { return hiveTaskMessages.closeTask.call(this, ...a); }
  restoreCard(...a: Parameters<typeof hiveTaskMessages.restoreCard>) { return hiveTaskMessages.restoreCard.call(this, ...a); }
  appendCardNote(...a: Parameters<typeof hiveTaskMessages.appendCardNote>) { return hiveTaskMessages.appendCardNote.call(this, ...a); }
  parkAgentCards(...a: Parameters<typeof hiveTaskMessages.parkAgentCards>) { return hiveTaskMessages.parkAgentCards.call(this, ...a); }
  unparkClosingTimeCards(...a: Parameters<typeof hiveTaskMessages.unparkClosingTimeCards>) { return hiveTaskMessages.unparkClosingTimeCards.call(this, ...a); }
  releaseWorkerWaits(...a: Parameters<typeof hiveTaskMessages.releaseWorkerWaits>) { return hiveTaskMessages.releaseWorkerWaits.call(this, ...a); }
  sweepOpenAskCards(...a: Parameters<typeof hiveTaskMessages.sweepOpenAskCards>) { return hiveTaskMessages.sweepOpenAskCards.call(this, ...a); }
  autoUnblockDependents(...a: Parameters<typeof hiveTaskMessages.autoUnblockDependents>) { return hiveTaskMessages.autoUnblockDependents.call(this, ...a); }

  /** One-time cleanup for cards that piled up open asks before writeTasks retired
   *  them: copies tasks.json aside first, then rewrites it. Writes nothing (and no
   *  backup) when every card already has at most one open ask. */
  retireSupersededAsks(): { retired: { id: string; count: number }[]; backup?: string } {
    const root = this.root();
    const ledger = this.readLedger() as HiveTask[] | null;
    if (!root || !ledger) return { retired: [] };
    const now = new Date().toISOString();
    const retired = ledger
      .map((t) => ({ id: String(t?.id ?? ''), count: retireSupersededAsks(t, now).retired }))
      .filter((r) => r.count > 0);
    if (!retired.length) return { retired };
    const backup = join(root, `tasks.json.bak-supersede-${now.replace(/[:.]/g, '-')}`);
    this.store.copy(join(root, 'tasks.json'), backup);
    if (!this.writeTasks(ledger)) return { retired: [], backup };
    this.appendLog({ kind: 'retire-superseded-asks', retired, backup });
    return { retired, backup };
  }
  migrateBlockedCardsToWaitingOn(...a: Parameters<typeof hiveContext.migrateBlockedCardsToWaitingOn>) { return hiveContext.migrateBlockedCardsToWaitingOn.call(this, ...a); }
  migrateHandedOffDoingCards(...a: Parameters<typeof hiveContext.migrateHandedOffDoingCards>) { return hiveContext.migrateHandedOffDoingCards.call(this, ...a); }
  sweepReviewCardWaits(...a: Parameters<typeof hiveContext.sweepReviewCardWaits>) { return hiveContext.sweepReviewCardWaits.call(this, ...a); }
  pendingDoneFiles(...a: Parameters<typeof hiveContext.pendingDoneFiles>) { return hiveContext.pendingDoneFiles.call(this, ...a); }
  sweepOrphanedVerifying(...a: Parameters<typeof hiveContext.sweepOrphanedVerifying>) { return hiveContext.sweepOrphanedVerifying.call(this, ...a); }
  migrateBackloggedDoingCards(...a: Parameters<typeof hiveContext.migrateBackloggedDoingCards>) { return hiveContext.migrateBackloggedDoingCards.call(this, ...a); }
  migratePendingGates(...a: Parameters<typeof pendingGateBackfill.migratePendingGates>) { return pendingGateBackfill.migratePendingGates.call(this, ...a); }
  migrateDailyReviewOrigins(...a: Parameters<typeof hiveContext.migrateDailyReviewOrigins>) { return hiveContext.migrateDailyReviewOrigins.call(this, ...a); }
  settleDeadReview(...a: Parameters<typeof hiveContext.settleDeadReview>) { return hiveContext.settleDeadReview.call(this, ...a); }
  clearDeadReviewStamps(...a: Parameters<typeof hiveContext.clearDeadReviewStamps>) { return hiveContext.clearDeadReviewStamps.call(this, ...a); }
  clearStaleReviewHolds(...a: Parameters<typeof hiveContext.clearStaleReviewHolds>) { return hiveContext.clearStaleReviewHolds.call(this, ...a); }
  waitForCleanTree(...a: Parameters<typeof mergeWait.waitForCleanTree>) { return mergeWait.waitForCleanTree.call(this, ...a); }
  retryMergeWaits() { return mergeWait.retryMergeWaits.call(this); }
  routeBossHold(...a: Parameters<typeof hiveBossHold.routeBossHold>) { return hiveBossHold.routeBossHold.call(this, ...a); }
  handApprovalToBoss(...a: Parameters<typeof hiveBossHold.handApprovalToBoss>) { return hiveBossHold.handApprovalToBoss.call(this, ...a); }
  rerunHandoff(...a: Parameters<typeof hiveBossHold.rerunHandoff>) { return hiveBossHold.rerunHandoff.call(this, ...a); }
  recheckOpenMergeAsks(...a: Parameters<typeof hiveBossHold.recheckOpenMergeAsks>) { return hiveBossHold.recheckOpenMergeAsks.call(this, ...a); }
  sweepBossHolds(...a: Parameters<typeof hiveBossHold.sweepBossHolds>) { return hiveBossHold.sweepBossHolds.call(this, ...a); }
  bossCompactLine() { return hiveBossHold.bossCompactLine.call(this); }
  markResultsSeen(...a: Parameters<typeof hiveContext.markResultsSeen>) { return hiveContext.markResultsSeen.call(this, ...a); }
  moveNoticesToResults(...a: Parameters<typeof hiveContext.moveNoticesToResults>) { return hiveContext.moveNoticesToResults.call(this, ...a); }
  deleteTask(...a: Parameters<typeof hiveContext.deleteTask>) { return hiveContext.deleteTask.call(this, ...a); }
  memory(...a: Parameters<typeof hiveContext.memory>) { return hiveContext.memory.call(this, ...a); }
  inbox(...a: Parameters<typeof hiveContext.inbox>) { return hiveContext.inbox.call(this, ...a); }
  expireAgentShutdownOrders(...a: Parameters<typeof hiveContext.expireAgentShutdownOrders>) { return hiveContext.expireAgentShutdownOrders.call(this, ...a); }
  sweepAllInboxesStaleWrapup(...a: Parameters<typeof hiveContext.sweepAllInboxesStaleWrapup>) { return hiveContext.sweepAllInboxesStaleWrapup.call(this, ...a); }
  outbox(...a: Parameters<typeof hiveContext.outbox>) { return hiveContext.outbox.call(this, ...a); }
  inboxBacklog(...a: Parameters<typeof hiveContext.inboxBacklog>) { return hiveContext.inboxBacklog.call(this, ...a); }
  inboxOldestSecAgo(...a: Parameters<typeof hiveContext.inboxOldestSecAgo>) { return hiveContext.inboxOldestSecAgo.call(this, ...a); }
  installAgyHooks(...a: Parameters<typeof hiveContext.installAgyHooks>) { return hiveContext.installAgyHooks.call(this, ...a); }
  installGeminiHooks(...a: Parameters<typeof hiveSetup.installGeminiHooks>) { return hiveSetup.installGeminiHooks.call(this, ...a); }
  prepareResidentCard(...a: Parameters<typeof hiveContext.prepareResidentCard>) { return hiveContext.prepareResidentCard.call(this, ...a); }
  workerContext(...a: Parameters<typeof hiveContext.workerContext>) { return hiveContext.workerContext.call(this, ...a); }
  cardLeft(...a: Parameters<typeof hiveContext.cardLeft>) { return hiveContext.cardLeft.call(this, ...a); }
  sessionStranded(...a: Parameters<typeof hiveContext.sessionStranded>) { return hiveContext.sessionStranded.call(this, ...a); }
  workerContextFallback(...a: Parameters<typeof hiveContext.workerContextFallback>) { return hiveContext.workerContextFallback.call(this, ...a); }
  workerContextFor(...a: Parameters<typeof hiveContext.workerContextFor>) { return hiveContext.workerContextFor.call(this, ...a); }
  liftDirtyWaits(...a: Parameters<typeof hiveContext.liftDirtyWaits>) { return hiveContext.liftDirtyWaits.call(this, ...a); }
  liftBranchHeldWaits(...a: Parameters<typeof hiveContext.liftBranchHeldWaits>) { return hiveContext.liftBranchHeldWaits.call(this, ...a); }
  holderFacts(...a: Parameters<typeof hiveContext.holderFacts>) { return hiveContext.holderFacts.call(this, ...a); }
  sweepBranchReleases(...a: Parameters<typeof branchRelease.sweepBranchReleases>) { return branchRelease.sweepBranchReleases.call(this, ...a); }
  /** The release sweep now running. */
  branchReleaseSweep: Promise<void> | null = null;
  /** Starts now preparing a folder, resident ones too; the sweep touches none while there are any. */
  startsPreparing = 0;
  /** Every process, as /proc gives them; [] when it cannot be read. */
  readProcs: () => ProcEntry[] = () => readProcEntries();
  liftLowDiskWaits(...a: Parameters<typeof hiveContext.liftLowDiskWaits>) { return hiveContext.liftLowDiskWaits.call(this, ...a); }
  lowDiskHold(...a: Parameters<typeof hiveContext.lowDiskHold>) { return hiveContext.lowDiskHold.call(this, ...a); }
  liveHolder(...a: Parameters<typeof hiveContext.liveHolder>) { return hiveContext.liveHolder.call(this, ...a); }

  manifestLinted = false;
  lintManifestOnce(...a: Parameters<typeof hiveSetup.lintManifestOnce>) { return hiveSetup.lintManifestOnce.call(this, ...a); }

  coreRatesCache: { at: number; rates: Partial<Record<string, number>> } | null = null;
  coreRates(...a: Parameters<typeof hiveSetup.coreRates>) { return hiveSetup.coreRates.call(this, ...a); }
  workerPack(...a: Parameters<typeof hiveSetup.workerPack>) { return hiveSetup.workerPack.call(this, ...a); }
  workerClaudeSettings(...a: Parameters<typeof hiveSetup.workerClaudeSettings>) { return hiveSetup.workerClaudeSettings.call(this, ...a); }
  writeCodexAgentsMd(...a: Parameters<typeof hiveSetup.writeCodexAgentsMd>) { return hiveSetup.writeCodexAgentsMd.call(this, ...a); }
  installCodexHooks(...a: Parameters<typeof hiveSetup.installCodexHooks>) { return hiveSetup.installCodexHooks.call(this, ...a); }
  writeSubagentCatalog(...a: Parameters<typeof hiveSetup.writeSubagentCatalog>) { return hiveSetup.writeSubagentCatalog.call(this, ...a); }
  helperMcpEntry(...a: Parameters<typeof hiveSetup.helperMcpEntry>) { return hiveSetup.helperMcpEntry.call(this, ...a); }
  withClaudeHelperServer(...a: Parameters<typeof hiveSetup.withClaudeHelperServer>) { return hiveSetup.withClaudeHelperServer.call(this, ...a); }
  withCampWorkerServer(...a: Parameters<typeof hiveSetup.withCampWorkerServer>) { return hiveSetup.withCampWorkerServer.call(this, ...a); }
  trustOwnCodexHooks(...a: Parameters<typeof hiveSetup.trustOwnCodexHooks>) { return hiveSetup.trustOwnCodexHooks.call(this, ...a); }
  codexHookTrustSources(...a: Parameters<typeof hiveSetup.codexHookTrustSources>) { return hiveSetup.codexHookTrustSources.call(this, ...a); }
  claudeHooksForCodex(...a: Parameters<typeof hiveSetup.claudeHooksForCodex>) { return hiveSetup.claudeHooksForCodex.call(this, ...a); }
  linkSkillsForCodex(...a: Parameters<typeof hiveContext.linkSkillsForCodex>) { return hiveContext.linkSkillsForCodex.call(this, ...a); }
  exposeCodexDataDirs(...a: Parameters<typeof hiveContext.exposeCodexDataDirs>) { return hiveContext.exposeCodexDataDirs.call(this, ...a); }
  moveCodexDataDir(...a: Parameters<typeof hiveContext.moveCodexDataDir>) { return hiveContext.moveCodexDataDir.call(this, ...a); }
  exposeCodexDataDir(...a: Parameters<typeof hiveContext.exposeCodexDataDir>) { return hiveContext.exposeCodexDataDir.call(this, ...a); }
  removeExposedCodexData(...a: Parameters<typeof hiveContext.removeExposedCodexData>) { return hiveContext.removeExposedCodexData.call(this, ...a); }
  installPiHooks(...a: Parameters<typeof hiveContext.installPiHooks>) { return hiveContext.installPiHooks.call(this, ...a); }
  installOpenCodePlugin(...a: Parameters<typeof hiveContext.installOpenCodePlugin>) { return hiveContext.installOpenCodePlugin.call(this, ...a); }
  installCrushConfig(...a: Parameters<typeof hiveContext.installCrushConfig>) { return hiveContext.installCrushConfig.call(this, ...a); }
  installGrokHooks(...a: Parameters<typeof hiveContext.installGrokHooks>) { return hiveContext.installGrokHooks.call(this, ...a); }
  readFleet<T>(root: string): T { return hiveContext.readFleet.call(this, root) as T; }
  fleet(...a: Parameters<typeof hiveContext.fleet>) { return hiveContext.fleet.call(this, ...a); }
  fileHandled(...a: Parameters<typeof hiveContext.fileHandled>) { return hiveContext.fileHandled.call(this, ...a); }

  lastFleetSnapshotKey = '';
  lastFleetSnapshotWriteMs = 0;
  writeFleetSnapshot(...a: Parameters<typeof hiveContext.writeFleetSnapshot>) { return hiveContext.writeFleetSnapshot.call(this, ...a); }
  isGod(...a: Parameters<typeof hiveContext.isGod>) { return hiveContext.isGod.call(this, ...a); }
  agentProvider(...a: Parameters<typeof hiveContext.agentProvider>) { return hiveContext.agentProvider.call(this, ...a); }
  rosterContext(...a: Parameters<typeof hiveContext.rosterContext>) { return hiveContext.rosterContext.call(this, ...a); }
  logTail(...a: Parameters<typeof hiveContext.logTail>) { return hiveContext.logTail.call(this, ...a); }
  flushWrites(...a: Parameters<typeof hiveContext.flushWrites>) { return hiveContext.flushWrites.call(this, ...a); }
  flushWritesSync(...a: Parameters<typeof hiveContext.flushWritesSync>) { return hiveContext.flushWritesSync.call(this, ...a); }
  listMessages(...a: Parameters<typeof hiveContext.listMessages>) { return hiveContext.listMessages.call(this, ...a); }
  recordAgentExit(...a: Parameters<typeof hiveContext.recordAgentExit>) { return hiveContext.recordAgentExit.call(this, ...a); }
  failWakeRequest(...a: Parameters<typeof hiveContext.failWakeRequest>) { return hiveContext.failWakeRequest.call(this, ...a); }
  appendLog(...a: Parameters<typeof hiveIo.appendLog>) { return hiveIo.appendLog.call(this, ...a); }
  recordFriction(...a: Parameters<typeof friction.recordFriction>) { return friction.recordFriction.call(this, ...a); }
  markFrictionHandled(...a: Parameters<typeof friction.markFrictionHandled>) { return friction.markFrictionHandled.call(this, ...a); }
  applyFrictionMessage(...a: Parameters<typeof friction.applyFrictionMessage>) { return friction.applyFrictionMessage.call(this, ...a); }
  applyToolGateRefusal(...a: Parameters<typeof friction.applyToolGateRefusal>) { return friction.applyToolGateRefusal.call(this, ...a); }
  applyFrictionHandledMessage(...a: Parameters<typeof friction.applyFrictionHandledMessage>) { return friction.applyFrictionHandledMessage.call(this, ...a); }
  appendCostLedger(...a: Parameters<typeof hiveIo.appendCostLedger>) { return hiveIo.appendCostLedger.call(this, ...a); }
  readJson<T>(p: string, fallback: T): T { return hiveIo.readJson.call(this, p, fallback) as T; }
  /** Parsed JSON memoised on the file's mtime and size. Returns the shared parsed value: callers must not mutate it. */
  parseCache = new Map<string, { key: string; value: unknown }>();
  /** Deep-freeze cached parses so an in-place mutation throws. On by default (tests, dev); the packaged app turns it off. */
  freezeCachedReads = true;
  readJsonCached<T>(p: string, fallback: T): T { return hiveIo.readJsonCached.call(this, p, fallback) as T; }
  /** Inbox and outbox message files parsed once per mtime and size; each read returns a fresh copy. */
  messageCache = new Map<string, { key: string; msg: HiveMessage }>();
  readMessageFile(...a: Parameters<typeof hiveIo.readMessageFile>) { return hiveIo.readMessageFile.call(this, ...a); }
  writeJson(...a: Parameters<typeof hiveIo.writeJson>) { return hiveIo.writeJson.call(this, ...a); }
  atomicWriteJson(...a: Parameters<typeof hiveIo.atomicWriteJson>) { return hiveIo.atomicWriteJson.call(this, ...a); }
  atomicWriteLedgerKeep(...a: Parameters<typeof hiveIo.atomicWriteLedgerKeep>) { return hiveIo.atomicWriteLedgerKeep.call(this, ...a); }
  forgetCachedParse(...a: Parameters<typeof hiveIo.forgetCachedParse>) { return hiveIo.forgetCachedParse.call(this, ...a); }
  git(...a: Parameters<typeof hiveIo.git>) { return hiveIo.git.call(this, ...a); }
  gitAsync(...a: Parameters<typeof hiveIo.gitAsync>) { return hiveIo.gitAsync.call(this, ...a); }

  /** Has the one-time cost-ledger untrack pass run in this process yet? */
  untrackedCostLedger = false;
  untrackCostLedger(...a: Parameters<typeof hiveIo.untrackCostLedger>) { return hiveIo.untrackCostLedger.call(this, ...a); }

  /** Has the one-time Codex-home untrack pass run in this process yet? */
  untrackedCodexHomes = false;
  untrackCodexHomes(...a: Parameters<typeof hiveIo.untrackCodexHomes>) { return hiveIo.untrackCodexHomes.call(this, ...a); }

  readonly commitMonitor = new HiveCommitMonitor();
  readonly loggedOversized = new Set<string>();
  sweptOrphanTmpObjects = false;
  commitHealth(...a: Parameters<typeof hiveIo.commitHealth>) { return hiveIo.commitHealth.call(this, ...a); }

  pendingCommits: string[] = [];
  firstPendingAt = 0;
  commitTimer: ReturnType<typeof setTimeout> | null = null;
  committing: Promise<void> | null = null;
  commit(...a: Parameters<typeof hiveIo.commit>) { return hiveIo.commit.call(this, ...a); }
  flushCommits(...a: Parameters<typeof hiveIo.flushCommits>) { return hiveIo.flushCommits.call(this, ...a); }
  commitQueued(...a: Parameters<typeof hiveIo.commitQueued>) { return hiveIo.commitQueued.call(this, ...a); }
  tryCommit(...a: Parameters<typeof hiveIo.tryCommit>) { return hiveIo.tryCommit.call(this, ...a); }
  clearStaleLock(...a: Parameters<typeof hiveIo.clearStaleLock>) { return hiveIo.clearStaleLock.call(this, ...a); }
}
