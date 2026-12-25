// Pty teardown, exit handler and missions (split out of index.ts by card 4500)
import { BrowserWindow, powerSaveBlocker } from './electronBridge';
import type { Difficulty } from '../shared/difficulty';
import type { ArchiveCause } from './archive-cause';
import { rmSync } from 'node:fs';
import { join, resolve, basename } from 'node:path';
import { homedir } from 'node:os';
import type { HoldClock } from '../shared/limitHold';
import { readConfig, OPS_STANDUP_MISSION, SKILL_REVIEW_MISSION, stampMissionFired, type ScheduledMission } from './config';
import { normalizeWeekly, weeklyDelayMs } from '../shared/weeklySchedule';
import { skillsChangedSince, buildSkillReviewBody } from './skillReview';
import { removeWorktreeUnlessDirty, worktreeHasUnintegratedWork, removeWorktree } from './git';
import { unlinkWorktreeDeps } from './worktreeDeps';
import { MemoryManager } from './memory';
import { KnowledgeManager } from './knowledge';
import { type ReflectSettings, MemoryReflector } from './reflect';
import { PersistStore } from './db';
import { analytics } from './analytics';
import { IntegrationBroker } from './integrationBroker';
import * as integrations from './integrations';
import { getMessageRoute } from './messageRoutes';
import { inferAgentProvider } from '../shared/agentProvider';
import { breaker, clearPoolStartupTimer, hive, hookServer, logPoolStartup, pendingInstallRelaunch, poolStartupLifecycle, ptyManager, ptyToAgent, lastPtyOfAgent, spawnStallWatch, telemetry, todoNudger, toolCalls, workerWake } from './mainBoot';
import { settleInstall } from './installWait';
import { armHeartbeat, contextRule, emitContextTrigger, liveWebContents, reviveCrashedWorker, sendOpsStandup, slackReplyScriptPath } from './mainBeats';
import { spawnAgentCore, stopAgentJailProxy } from './mainSpawn';
import { agentJobManager, fileEngineLedgerAsk, ptyRunSessions, recordWorkerEnd } from './mainIpc';
import { bootResume, checkRestartPending } from './mainPool';
import { agyTrustWatch, confirmedModels, liveSessions, refusalTerminals, failedLimitSwitchPtys } from './mainEngine';
import { bossCodexDraftPtys, codexContextReadings } from './mainNudges';
import { sampleProcs, suspectsFromPs } from './killLedger';

export let memory!: MemoryManager;

/** Load-time steps of index.ts, run in their original order (index.ts calls installPty). */
export function installPty(): void {
  memory = new MemoryManager(
    () => readConfig().harnessHome,
    () => { const c = readConfig(); return { enabled: c.semanticMemory !== false, model: c.embeddingModel ?? 'minilm' }; }
  );
  knowledge = new KnowledgeManager();
  reflector = new MemoryReflector(
    () => readConfig().harnessHome,
    () => readConfig().defaultCommand ?? 'claude',
    () => memory.env(),
    reflectSettings,
    (event) => { try { hive.appendLog(event); } catch { /* best-effort */ } }
  );
  persist = new PersistStore();
  integrationBroker = new IntegrationBroker({
    getRecord: integrations.getRecord,
    getSecret: integrations.getSecret
  });
  // A natural PTY exit must run the same teardown as an explicit kill — EXCEPT when
  // the PTY was the missing-CLI installer: a clean exit there means the engine CLI was
  // just installed, so auto restart-and-continue by re-running the SAME spawn into the
  // SAME pty/window (no user click). Provider-agnostic. Idempotent by construction: the
  // relaunch carries `noAutoInstall`, so the installer can never fire (let alone loop) a
  // second time — a binary that's somehow still missing just spawns and exits normally.
  ptyManager.setKillObserver((row) => { hive.appendLog({ kind: 'pty-kill', ptyId: row.ptyId, pid: row.pid ?? null, caller: row.caller, reason: row.reason }); });
  ptyManager.setExitHandler((id, exitCode, info) => {
    if (externalRestartQuitting) {
      teardownPty(id, { dormant: true, caller: 'teardown-dormant:external-restart-exit', reason: 'PTY exited while Camp quits for an external restart' });
      return;
    }
    const exitingAgent = ptyToAgent.get(id);
    if (exitingAgent) {
      const record = poolStartupLifecycle.exited({ agentId: exitingAgent, ptyId: id, exitCode: exitCode ?? -1, signal: info?.signal ?? 0, at: Date.now() });
      if (record) { clearPoolStartupTimer(id); logPoolStartup(record); }
      if (exitingAgent) spawnStallWatch.exited(exitingAgent, id);
      void bootResume.noteExit(exitingAgent);
    }
    // Record an ABNORMAL death before teardown — teardownPty drops the
    // pty->agent mapping, so after it runs we can no longer say WHOSE process
    // died. Only abnormal exits are recorded (recordAgentExit returns early on a
    // clean one), so this adds no noise to a normal archive.
    try {
      const dyingAgent = ptyToAgent.get(id);
      if (dyingAgent) {
        const abnormal = hive.recordAgentExit(dyingAgent, {
          exitCode,
          signal: info?.signal,
          tail: info?.tail,
          command: info?.command,
          sentBy: info?.sentBy,
          ...(info?.signal && !info.sentBy ? { suspects: suspectsFromPs(sampleProcs(), { pgid: info.pid }) } : {})
        });
        if (abnormal) reviveCrashedWorker(dyingAgent, id, exitCode, info?.signal);
      }
    } catch (e) { console.error('[pty] recordAgentExit failed:', e); }

    const pending = pendingInstallRelaunch.get(id);
    if (pending) {
      pendingInstallRelaunch.delete(id);
      // Activation funnel: did the auto-installer actually complete? A non-zero exit
      // is the Linux-installer-cannot-finish-unattended signal that used to be silent.
      const provider = pending.opts.provider ?? inferAgentProvider(pending.opts.command, undefined);
      if (exitCode === 0) {
        analytics.track('agent_install_finished', { provider, rung: pending.rung, outcome: 'agent_launched' });
        // Re-arm the renderer's pooled terminal (clear the "process exited" line +
        // re-enable input) so the freshly-spawned CLI paints onto a clean, typeable
        // grid, then re-run the normal spawn — which now finds the installed binary.
        const wc = (pending.owner && !pending.owner.isDestroyed()) ? pending.owner : liveWebContents();
        try { wc?.send(`pty:relaunch:${id}`); } catch { /* window gone */ }
        void spawnAgentCore({ ...pending.opts, noAutoInstall: true }, pending.owner)
          .then((res) => settleInstall(id, res), (e) => settleInstall(id, { ok: false, error: String(e) }));
        return; // an install PTY has no agent/worktree to tear down
      }
      // Non-zero exit = install failed; leave its honest manual-fix message on screen.
      analytics.track('agent_install_finished', { provider, rung: pending.rung, outcome: 'install_failed' });
    }
    teardownPty(id, { exited: true, caller: 'pty-exit', reason: 'PTY exited on its own' });
  });
}
// Enterprise Knowledge Graph — file-backed store + agent CLI (default OFF).
export let knowledge!: KnowledgeManager;
/** Reads the reflect tunables from config each tick (defaults baked in here so a
 *  pre-existing config.json without the keys still gets sane values). */
export function reflectSettings(): ReflectSettings {
  const c = readConfig();
  return {
    enabled: c.reflectEnabled !== false,
    intervalMs: c.reflectIntervalMs ?? 1_800_000,
    byteTriggerPct: c.reflectByteTriggerPct ?? 50,
    sectionTrigger: c.reflectSectionTrigger ?? 50,
    recentKeep: c.reflectRecentKeep ?? 12,
    minBytes: c.reflectMinBytes ?? 16_384
  };
}
// Finishes the janitor's missing condense half: bounds each agent's memory.md
// (Haiku tail-summary, backup→verify→atomic-swap) so it never grows unbounded.
export let reflector!: MemoryReflector;
// Durable harness state (SQLite, main process). Phase A: window bounds (kv) +
// net-new command history. Opened in whenReady, closed in the teardown blocks.
export let persist!: PersistStore;
/** Every open window (primary + floors). A registry, not a single handle, so
 *  multi-window lifecycle (focus tracking, quit fan-out) is correct. */
export const allWindows = new Set<BrowserWindow>();

/** When true, skip the quit interceptor (user already confirmed). */
export let allowQuit = false;
export let externalRestartQuitting = false;
export const externalRestartRecovered = new Set<string>();

/** Agents spawned with `isolate: true` get a dedicated git worktree; this maps
 *  the agent/pty id → the worktree path so we can tear it down on kill. */
export const worktreePaths = new Map<string, string>();
/** id → the original repo cwd the worktree was created from (needed to run
 *  `git worktree remove` from the parent tree, not the worktree itself). */
export const worktreeOrigins = new Map<string, string>();

/** A live god-triggered ephemeral worker, tracked from spawn to teardown. */
export interface WorkerRec {
  workerId: string;       // == the PTY id == hive agent id (`worker-<reqId>`)
  reqId: string;          // the spawn-request id
  name?: string;          // display name (for the worker tab)
  slack?: { channel: string; thread_ts: string };
  baseBranch: string;     // the branch its worktree was cut from (for ahead-of-base)
  spawnedAt: number;      // epoch ms
  releasing?: boolean;    // kill issued; awaiting teardownPty (skip re-processing)
  /** Per-worker TOTAL-token cap from the spawn-request (overrides the config
   *  default). 0/undefined = no per-request cap. P4 plumbing — unlimited today. */
  tokenCap?: number;
  /** How the worker ended, set where it is released; teardownPty records it in the
   *  engine ledger. Unset means it exited on its own (crash, manual stop). */
  outcome?: 'done' | 'reaped-idle' | 'reaped-token-cap';
  /** The spawn-request's difficulty, repeated on the ledger's end row. */
  difficulty?: Difficulty;
  /** The effort level the worker's session launched at, repeated on the ledger's end row. */
  effort?: string;
  /** Limit-hold time inside the current quiet stretch; the idle reaper skips it. */
  holdClock?: HoldClock;
}
/** Live ephemeral workers by id. Populated by the spawn-request watcher; consulted
 *  by teardownPty so a finished/crashed/reaped worker's worktree is PRESERVED (not
 *  force-removed) when it holds unintegrated work — god is the sole integrator. */
export const liveWorkers = new Map<string, WorkerRec>();

/** The loopback secret broker (Phase 2). Workers reach registered integrations through
 *  it without ever seeing a credential. getRecord/getSecret are injected so the broker
 *  stays electron-free + unit-testable. Started in bootstrapHiveServices; each worker is
 *  granted a per-worker capability token at spawn (revoked in teardownPty). */
export let integrationBroker!: IntegrationBroker;


/** A worker worktree that teardown PRESERVED because it held unintegrated work.
 *  Tracked so the GC sweep can reclaim it (+ its scratch dir) once the work lands
 *  in base or the worktree is removed by hand — see gcPreservedWorktrees(). */
export interface PreservedWorktree {
  workerId: string;
  wtPath: string;
  origCwd: string;        // the parent repo to run `git worktree remove` from
  baseBranch: string;     // re-checked against this for "integrated yet?"
  scratchDir: string | null; // HIVE_ROOT/agents/<workerId> — removed alongside the worktree
  slack?: { channel: string; thread_ts: string };
  preservedAt: number;    // epoch ms
}
/** Preserved worker worktrees awaiting integration, keyed by worktree path. The GC
 *  sweep drains this: an entry is removed (worktree + scratch GC'd) only when the
 *  work is provably integrated, or when the worktree is already gone from disk. */
export const preservedWorktrees = new Map<string, PreservedWorktree>();

/**
 * Tear down everything tied to a PTY id: archive its hive agent, remove its
 * isolated git worktree, and drop the bookkeeping-map entries. Runs on BOTH an
 * explicit `pty:kill` AND a natural PTY exit (the child finished, crashed, or
 * was killed externally) — without this the agent stays "active" (broadcasts
 * keep mailing a dead inbox), the worktree orphans (plus a dangling `git
 * worktree` registration in the user's real repo), and the maps leak an entry
 * per dead PTY.
 *
 * Idempotent: guarded on map presence and the already-idempotent
 * `hive.setArchived`, so a double call is a harmless no-op. NOTE: an explicit
 * `ptyManager.kill()` does NOT reach here via onExit — kill() deletes the
 * session synchronously, so node-pty's later async exit callback fails the
 * session-identity guard and is swallowed. Every kill site must therefore call
 * teardownPty itself right after the kill (all of them do). Best-effort — every
 * step is wrapped so a teardown error can never crash the caller (an IPC
 * handler or node-pty's onExit).
 *
 * `dormant` (a close for a new card, a limit switch) marks the agent dormant instead of archived and leaves
 * its worktree on disk, the state an agent is in after an app quit.
 */
export function teardownPty(id: string, opts: { dormant?: boolean; exited?: boolean; caller?: string; reason?: string } = {}): void {
  if (externalRestartQuitting) opts = { dormant: true, caller: 'teardown-dormant:external-restart', reason: 'Camp is quitting for an external restart' };
  failedLimitSwitchPtys.delete(id);
  // A closed install terminal starts no agent: release whoever waits to type to it.
  pendingInstallRelaunch.delete(id);
  settleInstall(id, { ok: false, error: 'the install terminal closed before the agent started' });
  // Ephemeral-worker flag, read BEFORE the cleanup below deletes the entry. All
  // worker deaths (done-release, idle/token reap, manual stop, crash) funnel
  // through here, so this is the one place their floor card gets archived
  // (workers card via the hive:agentSpawned broadcast in processSpawnRequest).
  // pty id == worker id == agent id for workers.
  const wasWorker = liveWorkers.has(id);
  // 0) Revoke this id's broker capability (if any). Idempotent + harmless for a
  //    non-worker PTY; ensures a dead worker's token can never reach an integration.
  try { integrationBroker.revoke(id); } catch { /* best-effort */ }
  // 1) Archive the agent — retained + flagged; only live-PTY agents are active.
  const agentId = ptyToAgent.get(id);
  // The archive gate reads the map BEFORE this PTY is unmapped: another live PTY for the same
  // agent means this one was superseded and must not archive the agent (card 5570).
  const supersededBy = agentId ? [...ptyToAgent].find(([pid, aid]) => aid === agentId && pid !== id)?.[0] : undefined;
  // Nothing else mapped: the newer PTY may already be gone. The tombstone still names it; empty after a restart, so a sole PTY acts.
  const newest = agentId ? lastPtyOfAgent.get(agentId) : undefined;
  const superseded = supersededBy ?? (newest && newest !== id ? newest : undefined);
  const cause: ArchiveCause = {
    caller: opts.caller ?? (opts.dormant ? 'teardown-dormant:unknown' : opts.exited ? 'pty-exit' : 'pty:kill'),
    reason: opts.reason ?? (opts.dormant ? 'PTY parked dormant' : opts.exited ? 'PTY exited on its own' : 'PTY killed'),
    ptyId: id,
    ...(superseded ? { supersededBy: superseded } : {})
  };
  if (agentId) {
    ptyToAgent.delete(id);
    // A superseded PTY (another live PTY maps the same agent) only cleans what its own id keys; the
    // agent-keyed state below belongs to the live PTY and must survive (card 5570-2).
    try { workerWake.forget(agentId, id); } catch { /* best-effort */ }
    try { stopAgentJailProxy(agentId, id); } catch (e) { console.error('[agentJail] stopping the jail proxy failed:', e); }
    if (!supersededBy) {
      // Plain stop leaves background jobs running (B), marked orphaned so the
      // tile keeps showing them and the runaway guard tracks their ceiling (card 2339).
      try { agentJobManager.markSessionEnded(agentId); } catch { /* best-effort */ }
      // Drop watchdog state so a dead agent can't get nudged or leak its grace.
      toolCalls.forget(agentId);
      try { hive.forgetSession(agentId); } catch { /* best-effort */ }
      // Drop breaker state so a dead agent can't leak/zombie a tripped level.
      try { breaker.forget(agentId); } catch { /* best-effort */ }
      // A replacement using this id needs a new usage counter, not the dead PTY's.
      try { telemetry.forgetAgent(agentId); } catch { /* best-effort */ }
      // W1 — kill this agent's proxy-bridge sidecar (qwen), if any, so a dead
      // PTY never leaves an orphan loopback listener. No-op for non-proxy agents.
      try { hive.stopProxyBridge(agentId); } catch (e) { console.error('[hive] stopProxyBridge failed:', e); }
      todoNudger.forget(agentId);
      hookServer.lostSends.forget(agentId);
      agyTrustWatch.clear(agentId);
      liveSessions.delete(agentId);
      confirmedModels.delete(agentId);
      { const ss = ptyRunSessions.get(agentId) ?? []; ptyRunSessions.delete(agentId); for (const s of new Set(ss)) hive.closePtyModelRun(s, new Date().toISOString()); }
      codexContextReadings.delete(agentId);
    }
    checkRestartPending();
    bossCodexDraftPtys.delete(id);
    refusalTerminals.get(id)?.dispose();
    refusalTerminals.delete(id);
    if (hive.enabled()) {
      if (opts.dormant) hive.setDormancy({ dormant: [agentId], archived: [] }, cause); // setDormancy refuses a superseded cause itself and logs it
      else try { opts.exited ? hive.archiveOnExit(agentId, cause) : hive.setArchived(agentId, true, cause); } catch (e) { console.error('[hive] setArchived failed:', e); }
    }
    // The floor follows main: a session ended the dormant way leaves it for the
    // restorable list, so its next card or mail wakes it.
    if (opts.dormant && !externalRestartQuitting && !superseded) {
      try { liveWebContents()?.send('hive:agentDormant', { agentId, ptyId: id }); } catch { /* window gone */ }
    }
  }
  // 2) Remove the isolated worktree, if any. Non-blocking; errors are logged.
  //    A dormant agent keeps it on disk, as across an app quit: its wake re-enters it.
  const wtPath = worktreePaths.get(id);
  if (wtPath && opts.dormant) {
    worktreePaths.delete(id);
    worktreeOrigins.delete(id);
  } else if (wtPath) {
    const origCwd = worktreeOrigins.get(id) ?? wtPath;
    worktreePaths.delete(id);
    worktreeOrigins.delete(id);
    // Ephemeral workers get a SAFETY-GATED teardown: never auto-remove a worktree
    // that holds unintegrated work. This sits INSIDE teardownPty so it covers ALL
    // teardown routes — a worker that finished (controller kill), crashed, or was
    // idle-reaped all land here. Normal agents keep the immediate force-remove.
    const worker = liveWorkers.get(id);
    if (worker) {
      recordWorkerEnd(worker);
      liveWorkers.delete(id);
      void finalizeWorkerWorktree(wtPath, origCwd, worker);
    } else {
      void removeWorktreeUnlessDirty(origCwd, wtPath)
        .then(r => { if (!r.ok) console.error(r.kept ? `[worktree] kept ${wtPath}: uncommitted files` : '[worktree] removeWorktree failed:', r.error); })
        .catch(e => console.error('[worktree] removeWorktree threw:', e));
    }
  }
  // A worker whose isolation failed (non-repo cwd) has no worktree to gate above —
  // still clear its tracking entry so the controller stops watching a dead PTY.
  const unisolated = liveWorkers.get(id);
  if (unisolated) { recordWorkerEnd(unisolated); liveWorkers.delete(id); }
  // Archive the dead worker's floor card (mirrors killAgent's voice-kill path;
  // the renderer's archiveAgent is a no-op if the card is already gone). NOT
  // done for regular agents: their kill flows already manage their own card.
  if (wasWorker && !externalRestartQuitting) {
    try { liveWebContents()?.send('hive:agentArchived', { id }); } catch { /* window torn down */ }
  }
  syncKeepAwake();
}

/** Send an inform to the god agent (the human's proxy). The ephemeral-worker
 *  controller uses this to surface every terminal failure AND to carry the Slack
 *  {channel,thread_ts} so god can post a 'couldn't complete' reply — closing the
 *  Slack loop (the success path is the worker replying in-thread itself). */
/** True for an agent id on the floor; a route naming anything else falls back to god. */
export function isKnownAgent(id: string): boolean { return !!hive.registry().agents[id]; }

export function informGod(subject: string, body: string, slack?: { channel: string; thread_ts: string }): void {
  try {
    const slackLine = slack
      // The bundled-node launcher, spelled as an ABSOLUTE PATH — NOT bare `node`
      // (absent from the PATH of any machine whose node comes from nvm) and NOT
      // `$HIVE_NODE` (POSIX-only: cmd.exe/PowerShell expand it to nothing, so the
      // whole reply command was dead on Windows).
      ? `\n\n[SLACK] Close the loop — post a reply to channel ${slack.channel} thread ${slack.thread_ts} via:\n  "${hive.nodeCommand()}" "${slackReplyScriptPath()}" --channel ${slack.channel} --thread ${slack.thread_ts} --text "<your message>"`
      : '';
    hive.send({ to: getMessageRoute('workerLifecycle', readConfig(), isKnownAgent), act: 'inform', subject, body: body + slackLine }, 'ephemeral-worker');
  } catch (e) {
    console.error('[worker] informGod failed:', e);
  }
}

/** Gated worktree teardown for an ephemeral worker: remove it ONLY when it holds no
 *  unintegrated work; otherwise leave it (and its branch) in place and ping god, the
 *  sole integrator. Async + best-effort; on any uncertainty it KEEPS the worktree
 *  (fail-safe — never auto-discard possibly-valuable work). */
export async function finalizeWorkerWorktree(wtPath: string, origCwd: string, worker: WorkerRec): Promise<void> {
  try {
    const deps = await unlinkWorktreeDeps(origCwd, wtPath);
    if (!deps.ok) console.error('[worktree] dependency unlink failed:', deps.error);
    const work = await worktreeHasUnintegratedWork(wtPath, worker.baseBranch);
    if (work.keep) {
      console.warn(`[worker] PRESERVING worktree with unintegrated work: ${wtPath} (${work.detail})`);
      // Track it so the GC sweep can reclaim it (+ scratch dir) once integrated —
      // the worker is gone from liveWorkers by now, so its identity lives here.
      preservedWorktrees.set(wtPath, {
        workerId: worker.workerId, wtPath, origCwd, baseBranch: worker.baseBranch,
        scratchDir: workerScratchDir(worker.workerId), slack: worker.slack, preservedAt: Date.now()
      });
      informGod(
        `[worker worktree preserved] ${worker.workerId}`,
        `Ephemeral worker ${worker.workerId} ended but its worktree holds unintegrated work, so it was NOT auto-removed (you are the sole integrator).\n`
        + `Worktree: ${wtPath}\nBranch: ${work.branch}\nState: ${work.detail}\n`
        + `Review/merge it — it will be auto-reclaimed once its work lands in ${worker.baseBranch}, or remove it now with: git -C "${origCwd}" worktree remove "${wtPath}"`,
        worker.slack
      );
      return;
    }
    const r = await removeWorktree(origCwd, wtPath);
    if (!r.ok) { console.error('[worker] removeWorktree failed:', r.error); return; }
    // Worktree is gone (clean/integrated at teardown), but DEFER its scratch-dir
    // cleanup to the throttled GC sweep rather than deleting it synchronously here:
    // HIVE_ROOT/agents/<id> holds the worker's memory.md and the MemPalace miner
    // ingests it asynchronously, so an immediate delete can beat the miner and
    // permanently lose the worker's durable notes from the shared palace. Register
    // it (its worktree path is now absent) so the sweep's path-gone branch reclaims
    // the scratch after a window — same throttled path the preserved case uses.
    preservedWorktrees.set(wtPath, {
      workerId: worker.workerId, wtPath, origCwd, baseBranch: worker.baseBranch,
      scratchDir: workerScratchDir(worker.workerId), slack: worker.slack, preservedAt: Date.now()
    });
  } catch (e) {
    console.error('[worker] finalizeWorkerWorktree threw (worktree left in place):', e);
  }
}

/** The hive scratch dir for a worker (its inbox/outbox/memory): HIVE_ROOT/agents/<id>.
 *  Null when there's no hive root. */
export function workerScratchDir(workerId: string): string | null {
  const root = hive.root();
  return root ? join(root, 'agents', workerId) : null;
}

/** Best-effort removal of a worker's scratch (hive agent) dir. Guarded to ONLY ever
 *  delete a path that resolves to exactly HIVE_ROOT/agents/<workerId> and never a
 *  still-live worker — so a crafted/mismatched id can't escape the agents root. */
export function removeWorkerScratch(workerId: string): void {
  if (liveWorkers.has(workerId)) return; // never wipe a live worker's mailbox
  const dir = workerScratchDir(workerId);
  const root = hive.root();
  if (!dir || !root) return;
  const agentsRoot = join(root, 'agents');
  // Path-safety: the resolved dir must sit directly under agents/ with basename == id.
  if (resolve(dir) !== join(resolve(agentsRoot), basename(dir)) || basename(dir) !== workerId) return;
  try { rmSync(dir, { recursive: true, force: true }); }
  catch (e) { console.error('[worker] removeWorkerScratch failed:', e); }
}

/** Keep the system from suspending the harness while agents are running.
 *  Windows Modern Standby suspends desktop apps (and their child `claude`
 *  processes!) shortly after the display sleeps/locks — the whole hive froze
 *  mid-turn until unlock. `prevent-app-suspension` blocks exactly that while
 *  still letting the display turn off and the session lock. Held only while at
 *  least one PTY is alive, so an idle harness doesn't pin a laptop awake.
 *
 *  Opt-in `config.strongKeepalive` escalates to `prevent-display-sleep`, which on
 *  macOS ALSO blocks true system sleep (lid-close/idle) so timers & PTYs keep
 *  firing on time while away — at a battery cost. The default ('prevent-app-
 *  suspension') still lets the Mac truly sleep; we survive that and catch up once
 *  on resume (see onSystemResume). Re-evaluated on every call so toggling the
 *  flag while agents run swaps the blocker mode live. */
export type KeepAwakeMode = 'prevent-app-suspension' | 'prevent-display-sleep';
export let keepAwakeId: number | null = null;
export let keepAwakeMode: KeepAwakeMode | null = null;
export function syncKeepAwake(): void {
  const live = ptyManager.list().length > 0;
  const desired: KeepAwakeMode | null = live
    ? (readConfig().strongKeepalive ? 'prevent-display-sleep' : 'prevent-app-suspension')
    : null;
  if (desired === keepAwakeMode) return; // no change — avoid stop/start churn + log spam
  // Tear down the current blocker (mode change, or going idle with no agents).
  if (keepAwakeId !== null) {
    try { if (powerSaveBlocker.isStarted(keepAwakeId)) powerSaveBlocker.stop(keepAwakeId); } catch { /* noop */ }
    keepAwakeId = null;
  }
  keepAwakeMode = desired;
  if (desired) {
    keepAwakeId = powerSaveBlocker.start(desired);
    console.log(`[power] keep-awake ON (${desired}) — agents running`);
  } else {
    console.log('[power] keep-awake off — no agents');
  }
}

/** A mission's live scheduler handles: the initial `setTimeout` that waits out
 *  the time remaining until its next due fire, and the steady `setInterval`
 *  armed once it has fired. Both are tracked so shutdown can clear whichever is
 *  pending. */
export interface MissionTimer {
  timeout?: NodeJS.Timeout;
  interval?: NodeJS.Timeout;
}

/** Active scheduler timers keyed by mission id. */
export const missionTimers = new Map<string, MissionTimer>();

/** Clear and forget every armed mission timer (both the setTimeout and the
 *  setInterval handle). Safe to call from syncMissions and from shutdown
 *  teardown so a tick never fires into half-torn-down services. */
export function clearMissionTimers(): void {
  for (const t of missionTimers.values()) {
    if (t.timeout) clearTimeout(t.timeout);
    if (t.interval) clearInterval(t.interval);
  }
  missionTimers.clear();
}

/** Rebuild the scheduler from persisted config: clear every existing timer,
 *  then arm each enabled mission honoring its lastFiredAt — a setTimeout for the
 *  time remaining until its next due fire, which then settles into a steady
 *  interval. Each tick dispatches the mission to its target agent and stamps
 *  lastFiredAt back into config. Called on boot (after the router starts) and
 *  after every missions:save. */
export function syncMissions(): void {
  clearMissionTimers();
  const missions = readConfig().missions ?? [];
  for (const m of missions) {
    if (!m.enabled) continue;
    // A weekly mission (day-of-week + time) is armed below and does NOT need an
    // interval, so the interval guard has to come after that branch — it used to
    // be folded into the line above and would have rejected every one of them.
    const weekly = m.kind === 'heartbeat' ? null : normalizeWeekly(m.weekly);
    if (!weekly && !(m.intervalMs > 0)) continue;
    // Heartbeat (Lane A #1) opts out of the fixed setInterval and self-reschedules
    // with an adaptive cadence. Registered into the same missionTimers map so
    // clearMissionTimers() tears it down identically on quit/reset.
    if (m.kind === 'heartbeat') { armHeartbeat(m); continue; }
    const fire = (): void => {
      try {
        // A 'compact' maintenance mission (maint-1) is compaction-ONLY: it carries
        // no dispatch body/target, so skip the hive.send and just fire auto-compact.
        // Gate on `kind!=='compact'` ALONE — that already excludes the compact mission;
        // we deliberately do NOT add `&& m.body`, so other (dispatch) missions keep
        // their prior behaviour, including the historical empty-body send (Pam N1).
        if (m.kind === 'engine-ledger') { if (hive.enabled()) fileEngineLedgerAsk(); }
        else if (m.kind !== 'compact' && hive.enabled()) {
          if (m.id === OPS_STANDUP_MISSION.id) sendOpsStandup(m);
          else if (m.id === SKILL_REVIEW_MISSION.id) sendSkillReview(m);
          else hive.send({ to: m.to, act: 'request', subject: m.label, body: m.body }, 'scheduler');
        }
        // Auto-compact: do NOT jam /compact into busy terminals. Hand it to the
        // renderer, which queues a /compact per agent (deduped — never two at
        // once) and delivers it only when that agent goes idle (its drain loop),
        // so a working agent compacts between steps, never mid-step.
        //
        // The CADENCE now belongs to the context trigger, not to a mission — but
        // the legacy per-mission `autoCompact` flag keeps working, routed through
        // the same emit so there is exactly ONE path from main to the renderer.
        // It carries the context trigger's current rule so a mission-driven
        // compaction obeys the same pressure thresholds as a trigger-driven one.
        if (m.autoCompact || m.kind === 'compact') {
          emitContextTrigger('compact', contextRule('compact'));
        }
        // A stamp, not a settings save: writeConfig's listeners ran a pool pass inside
        // this timer and the config watcher rebuilt every schedule (card 2421).
        stampMissionFired(m.id, Date.now());
        // Let the SCHEDULES panel refresh its "last fired" without a reload (#2.3).
        try { liveWebContents()?.send('missions:updated'); } catch { /* window gone */ }
      } catch (e) {
        console.error('[scheduler] mission', m.id, e);
      }
    };
    const entry: MissionTimer = {};
    if (weekly) {
      // Weekly self-reschedules: there is no steady interval to settle into,
      // because the gap between two slots varies (Fri to Mon is not Mon to Wed,
      // and the week the clocks change is not 168 hours long).
      //
      // `justFired` is a spin guard, not a nicety. weeklyDelayMs returns 0 for a
      // slot that was missed and not yet run, and it learns "already run" from
      // the persisted lastFiredAt, so if fire()'s stamp ever failed, the
      // next computation would return 0 again, forever. Passing `now` as the
      // last-fired floor after a fire makes the catch-up branch unreachable, so
      // the worst case is a lost stamp rather than a hot loop.
      const rearm = (justFired: boolean): void => {
        const now = Date.now();
        const persisted = (readConfig().missions ?? []).find((x) => x.id === m.id)?.lastFiredAt ?? 0;
        const delay = weeklyDelayMs(weekly, now, justFired ? Math.max(persisted, now) : persisted);
        if (delay === null) return;
        entry.timeout = setTimeout(() => { fire(); rearm(true); }, delay);
      };
      rearm(false);
      missionTimers.set(m.id, entry);
      continue;
    }
    // Honor lastFiredAt so a partially-elapsed interval is not restarted from
    // zero on reboot or when an unrelated mission is edited: wait only the time
    // remaining until the next due fire, then settle into a steady interval.
    const remaining = Math.max(0, m.intervalMs - (Date.now() - (m.lastFiredAt ?? 0)));
    entry.timeout = setTimeout(() => {
      fire();
      entry.interval = setInterval(fire, m.intervalMs);
    }, remaining);
    missionTimers.set(m.id, entry);
  }
}

/** The monthly skill review: the Boss gets the contract plus the skills changed since the last fire. */
export function sendSkillReview(m: ScheduledMission): void {
  const roots = [join(homedir(), '.claude'), ...(readConfig().registeredRepos ?? [])];
  // m is the arm-time copy; stampMissionFired does not rebuild schedules, so read the stamp fresh.
  const lastFiredAt = (readConfig().missions ?? []).find((x) => x.id === m.id)?.lastFiredAt;
  const changed = skillsChangedSince(roots, lastFiredAt ?? 0);
  hive.send({ to: m.to, act: 'request', subject: m.label, body: buildSkillReviewBody(changed, lastFiredAt, homedir(), roots) }, 'scheduler');
}

/** Other modules set externalRestartQuitting through this setter (an import cannot be assigned). */
export function setExternalRestartQuitting(value: boolean): void {
  externalRestartQuitting = value;
}

/** Other modules assign allowQuit through this setter (an import cannot be assigned). */
export function setAllowQuit(value: typeof allowQuit): void {
  allowQuit = value;
}
