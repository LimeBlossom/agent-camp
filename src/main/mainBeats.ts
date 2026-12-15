// Ops standup, heartbeat digest, breaker beat and fleet snapshot (split out of index.ts by card 4500)
import { stallProbe } from './stallProbeInstall';
import { FleetInputs } from './fleetInputs';
import { Notification, app } from './electronBridge';
import { hiveScratchRoot, strayWatchDirs } from './workspacePaths';
import { fleetActivityFor, sdkWakeActivity } from './agentSdkScheduler';
import { takeNewStaleReviews, STALE_REVIEW_HOURS, STALE_REVIEW_REPEAT_HOURS } from './staleReviewWaits';
import { CrashTracker, crashNotice } from './crashRevive';
import { statSync, existsSync, readdirSync, mkdirSync, createWriteStream, unlinkSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join, basename } from 'node:path';
import { homedir } from 'node:os';
import { request as httpsRequest } from 'node:https';
import { isQuotaHold, HOLD_LABELS } from './quotaWatch';
import { fleetSessionEntry, fleetLiveEntry, fleetEngineFields } from './fleetEngine';
import { engineFor } from './engineChoice';
import { type ScheduledMission, readConfig, OPS_STANDUP_MISSION, writeConfig, ENGINE_LEDGER_REVIEW_MISSION, SKILL_REVIEW_MISSION, HEARTBEAT_MISSION, COMPACT_MAINTENANCE_MISSION, stampMissionFired } from './config';
import { type BreakerInput, breakerMail } from './breaker';
import { liveTimings } from './timings';
import type { SlackEventFile } from './slack';
import { type ContextRule, contextRuleOf, DEFAULT_CONTEXT_TRIGGER } from '../shared/triggers';
import { CostLedgerTotals } from './costLifetime';
import { confirmedClaudeInference } from './claudeInferenceEvidence';
import { getMessageRoute } from './messageRoutes';
import { rosterIdsOf, tasksOf } from '../shared/dormantWake';
import { agyUsageSample } from './agyUsage';
import { AgyContextDedupe } from './agyContextDedupe';
import { runOpsStandup, type StandupMark, standupProblems, standupSweepDeps } from './standupGate';
import { otherLiveSession } from './poolWakeRetry';
import { runStandupScanOffMain } from './standupScan';
import { breaker, control, hive, ptyManager, ptyToAgent, restartPending, roster, spawns, telemetry, usageProvider } from './mainBoot';
import { BossRespawnWatch, bossSessionMissing } from './bossRespawn';
import { bossSdkGate } from './mainServices';
import { allWindows, informGod, isKnownAgent, liveWorkers, type MissionTimer, missionTimers, persist, teardownPty, externalRestartQuitting, externalRestartRecovered } from './mainPty';
import { mainWindow } from './mainWindow';
import { jailRefusals } from './mainSpawn';
import { engineWindows, exhaustedEngines, ptyRunSessions, spawnedEffort } from './mainIpc';
import { closingTime } from './mainStall';
import { bootResume, checkRestartPending, livePtyIds, schedulePoolPass } from './mainPool';
import { agentWalk, agyContextWindow, agyRefusals, checkCodexPolls, checkpointRestarts, confirmedModels, engineTurns, ensureRefusalsLoaded, holdReasonFor, limitHits, limitRosterAgents, limitWaits, liveSessions, offTranscriptUsage, pendingSwitches, restoredAt, switchHoldClock } from './mainEngine';
import { agentOffNow, agentSdkScheduler, sdkWakeEntries, unityBroker } from './mainBrokers';
import { noteTasksChanged, pollCodexIdle } from './mainNudges';

export const STANDUP_MARK_KV_KEY = 'missions.opsStandup.lastDelivered';

/** The standup's scan (git plus `du` over every worktree, the ledger, the vault) runs in a
 *  child process so Camp's main thread stays free; the child also removes finished scratch
 *  worktrees, reclaims idle Unity caches and holds idle scratch. The standup goes out without
 *  the section when the scan fails. */
export function sendOpsStandup(m: ScheduledMission): void {
  const hiveRoot = hive.root();
  if (!hiveRoot) { sendOpsStandupWith(m, null, false, null); return; }
  const input = {
    hiveRoot, registeredRepos: readConfig().registeredRepos ?? [], scratchRoot: hiveScratchRoot(), home: homedir(), strayDirs: strayWatchDirs()
  };
  const log = (e: Record<string, unknown>): void => { try { hive.appendLog(e); } catch { /* best-effort */ } };
  void runStandupScanOffMain(input, log, { script: join(__dirname, 'standupScanChild.js') }).then(
    (r) => sendOpsStandupWith(m, r.leftovers, r.cleanup, r.head),
    (e) => { console.error('[standup] scan', e); sendOpsStandupWith(m, null, false, null); }
  );
}

/** Log rows read for each card's last done to the Boss (the standup's awaiting-merge rule looks back an hour). */
export const STANDUP_DONE_LOG_ROWS = 4000;

/** Each card's latest done delivered to the Boss, by log row time. */
export function lastDoneToBossTimes(rows: unknown[], godId: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const raw of rows) {
    const e = raw as { kind?: unknown; act?: unknown; cardId?: unknown; ts?: unknown; delivered?: unknown };
    if (e.kind !== 'message' || e.act !== 'done' || typeof e.cardId !== 'string' || typeof e.ts !== 'number') continue;
    if (!Array.isArray(e.delivered) || !e.delivered.includes(godId)) continue;
    if (e.ts > (out.get(e.cardId) ?? 0)) out.set(e.cardId, e.ts);
  }
  return out;
}

/** `cleanup` is set when the tail lists something the Boss can act on now: a leftover
 *  safe to remove or a stray file. Stale leftovers alone never wake the Boss. `head`
 *  (the scratch clean-up, led by work not on the remote) goes above the body. */
export function sendOpsStandupWith(m: ScheduledMission, leftovers: string | null, cleanup = !!leftovers, head: string | null = null): void {
  const tail = leftovers ? `\n\n${leftovers}` : '';
  const top = head ? `${head}\n\n` : '';
  const godId = hive.registry().godId ?? 'god';
  const doneAt = lastDoneToBossTimes(hive.logTail(STANDUP_DONE_LOG_ROWS), godId);
  runOpsStandup({
    mark: () => persist.getKv<StandupMark>(STANDUP_MARK_KV_KEY) ?? null,
    saveMark: (mark) => persist.setKv(STANDUP_MARK_KV_KEY, mark),
    tasks: () => hive.tasks(),
    logTail: (n) => hive.logTail(n),
    godId,
    systemSenders: SYSTEM_SENDERS,
    send: (note) => hive.send({ to: m.to, act: 'request', subject: m.label, body: top + (note ? `${m.body}\n\n${note}` : m.body) + tail }, 'scheduler'),
    appendLog: (e) => hive.appendLog(e),
    now: () => Date.now(),
    usage: () => engineWindows(),
    exhausted: () => Object.keys(exhaustedEngines()),
    problems: () => standupProblems(hive.fleet(), hive.tasks(), liveTimings().stallAfterMs / 1000, Date.now(), unityBroker.activeRuns(), { lastDoneToBossAt: (id) => doneAt.get(id) }),
    // Card 2396: the sweep is the harness's; on a quiet floor runOpsStandup sends a report the Boss has not had as one digest line.
    ...standupSweepDeps({ label: m.label, godId, head, leftovers, cleanup, send: (msg) => hive.send(msg, 'scheduler') }),
    ack: (note) => hive.fileHandled({ to: 'god', act: 'inform', subject: `${m.label} (quiet, filed)`, body: note }, godId, 'scheduler')
  });
}

// ─── Context trigger (auto-compact / auto-clear own their own timers) ────────
// Compaction used to ride on a mission (`compact-maintenance`), which meant the
// operator had TWO competing controls for one behaviour — a schedule with an
// interval and a trigger with a cadence. The mission is retired (see the
// retirement migration in ensureDefaultMissions); these timers are the single
// remaining source of scheduled context maintenance.
//
// Main owns only the CADENCE. The pressure gate (`minContextPct`) needs each
// agent's live context usage, which only the renderer has, so the whole rule
// rides along in the event and the renderer decides which agents actually get
// the command. That split is why the payload carries the rule rather than a bare
// "go" signal.

/** Timers for the two halves, keyed by action. Same two-phase shape as
 *  `missionTimers` (a setTimeout for the remaining time, then a steady interval)
 *  so a partially-elapsed cadence survives a re-arm. */
export const contextTimers = new Map<'compact' | 'clear', MissionTimer>();

/** `ContextRule` has no `lastFiredAt` (unlike `ScheduledMission`), so the last-run
 *  instants live in the durable kv store instead. Without them every re-arm —
 *  boot, a settings edit, a wake from sleep — would restart a 2h cadence from
 *  zero, and an operator who edits the rule twice a day would never see it fire. */
export const CONTEXT_LAST_RUN_KV_KEY = 'triggers.context.lastRun';
export let contextLastRun: Record<string, number> | null = null;

export function contextRunMap(): Record<string, number> {
  if (!contextLastRun) {
    try { contextLastRun = persist.getKv<Record<string, number>>(CONTEXT_LAST_RUN_KV_KEY) ?? {}; }
    catch { contextLastRun = {}; }
  }
  return contextLastRun;
}

/** When the rule last ran. An UNRECORDED half is stamped NOW rather than read as
 *  the epoch: `remaining` would otherwise clamp to 0 and compact every terminal
 *  the instant the app boots. It is the same trap `ensureDefaultMissions` avoids
 *  by stamping `lastFiredAt` when it seeds a mission — a first launch should wait
 *  a full cadence, not open with an interruption. */
export function contextLastRunAt(action: 'compact' | 'clear'): number {
  const map = contextRunMap();
  const v = map[action];
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  return stampContextRun(action);
}

export function stampContextRun(action: 'compact' | 'clear'): number {
  const map = contextRunMap();
  const at = Date.now();
  map[action] = at;
  try { persist.setKv(CONTEXT_LAST_RUN_KV_KEY, map); } catch { /* DB best-effort */ }
  return at;
}

/** The live rule for one half, deep-filled. `readConfig` already fills both
 *  halves, so the default is only a belt-and-braces fallback. */
export function contextRule(action: 'compact' | 'clear'): ContextRule {
  return contextRuleOf(readConfig(), action);
}

/** Clear and forget both context timers (setTimeout + setInterval handles). */
export function clearContextTimers(): void {
  for (const t of contextTimers.values()) {
    if (t.timeout) clearTimeout(t.timeout);
    if (t.interval) clearInterval(t.interval);
  }
  contextTimers.clear();
}

/** Ask the renderer to run one half of the context trigger.
 *
 *  Both callers funnel through here — the legacy per-mission `autoCompact` flag
 *  and the context trigger's own timer — so there is exactly one path from main
 *  to the renderer for each action. */
export function emitContextTrigger(action: 'compact' | 'clear', rule: ContextRule, agentId?: string): void {
  try { liveWebContents()?.send('trigger:context', { action, rule, ...(agentId ? { agentId } : {}) }); } catch { /* window gone */ }
  // TRANSITIONAL ALIAS: the renderer still carries the pre-Triggers
  // `mission:autoCompact` listener as a fallback. Both fire for compact until
  // every consumer has moved to `trigger:context`; then this line goes.
  if (action === 'compact' && !agentId) {
    try { liveWebContents()?.send('mission:autoCompact'); } catch { /* window gone */ }
  }
}

/** (Re)arm both context timers from persisted config. Clear-then-arm, so calling
 *  it after a settings change, on boot, or on wake from sleep can never stack
 *  duplicates. Honors elapsed-time-since-last-run exactly like mission arming:
 *  an overdue rule fires ONCE and then settles into its steady cadence. */
export function syncContextTriggers(): void {
  clearContextTimers();
  for (const action of ['compact', 'clear'] as const) {
    const rule = contextRule(action);
    if (!rule.enabled || !(rule.everyMs > 0)) continue;
    const fire = (): void => {
      try {
        stampContextRun(action);
        // Re-read: the operator may have edited the message/thresholds since the
        // timer was armed, and the renderer should act on what's current.
        emitContextTrigger(action, contextRule(action));
      } catch (e) {
        console.error('[triggers] context', action, e);
      }
    };
    const remaining = Math.max(0, rule.everyMs - (Date.now() - contextLastRunAt(action)));
    const entry: MissionTimer = {};
    entry.timeout = setTimeout(() => {
      fire();
      entry.interval = setInterval(fire, rule.everyMs);
    }, remaining);
    contextTimers.set(action, entry);
  }
}

/** Bring registry dormant/archived flags in line with the renderer roster.
 *
 *  At boot (bootstrapHiveServices, before the renderer can spawn anything) no
 *  worker owns a PTY, so every roster agent becomes DORMANT: kept in fleet.json
 *  and reachable by mail, but asleep until useHive wakes it with work. Any other
 *  `archived:false` entry is a stale carry-over (e.g. the pre-acc13a3 'assistant'
 *  Dwight) and is archived (#57/#58). After boot it reruns on every roster write
 *  so a dismissed or reopened restorable agent follows the roster.
 *
 *  "No live PTY" = ptyForAgent(id) === undefined (ptyToAgent is populated only at
 *  spawn and pruned on teardown). The breaker beat skips every PTY-less agent,
 *  dormant ones included, so none of them is ever steered. */
export function syncDormancyWithRoster(boot: boolean): void {
  if (!hive.enabled() || externalRestartQuitting) return;
  try {
    const snap = roster.read();
    if (!snap && !boot) return;
    const restorable = rosterIdsOf(snap?.restorable);
    const rosterIds = new Set([...rosterIdsOf(snap?.agents), ...restorable]);
    if (!boot) {
      for (const id of externalRestartRecovered) if (rosterIds.has(id)) externalRestartRecovered.delete(id);
    }
    const reg = hive.registry();
    const plan = hive.dormancyPlan({
      liveIds: new Set(Object.keys(reg.agents).filter((id) => ptyForAgent(id))),
      rosterIds,
      restorableIds: new Set(restorable),
      boot
    });
    plan.archived = plan.archived.filter((id) => !externalRestartRecovered.has(id));
    if (!plan.dormant.length && !plan.archived.length) return;
    hive.setDormancy(plan, { caller: 'beat:dormancy-plan', reason: 'dormancy plan for the current roster' });
    schedulePoolPass();
    console.log('[dormancy] dormant:', plan.dormant.join(', ') || '-', 'archived:', plan.archived.join(', ') || '-');
  } catch (e) {
    console.error('[dormancy] sync failed:', e);
  }
}

/** One-time migration: ensure the built-in hourly ops standup exists for installs
 *  that predate it. Guarded by `opsStandupSeeded` so a user who later deletes the
 *  mission doesn't get it re-added on every boot. Stamps lastFiredAt = now so the
 *  first standup waits a full interval instead of firing (and compacting every
 *  terminal) immediately on launch. */
export function ensureDefaultMissions(): void {
  const cfg = readConfig();
  if (!cfg.opsStandupSeeded) {
    const missions = cfg.missions ?? [];
    const has = missions.some((m) => m.id === OPS_STANDUP_MISSION.id);
    writeConfig({
      missions: has ? missions : [...missions, { ...OPS_STANDUP_MISSION, lastFiredAt: Date.now() }],
      opsStandupSeeded: true
    });
  }
  const cfgLedger = readConfig();
  if (!cfgLedger.engineLedgerReviewSeeded) {
    const missions = cfgLedger.missions ?? [];
    const has = missions.some((m) => m.id === ENGINE_LEDGER_REVIEW_MISSION.id);
    writeConfig({
      missions: has ? missions : [...missions, { ...ENGINE_LEDGER_REVIEW_MISSION, lastFiredAt: Date.now() }],
      engineLedgerReviewSeeded: true
    });
  }
  const cfgSkill = readConfig();
  if (!cfgSkill.skillReviewSeeded) {
    const missions = cfgSkill.missions ?? [];
    const has = missions.some((m) => m.id === SKILL_REVIEW_MISSION.id);
    // No lastFiredAt: the first review has no earlier fire to measure changes from, so it reads every skill.
    writeConfig({ missions: has ? missions : [...missions, { ...SKILL_REVIEW_MISSION }], skillReviewSeeded: true });
  }
  // Card 2235: an older seeded copy woke the Boss with a body; Camp now files the ask itself.
  const ledgerMissions = readConfig().missions ?? [];
  if (ledgerMissions.some((m) => m.id === ENGINE_LEDGER_REVIEW_MISSION.id && m.kind !== 'engine-ledger')) {
    writeConfig({
      missions: ledgerMissions.map((m) => {
        if (m.id !== ENGINE_LEDGER_REVIEW_MISSION.id || m.kind === 'engine-ledger') return m;
        return { ...m, to: '', body: '', kind: 'engine-ledger' as const };
      })
    });
  }
  // Seed the built-in heartbeat (Lane A #1) once. Shipped DISABLED, so it just
  // appears in the SCHEDULES panel for the user to turn on; lastFiredAt = now so
  // it doesn't fire on the very first launch after a user enables it.
  const cfg2 = readConfig();
  if (!cfg2.heartbeatSeeded) {
    const missions = cfg2.missions ?? [];
    const has = missions.some((m) => m.id === HEARTBEAT_MISSION.id);
    writeConfig({
      missions: has ? missions : [...missions, { ...HEARTBEAT_MISSION, lastFiredAt: Date.now() }],
      heartbeatSeeded: true
    });
  }

  // maint-1 RETIREMENT: `compact-maintenance` is no longer a mission. Scheduled
  // compaction is now the CONTEXT TRIGGER's job, so the operator has exactly one
  // control (a cadence + a pressure gate + an editable message) instead of two
  // that could disagree — a mission saying "hourly" while the trigger said "2h"
  // was a real, unresolvable conflict.
  //
  // The carry-over preserves the operator's decisions: whether compaction was ON
  // and how often. It runs at most once per install, and its guard is the
  // mission's own ABSENCE — nothing seeds `compact-maintenance` any more, so once
  // this has removed it there is nothing left to carry and a later hand-edit of
  // the trigger can never be clobbered. That keeps the `*Seeded` convention's
  // promise (exactly once, ever) without a config flag that would only ever be
  // read here; `compactMaintenanceSeeded` is left set so nothing re-seeds it.
  const cfg3 = readConfig();
  const missions3 = cfg3.missions ?? [];
  const retiring = missions3.find((m) => m.id === COMPACT_MAINTENANCE_MISSION.id);
  if (retiring) {
    const current = cfg3.contextTrigger ?? DEFAULT_CONTEXT_TRIGGER;
    writeConfig({
      missions: missions3.filter((m) => m.id !== COMPACT_MAINTENANCE_MISSION.id),
      contextTrigger: {
        ...current,
        compact: {
          ...current.compact,
          enabled: retiring.enabled,
          // A hand-tuned interval is a decision; only a missing/absurd one falls
          // back to whatever the trigger already carries.
          everyMs: retiring.intervalMs > 0 ? retiring.intervalMs : current.compact.everyMs
        }
      },
      compactMaintenanceSeeded: true
    });
    // …and its elapsed time, so retiring the mission mid-cycle doesn't restart a
    // 2h cadence from zero (the timers honour last-run exactly as arming did).
    if (typeof retiring.lastFiredAt === 'number' && retiring.lastFiredAt > 0) {
      const map = contextRunMap();
      map.compact = retiring.lastFiredAt;
      try { persist.setKv(CONTEXT_LAST_RUN_KV_KEY, map); } catch { /* DB best-effort */ }
    }
    console.log('[triggers] retired the compact-maintenance mission into contextTrigger.compact',
      `(enabled: ${retiring.enabled}, everyMs: ${retiring.intervalMs})`);
  }

  // autoCompact RETIREMENT: the flag above was only ever half-removed. Retiring
  // `compact-maintenance` left `autoCompact: true` sitting on the ops standup, so
  // a default install still asked for compaction on TWO cadences — hourly from the
  // standup, 2-hourly from the trigger — which is precisely the disagreement that
  // retirement claims to have ended. (config.ts even documented a migration that
  // strips this; it did not exist.)
  //
  // Strip it wherever it survives. This is a pure de-duplication, not a behaviour
  // change: contextTrigger.compact still runs, still on the user's own cadence and
  // pressure gate, and it is what actually performed every one of these
  // compactions already — both paths have called emitContextTrigger since Triggers
  // landed. Idempotent, so it costs one no-op scan per boot once clean.
  const cfg4 = readConfig();
  const missions4 = cfg4.missions ?? [];
  if (missions4.some((m) => m.autoCompact)) {
    writeConfig({
      missions: missions4.map(({ autoCompact, ...rest }) => {
        void autoCompact;
        return rest;
      })
    });
    console.log('[triggers] dropped the legacy per-mission autoCompact flag —',
      'contextTrigger.compact is now the only schedule that compacts');
  }
}

// ─── Heartbeat (Lane A #1) + circuit-breaker beat (#6.6b) ────────────────────

/** Is the floor quiet? Derived ONLY from signals the main process owns or can
 *  stat — log.jsonl mtime (the master signal: every routed msg/drain/spawn/task
 *  append touches it), each agent's inbox + outbox/.sent mtimes, and every live
 *  PTY's lastOutputAt (an agent printing/thinking counts as activity). Crucially
 *  NOT registry.status, which is written 'idle' once at spawn and never
 *  transitions in main — reading it would see the floor quiet forever. */
export function isFloorQuiet(thresholdMs: number): boolean {
  const root = hive.root();
  if (!root) return false;
  const times: number[] = [];
  const pushMtime = (p: string): void => { try { times.push(statSync(p).mtimeMs); } catch { /* missing */ } };
  pushMtime(join(root, 'log.jsonl'));
  const agentsDir = join(root, 'agents');
  if (existsSync(agentsDir)) {
    for (const id of readdirSync(agentsDir)) {
      pushMtime(join(agentsDir, id, 'inbox'));
      pushMtime(join(agentsDir, id, 'outbox', '.sent'));
    }
  }
  for (const t of ptyManager.list()) times.push(t.lastOutputAt);
  if (times.length === 0) return false; // nothing to judge → don't fire
  return Date.now() - Math.max(...times) > thresholdMs;
}

/** Newest coordination-file mtime for one agent (inbox + inbox/.done, outbox +
 *  outbox/.sent, memory.md) — FILES only, deliberately excluding PTY output, so
 *  "no-progress" means "not coordinating" even while the agent is busy printing
 *  tokens. inbox/.done and the outbox dir count because handling mail (moving a
 *  message to .done, drafting an outbox message) IS coordination — without them
 *  an inbox-ack turn reads as no-progress (issue #109's second trigger). */
export function lastCoordinationAt(agentId: string): number {
  const root = hive.root();
  if (!root) return 0;
  const times: number[] = [0];
  const pushMtime = (p: string): void => { try { times.push(statSync(p).mtimeMs); } catch { /* missing */ } };
  const dir = join(root, 'agents', agentId);
  pushMtime(join(dir, 'inbox'));
  pushMtime(join(dir, 'inbox', '.done'));
  pushMtime(join(dir, 'outbox'));
  pushMtime(join(dir, 'outbox', '.sent'));
  pushMtime(join(dir, 'memory.md'));
  return Math.max(...times);
}

/** Newest mtime of the agent's OWN WORKING DIRECTORY — the work
 *  `lastCoordinationAt` cannot see. 0 when there is nothing to read.
 *
 *  Provider neutral by construction: `cwd` is the agent's registry entry, the
 *  same field every supported CLI is spawned into, and none of the paths below
 *  is specific to any one of them. An agent whose `cwd` is not a git checkout
 *  simply falls back to the directory's own mtime; an agent with no `cwd` at
 *  all returns 0 and behaves exactly as it does today.
 *
 *  Cheap by construction: a handful of `stat` calls on fixed paths, never a
 *  directory walk. This runs for every agent on every beat, and a working
 *  directory can hold hundreds of thousands of files. Git is what makes it
 *  affordable — each of these is rewritten by ordinary work:
 *
 *    cwd                  a file or directory added or removed at the top level
 *    .git/index           any `git add`, `git status`, `git checkout`
 *    .git/logs/HEAD       the reflog: commit, checkout, reset, merge, rebase
 *    .git/FETCH_HEAD      fetch and pull
 *    .git/packed-refs     and `.git/refs/remotes`: a push updating a tracking ref
 *
 *  Its honest limit: editing a file deep in the tree while running no git
 *  command moves none of these. That case is already covered by the breaker's
 *  own distinct-tool clock, so the two signals are complementary rather than
 *  redundant — this one exists for the window where tool events do not reach
 *  the breaker but the work is unmistakably real.
 */
export function lastWorkAt(agentId: string): number {
  const cwd = hive.registry().agents[agentId]?.cwd;
  if (!cwd) return 0;
  // A headless SDK wake streaming output is progress: it has no PTY or transcript for the watchdog to read.
  const times: number[] = [agentSdkScheduler.lastStreamAt(agentId) ?? 0];
  const pushMtime = (p: string): void => { try { times.push(statSync(p).mtimeMs); } catch { /* missing */ } };
  pushMtime(cwd);
  const git = join(cwd, '.git');
  pushMtime(join(git, 'index'));
  pushMtime(join(git, 'logs', 'HEAD'));
  pushMtime(join(git, 'FETCH_HEAD'));
  pushMtime(join(git, 'refs', 'remotes'));
  pushMtime(join(git, 'packed-refs'));
  return Math.max(...times);
}

/** PTY id owning a given agent id, or undefined. */
export let crashTracker!: CrashTracker;

/** Load-time steps of index.ts, run in their original order (index.ts calls installBeats). */
export function installBeats(): void {
  crashTracker = new CrashTracker();
  costTotals = new CostLedgerTotals();
  agyContextDedupe = new AgyContextDedupe();
  fleetInputs = new FleetInputs({
    root: () => hive.root(),
    readRegistry: () => hive.registry(),
    readTasks: () => hive.tasks(),
    countInbox: (id) => hive.inboxBacklog(id),
    inboxDir: (id) => join(hive.root() ?? '', 'agents', id, 'inbox')
  });
}

/** A roster worker whose CLI died on its own: the renderer puts it back to sleep (a dead
 *  tab is not dormant, so neither its cards, its mail nor a wake request could start it),
 *  automatic wakes wait out a growing backoff, and the Boss hears about it. */
export function reviveCrashedWorker(agentId: string, ptyId: string, exitCode: number | undefined, signal: number | undefined): void {
  const reg = hive.registry();
  const a = reg.agents[agentId];
  if (!a || a.isGod || a.isAssistant || a.archived || agentId === reg.godId) return;
  // A temporary worker is torn down on exit (card archived, clean worktree removed),
  // so putting it back to sleep would wake it into a deleted cwd. Report, never revive.
  const worker = liveWorkers.get(ptyId);
  if (worker) {
    hive.appendLog({ kind: 'agent-crash-revive', agentId, revive: false, worker: true });
    informGod(`[worker crashed] ${worker.name}`, `Temporary worker ${agentId} exited abnormally (code ${exitCode ?? '?'}, signal ${signal ?? 0}) and was not revived; its crash tail is under hive/crashes/. Re-request it if the work is still wanted.`, worker.slack);
    return;
  }
  const plan = crashTracker.record(agentId);
  hive.appendLog({ kind: 'agent-crash-revive', agentId, revive: plan.revive, crashesInWindow: plan.crashesInWindow, backoffMs: Number.isFinite(plan.backoffMs) ? plan.backoffMs : null });
  try { liveWebContents()?.send('hive:agentCrashed', { agentId, ptyId }); } catch { /* window gone */ }
  const notice = crashNotice(a.name ?? agentId, agentId, exitCode, signal, plan);
  try { hive.send({ to: 'boss', act: 'inform', subject: notice.subject, body: notice.body, requires_reply: false }, 'harness'); } catch (e) { console.error('[crash] notify failed:', e); }
}

const bossRespawnWatch = new BossRespawnWatch();

/** A Boss whose CLI died outside boot or a limit switch has nothing else that starts it: ask the renderer for a fresh session.
 *  Keyed on observed state, not the exit event, since a hive-host restart drops the pty-to-agent mapping the exit handler needs. */
export function checkBossAlive(now: number): void {
  const godId = hive.registry().godId;
  if (!godId) { bossRespawnWatch.due({ hasBoss: false, ptyLive: false, spawning: false, sdkRunning: false, sdkFallback: false }, now); return; }
  const cheap = {
    hasBoss: true,
    ptyLive: !!ptyForAgent(godId) || livePtyIds().has(`pty-${godId}`),
    spawning: spawns.active().includes(godId),
    sdkRunning: agentSdkScheduler.isRunning(godId)
  };
  const sdkFallback = bossSessionMissing({ ...cheap, sdkFallback: false }) && !!bossSdkGate()?.exhausted;
  if (!bossRespawnWatch.due({ ...cheap, sdkFallback }, now)) return;
  hive.appendLog({ kind: 'boss-respawn-due', agentId: godId, missingForMs: bossRespawnWatch.missingForMs(now) });
  try { liveWebContents()?.send('hive:bossRespawnDue', { agentId: godId }); } catch { /* window gone */ }
}

export function ptyForAgent(agentId: string): string | undefined {
  for (const [ptyId, a] of ptyToAgent) if (a === agentId) return ptyId;
  return undefined;
}

/** "Stuck" = some worker's PTY is actively printing (recent output) while its
 *  coordination files have gone stale — working-but-not-coordinating. Tightens
 *  the heartbeat cadence so we notice a wedged agent sooner. */
export function looksStuck(windowMs: number): boolean {
  const reg = hive.registry();
  const now = Date.now();
  for (const [id, a] of Object.entries(reg.agents)) {
    if (a.archived || id === reg.godId) continue;
    const ptyId = ptyForAgent(id);
    if (!ptyId) continue;
    const idle = ptyManager.idleFor(ptyId) ?? Infinity;
    if (idle < 15_000 && now - lastCoordinationAt(id) > windowMs) return true;
  }
  return false;
}

/** Bounded digest for god — paths + counts, never full files (reference-passing,
 *  #6.2). A few hundred tokens at most. */
export function buildHeartbeatDigest(quietMs: number, actionable = 0): string {
  const reg = hive.registry();
  const active = Object.entries(reg.agents).filter(([id, a]) => !a.archived && (!a.dormant || agentSdkScheduler.isRunning(id)) && id !== reg.godId);
  const names = active.map(([, a]) => a.name).join(', ') || '—';
  const dormant = Object.entries(reg.agents).filter(([id, a]) => a.dormant && !a.archived && !agentSdkScheduler.isRunning(id) && id !== reg.godId);
  const boardHead = hive.board().split('\n').slice(0, 10).join('\n').trim();
  const log = hive.logTail(8).map((e) => { try { return JSON.stringify(e); } catch { return ''; } }).filter(Boolean).join('\n');
  const withInbox = active.filter(([id]) => hive.inbox(id).length > 0).map(([, a]) => a.name);
  // When real agent/human mail is waiting, lead with an explicit call-to-action
  // instead of the "quiet" line — this beat fired BECAUSE of unread actionable
  // inbox, not because the floor went quiet, and god must read it now.
  let staleReviewLines: string[] = [];
  try {
    const root = hive.root();
    const ids = root ? takeNewStaleReviews(root, ((hive.tasks() as { tasks?: unknown[] }).tasks ?? []), Date.now()) : [];
    if (ids.length) staleReviewLines = ['', `Boss-review waits over ${STALE_REVIEW_HOURS}h (repeated every ${STALE_REVIEW_REPEAT_HOURS}h until you close or rework each one): ${ids.join(', ')}.`];
  } catch { /* the digest never fails on this */ }
  const header = actionable > 0
    ? `Floor heartbeat — ${actionable} actionable inbox message(s) awaiting you (worker/human mail). Drain your inbox NOW and act on them.`
    : `Floor heartbeat — quiet ~${Math.round(quietMs / 60000)}m.`;
  return [
    header,
    `Active agents (${active.length}): ${names}.`,
    ...(dormant.length ? [`Dormant, asleep until they have work (not stalled): ${dormant.map(([, a]) => a.name).join(', ')}.`] : []),
    withInbox.length ? `Undrained inbox: ${withInbox.join(', ')}.` : 'No undrained inboxes.',
    '',
    'Board (head):',
    boardHead || '(empty)',
    '',
    'Recent log:',
    log || '(none)',
    ...staleReviewLines,
    '',
    'Re-engage anyone stalled or blocked and keep the board accurate — or rest if the work is genuinely done.'
  ].join('\n');
}

/** Senders whose mail is the scheduler's OWN noise (heartbeat beats, ops-standup
 *  via 'scheduler', breaker steers, generic 'system') — never a reason to wake
 *  god. Everything else (a worker agent id, 'webhook', a human reply) is real
 *  mail god must act on. Kept narrow so any future real sender counts by default. */
export const SYSTEM_SENDERS = new Set(['heartbeat', 'scheduler', 'breaker', 'system']);

/** Count of UNREAD actionable messages in god's inbox — real agent/human mail,
 *  excluding the scheduler's own beats. Drives an inbox-aware re-engage so a
 *  worker's reply (or a human answer) doesn't sit unread while the floor is busy:
 *  the floor-quiet gate alone misses that case — any active agent keeps the floor
 *  "loud", so god was never re-engaged until everything else went idle. */
export function godActionableInboxCount(): number {
  try {
    const godId = hive.registry().godId;
    if (!godId) return 0;
    return hive.inbox(godId).filter((m) => !SYSTEM_SENDERS.has(m.from)).length;
  } catch { return 0; }
}

/** Re-engage a quiet floor: drop a durable digest into god's inbox. We never
 *  type directly into god's PTY here — if he's busy that would jam mid-step. The
 *  inbox message is delivered by the renderer's busy-aware inbox-wake (it nudges
 *  god to read his inbox only once he's idle), so the heartbeat defers around a
 *  working god instead of interrupting him. */
export function reengageGod(digest: string): void {
  if (!hive.enabled()) return;
  hive.send({ to: getMessageRoute('heartbeat', readConfig(), isKnownAgent), act: 'request', subject: 'Heartbeat', body: digest }, 'heartbeat');
}

/** A native toast for breaker constrain/stop, gated on the notifications setting. */
export function breakerToast(title: string, body: string): void {
  if (!readConfig().notifications) return;
  try { if (Notification.isSupported()) new Notification({ title, body }).show(); }
  catch { /* unsupported platform */ }
}

/** One circuit-breaker beat: pull a fresh usage sample per active agent, append
 *  it to the durable cost ledger (the SOLE durable cost store), tick the breaker,
 *  emit each BreakerState on control:breakerState (Seam 2), and enforce any
 *  escalation. God is in the LEDGER (cost visibility) but NOT the breaker inputs
 *  (the heartbeat manages god; we never auto-steer/kill the orchestrator). */
export const confirmedInferenceSessions = new Set<string>();

export function runBreakerBeat(progressWindowMs: number): void {
  if (!hive.enabled()) return;
  const reg = hive.registry();
  const now = Date.now();
  try { hive.retryInUseCleanups(now); } catch (e) { console.error('[cleanup-retry] failed:', e); }
  const inputs: BreakerInput[] = [];
  for (const [id, a] of Object.entries(reg.agents)) {
    if (a.archived) continue;
    // #57/#58: skip assistant + orphaned shells. The breaker must only evaluate
    // live, real agents. An assistant entry (e.g. the pre-acc13a3 headless
    // 'Dwight') or any orphaned entry left archived:false with NO live PTY would
    // otherwise be steered, and that steer bounces to GOD as a requires_reply GOD
    // can't clear → inbox flood. ptyForAgent(id) === undefined means no live PTY.
    // God is exempt from this orphan check (it keeps its own flow + the godId skip
    // below) so its ledger row is unaffected. Live real agents always own a PTY
    // (ptyToAgent is set at spawn), so their breaker behavior is unchanged.
    if (a.isAssistant) continue;
    if (id !== reg.godId && !ptyForAgent(id)) continue;
    const sample = usageProvider.getAgentUsage(id);
    // #56: only append a ledger row for a LIVE session sample. A dead/orphaned
    // agent with a frozen transcript still yields a sample via the transcript
    // fallback, but with an EMPTY sessionId (aggregateLive returns null → no live
    // OTel session). Appending it every ~30s rewrote the identical row forever
    // (2,417 dupes observed). A truthy sessionId is set only by a live session
    // (aggregateLive picks the most-recent live session id), so this gates on
    // "is there a live session" without changing any live-agent behavior.
    if (sample?.sessionId) {
      hive.appendCostLedger(sample); // ledger covers everyone incl. god
      bootResume.noteCostRow({ agent_id: sample.agentId, session_id: sample.sessionId, ts: sample.ts, input: sample.input, output: sample.output, cache_read: sample.cacheRead, cache_creation: sample.cacheCreation });
      const inference = confirmedClaudeInference(sample);
      const inferenceKey = inference ? `${sample.agentId}\0${sample.sessionId}\0${sample.model}` : '';
      if (inference && !confirmedInferenceSessions.has(inferenceKey)) {
        confirmedInferenceSessions.add(inferenceKey);
        hive.appendLog(inference as Parameters<typeof hive.appendLog>[0]);
      }
      if (inference) {
        confirmedModels.set(id, sample.model!);
        const launched = spawnedEffort.get(id);
        // Every beat: openPtyModelRun is a no-op while the run is open on the card, and moves the run when the card, session or model changed.
        if (hive.openPtyModelRun({ agentId: sample.agentId, sessionId: sample.sessionId!, model: sample.model!, ...(launched && launched !== 'default' ? { effort: launched } : {}), start: new Date().toISOString() })) {
          const known = ptyRunSessions.get(id) ?? [];
          if (!known.includes(sample.sessionId)) ptyRunSessions.set(id, [...known, sample.sessionId]);
        }
      }
    }
    // Second source for the resume key. recordSession() is otherwise reachable
    // ONLY from the hook shim, so any window where hooks don't land leaves the
    // registry with no sessionId and "Restart & Continue" refuses to continue —
    // while this very sample proves the app knew the live session id all along
    // (it was already being written to the cost ledger one line above). Same id,
    // same liveness gate; recordSession writes only on change, so this is a
    // no-op once the hooks are flowing.
    if (sample?.sessionId) hive.recordSession(id, sample.sessionId);
    if (id === reg.godId) continue;            // breaker skips god
    // Progress = fresh coordination files OR a recent OTel tool span. The span
    // leg closes the background-work blind spot: subagent/Workflow tool calls
    // never reach the parent session's PostToolUse hook (so the breaker's own
    // distinct-tool clock stays stale) but their spans DO flow through the
    // collector under this agent's id — an idle parent supervising a hard-
    // working background fleet is progressing, not wedged. Observed live: the
    // one residual no-progress false positive after the #109 fixes.
    const spans = telemetry.getSpans(id);
    const lastSpanAt = spans.length ? spans[spans.length - 1].ts : 0;
    inputs.push({
      agentId: id,
      sample,
      progressing: now - lastCoordinationAt(id) < progressWindowMs || now - lastSpanAt < progressWindowMs,
      // Work, as distinct from coordination. The breaker decides what to do
      // with it; the beat only reports it.
      lastWorkAt: lastWorkAt(id)
    });
  }
  for (const d of breaker.tick(inputs, now)) {
    try { liveWebContents()?.send('control:breakerState', d.state); } catch { /* window gone */ }
    if (d.action === 'none') continue;
    const name = reg.agents[d.state.agentId]?.name ?? d.state.agentId;
    const reason = d.state.reason;
    if (d.action === 'steer') {
      hive.send({ to: d.state.agentId, ...breakerMail('steer', reason) }, 'breaker');
    } else if (d.action === 'constrain') {
      hive.send({ to: d.state.agentId, ...breakerMail('constrain', reason) }, 'breaker');
      breakerToast(`${name} constrained`, reason);
    } else if (d.action === 'stop') {
      const ptyId = ptyForAgent(d.state.agentId);
      if (ptyId) { try { ptyManager.kill(ptyId); } catch { /* already gone */ } teardownPty(ptyId, { caller: 'breaker:stop', reason: 'circuit breaker stopped the agent' }); }
      breakerToast(`${name} stopped by circuit breaker`, reason);
    }
  }
}

/** Lifetime spend, folded from cost-ledger.jsonl. `telemetry`'s usd counter is
 *  cumulative-since-process-start and restarts at ~0 on every app restart, so
 *  it cannot answer "what has this agent cost us". See costLifetime.ts. */
export let costTotals!: CostLedgerTotals;

/** Build + write the live fleet snapshot Michael reads (`<hive>/fleet.json`).
 *  Always-on (independent of the heartbeat) since `claude agents` can't see the
 *  hive's sibling sessions. PII-free; never throws (called from a timer). */
export let agyContextDedupe!: AgyContextDedupe;
export let fleetInputs!: FleetInputs;
export function writeFleetSnapshot(): void {
  if (!hive.enabled()) return;
  try {
    const reg = fleetInputs.registry<ReturnType<typeof hive.registry>>();
    const snap = telemetry.snapshot();
    const usageById = new Map(snap.usage.map((u) => [u.agentId, u]));
    const now = Date.now();
    // Async + incremental; returns immediately and never throws into the timer.
    const hiveRoot = hive.root();
    if (hiveRoot) void costTotals.refresh(join(hiveRoot, 'cost-ledger.jsonl'));
    ensureRefusalsLoaded();
    const rosterViews = limitRosterAgents();
    const views = [...rosterViews.live, ...rosterViews.dormant];
    const livePids = livePtyIds();
    const exhaustion = exhaustedEngines(now);
    const poolClaims = new Map(tasksOf(fleetInputs.tasks())
      .filter((card) => card.assignment === 'pool' && card.status === 'todo' && card.claimId && card.assignee)
      .map((card) => [card.assignee, card.id]));
    // Timed by step (card 1917): a stall row names the part of the snapshot that ran long.
    const agents = stallProbe.timed('fleet:agents', () => Object.entries(reg.agents)
      .filter(([, a]) => !a.archived)
      .map(([id, a]) => {
        const view = views.find((v) => v.id === id);
        const current = view?.current ?? { provider: a.provider ?? 'claude' };
        const ladder = view ? agentWalk(view, now, false).walk.map((w) => w.entry) : [current];
        // A running headless wake, else the live PTY session (its inference-confirmed model), else the roster (fleetEngine.ts).
        const liveSession = liveSessions.get(id);
        const sessionEntry = fleetSessionEntry(current, liveSession ? { spawned: liveSession.spawned, confirmedModel: confirmedModels.get(id) } : undefined);
        const wake = sdkWakeEntries.get(id);
        const wakeRunning = agentSdkScheduler.isRunning(id);
        const live = fleetLiveEntry(wake, current, wakeRunning, sessionEntry);
        const rawRefusal = live.entry.provider === 'antigravity' ? (live.entry.model ? agyRefusals.active(live.entry.model, now) : agyRefusals.forAgent(id, undefined, now)) : undefined;
        const wait = live.onWake ? undefined : limitWaits.get(id);
        const engine = engineFor(live.entry.provider, live.entry.model);
        const refusalEngine = rawRefusal ? (engineFor('antigravity', rawRefusal.model) ?? engine) : engine;
        const refusal = rawRefusal && (!refusalEngine || (restoredAt.get(refusalEngine) ?? 0) < rawRefusal.atMs) ? rawRefusal : undefined;
        const hold = holdReasonFor(id, live.entry, now, exhaustion, live.onWake);
        const blocked = isQuotaHold(hold);
        const isAgy = a.provider === 'antigravity';
        const agy = isAgy ? agyUsageSample(id, a.provider, a.sessionId, current.model) : undefined;
        if (agy?.contextUsed !== undefined) engineTurns.antigravity = Math.max(engineTurns.antigravity ?? 0, agy.ts);
        const u = isAgy ? agy : usageById.get(id) ?? offTranscriptUsage(id, a.provider, a.sessionId);
        const ctx = a.dormant ? undefined : agyContextWindow(agy);
        agyContextDedupe.maybeSend(id, ctx, liveWebContents());
        checkCodexPolls(id, a.provider, a.sessionId);
        const spans = snap.spans[id] ?? [];
        const tokens = u ? u.input + u.output + u.cacheRead + u.cacheCreation : 0;
        // `usd` is LIFETIME (reset-corrected). Until the first fold completes we
        // fall back to the session figure rather than publishing a cold $0.
        const lifetime = costTotals.usdFor(id);
        const sessionUsd = u ? Number(u.usd.toFixed(4)) : 0;
        const poolClaim = poolClaims.get(id);
        const poolControl = poolClaim ? control.snapshot(id) : undefined;
        return {
          id,
          name: a.name,
          role: a.role ?? (a.isGod ? 'orchestrator' : 'agent'),
          cwd: a.cwd,
          isGod: !!a.isGod,
          breaker: breaker.levelFor(id),
          tokens,
          ...(!a.dormant ? { contextUsed: agy?.contextUsed, contextLimit: agy?.contextLimit } : {}),
          usd: lifetime === null ? sessionUsd : Number(lifetime.toFixed(4)),
          sessionUsd,
          lastTool: spans.length ? spans[spans.length - 1].tool : (u as { lastTool?: string | null } | undefined)?.lastTool ?? null,
          ...fleetActivityFor(id, a.provider, u, now, agentSdkScheduler),
          inboxBacklog: fleetInputs.inboxBacklog(id),
          // Card 2396: the standup names the Boss's unread mail only once it has waited past the hour.
          ...(a.isGod ? { inboxOldestSecAgo: hive.inboxOldestSecAgo(id, now) } : {}),
          onHold: !!a.onHold,
          ...(agentOffNow(id) ? { off: true } : {}),
          // A live headless SDK wake is awake whatever the registry flag says; the flag returns to dormant when the wake ends.
          dormant: !!a.dormant && !agentSdkScheduler.isRunning(id),
          ...(agentSdkScheduler.isRunning(id) ? { sdkWake: sdkWakeActivity(agentSdkScheduler, id, now) } : {}),
          ...(poolControl ? {
            poolWakeTerminal: crashTracker.terminal(id) || hive.cloneRefusalHeld(id, poolClaim),
            poolWakeWaiting: closingTime.isActive() || restartPending.isOn() || crashTracker.held(id, now) ||
              poolControl.paused || poolControl.halted || poolControl.autoDeliveryPaused
          } : {}),
          quotaBlocked: blocked,
          ...(hold ? { hold, holdLabel: HOLD_LABELS[hold] } : {}),
          ...(wait?.reason ? { waitReason: wait.reason } : {}),
          ...fleetEngineFields(live.entry, current),
          ladder,
          resetAt: refusal?.resetAtMs ?? wait?.resetAtMs ?? (engine ? exhaustion[engine]?.untilMs : undefined) ?? null,
          seen: refusal?.seenAtMs ?? (engine ? limitHits.get(engine)?.atMs : undefined) ?? null,
          switchPending: pendingSwitches.has(id),
          jailRefused: jailRefusals.get(id),
          // False when an awake agent has no live pty and no running headless wake; the floor tool says 'no process'.
          hasProcess: agentSdkScheduler.isRunning(id) || otherLiveSession(id, '', ptyToAgent, livePids)
        };
      }));
    agyContextDedupe.prune(new Set(agents.map((a) => a.id)));
    fleetInputs.prune(new Set(agents.map((a) => a.id)));
    stallProbe.timed('fleet:write', () => hive.writeFleetSnapshot({ ts: now, agents, hiveCommit: hive.commitHealth() }));
    // Same 8s cadence; a no-op until tasks.json changes.
    hive.refreshTaskViews();
    pollCodexIdle();
    noteTasksChanged();
    schedulePoolPass();
    checkRestartPending();
    checkBossAlive(now);
  } catch (e) {
    console.error('[fleet] snapshot failed:', e);
  }
}

/** Arm the heartbeat with an adaptive, self-rescheduling cadence (recursive
 *  setTimeout instead of a fixed setInterval). Each beat runs the cost/breaker
 *  pass, re-engages a quiet floor, stamps lastFiredAt, then re-arms: ~base on a
 *  normal beat, base/4 (min 30s) when an agent looks stuck, base*2.5 right after
 *  a re-engage. Registered into missionTimers so shutdown tears it down. */
export function armHeartbeat(m: ScheduledMission): void {
  const base = m.intervalMs;
  const quiet = m.quietThresholdMs ?? 300_000;
  const beat = (): void => {
    let next = base;
    try {
      // (the breaker beat + cost ledger now run on their own always-on timer)
      // Re-engage god when the floor is quiet OR when real agent/human mail is
      // waiting in god's inbox — the latter is independent of floor-quiet so a
      // worker's reply doesn't sit unread while other agents keep the floor busy.
      const actionable = godActionableInboxCount();
      if (isFloorQuiet(quiet) || actionable > 0) {
        reengageGod(buildHeartbeatDigest(quiet, actionable));
        next = Math.round(base * 2.5);            // back off after re-engaging
      } else if (looksStuck(quiet)) {
        next = Math.max(30_000, Math.round(base / 4)); // tighten when an agent is wedged
      }
      stampMissionFired(m.id, Date.now());
      try { liveWebContents()?.send('missions:updated'); } catch { /* window gone */ }
    } catch (e) {
      console.error('[heartbeat]', e);
    }
    const entry = missionTimers.get(m.id) ?? {};
    entry.timeout = setTimeout(beat, next);
    missionTimers.set(m.id, entry);
  };
  const remaining = Math.max(0, base - (Date.now() - (m.lastFiredAt ?? 0)));
  missionTimers.set(m.id, { timeout: setTimeout(beat, remaining) });
}

/** The live renderer webContents, or null if the window is gone/destroyed.
 *  Anything that emits to the renderer from a timer/socket/child callback must
 *  route through here — during quit the window can be destroyed while those
 *  callbacks are still in flight, and `.send()` on a destroyed webContents
 *  throws "Object has been destroyed" (the main-process crash dialog). */
export function liveWebContents(): Electron.WebContents | null {
  const wc = mainWindow?.webContents;
  if (wc && !wc.isDestroyed()) return wc;
  // Primary gone (closed/destroyed): fall back to any other live window so a
  // global event still reaches a renderer instead of being silently dropped.
  for (const w of allWindows) {
    if (!w.isDestroyed() && !w.webContents.isDestroyed()) return w.webContents;
  }
  return null;
}

/** AUTONOMOUS REQUEST PROTOCOL — built PER MESSAGE (not a static const) so it can
 *  embed the request's concrete `channel`, `thread_ts`, and the resolved helper
 *  path. Prepended (server-side, authoritatively) to the working instruction god
 *  reads for any Slack-origin request: there is no interactive human at the
 *  keyboard, so god must route fast, delegate WITH the exact reply command (so the
 *  worker posts its real result back into THIS thread itself), stay autonomous,
 *  and only block on enumerated high-severity actions. Prepended to god's PROMPT
 *  only — the human-facing kanban card TITLE stays the user's raw text (the
 *  renderer keeps them split). Trailing space is intentional so the user's message
 *  reads naturally after it. */
export function buildAutonomousRequestProtocol(channel: string, threadTs: string, helperPath: string): string {
  return `[AUTONOMOUS REQUEST PROTOCOL — this request arrived via Slack; no interactive human is watching] Handle it under this protocol:
1. ROUTE FAST — triage and hand this to the single most-relevant agent right away. CHECK THE LIVE ROSTER FIRST (active agents in registry.json + their state in fleet.json) and prefer an EXISTING agent that fits — especially when the request names one ("ask Pam…", "have Jim…"): route to that agent and only spawn a new one if none is a sensible fit. Decompose only if it genuinely needs several. Don't sit on it.
2. DELEGATE WITH THE REPLY HANDLE — tell that agent to do the work autonomously AND to post its result back to THIS Slack thread itself when done, using exactly: "${hive.nodeCommand()}" "${helperPath}" --channel ${channel} --thread ${threadTs} --text "<substantive result>" (that first path is the harness's bundled Node, already resolved for this machine — pass it verbatim; bare "node" is not on the hook/agent PATH on many machines.)
3. AUTONOMOUS EXECUTION — no interactive questions. PAUSE/ask ONLY for high-severity actions: pushing to main or any remote; buying or spawning infrastructure or paid services; deleting an existing repo, file, or folder it did not create. Stay READ-ONLY at critical infrastructure and git-push-type changes unless explicitly approved.
4. DIRECT, SUBSTANTIVE REPLY — the agent posts a real Slack-mrkdwn answer (short *bold* headline + the actual outcome/specifics/links), NEVER a bare "done"/":white_check_mark:".
5. REPORT TO THE BOSS — the agent then tells you (Michael) what it did.
6. ASYNC QUESTIONS — if a decision is genuinely needed, don't block: post the question + numbered OPTIONS to the thread via that reply command, and record {q, options, askedAt (ISO + day & time), thread_ts ${threadTs}} so the threaded human reply correlates back and resumes.
The user's message starts now: `;
}
/** thread_ts values an agent has ALREADY answered directly via the loopback
 *  `/reply` endpoint. The done-summary poller skips these — the agent's own
 *  substantive reply already landed in-thread, so the poller is a fallback, not a
 *  duplicator (this is what stops the bare/duplicate `:white_check_mark:` posts). */
export const directlyRepliedThreads = new Set<string>();

/** Absolute path to the bundled `md-slack-reply.cjs` helper. Packaged: under
 *  `process.resourcesPath` (electron-builder extraResources). Dev: the repo's
 *  `resources/` dir, resolved from the app path. */
export function slackReplyScriptPath(): string {
  return app.isPackaged
    ? join(process.resourcesPath, 'md-slack-reply.cjs')
    : join(app.getAppPath(), 'resources', 'md-slack-reply.cjs');
}

/** W3 — the bundled read-only `skills/` source dir copied into each agent's
 *  `.claude/skills/` at spawn. Same packaged/dev resolution as the helpers above.
 *  Tolerated-missing until lp-manifest (Kevin) populates it (the hive copy is a
 *  no-op on an absent dir). */
export function skillsResourceDir(): string {
  return app.isPackaged
    ? join(process.resourcesPath, 'skills')
    : join(app.getAppPath(), 'resources', 'skills');
}

/** Where the helper discovers `{ port, token }` for the loopback endpoint. Kept
 *  under userData (NOT the git repo, NOT mined into MemPalace). */
export function slackReplyConfigPath(): string {
  return join(app.getPath('userData'), 'slack-reply.json');
}

/** Ledger of task ids whose done-summary has already been posted. Ids ONLY — no
 *  secret ever lands here. Under userData (out of the repo, out of MemPalace). */
export function slackDoneNotifiedPath(): string {
  return join(app.getPath('userData'), 'slack-done-notified.json');
}

/** Directory where downloaded Slack attachments are saved (out of repo, out of MemPalace). */
export function slackFilesDir(): string {
  return join(app.getPath('userData'), 'slack-files');
}

/** Per-file download size cap — reject files larger than 10 MB before writing. */
export const SLACK_FILE_MAX_BYTES = 10 * 1024 * 1024;

/** Sanitize a Slack filename: keep only the basename, replace non-safe chars,
 *  prefix with a random hex tag to prevent collisions and path-traversal attacks. */
export function sanitizeSlackFilename(name: string | undefined, tag: string): string {
  const safe = (typeof name === 'string' && name)
    ? basename(name).replace(/[^\w.\-]/g, '_').replace(/^\.+/, '_').slice(0, 200) || 'file'
    : 'file';
  return `${tag}-${safe}`;
}

/**
 * Download a single Slack private file into slackFilesDir() using the bot token.
 * Returns the local path on success, null on any failure (size limit, network, etc.).
 * The bot token is used only in the Authorization header and is NEVER logged.
 */
export function downloadSlackFile(
  file: SlackEventFile,
  botToken: string,
  destDir: string
): Promise<{ path: string; name: string; mimetype: string } | null> {
  return new Promise((resolve) => {
    const tag = randomBytes(4).toString('hex');
    const filename = sanitizeSlackFilename(file.name, tag);
    const destPath = join(destDir, filename);
    const name = file.name ?? filename;
    const mimetype = file.mimetype ?? 'application/octet-stream';

    try {
      mkdirSync(destDir, { recursive: true });
    } catch {
      resolve(null);
      return;
    }

    let urlObj: URL;
    try {
      urlObj = new URL(file.url_private);
    } catch {
      resolve(null);
      return;
    }
    if (urlObj.protocol !== 'https:') { resolve(null); return; }

    const req = httpsRequest(
      { hostname: urlObj.hostname, path: urlObj.pathname + urlObj.search, method: 'GET',
        headers: { authorization: `Bearer ${botToken}` } },
      (res) => {
        if (res.statusCode && res.statusCode >= 400) {
          res.resume(); // drain response body
          resolve(null);
          return;
        }
        let written = 0;
        let aborted = false;
        const stream = createWriteStream(destPath);
        res.on('data', (chunk: Buffer) => {
          if (aborted) return;
          written += chunk.length;
          if (written > SLACK_FILE_MAX_BYTES) {
            aborted = true;
            stream.destroy();
            try { unlinkSync(destPath); } catch { /* best-effort cleanup */ }
            res.destroy();
            resolve(null);
            return;
          }
          stream.write(chunk);
        });
        res.on('end', () => {
          if (aborted) return;
          stream.end(() => resolve({ path: destPath, name, mimetype }));
        });
        res.on('error', () => { stream.destroy(); resolve(null); });
        stream.on('error', () => { res.destroy(); resolve(null); });
      }
    );
    req.on('error', () => resolve(null));
    req.end();
  });
}

/**
 * Download all raw Slack files (up to cap) and return the local-path file list.
 * Failures are silently dropped — a partial list is still useful to the agent.
 */
export async function downloadSlackFiles(
  rawFiles: SlackEventFile[],
  botToken: string | undefined
): Promise<{ path: string; name: string; mimetype: string }[]> {
  if (!rawFiles.length || !botToken) return [];
  const destDir = slackFilesDir();
  const results = await Promise.all(
    rawFiles.map((f) => downloadSlackFile(f, botToken, destDir))
  );
  return results.filter((r): r is { path: string; name: string; mimetype: string } => r !== null);
}
