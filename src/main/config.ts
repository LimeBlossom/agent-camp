import { HOT_FILE_DEFAULTS, type HotFileReviewSettings } from '../shared/hotFileSettings';
import type { Reservation } from '../shared/reservations';
import type { PoolRoleSetting } from '../shared/poolRoles';
import type { WorkerProjects } from '../shared/poolProjects';
import type { PacerSettings } from '../shared/claudePacer';
import type { ScratchWaitSettings } from '../shared/scratchWaits';
import type { LowDiskSettings } from '../shared/lowDisk';
import type { EngineConfig } from './engineChoice';
import type { BossInboxNudgeConfig } from '../shared/bossInboxBatch';
import { setTimingsConfigReader, type TimingsConfig } from './timings';
import { invalidateAgentTimeZone, setAgentTimeZoneReader } from './agentTime';
import { app } from './electronBridge';
import { watchFiles } from './watchFiles';
import { mainCheckoutOf } from './worktreeCloseout';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve as resolvePath, sep } from 'node:path';
import { homedir } from 'node:os';
import {
  autoModeFlagForProvider,
  defaultCommandForProvider,
  inferAgentProvider,
  providerPreset,
  type AgentProvider
} from '../shared/agentProvider';
import { defaultMcpDefaults, retierMcpConsent } from '../shared/mcpCatalog';
import { MAX_AGENT_TOKEN_CAP } from '../shared/tokenCaps';
import { CONTEXT_LIMIT_KEYS, isValidCompactAt, type ContextLimitKey, type ContextLimits } from '../shared/autoCompact';
import { expandTilde, normalizeHiveHome } from './fs';
import type { IntegrationRecord } from '../shared/integrations';
import type { AgentModelEntry } from '../shared/modelBalance';
import { DEFAULT_IMAGE_ONLY_PROVIDERS, type ModelTiers, type Tier } from '../shared/modelTiers';
import { migrateModelCommand, migrateModelList } from '../shared/modelMigration';
import { isCatalogModel, migrateModel } from '../shared/modelCatalogCheck';
import { LOCAL_MODEL } from '../shared/localModel';
import type { EffortLevel } from '../shared/effort';
import { setEffortReader, setEffortWriter } from './effortSetting';
import {
  DEFAULT_CONTEXT_TRIGGER,
  DEFAULT_ORG_TRIGGER,
  DEFAULT_TRIGGER_MODE,
  DEFAULT_WEBHOOK_SCHEMA,
  type ContextTriggerConfig,
  type OrgTriggerConfig,
  type WebhookTrigger
} from '../shared/triggers';
import type { DropFolderConfig } from './dropFolders';
import type { MessageRoutesConfig } from './messageRoutes';
import type { StudioHookLimits } from './studioHookLimits';

/** A recurring auto-dispatched mission fired on an interval by the scheduler. */
export interface ScheduledMission {
  id: string;
  label: string;
  intervalMs: number;
  /** Day-of-week + time-of-day schedule. When present and valid this REPLACES
   *  `intervalMs` — an interval cannot say "weekday mornings", because it drifts
   *  against the clock and a 24h one started at 15:00 fires at 15:00 forever.
   *  `intervalMs` is deliberately left on the record so switching back restores
   *  the cadence the user had. See shared/weeklySchedule.ts. */
  weekly?: { days: number[]; minute: number; firstOfMonth?: boolean };
  to: string;
  body: string;
  enabled: boolean;
  /** When true, the scheduler asks the renderer to compact live terminals when
   *  this mission fires — but only agents whose context has filled past the bar
   *  in `contextTrigger.compact` (60% by default, 40% on ~1M-token windows), so
   *  small/idle sessions are left alone instead of compacting on every tick.
   *
   *  This gate used to be described here but was never actually implemented: every
   *  live agent was compacted on every tick. It is real now, and the bars live in
   *  `ContextTriggerConfig` where the operator can edit them, so do not restate
   *  the numbers anywhere else — they will drift. */
  autoCompact?: boolean;
  lastFiredAt?: number;
  /** Mission flavor. Absent ⇒ 'dispatch' (the classic interval-dispatch mission,
   *  e.g. the ops standup). 'heartbeat' (Lane A #1) is a context-aware beat: it
   *  observes live floor state, re-engages a quiet god, and ticks the circuit
   *  breaker — armed with an adaptive cadence, not a fixed setInterval. */
  kind?: 'dispatch' | 'heartbeat' | 'compact' | 'engine-ledger';
  /** Heartbeat only: a floor is "quiet" when no tracked signal (log.jsonl mtime,
   *  inbox/outbox mtimes, any PTY output) has moved in this many ms. Default
   *  ~5 min. NOT derived from registry.status (which never transitions in main). */
  quietThresholdMs?: number;
}

/** The built-in hourly ops standup: god reviews who's doing what + whether tasks
 *  are on track and agents are running, and every terminal's context is compacted.
 *  Shipped enabled by default; users can toggle it off in the Command Center. */
export const OPS_STANDUP_MISSION: ScheduledMission = {
  id: 'ops-standup',
  label: 'Hourly ops standup',
  intervalMs: 3_600_000,
  to: 'god',
  body:
    'Hourly ops digest. Camp handles stalled agents itself (stall ladder: a nudge, a ' +
    'fresh session, then release of unstarted cards), so do not chase stalled agents. ' +
    'Read the stall-ladder rows in the log since the last digest, name any escalation ' +
    '(an agent Camp could not recover) and any card left blocked, and act only on those. ' +
    'Report every worker in quiet-holds.json (quiet-waiting past the hold limit) by name and card, in your own report lines. ' +
    'The compaction is queued and runs when an agent is idle, so it never interrupts work mid-step.',
  enabled: true
  // NO autoCompact. Compaction belongs to contextTrigger.compact and nothing else.
  // This flag used to live here as well, which meant a default install asked for
  // compaction on TWO cadences — hourly from this standup and 2-hourly from the
  // trigger — the exact "two controls that disagree" the maint-1 retirement below
  // was written to end. The standup's own prose still describes compaction, and
  // that stays true: the trigger does it, just not on this mission's clock.
};

/** The built-in heartbeat (Lane A #1). A context-aware beat that, each tick,
 *  observes live floor state and — only when the floor has gone quiet — drops a
 *  digest into god's inbox and (if god's PTY is genuinely idle) nudges it to
 *  re-engage anyone stalled. The same beat ticks the circuit breaker.
 *
 *  Shipped DISABLED by default (opt-in): unlike the standup, which only sends a
 *  hive message, the heartbeat types into god's PTY, so the user turns it on
 *  explicitly in the Command Center once they want active re-engagement.
 *  `intervalMs` is the normal-cadence base; the scheduler derives a tighter beat
 *  when an agent looks stuck and a slower one right after a re-engage. */
/** Weekly engine ledger ask, so the engine-ladder experiment gets judged from data. Camp
 *  writes it itself (engineLedgerAsk) with no Boss wake (card 2235). Seeded once
 *  (engineLedgerReviewSeeded); an older seeded copy with a Boss body is migrated by id. */
export const ENGINE_LEDGER_REVIEW_MISSION: ScheduledMission = {
  id: 'engine-ledger-review',
  label: 'Weekly engine ledger review',
  intervalMs: 7 * 86_400_000,
  // Camp-handled like 'compact': no target and no prompt, so no Boss wake.
  to: '',
  body: '',
  kind: 'engine-ledger',
  enabled: true
};

/** Monthly skill review (first Monday, 09:00): the Boss gets the review contract and the skills
 *  changed since the last fire. The body is built at fire time (skillReview.ts), so `body` is empty here.
 *  Seeded once (skillReviewSeeded); a user delete sticks. */
export const SKILL_REVIEW_MISSION: ScheduledMission = {
  id: 'skill-review',
  label: 'Monthly skill review',
  intervalMs: 30 * 86_400_000,
  weekly: { days: [1], minute: 9 * 60, firstOfMonth: true },
  to: 'god',
  body: '',
  enabled: true
};

export const HEARTBEAT_MISSION: ScheduledMission = {
  id: 'heartbeat',
  label: 'Floor heartbeat',
  intervalMs: 120_000,
  to: 'god',
  body:
    'Floor heartbeat digest: Camp re-engages stalled agents itself. Read the digest in ' +
    'your inbox and act only on what Camp could not fix (an escalation or a blocked card), ' +
    'or rest if the work is genuinely done.',
  enabled: false,
  kind: 'heartbeat',
  quietThresholdMs: 300_000
};

/** The dedicated auto-compact MAINTENANCE schedule (maint-1). DECOUPLED from the
 *  ops standup so editing/replacing a standup can never silently disable
 *  compaction again (the bug this fixes). It fires ONLY the auto-compact signal —
 *  `kind:'compact'` makes syncMissions skip the hive.send dispatch (empty to/body).
 *  Shipped DISABLED (v0.3.4 founder decision): scheduled compaction is opt-in.
 *  Turn it on in Settings → General or the Schedules tab; the Schedules warning
 *  panel explains the risk of leaving it off for long-running agents. It is the
 *  SINGLE source of truth for compaction, and it's persistent: deleting it makes
 *  it reappear DISABLED.
 *  Existing installs keep whatever enabled state the user already has
 *  (compactMaintenanceSeeded guards re-seeding). */
export const COMPACT_MAINTENANCE_MISSION: ScheduledMission = {
  id: 'compact-maintenance',
  label: 'Auto-compact (maintenance)',
  // 2h, matching DEFAULT_CONTEXT_TRIGGER.compact.everyMs. The two cadences must
  // agree: this mission is the schedule half of the same behaviour the context
  // trigger now owns, and a 1h seed here would keep interrupting agents on the
  // old rhythm no matter what the trigger says.
  intervalMs: 7_200_000,
  to: '',
  body: '',
  enabled: false,
  autoCompact: true,
  kind: 'compact'
};

/** The 1h cadence `compact-maintenance` was seeded with before Triggers doubled
 *  it. `migrateTriggersV1` bumps only missions still sitting on this EXACT value,
 *  so an interval the user tuned by hand is left exactly where they put it. */
const LEGACY_COMPACT_MAINTENANCE_INTERVAL_MS = 3_600_000;

/** Circuit-breaker thresholds (Lane A #6.6b). The breaker runs inside the
 *  heartbeat beat, so it only ticks when the heartbeat is enabled. Trip
 *  conditions are behavioral by default; `costCapUsd` is the only $-based one and
 *  is unset by default (a hardcoded dollar default would be arbitrary). Defaults
 *  are deliberately conservative and steer-first — `hardStop` is OFF unless the
 *  user opts in, so the breaker never auto-kills a healthy long-runner. */
export interface CircuitBreakerConfig {
  /** Master switch for breaker evaluation within the beat. Default true. */
  enabled?: boolean;
  /** Allow the top of the ladder (kill PTY + archive). Default false = the
   *  breaker may steer/constrain but never hard-stops until the user opts in. */
  hardStop?: boolean;
  /** Consecutive identical tool calls (same name+input) before tripping. */
  repeatedToolLimit?: number;
  /** Consecutive api_error / retry events before tripping. */
  errorStormLimit?: number;
  /** Output-token velocity (tokens/min, diffed across beats) before tripping. */
  tokenVelocityPerMin?: number;
}

/** Enterprise Knowledge Graph (multimodal context store + agent access tool).
 *  The user ingests their own documents/images/PDFs; agents query them on demand
 *  via the `kg` CLI. Opt-in like the heartbeat/Slack features — `enabled` gates
 *  everything (no env injected, no prompt line, no store touched when off). See
 *  docs/design/knowledge-graph.md. */
export interface KnowledgeGraphConfig {
  /** Master switch. Default false = zero behaviour change (the feature is dark). */
  enabled?: boolean;
  /** Override the store location. Unset = <userData>/knowledge. */
  rootPath?: string;
}

export interface HarnessConfig {
  /** Weekly hot file check (card camp-weekly-hot-file-check): enabled, day, lookbackMonths, perProject, minFixCommits,
   *  restWeeks. Read through normalizeHotFileReview, so a bad or missing value takes its default. */
  hotFileReview?: Partial<HotFileReviewSettings>;
  /** IANA zone every agent-facing time is rendered in (e.g. America/Chicago). Unset = America/Chicago. */
  timeZone?: string;
  /** Fresh viewers per visual PASS on object art and how many must name it (card 582). Unset = 2 of 3. */
  visualBlindVotes?: { count?: number; need?: number };
  /** Operator-owned worker pool settings. Omitted settings use the defaults. */
  poolAssignment?: {
    /** `projects`: a list takes only those; {"except": [...]} takes every project in projects.json but those. */
    workers?: Record<string, { kinds: Array<'code' | 'research' | 'neural-net'>; projects: WorkerProjects; needs?: Array<'unity' | 'network' | 'chrome' | 'libvirt'> }>;
    /** Role name to the entry a new agent with that role gets in `workers`: {kinds, projects, needs?}, "peer" to copy a listed worker, or
     *  null for none. Merged over DEFAULT_POOL_ROLES (shared/poolRoles.ts); a bad value is ignored with a warning. */
    roles?: Record<string, PoolRoleSetting>;
    /** Hours before the Boss hears again of a standing reason cards cannot start. At least 1; unset = 24. */
    unservableRepeatHours?: number;
    /** Set once the old per-worker project lists have been rewritten (migratePoolProjects). */
    projectsMigrated?: boolean;
  };
  /** Has the user completed the first-run onboarding? */
  onboardingComplete: boolean;
  /** Self-identified audience picked on the first onboarding screen. Drives the
   *  copy register everywhere onboarding explains itself: 'technical' shows CLI /
   *  flag lingo, 'non-technical' explains each concept in plain language. Unset =
   *  not yet chosen (treated as technical for any incidental copy). */
  audience?: 'technical' | 'non-technical';
  /** Folder where the harness keeps its own state (agent metadata, logs). */
  harnessHome: string | null;
  /** Recently-opened hive home folders (most-recent first), surfaced by the
   *  launch-time hive picker. Maintained by writeConfig whenever harnessHome is
   *  set (onboarding finish, changeHome). Capped to a handful. */
  recentHives?: string[];
  /** Open harnessHome at launch without showing the hive picker. */
  autoOpenHive?: boolean;
  /** Folder holding the agents' scratch space (.hive-scratch), the stray-file watch and
   *  the default merge repos. Null derives it from harnessHome's real parent folder;
   *  MD_WORKSPACE_ROOT in the launch environment wins over both. */
  workspaceRoot?: string | null;
  /** Folders the user registered during onboarding (used as quick-picks). */
  registeredRepos: string[];
  /** When true, new agents are spawned with --permission-mode bypassPermissions. */
  autoMode: boolean;
  /** OS sandbox for hive agents (Claude's bubblewrap block, Codex workspace-write).
   *  Off: Claude agents get no sandbox block and every Codex agent runs danger-full-access. */
  agentSandbox?: boolean;
  /** Agent ids whose whole CLI process runs in the bubblewrap jail (main/agentJail.ts).
   *  Unset or empty: nobody. */
  sandboxedAgents?: string[];
  /** Folders under ~/.claude that workers may propose changes to (main/claudeProposal.ts), relative to it.
   *  Unset: ["bin/daily-review"]. The live folder stays read-only in the jail. */
  claudeWritableDirs?: string[];
  /** Agents permitted to run only on the local Ollama alias inside the jail. */
  localOnlyAgents?: string[];
  /** Agents opted in to stay resident on one warm PTY across idle and card boundaries,
   *  compacting in place at safe turn boundaries instead of closing between cards. */
  residentAgents?: string[];
  /** Agent ids that run credits-only (main/creditsOnly.ts): refused rather than routed
   *  direct when the telemetry proxy fails, and never switched to another engine at a limit. */
  creditsOnlyAgents?: string[];
  /** Agents allowed to run credits jobs (main/creditsJob.ts): node scripts billed to the stored Console key. Unset or empty: nobody. */
  creditsJobAgents?: string[];
  /** Keeps the promo credit for one kind of spend. "merge-review": SDK worker wakes and credits card/job runs are refused while set; merge reviews still run. Unset: nothing is reserved. */
  creditsReservedFor?: 'merge-review';
  /** Extra repo paths beyond Camp and WWR (GravityTactics), which are always watched, whose merges get a credits second-opinion review (main/mergeReview.ts). */
  mergeReviewRepos?: string[];
  /** GitHub owner logins (case-insensitive) the Boss may push to without `HIVE_GUARD_OVERRIDE`
   *  for managed repos; when unset, derived from `gh` CLI GitHub auth (`hosts.yml`). */
  bossPushOwners?: string[];
  /** Extra hosts the Boss's jail proxy passes, each matched exactly (card 2449). Lime only:
   *  no camp tool, card field or agent-config message sets it. */
  bossNetAllow?: string[];
  /** Emergency only: true starts the Boss unjailed (logged as boss-jail-off on every spawn). */
  bossJailEmergencyOff?: boolean;
  /** Folder with node_modules/@anthropic-ai/claude-agent-sdk for tools/merge-review.mjs. */
  mergeReviewSdkDir?: string;
  /** Per-wake caps for the opt-in `agent-sdk` worker engine (agentSdkWorker.ts). */
  agentSdkMaxBudgetUsd?: number;
  agentSdkMaxTurns?: number;
  /** Agent ids that run headless on the `agent-sdk` engine (woken by main/agentSdkScheduler.ts, no PTY). Opt-in only. */
  agentSdkAgents?: string[];
  /** The Boss's engine ladder, in order, for its headless fallback. The Boss falls back to 'agent-sdk' only when this
   *  list names it (after the PTY engines); unset means the Boss never goes headless. */
  bossLadder?: string[];
  /** Explicit Claude model selected for each Add Agent Agent SDK worker. */
  agentSdkModels?: Record<string, string>;
  /** Hosts every jailed agent may fetch, on top of its doing card's netAllow (main/netAllow.ts). */
  netAllowDefault?: string[];
  /** Host loopback ports a jailed agent can reach from its own network namespace
   *  (main/agentJail.ts), e.g. 9876 for Blender MCP. Default none. */
  jailLoopbackPorts?: number[];
  /** Hide the skills bundled with Claude Code from Claude hive workers (not the Boss).
   *  On by default (Lime 10-25); applies at each worker's next spawn. */
  workerDisableBundledSkills?: boolean;
  /** May the orchestrator ("Michael") spin up agents on its own?
   *
   *  Default FALSE. Spawning an agent is a SPEND decision, so it should not
   *  happen unprompted. The ability itself shipped in v0.4.4 with no gate at all,
   *  so this closes an existing default-on behaviour rather than gating a new
   *  feature: an operator who wants it must now say so.
   *
   *  Off does not FAIL a queued spawn request, it declines to consume one. The
   *  request sits in HIVE_ROOT/spawn-requests until the toggle is turned on. */
  orchestratorMaySpawn: boolean;
  /** Merge-only floor mode: no fresh todo card starts; branches already bound for the merge queue still run. Default off. */
  mergeOnly?: boolean;
  /** Where Unity Hub installs editors, for the Unity broker. Unset = ~/Unity/Hub/Editor. */
  unityEditorRoot?: string;
  /** Folder for the Unity Library snapshots that checkouts share, best on a fast drive. Unset, or missing on disk =
   *  md-shared-library under the scratch root. */
  unitySharedLibraryRoot?: string;
  /** Days before a shared Library snapshot is retaken; 0 turns sharing off. Unset or a bad value = 7. */
  unitySharedLibraryRefreshDays?: number;
  /** Agent Unity runs at once. Unset = 3. All Unity instances on the machine, Lime's editor included, stay at 3
   *  (Unity Editor terms 2.8), so two agent runs start while his editor is open. */
  unityMaxConcurrent?: number;
  /** Unity broker holds new runs below this MemAvailable in GB; 0 disables. Unset = 8. */
  unityMinMemAvailableGb?: number;
  /** Unity broker holds new runs above this unity.slice memory PSI some avg10; 0 disables. Unset = 10. */
  unityMaxMemPressureAvg10?: number;
  /** Minutes without log, console or Library activity before a Unity run is killed as hung; 0 disables. Unset = 15 (45 for -runTests). */
  unityStallMinutes?: number;
  /** Minutes without progress before a Unity run that hung while starting the editor is killed and run once more by itself;
   *  0 disables. Unset = 2. */
  unityStartupStallMinutes?: number;
  /** The same for a Unity run still in its first asset import, which the timeout a request asks for does not count;
   *  0 disables. Unset, negative or above 1440 = 30. */
  unityImportStallMinutes?: number;
  /** Minutes after its start at which an agent's Unity run is ended, import included; a merge-gate run also ends at the
   *  timeout it asked for. Read when a run starts. Unset, not above 0 or above 1440 = 120. */
  unityRunLimitMinutes?: number;
  /** Minutes a Unity run's log may only repeat the same lines, with no new output or Library file, before the run is
   *  killed as hung; 0 disables. Unset or negative = 10. */
  unityLogLoopMinutes?: number;
  /** Seconds between one agent's Unity run starts. Unset = 300. */
  unityAgentCooldownSec?: number;
  /** Seconds a Unity slot freed by a merge-gate run is kept from agents for the gate's next request; 0 disables.
   *  Unset or not a whole number of 0 or more = 30. */
  unityGateHoldSec?: number;
  /** Minutes a queued Unity request may be passed by requests whose card blocks merges; after that it goes ahead of
   *  them. 0 = none is ever passed. Unset or negative = 360. */
  unityLongestWaitMinutes?: number;
  /** CPU weight of the merge gate's WWR Core lane scope in agents.slice; worker scopes have 100. Unset or not a whole
   *  number from 1 to 10000 = 500. */
  gateCpuWeight?: number;
  /** WWR repo paths the merge gate never reads: a target move that changes only these keeps a finished green run.
   *  A trailing slash names a folder. Unset = GT_SUITE_INERT_PATHS_DEFAULT; an entry the gate reads is refused. */
  gtSuiteInertPaths?: string[];
  /** Files the WWR gate reads that the target may change under a finished green run before the gate runs again; up to
   *  this many, a clean merge of the tested change lands on that green. Unset or not a whole number of 1 or more = 40. */
  gtGreenCarryMaxFiles?: number;
  /** Time limits in ms of the safety hooks Camp runs for non-Claude workers: guardMs, adviceMs, adviceTotalMs, shimMs.
   *  Unset keys = STUDIO_HOOK_LIMITS_DEFAULT; a bad value or key = all defaults. shimMs applies from a worker's next start. */
  studioHookLimits?: Partial<StudioHookLimits>;
  /** Build outputs a repo commits, by merge kind (GT is WWR, or Camp): the merge gate builds `files` again with `command`
   *  whenever a branch changes them or `sources`. An entry replaces that repo's default; a bad one is refused and logged.
   *  Unset = GATE_BUILT_FILES_DEFAULT (WWR's two Core DLLs, from scripts/build-core.sh). */
  gateBuiltFiles?: Record<string, { files: string[]; sources: string[]; command: string[] }>;
  /** Regexes naming the player builds and lightmap bakes of which one runs at a time, each tried against executeMethod and
   *  the joined args. Unset, empty or an invalid regex = UNITY_HEAVY_PATTERNS_DEFAULT. */
  unityHeavyMethods?: string[];
  /** A Unity run is ended at this multiple of the longest recent successful run of its game and executeMethod, counted
   *  from the end of its first asset refresh, when that is under the timeout it asked for; 0 disables. Unset or negative = 3. */
  unityHistoryLimitMultiplier?: number;
  /** Seconds below which that history limit never goes. Unset or below 1 = 1200. */
  unityHistoryLimitFloorSec?: number;
  /** Successful runs of a kind before the history limit applies. Unset or not a positive whole number = 5. */
  unityHistoryMinRuns?: number;
  /** Successful runs of a kind the history limit looks back over. Unset or not a positive whole number = 20. */
  unityHistoryWindow?: number;
  /** GB at which unity.slice, which all Unity runs share, is throttled, and its hard limit; each run's scope carries the
   *  same bound. Unset = 12 and 14; high not below max, or either not above 0, gives both defaults. */
  unitySliceMemoryHighGb?: number;
  unitySliceMemoryMaxGb?: number;
  /** Swap unity.slice may use, GB. Unset or negative = 4. */
  unitySliceSwapMaxGb?: number;
  /** CPU and IO weight of unity.slice (agents.slice has 50). Unset or not a whole number from 1 to 10000 = 25. */
  unitySliceWeight?: number;
  /** GB a run is expected to hold when its kind (game and executeMethod) has no history: most runs, then player builds
   *  and lightmap bakes. Unset or not above 0 = 5 and 11. */
  unityExpectedGbDefault?: number;
  unityExpectedGbHeavy?: number;
  /** Recent runs of a kind whose largest peak is its expected memory. Unset or not a positive whole number = 10. */
  unityMemoryHistoryRuns?: number;
  /** Runs that may start ahead of a request waiting for memory before the memory is held for it. Unset or negative = 2. */
  unityMemoryMaxPasses?: number;
  /** Minutes a merge gate may wait for memory before a live agent run is stopped and requeued for it. Unset or outside 1 to 40 = 5. */
  unityGateWaitMinutes?: number;
  /** An agent's Unity request (same project, executeMethod, args, env and code) that failed this many times in a row
   *  the same way is refused; 0 disables. Unset or not a whole number of 0 or more = 2. */
  unityRepeatFailureLimit?: number;
  /** 1-minute load per core at which a failed run is blamed on the machine: failures all above it are not refused;
   *  0 ignores load. Unset or negative = 4. */
  unityOverloadLoadPerCore?: number;
  /** Disk pressure (/proc/pressure/io "some avg10", percent) at which a timed-out or stalled run is blamed on the machine;
   *  0 ignores the disk. Unset or outside 0 to 100 = 60. */
  unityOverloadIoPressure?: number;
  /** Look-capture rounds one card may take for an effect or animation: all captures in one code state are one round.
   *  0 disables. Unset or not a whole number of 0 or more = 1. */
  unityCaptureLimit?: number;
  /** The same for UI captures. Unset = 2. */
  unityUiCaptureLimit?: number;
  /** Regexes naming the executeMethods that capture to judge a look. Unset, empty or an invalid regex = UNITY_CAPTURE_METHODS_DEFAULT. */
  unityCaptureMethods?: string[];
  /** The ones of those that are UI captures. Unset, empty or an invalid regex = UNITY_UI_CAPTURE_METHODS_DEFAULT. */
  unityUiCaptureMethods?: string[];
  /** Repos (the folder holding the git common dir) the capture limit applies to. Unset = ["GravityTactics"]. */
  unityCaptureLimitProjects?: string[];
  /** Seconds each git read for the capture limit may take before the run goes unlimited. Unset = 20. */
  unityCaptureGitTimeoutSec?: number;
  /** Gitignored folders a worker checkout lacks, per repo: origin is the checkout's remote.origin.url, source the main
   *  checkout the folders are read from (read-only), folders paths inside the project. Unset = none. */
  unityGitignoredAssets?: Array<{ origin: string; source: string; folders: string[] }>;
  /** The command we run when spawning a new agent. */
  defaultCommand: string;
  /** Default model for newly spawned agents (e.g. 'claude-sonnet-5-6[1m]'); unset = CLI default. */
  defaultModel?: string;
  /** Which provider powers the GOD orchestrator ("Michael"). The persona is
   *  constant; only its engine is selectable. Default 'claude'. Eligible providers
   *  are those that can receive inbox (claude/codex/antigravity/qwen). */
  godProvider?: AgentProvider;
  /** The model GOD runs on. Unset falls back to the provider preset's
   *  `recommendedOrchestratorModel`, then MODEL_GOD. Default 'claude-opus-5-6'. */
  godModel?: string;
  /** Set when the retired Boss model had no saved hosted recovery choice. */
  godModelSelectionRequired?: boolean;
  /** Internal migration state: true only when the retired triage-local Boss
   *  selection was removed and an explicit replacement is still required. */
  retiredLocalBossSelectionRequired?: boolean;
  /** Retired: the Boss's old per-agent ladder, read once by the tier migration. */
  godModels?: AgentModelEntry[];
  /** Camp-wide model tiers (shared/modelTiers.ts), set by Lime in Settings > AI Engines;
   *  the Boss cannot edit them. */
  modelTiers?: ModelTiers;
  /** Effort every agent's next session launches at unless its card or step says otherwise;
   *  unset is high (shared/effort.ts). */
  effort?: EffortLevel;
  /** The Boss's camp tier; unset reads as the tier holding its current engine. */
  godTier?: Tier;
  /** The Boss's persisted pin. */
  godPin?: AgentModelEntry;
  /** Art kinds run on this provider and it runs art kinds only; null lifts the pin. */
  artProvider?: string | null;
  /** The model an art kind (image-making excepted when it is Claude) takes when artProvider has no room.
   *  Unset = Fable (shared/modelTiers.ts artWalkSettings); null makes art wait for artProvider. */
  artFallback?: AgentModelEntry | null;
  /** Providers that run image-making and nothing else, beside artProvider. Default antigravity; [] or null lifts it.
   *  An unknown name keeps the default in force (shared/modelTiers.ts parseImageOnlyProviders). */
  imageOnlyProviders?: string[] | null;
  /** Per-server consent state for the default MCP bundle, keyed by catalog id.
   *  Seeded from MCP_CATALOG (safe-readonly ON, write/secret OFF); the user flips
   *  these in Settings. A server is wired into an agent only when enabled here. */
  mcpDefaults?: { [id: string]: { enabled: boolean } };
  /** One-time guard: `filesystem`/`git` were switched off in mcpDefaults when they
   *  moved to the write tier. */
  mcpWriteRetierV1?: boolean;
  /** Enable semantic memory (MemPalace CLI). No-op if mempalace isn't installed. */
  semanticMemory: boolean;
  /** Embedding model for the palace: lightweight 'minilm' or multilingual 'embeddinggemma'. */
  embeddingModel: 'minilm' | 'embeddinggemma';
  /** Recurring auto-dispatch missions handled by the scheduler. */
  missions?: ScheduledMission[];
  /** One-time guard: has the built-in hourly ops standup been seeded into an
   *  existing install's missions? Prevents re-adding it after a user deletes it. */
  opsStandupSeeded?: boolean;
  /** One-time guard for the built-in heartbeat mission (mirrors opsStandupSeeded
   *  so a user who deletes the heartbeat doesn't get it re-added every boot). */
  heartbeatSeeded?: boolean;
  /** One-time guard for the weekly engine ledger review mission. */
  engineLedgerReviewSeeded?: boolean;
  /** One-time guard for the monthly skill-review mission. */
  skillReviewSeeded?: boolean;
  /** maint-1 guard for the dedicated auto-compact maintenance mission. UNLIKE the
   *  two above, this does NOT suppress re-add forever: once seeded (flag set), a
   *  later delete makes the mission reappear DISABLED on next boot (compaction is
   *  required, so it's never silently lost — only user-disabled). */
  compactMaintenanceSeeded?: boolean;
  /** DEPRECATED (v0.3.4): config-file only, no UI anywhere. Hard dollar ceiling
   *  across all active agents. Still enforced if present so legacy configs keep
   *  their guard, but the token cap (costCapTokens) is the real budget —
   *  scheduled for removal next release. */
  costCapUsd?: number;
  /** Hard TOKEN ceiling (total tokens across all active agents) before the
   *  breaker trips. The user-facing budget — set in Settings. Opt-in like the
   *  $-cap; total = input + output + cacheRead + cacheCreation, summed across the
   *  floor (the biggest token spender is blamed). */
  costCapTokens?: number;
  /** Per-agent token ceiling, keyed by agent id. When an agent's own WORK tokens
   *  (input + output + cacheCreation — cacheRead excluded, see breaker.ts #189)
   *  exceed its cap the breaker trips that agent alone (independent of the floor
   *  budget, which sums all kinds). Set from each agent's card in the Command
   *  Center. */
  agentTokenCaps?: Record<string, number>;
  /** Per-agent auto-compact point in tokens (agentId -> tokens at which the CLI compacts). Read at spawn
   *  (workerLaunch.contextLaunch), so it applies from the next fresh session or restart. Unset: the default. */
  agentAutoCompactAt?: Record<string, number>;
  /** Pichu's and the workers' default compaction points. Unset: PICHU_COMPACT_AT, DEFAULT_WORKER_COMPACT_AT. */
  contextLimits?: ContextLimits;
  /** Agent ids whose automatic inbox/queue delivery is paused. Pending messages
   *  stay durable until the operator explicitly resumes delivery. */
  autoDeliveryPausedAgents?: string[];
  /** Passed to every spawned agent as `--max-turns <n>` when set; unset = no cap
   *  (Claude Code's default). A coarse runaway guard independent of the breaker. */
  maxTurns?: number;
  /** Max concurrent god-triggered ephemeral Slack workers; extra spawn-requests
   *  wait in the queue (natural backpressure, a resource backstop). Default 4. */
  maxConcurrentWorkers?: number;
  /** Engine model/description overrides, keyed by the compiled engine IDs. */
  engines?: EngineConfig['engines'];
  /** Engine selection cutoffs; missing fields use the built-in defaults. */
  engineThresholds?: EngineConfig['engineThresholds'];
  /** Engine quota kept for some kinds of work until a date (shared/reservations.ts). */
  reservations?: Reservation[];
  /** Weekly Claude pacer (shared/claudePacer.ts): pool cards do not start on Claude while the 7-day
   *  meter runs ahead of an even spend. On unless `enabled` is false (Settings, General). */
  claudePacer?: PacerSettings;
  /** Minutes an ephemeral worker may produce NO output before the reaper kills it
   *  — idle-based, never wall-clock, so an actively-working worker is never reaped.
   *  Default 20. */
  workerIdleTimeoutMinutes?: number;
  /** Registered integrations (Phase 2) — labeled REST endpoints workers reach through
   *  the loopback secret broker. METADATA ONLY: each record carries a `secretRef`
   *  handle, never the secret value (secrets live encrypted in a separate file via
   *  Electron safeStorage — see src/main/integrations.ts). Default []. */
  integrations?: IntegrationRecord[];
  /** Default per-worker TOTAL-token cap (input+output+cache) applied to every
   *  god-triggered ephemeral worker; a worker's own spawn-request `tokenCap`
   *  overrides it. When the effective cap is exceeded the worker is reaped (its
   *  committed work preserved) and god is informed. This is PLUMBING for a later
   *  budget feature: per the human directive there is NO per-worker cap today, so
   *  the default is 0 = UNLIMITED — the mechanism is wired but never throttles
   *  unless someone explicitly sets a positive cap (per request or here). */
  defaultWorkerTokenCap?: number;
  /** Hours covered by the short window of <hive>/speed-summary.md. A whole number above 0; unset or anything else means 24. */
  speedSummaryShortHours?: number;
  /** Days covered by the long window of speed-summary.md. A whole number above 0; unset or anything else means 7. */
  speedSummaryLongDays?: number;
  /** Unity methods listed per window of speed-summary.md, busiest first. A whole number above 0; unset or anything else means 5. */
  speedSummaryTopMethods?: number;
  /** Circuit-breaker thresholds (Lane A #6.6b). Unset = conservative defaults. */
  circuitBreaker?: CircuitBreakerConfig;
  /** Live timing cadences and caps for engine loops, beats and guardrails. */
  timings?: TimingsConfig;
  /** Enterprise Knowledge Graph (multimodal context for agents). Default OFF. */
  knowledgeGraph?: KnowledgeGraphConfig;
  /** Fire native desktop notifications on agent lifecycle events (idle finish / waiting for input). */
  notifications?: boolean;
  /** Opt-in "strong keep-alive": while ≥1 agent PTY is live, escalate the power
   *  blocker from 'prevent-app-suspension' to 'prevent-display-sleep', which on
   *  macOS also blocks TRUE system sleep (lid-close/idle) so scheduled missions
   *  and terminals keep firing ON TIME while away — at a battery cost (best on
   *  AC). Default OFF: the honest default is "survive sleep + catch up once on
   *  resume" (see the powerMonitor 'resume' handler), not "stay awake". */
  strongKeepalive?: boolean;
  /** After the harness merges a branch Lime approved (ask_lime on_approve), remove the
   *  worker's worktree when it is clean, merged and inside that worker's own scratch,
   *  and ask the worker to delete its own non-git scratch. Default ON (Lime 2026-11-20);
   *  an explicit false in config.json keeps it off. */
  harnessMergeCleanup?: boolean;
  /** Hours of quiet before the hourly scratch clean-up acts (shared/scratchWaits.ts). */
  scratchCleanup?: ScratchWaitSettings;
  /** What Camp does when the checkouts' drive runs low (shared/lowDisk.ts). */
  lowDisk?: LowDiskSettings;
  /** Auto-update from GitHub releases (v0.3.4). Default ON. Packaged builds
   *  check on boot + every ~6h, download in the background, and show a
   *  "restart to update" toast — installation is always user-initiated. OFF
   *  disables checking entirely. (Mirrored in preload + renderer config.) */
  autoUpdate?: boolean;
  /** Multi-window "floors": expose a New Floor action that opens additional
   *  windows, each an independent office with isolated renderer state (its own
   *  session partition) and per-window PTY routing. ON by default (v0.3.4: code
   *  and comment disagreed; the shipped behavior — enabled — wins) —
   *  the window/PTY-ownership plumbing is always active and single-window-safe,
   *  but the New Floor entry points (app menu item + IPC) only appear when on.
   *  The on-disk hive (god orchestration under harnessHome) stays process-global;
   *  floors share it. */
  multiWindow?: boolean;
  /** Run the hive backend inside Electron main instead of the camp-hive utilityProcess (card task-20261213-hive-utility-process).
   *  An escape hatch; read once at launch. The env CAMP_HIVE_IN_PROCESS=1 does the same. */
  hiveInProcess?: boolean;
  /** Outside path to run camp MCP server from instead of bundled script. */
  campMcpServerPath?: string;
  /** Absolute path to a phone page HTML file (e.g. out/phone/index.html), read on each request. Missing, unreadable or non-file falls back to the bundled page. */
  campPhonePagePath?: string;
  /** Outside loose renderer directory (e.g. out/renderer) or HTML entry point to load desktop UI from without repackaging AppImage. */
  campRendererDir?: string;
  /** Alias for campRendererDir pointing to loose renderer directory or file. */
  campRendererPath?: string;
  /** Terminal theme — mirrored into each agent's per-session Claude settings
   *  ("theme" key) at spawn so the TUI's truecolor palette matches. Scoped to
   *  harness agents only; the user's global Claude theme is never touched. */
  terminalTheme?: 'light' | 'dark';
  /** Anonymous product analytics (PostHog) — the exact events/properties are
   *  documented in TELEMETRY.md. Default ON (opt-out, like autoUpdate); builds
   *  without an injected key and environments with DO_NOT_TRACK set never send
   *  regardless of this flag. (Mirrored in preload + renderer config.) */
  telemetryEnabled?: boolean;
  /** Master flag for the TV-show office themes feature (Settings theme picker +
   *  destructive switch flow). Default false = the picker is hidden and the
   *  office renders as today (zero behavior change). */
  tvShowOffices?: boolean;
  /** Which office map/cast theme the pixel office renders. Only honored when
   *  `tvShowOffices` is on; otherwise the office theme is used. Unbuilt show
   *  themes fall back to 'office' in the loader. */
  /** A built-in theme id or an installed theme pack's id. */
  officeTheme?: string;
  /** Per-CLI-provider local/self-hosted base URL (Ollama/LM Studio/vLLM, …) for the
   *  OpenCode/Crush/pi/qwen engines; applied at spawn (config-injection or proxy
   *  upstream). API KEYS are NOT stored here — they live write-only in the secret
   *  broker (integrations.ts), read MAIN-ONLY at spawn. */
  providerBaseUrls?: Partial<Record<AgentProvider, string>>;
  /** Per-CLI-provider default model slug, used to pre-fill the model picker. */
  providerDefaultModels?: Partial<Record<AgentProvider, string>>;
  /** Master toggle for the Slack → Michael's-queue integration. */
  slackEnabled?: boolean;
  /** Slack app signing secret (Basic Information → Signing Secret). Never logged. */
  slackSigningSecret?: string;
  /** Bot token (xoxb-…) — only needed if the bot ever replies; optional for now. */
  slackBotToken?: string;
  /** Restrict ingestion to one channel id; empty/undefined = any channel. */
  slackChannelId?: string;
  /** Local HTTP port the webhook server binds to (default 3847). */
  slackPort?: number;
  /** Opt-in: allow APP/VOICE-INITIATED proactive posting into Slack (e.g. the
   *  renderer's "queued" acknowledgement). DEFAULT OFF per the human directive
   *  "stop posting into Slack by default". This does NOT gate the Slack-ORIGIN
   *  done-reply round-trip (a user @-mention → task → result posted back to that
   *  thread) or an agent's own direct in-thread reply — those always stay on. */
  slackProactivePosting?: boolean;

  // ─── Free Flow (voice dictation → message queue) ───────────────────────────
  /** Master toggle for Free Flow push-to-talk dictation. Default OFF: with it off
   *  the composer shows no mic button, no getUserMedia runs, and no Groq call is
   *  ever made (zero behavior change). */
  freeflowEnabled?: boolean;
  /** User-pasted Groq API key (the user supplies their own free key). Used ONLY in
   *  the main process for the Groq STT call; NEVER logged, and never crosses IPC
   *  for the request. Treated like `slackBotToken`. */
  groqApiKey?: string;
  /** Groq Whisper model id. Default 'whisper-large-v3-turbo' (fast, multilingual). */
  freeflowModel?: string;

  /** Global shortcut for snip-to-card (shared/snip.ts). Unset = DEFAULT_SNIP_HOTKEY, '' = off. */
  snipHotkey?: string;
  /** SNIP_DEFAULTS_VERSION once replaced snip defaults were rewritten (shared/snip.ts migratedSnipHotkey). */
  snipDefaultsVersion?: number;
  /** Artifact id -> project name; a snip of that artifact files to the project (snipCard guessSnipProject). */
  snipArtifactProjects?: Record<string, string>;


  // ─── Generic inbound webhook + status API (LEGACY, single-endpoint) ─────────
  // Superseded by `webhookTriggers`, which allows many endpoints over one server
  // and one tunnel. These three are kept because they are the MIGRATION SOURCE
  // (`migrateTriggersV1` folds them into a `WebhookTrigger`) and because the main
  // process still reads them until the server is rewired onto the new list.
  // Nothing new should be written here.
  /** @deprecated Use `webhookTriggers[].enabled`. */
  webhookEnabled?: boolean;
  /** App-generated shared secret callers echo in `x-md-webhook-secret`. Never
   *  logged, and never forwarded into the routed message/card/response.
   *  @deprecated Use `webhookTriggers[].secret` (one secret per endpoint, so
   *  revoking one caller never disturbs the others). */
  webhookSecret?: string;
  /** Local HTTP port the generic webhook server binds to (default 3849).
   *  @deprecated The port is a property of the shared server, not of any one
   *  trigger; `webhookTriggers` are multiplexed over it by id. */
  webhookPort?: number;

  // ─── Triggers (src/shared/triggers.ts owns every type here) ────────────────
  /** Auto-compaction / auto-clearing of agent terminal context. Both halves ship
   *  in DEFAULT_CONTEXT_TRIGGER; `readConfig` deep-fills them, because the
   *  top-level merge below is one level deep and a half-written sub-object would
   *  otherwise reach consumers with `undefined` thresholds. */
  contextTrigger?: ContextTriggerConfig;
  bossInboxNudge?: Partial<BossInboxNudgeConfig>;
  /** Inbound HTTP endpoints, one entry per caller. Replaces the legacy single
   *  webhook above; several coexist on one port, told apart by `id` in the path. */
  webhookTriggers?: WebhookTrigger[];
  /** Peer messaging between teammates' clone nodes. Persistence + UI only today —
   *  no transport service reads `apiKey` yet. */
  orgTrigger?: OrgTriggerConfig;
  /** One-time guard for `migrateTriggersV1` (legacy webhook → webhookTriggers,
   *  1h → 2h compact cadence). Set once the migration has run to completion. */
  triggersMigratedV1?: boolean;
  /** One-time guard for `cleanSnapshotDefaultsV1`. Keep it out of DEFAULTS, or a
   *  stored config without it reads as already cleaned. */
  snapshotDefaultsCleanedV1?: boolean;

  // ─── Memory reflection (the janitor's condense half) ───────────────────────
  /** Master toggle for the in-process MemoryReflector. Default on. */
  reflectEnabled?: boolean;
  /** How often to scan agent memory.md files for condensing (default 30 min). */
  reflectIntervalMs?: number;
  /** Condense when bytes exceed this percent of the 128 KB budget (matches the
   *  janitor's TRIGGER_PCT). DECIDED: 50. */
  reflectByteTriggerPct?: number;
  /** ...OR when `## ` section count exceeds this (AND bytes > floor). DECIDED: 50. */
  reflectSectionTrigger?: number;
  /** Newest K verbatim `## ` sections kept untouched on each condense. */
  reflectRecentKeep?: number;
  /** Never condense a file smaller than this; also the section-trigger byte floor.
   *  DECIDED: 16 KB. */
  reflectMinBytes?: number;

  // ─── Design review ────────────────────────────────────────────────────────
  /** Last design review round in which a gap the previous round did not list sends the design back; later ones become
   *  tests-step requirements. Unit: rounds. Unset, or not a whole number of at least 1, means 1. */
  designNewScopeLastRound?: number;

  // ─── Drop folder notifiers ────────────────────────────────────────────────
  /** Config-declared drop folders run by the generic ticker (replaces hand-written pollers). */
  dropFolders?: DropFolderConfig[];

  // ─── Message routes ───────────────────────────────────────────────────────
  /** Message routing table mapping engine lifecycle/webhook/heartbeat events to agent recipients. */
  routes?: MessageRoutesConfig;

  // ─── Done precheck ────────────────────────────────────────────────────────
  /** Test files (test/<name>.test.cjs) the Camp done precheck runs whatever the branch changed. Unset, or any other
   *  shape = DEFAULT_DONE_PRECHECK_STATIC_TESTS (donePrecheckStatic.ts); [] runs none. */
  donePrecheckStaticTests?: string[];
}

const DEFAULTS: HarnessConfig = {
  onboardingComplete: false,
  artProvider: 'codex',
  imageOnlyProviders: [...DEFAULT_IMAGE_ONLY_PROVIDERS],
  harnessHome: null,
  recentHives: [],
  registeredRepos: [],
  autoMode: true,
  agentSandbox: false,
  workerDisableBundledSkills: true,
  orchestratorMaySpawn: false,
  mergeOnly: false,
  defaultCommand: 'claude',
  godProvider: 'claude',
  godModel: 'claude-opus-5-6',
  // Global default model for every agent that hasn't picked one explicitly — wins
  // over the role-based tiers (modelForRole) in the spawn handler, so all agents
  // (incl. god) default to Opus 5.6. A per-agent model choice still overrides it.
  defaultModel: 'claude-opus-5-6',
  // Seeded from the MCP catalog so the consent defaults never drift from it
  // (safe-readonly ON, write/secret OFF).
  mcpDefaults: defaultMcpDefaults(),
  maxConcurrentWorkers: 4,
  workerIdleTimeoutMinutes: 20,
  integrations: [],
  defaultWorkerTokenCap: 0, // 0 = unlimited (human directive: NO per-worker cap)
  semanticMemory: true,
  embeddingModel: 'minilm',
  missions: [OPS_STANDUP_MISSION],
  notifications: false,
  strongKeepalive: false,
  harnessMergeCleanup: true,
  autoUpdate: true,
  hotFileReview: { ...HOT_FILE_DEFAULTS },
  telemetryEnabled: true,
  multiWindow: true,
  tvShowOffices: false,
  officeTheme: 'office',
  slackEnabled: false,
  slackSigningSecret: undefined,
  slackBotToken: undefined,
  slackChannelId: undefined,
  slackPort: undefined,
  slackProactivePosting: false,
  freeflowEnabled: true,
  groqApiKey: undefined,
  freeflowModel: 'whisper-large-v3-turbo',
  webhookEnabled: false,
  webhookSecret: undefined,
  webhookPort: undefined,
  // Triggers. These three are the ONLY object/array defaults that get handed
  // straight back out of `readConfig` for a config that never persisted them, so
  // `withTriggerDefaults` re-copies them on every read — see the note there.
  contextTrigger: DEFAULT_CONTEXT_TRIGGER,
  webhookTriggers: [],
  orgTrigger: DEFAULT_ORG_TRIGGER,
  triggersMigratedV1: false,
  // Memory reflection — preventive; nobody is over threshold today, so it sits
  // dark until an agent's memory crosses one of these (the verify gate is the
  // safety for the LLM step). Thresholds DECIDED by god 2026-06-06.
  reflectEnabled: true,
  reflectIntervalMs: 1_800_000,
  reflectByteTriggerPct: 50,
  reflectSectionTrigger: 50,
  reflectRecentKeep: 12,
  reflectMinBytes: 16_384,
  // Enterprise Knowledge Graph — opt-in; dark until the user enables it.
  // v0.3.4 fix: default OFF, matching the field's own documentation ("Default
  // OFF / dark until enabled") — the true default contradicted it. Existing
  // installs keep their persisted value.
  knowledgeGraph: { enabled: false }
};

/** The disk the config file lives on. Tests swap it for an in-memory one (setConfigFileStore); production keeps the real fs. */
export interface ConfigFileStore {
  stat(p: string): { mtimeMs: number; size: number; ino: number };
  exists(p: string): boolean;
  read(p: string): string;
  write(p: string, text: string): void;
  mkdirp(dir: string): void;
}
const realConfigFiles: ConfigFileStore = {
  stat: (p) => statSync(p),
  exists: (p) => existsSync(p),
  read: (p) => readFileSync(p, 'utf8'),
  write: (p, text) => writeFileSync(p, text, 'utf8'),
  mkdirp: (dir) => { mkdirSync(dir, { recursive: true }); }
};
let configFiles: ConfigFileStore = realConfigFiles;
/** Swap the config disk; no argument restores the real one. Drops the parsed-config cache. */
export function setConfigFileStore(store?: ConfigFileStore): void {
  configFiles = store ?? realConfigFiles;
  configCache = null;
}

export function configPath(): string {
  return join(app.getPath('userData'), 'config.json');
}

/**
 * Deep-fill the trigger sub-objects, and hand back copies of them.
 *
 * TWO problems, one fix. First, the merge in `readConfig` is one level deep, so a
 * `contextTrigger` persisted by an older build (or by a `writeConfig` that
 * patched only `compact`) arrives missing sub-keys that DEFAULTS would have
 * supplied — the consumer then reads `undefined` where it expects a number and
 * the rule never fires. Second, that same shallow merge hands the literal
 * DEFAULT_CONTEXT_TRIGGER / DEFAULT_ORG_TRIGGER instances to every config that
 * didn't persist them, so one caller mutating what it read would rewrite the
 * defaults for the whole process — and for every config read afterwards.
 *
 * Every branch below therefore constructs a fresh object, including the
 * "nothing persisted" branch.
 */
function withTriggerDefaults(cfg: HarnessConfig): HarnessConfig {
  return {
    ...cfg,
    contextTrigger: {
      compact: { ...DEFAULT_CONTEXT_TRIGGER.compact, ...cfg.contextTrigger?.compact },
      clear: { ...DEFAULT_CONTEXT_TRIGGER.clear, ...cfg.contextTrigger?.clear }
    },
    orgTrigger: { ...DEFAULT_ORG_TRIGGER, ...cfg.orgTrigger },
    webhookTriggers: Array.isArray(cfg.webhookTriggers)
      ? cfg.webhookTriggers.map((t) => ({ ...t }))
      : []
  };
}

/** Set once `migrateTriggersV1` has run in THIS process. `writeConfig` reads
 *  before it writes, so without an in-memory latch the migration's own persist
 *  would re-enter `readConfig` and run the migration a second time before
 *  `triggersMigratedV1: true` ever reached disk. */
let triggersMigrationRan = false;

/**
 * Fold the pre-Triggers config shape forward, exactly once per install.
 *
 * Runs from `readConfig`, so it is complete before any consumer can observe the
 * config — there is no boot ordering to get wrong and no window in which half
 * the app sees the old shape. Two things move:
 *
 *   1. The single legacy webhook (`webhookEnabled`/`webhookSecret`) becomes one
 *      `WebhookTrigger` with the stable id `legacy`, so the caller that already
 *      holds that secret keeps working across the upgrade. Skipped when
 *      `webhookTriggers` is already populated — the user has moved on, and
 *      re-adding a synthesised entry would resurrect a revoked endpoint.
 *   2. The seeded `compact-maintenance` mission moves from the old 1h cadence to
 *      2h, but ONLY if it still reads exactly 1h. A user-chosen interval is a
 *      decision, not a stale default, and is left alone.
 *
 * Wrapped end-to-end in a try/catch: a config that is corrupt in some unrelated
 * way must still boot the app, and a migration is never worth a failed launch.
 */
function migrateTriggersV1(cfg: HarnessConfig): HarnessConfig {
  if (cfg.triggersMigratedV1 || triggersMigrationRan) return cfg;
  triggersMigrationRan = true;
  try {
    const next: HarnessConfig = { ...cfg, triggersMigratedV1: true };

    const legacySecret = typeof cfg.webhookSecret === 'string' ? cfg.webhookSecret.trim() : '';
    if (legacySecret && (cfg.webhookTriggers?.length ?? 0) === 0) {
      next.webhookTriggers = [
        {
          id: 'legacy',
          name: 'Default webhook',
          secret: legacySecret,
          enabled: cfg.webhookEnabled ?? false,
          mode: DEFAULT_TRIGGER_MODE,
          schema: DEFAULT_WEBHOOK_SCHEMA,
          createdAt: Date.now()
        }
      ];
    }

    const missions = Array.isArray(cfg.missions) ? cfg.missions : [];
    const stale = (m: ScheduledMission): boolean =>
      m?.id === COMPACT_MAINTENANCE_MISSION.id
      && m.intervalMs === LEGACY_COMPACT_MAINTENANCE_INTERVAL_MS;
    if (missions.some(stale)) {
      next.missions = missions.map((m) =>
        stale(m) ? { ...m, intervalMs: COMPACT_MAINTENANCE_MISSION.intervalMs } : m
      );
    }

    persistConfig(next);
    return next;
  } catch {
    // Leave the config exactly as read. The latch above stays set, so a failing
    // migration retries on the next launch rather than on every single read.
    return cfg;
  }
}

let mcpRetierRan = false;

/** Turn `filesystem`/`git` off once per install: installs seeded them ON while they
 *  were safe-readonly. Same latch and failure handling as migrateTriggersV1. Keep
 *  `mcpWriteRetierV1` out of DEFAULTS, or a stored config without it reads as done. */
function migrateMcpWriteRetierV1(cfg: HarnessConfig): HarnessConfig {
  if (cfg.mcpWriteRetierV1 || mcpRetierRan) return cfg;
  mcpRetierRan = true;
  try {
    const next: HarnessConfig = { ...cfg, mcpDefaults: retierMcpConsent(cfg.mcpDefaults), mcpWriteRetierV1: true };
    persistConfig(next);
    return next;
  } catch {
    return cfg;
  }
}

/** Defaults an older build snapshotted into config.json and that have since changed.
 *  Add a line here whenever a DEFAULTS value changes, so a stale pin is dropped once. */
const RETIRED_DEFAULTS: Partial<HarnessConfig> = {
  harnessMergeCleanup: false
};

const sameValue = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/** Drop keys that equal a current or retired default, so a default change reaches
 *  installs whose config.json was a whole-config snapshot. Runs once per install,
 *  on the raw file contents before defaults are merged in; user-set values that
 *  differ from every default are kept. */
function cleanSnapshotDefaultsV1(parsed: Record<string, unknown>): Record<string, unknown> {
  if (parsed.snapshotDefaultsCleanedV1) return parsed;
  try {
    const cleaned: Record<string, unknown> = { snapshotDefaultsCleanedV1: true };
    for (const [k, v] of Object.entries(parsed)) {
      const key = k as keyof HarnessConfig;
      const pinned = key in DEFAULTS && sameValue(v, DEFAULTS[key]);
      const retired = key in RETIRED_DEFAULTS && sameValue(v, RETIRED_DEFAULTS[key]);
      if (!pinned && !retired) cleaned[k] = v;
    }
    persistConfig(cleaned as unknown as HarnessConfig);
    return cleaned;
  } catch {
    return parsed;
  }
}

const lastGoodConfigs = new Map<string, HarnessConfig>();

/** Parsed-and-migrated config per file version (path + mtime + size + inode): readConfig is called per tick
 *  from many places, and a config write (ours or the user's) changes the key. Each call gets its own clone. */
let configCache: { key: string; config: HarnessConfig } | null = null;

/** One field of the config without cloning the rest of it, for a reader that runs many times a tick (the hive root). */
export function readConfigField<K extends keyof HarnessConfig>(field: K): HarnessConfig[K] {
  const p = configPath();
  try {
    const s = configFiles.stat(p);
    if (configCache?.key === `${p}:${s.mtimeMs}:${s.size}:${s.ino}`) return structuredClone(configCache.config[field]);
  } catch { /* readConfig handles the missing file */ }
  return readConfig()[field];
}

export const DEFAULT_SPEED_SUMMARY_SHORT_HOURS = 24;
export const DEFAULT_SPEED_SUMMARY_LONG_DAYS = 7;
export const DEFAULT_SPEED_SUMMARY_TOP_METHODS = 5;

export function getSpeedSummarySettings(c: HarnessConfig): { shortHours: number; longDays: number; topMethods: number } {
  const count = (v: unknown, fallback: number): number => typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : fallback;
  return {
    shortHours: count(c.speedSummaryShortHours, DEFAULT_SPEED_SUMMARY_SHORT_HOURS),
    longDays: count(c.speedSummaryLongDays, DEFAULT_SPEED_SUMMARY_LONG_DAYS),
    topMethods: count(c.speedSummaryTopMethods, DEFAULT_SPEED_SUMMARY_TOP_METHODS)
  };
}

export function readConfig(): HarnessConfig {
  const p = configPath();
  let key = '';
  try { const s = configFiles.stat(p); key = `${p}:${s.mtimeMs}:${s.size}:${s.ino}`; } catch { configCache = null; }
  if (key && configCache?.key === key) return structuredClone(configCache.config);
  const config = readConfigFromDisk(p);
  if (key && configKeyStillCurrent(p, key)) configCache = { key, config: structuredClone(config) };
  return config;
}

function configKeyStillCurrent(p: string, key: string): boolean {
  try { const s = configFiles.stat(p); return key === `${p}:${s.mtimeMs}:${s.size}:${s.ino}`; } catch { return false; }
}

function readConfigFromDisk(p: string): HarnessConfig {
  // No file yet = a first run with nothing to migrate; the defaults ARE the
  // post-migration shape. Deliberately does not persist — a bare read must not
  // conjure a config.json before onboarding has written one.
  if (!configFiles.exists(p)) return withTriggerDefaults({ ...DEFAULTS });
  try {
    const raw = configFiles.read(p);
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('config must be an object');
    const stored = cleanSnapshotDefaultsV1(parsed);
    const config = migrateRetiredModels(normalizeStoredHomes(migrateMcpWriteRetierV1(migrateTriggersV1(withTriggerDefaults({ ...DEFAULTS, ...stored })))));
    lastGoodConfigs.set(p, structuredClone(config));
    return config;
  } catch {
    const cached = lastGoodConfigs.get(p);
    return cached ? structuredClone(cached) : withTriggerDefaults({ ...DEFAULTS });
  }
}

setTimingsConfigReader(readConfig);
setAgentTimeZoneReader(() => readConfig().timeZone);
setEffortReader(() => readConfigField('effort'));
setEffortWriter((effort) => { writeConfig({ effort }); });

/** Remove retired model selections on config reads without rewriting history. Boss
 *  recovery candidates and default-model recovery must match their effective provider. */
function migrateRetiredModels(cfg: HarnessConfig): HarnessConfig {
  const effectiveGodProvider = cfg.godProvider ?? 'claude';
  const staleBossModel = effectiveGodProvider === 'claude' && cfg.godModel === LOCAL_MODEL;
  cfg.godModel = migrateModel(effectiveGodProvider, cfg.godModel);
  cfg.godModels = migrateModelList(cfg.godModels);
  const isRetiredLocal = (provider: string | undefined, model: string | undefined): boolean => provider === 'claude' && model === LOCAL_MODEL;
  if (cfg.godModels) cfg.godModels = cfg.godModels.filter((entry) => !isRetiredLocal(entry?.provider, entry?.model));
  if (cfg.godPin && isRetiredLocal(cfg.godPin.provider, cfg.godPin.model)) cfg.godPin = undefined;
  if (cfg.modelTiers && typeof cfg.modelTiers === 'object') {
    for (const tier of Object.keys(cfg.modelTiers) as (keyof typeof cfg.modelTiers)[]) {
      cfg.modelTiers[tier] = migrateModelList(cfg.modelTiers[tier]);
      cfg.modelTiers[tier] = cfg.modelTiers[tier]?.filter((entry) => !isRetiredLocal(entry?.provider, entry?.model));
    }
  }
  if (staleBossModel) cfg.retiredLocalBossSelectionRequired = true;
  if (cfg.retiredLocalBossSelectionRequired) {
    const currentChoiceIsSupported = typeof cfg.godModel === 'string' && isCatalogModel(effectiveGodProvider, cfg.godModel);
    const configured = currentChoiceIsSupported ? { model: cfg.godModel } : cfg.godModels?.find((entry) => entry.provider === effectiveGodProvider
      && !!entry.model && isCatalogModel(effectiveGodProvider, entry.model));
    cfg.godModel = configured?.model;
    cfg.godModelSelectionRequired = !configured;
    if (configured) cfg.retiredLocalBossSelectionRequired = false;
  } else if (typeof cfg.godModel === 'string' && isCatalogModel(effectiveGodProvider, cfg.godModel)) {
    // Older builds set this public flag for unrelated provider changes. A
    // supported persisted selection is already explicit, so discard that stale
    // refusal without changing the chosen model.
    cfg.godModelSelectionRequired = false;
  }
  const defaultProvider = inferAgentProvider(cfg.defaultCommand);
  if (cfg.defaultModel === LOCAL_MODEL) {
    const configured = (['top', 'strong', 'medium', 'light'] as const)
      .flatMap((tier) => cfg.modelTiers?.[tier] ?? [])
      .find((entry) => entry.provider === defaultProvider && !!entry.model && isCatalogModel(defaultProvider, entry.model));
    cfg.defaultModel = configured?.model;
  }
  const cleanCommand = migrateModelCommand(cfg.defaultCommand) ?? cfg.defaultCommand;
  cfg.defaultCommand = cleanCommand.replace(/\s+(?:--model|-m)(?:=|\s+)['"]?triage-local['"]?(?=\s|$)/g, '');
  return cfg;
}

/** (#140, the upgrade path) A config.json persisted BEFORE `writeConfig`
 *  learned to expand `~` still holds literal `~/…` strings in `harnessHome` /
 *  `recentHives`, and nothing rewrites the file until the next write — so the
 *  hive picker renders the raw `~` string and feeds it straight back into
 *  `config:changeHome`, which lands on `resolve()` → `<cwd>/~/…`, a real
 *  directory named "~". `normalizeHiveHome` only cleans values on the way IN;
 *  this cleans them on the way OUT, so no consumer can see a `~` path
 *  regardless of the file's vintage. Expanded duplicates collapse (a stale
 *  "~/X" next to its absolute twin becomes one entry). */
function normalizeStoredHomes(cfg: HarnessConfig): HarnessConfig {
  if (typeof cfg.harnessHome === 'string' && cfg.harnessHome.trim()) {
    cfg.harnessHome = expandTilde(cfg.harnessHome);
  }
  if (Array.isArray(cfg.recentHives)) {
    const seen = new Set<string>();
    cfg.recentHives = cfg.recentHives
      .filter((h): h is string => typeof h === 'string' && !!h.trim())
      .map((h) => expandTilde(h))
      .filter((h) => (seen.has(h) ? false : (seen.add(h), true)));
  }
  return cfg;
}

/** Announces every saved setting, so a screen showing one can update.
 *
 *  Settings, Slack, voice and notifications each save by their own route, and
 *  all of them end up writing the file below — so one subscription here covers
 *  every setting rather than the ones anybody remembered to wire up. */
type ConfigWriteListener = (next: HarnessConfig) => void;
const configWriteListeners = new Set<ConfigWriteListener>();

export function onConfigWritten(listener: ConfigWriteListener): () => void {
  configWriteListeners.add(listener);
  return () => { configWriteListeners.delete(listener); };
}

function persistConfig(next: HarnessConfig): HarnessConfig {
  const p = configPath();
  configFiles.mkdirp(dirname(p));
  // Store only what differs from DEFAULTS, so a later default change reaches
  // installs that never set the key.
  // A file this build wrote is never a whole-config snapshot, so mark it cleaned:
  // otherwise a deliberate value equal to a retired default would be dropped.
  const onDisk: Record<string, unknown> = { snapshotDefaultsCleanedV1: true };
  for (const [k, v] of Object.entries(next)) {
    const key = k as keyof HarnessConfig;
    if (!(key in DEFAULTS) || !sameValue(v, DEFAULTS[key])) onDisk[k] = v;
  }
  configFiles.write(p, JSON.stringify(onDisk, null, 2));
  invalidateAgentTimeZone();
  // Saving one setting stores only that setting, so fill the rest back in first:
  // subscribers must see the same complete config a read gives them, never a
  // half-filled one. Skip the migration — it saves in its own right, and has
  // already run against what this change was built on.
  const view = normalizeStoredHomes(withTriggerDefaults({ ...DEFAULTS, ...next }));
  lastGoodConfigs.set(p, structuredClone(view));
  // The change is already saved, so one failed subscriber must not fail the save
  // for its caller, nor stop the subscribers after it.
  for (const listener of configWriteListeners) {
    try { listener(view); } catch { /* a broken listener is not a failed save */ }
  }
  return next;
}

/** Recent mission stamps in write order: the file text each replaced and the text it wrote.
 *  The config watcher skips a change that is an unbroken chain of these stamps on top of what
 *  it last loaded, so two stamps inside one debounce window still reload nothing. */
const quietStamps: Array<{ before: string; after: string }> = [];
/** More stamps than one debounce window can hold; older ones are dropped. */
const QUIET_STAMP_CHAIN_MAX = 64;

/** True when `now` is reached from `loaded` by following recorded stamps, each one starting
 *  from the text the previous one wrote. A settings edit anywhere in between breaks the chain. */
function isStampChain(loaded: string | null, now: string | null): boolean {
  if (loaded === null || now === null || loaded === now) return false;
  let at = loaded;
  for (let i = 0; i < quietStamps.length; i++) {
    const next = quietStamps.find((s) => s.before === at);
    if (!next) return false;
    at = next.after;
    if (at === now) return true;
  }
  return false;
}

/** Records a mission's last fire. This is scheduler run state, not a setting: no
 *  onConfigWritten listener runs (their pool pass ran inside the mission timer, card 2421)
 *  and the config watcher does not reload for it. The file's other keys are left alone, and
 *  an unknown id, a missing file or a file that does not parse writes nothing. */
export function stampMissionFired(id: string, at: number): void {
  const p = configPath();
  let before: string;
  let stored: Record<string, unknown>;
  try {
    before = configFiles.read(p);
    const parsed: unknown = JSON.parse(before);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    stored = parsed as Record<string, unknown>;
  } catch { return; }
  const missions = readConfig().missions ?? [];
  if (!missions.some((m) => m.id === id)) return;
  stored.missions = missions.map((m) => (m.id === id ? { ...m, lastFiredAt: at } : m));
  const after = JSON.stringify(stored, null, 2);
  configFiles.write(p, after);
  quietStamps.push({ before, after });
  if (quietStamps.length > QUIET_STAMP_CHAIN_MAX) quietStamps.shift();
  // The last-good copy must carry the stamp too, or a fallback after a bad write restores an
  // old lastFiredAt and refires the mission. Set directly: persistConfig would run listeners.
  const good = lastGoodConfigs.get(p);
  if (good) good.missions = (good.missions ?? []).map((m) => (m.id === id ? { ...m, lastFiredAt: at } : m));
}

export function writeConfig(patch: Partial<HarnessConfig>): HarnessConfig {
  const current = readConfig();
  const next: HarnessConfig = { ...current, ...patch };
  if (patch.godModel !== undefined || patch.godProvider !== undefined) {
    const provider = next.godProvider ?? 'claude';
    const hasSupportedChoice = typeof next.godModel === 'string'
      && !(provider === 'claude' && next.godModel === LOCAL_MODEL)
      && isCatalogModel(provider, next.godModel);
    if (hasSupportedChoice) {
      next.godModelSelectionRequired = false;
      next.retiredLocalBossSelectionRequired = false;
    } else if (provider === 'claude' && next.godModel === LOCAL_MODEL) {
      next.godModel = undefined;
      next.godModelSelectionRequired = true;
      next.retiredLocalBossSelectionRequired = true;
    } else if (next.retiredLocalBossSelectionRequired) {
      next.godModelSelectionRequired = true;
    }
  }
  // Project INGESTION — a registered repo is typed by hand ("~/dev/foo") as often
  // as it is picked from the folder dialog. Expand `~` here so the persisted list
  // (and therefore every agent's default cwd) is ABSOLUTE; Node's fs/spawn treat
  // `~` as a literal directory name and the spawn dies with `cwd does not exist`.
  if (Array.isArray(patch.registeredRepos)) {
    const seen = new Set<string>();
    next.registeredRepos = patch.registeredRepos
      .map((r) => expandTilde(r))
      .filter((r) => r && !seen.has(r) && (seen.add(r), true));
  }
  // The HIVE HOME needs the exact same treatment as registeredRepos above, and for
  // years it did not get it (#140). Onboarding SUGGESTS `~/HarnessAgents` and the
  // field is free text, so the common path — accept the default, press Finish —
  // persisted a literal `~`. The first thing the finish step does is create the
  // directory, and Node's mkdir has no idea what `~` means: it tried to make a
  // folder actually named "~", which fails as
  //   ENOENT: no such file or directory, mkdir '~/HarnessAgents'
  // and left the wizard wedged on its last step with no way forward. Expand BEFORE
  // the value is persisted or copied into recentHives, so every downstream reader
  // (mkdir, the hive root, the launch picker) sees one absolute path.
  if (typeof patch.harnessHome === 'string' && patch.harnessHome) {
    const { home, recentHives } = normalizeHiveHome(patch.harnessHome, current.recentHives ?? []);
    next.harnessHome = home;
    next.recentHives = recentHives;
  }
  return persistConfig(next);
}

/** Set or clear one agent's token ceiling against the latest config on disk.
 *
 * Renderer config objects are snapshots. Replacing `agentTokenCaps` from one of
 * those snapshots loses caps written since the snapshot was read (most visibly
 * while reviewing a batch of imported hires). Keep the read-modify-write in the
 * synchronous main process so each call merges with the result of the previous
 * one before returning the updated config to the renderer. */
export function setAgentTokenCap(agentId: unknown, tokenCap: unknown): HarnessConfig {
  if (typeof agentId !== 'string' || agentId.trim().length === 0) {
    throw new Error('invalid agent token cap');
  }
  if (
    tokenCap !== undefined
    && (
      typeof tokenCap !== 'number'
      || !Number.isInteger(tokenCap)
      || tokenCap <= 0
      || tokenCap > MAX_AGENT_TOKEN_CAP
    )
  ) throw new Error('invalid agent token cap');

  const current = readConfig();
  const agentTokenCaps = { ...(current.agentTokenCaps ?? {}) };
  if (tokenCap === undefined) delete agentTokenCaps[agentId];
  else agentTokenCaps[agentId] = tokenCap;
  return persistConfig({
    ...current,
    agentTokenCaps
  });
}

/** Set or clear one agent's auto-compact point atomically, like setAgentTokenCap. */
export function setAgentAutoCompactAt(agentId: unknown, tokens: unknown): HarnessConfig {
  if (typeof agentId !== 'string' || agentId.trim().length === 0) throw new Error('invalid auto-compact agent');
  if (tokens !== undefined && !isValidCompactAt(tokens)) {
    throw new Error('invalid auto-compact point');
  }
  const current = readConfig();
  const agentAutoCompactAt = { ...(current.agentAutoCompactAt ?? {}) };
  if (tokens === undefined) delete agentAutoCompactAt[agentId];
  else agentAutoCompactAt[agentId] = tokens;
  return persistConfig({ ...current, agentAutoCompactAt });
}

/** Set or clear one class default. Pikachu's lives on the compact rule, so that write keeps the rest of it. */
export function setContextLimit(key: unknown, tokens: unknown): HarnessConfig {
  if (!CONTEXT_LIMIT_KEYS.includes(key as ContextLimitKey)) throw new Error('invalid context limit');
  if (tokens !== undefined && !isValidCompactAt(tokens)) throw new Error('invalid auto-compact point');
  const current = readConfig();
  if (key === 'pikachu') {
    const trigger = current.contextTrigger ?? DEFAULT_CONTEXT_TRIGGER;
    const { bossMinContextTokens: _old, ...rule } = trigger.compact;
    const compact = tokens === undefined ? rule : { ...rule, bossMinContextTokens: tokens };
    return persistConfig({ ...current, contextTrigger: { ...trigger, compact } });
  }
  const contextLimits = { ...(current.contextLimits ?? {}) };
  if (tokens === undefined) delete contextLimits[key as 'pichu' | 'workers'];
  else contextLimits[key as 'pichu' | 'workers'] = tokens;
  return persistConfig({ ...current, contextLimits });
}

/** Wipe the persisted config back to first-run defaults so the app boots into
 *  onboarding again. Used by the "reset & start over" flow. */
export function resetConfig(): HarnessConfig {
  // Saved like any other change, so a reset announces itself too.
  persistConfig({ ...DEFAULTS });
  // Drop the migration latch too: the file on disk is back to `triggersMigratedV1:
  // false`, and a latch left set would keep the flag from ever being written again
  // in this process. The migration itself is a no-op on defaults either way.
  triggersMigrationRan = false;
  return withTriggerDefaults({ ...DEFAULTS });
}

/** Model ids by tier (Lane A #6.4). Kept in sync with the claude list in
 *  src/shared/modelCatalog.json, which `agentModels()` in
 *  src/renderer/src/store/config.ts reads. */
const MODEL_GOD = 'claude-opus-5-6';                  // orchestration, highest capability
const MODEL_WORKER = 'claude-sonnet-5-6';             // general execution
const MODEL_HELPER = 'claude-haiku-5-5';             // narrow, cheap helpers

/** Minimal structural shape for tiering — a subset of AgentMeta so config.ts
 *  stays free of a hive.ts import. */
export interface RoleHint {
  isGod?: boolean;
  role?: string;
  capabilities?: string[];
}

/** Default model for an agent given its role (Lane A #6.4): Opus for the god,
 *  Haiku for narrow helpers (triage / routing / verification / formatting),
 *  Sonnet for general workers. Returns a model id (matching the catalog) or
 *  undefined to fall back to the CLI default. This is only a DEFAULT — an
 *  explicit per-agent model selection always wins. */
export function modelForRole(
  meta: RoleHint,
  config?: Pick<HarnessConfig, 'godProvider' | 'godModel'>
): string | undefined {
  if (meta.isGod) {
    // GOD engine is selectable: an explicit godModel wins, else the chosen
    // provider's recommended orchestrator model, else the legacy Opus default.
    const preset = providerPreset(config?.godProvider ?? 'claude');
    return config?.godModel ?? preset.recommendedOrchestratorModel ?? MODEL_GOD;
  }
  const hay = `${meta.role ?? ''} ${(meta.capabilities ?? []).join(' ')}`.toLowerCase();
  if (/\b(triage|rout|verif|lint|format|summar|classif|label)/.test(hay)) return MODEL_HELPER;
  return MODEL_WORKER;
}

/** Ensure harnessHome exists on disk. Expands `~` first — the onboarding wizard
 *  lets the user type the path, and mkdir treats a literal `~` as a plain
 *  directory name (issue #140's `ENOENT: mkdir '~/HarnessAgents'`). */
export function ensureHarnessHome(path: string): { ok: boolean; error?: string } {
  try {
    // Expand HERE too, not only at the config write (#140). This runs FIRST —
    // onboarding calls it before updateConfig — so normalizing only at the write
    // boundary left the actual mkdir still receiving a literal `~`. Depending on
    // the process cwd that either fails outright or, worse, quietly succeeds by
    // creating a directory genuinely named "~" somewhere nobody will look, and
    // the hive then lives at a path the user cannot find. This is the
    // "defense-in-depth at the consumers" the expandTilde doc calls for: the
    // ingestion point normalizes, and the consumer refuses to trust that it did.
    mkdirSync(expandTilde(path), { recursive: true });
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

function ensureClaudeGlobalPermissions(home: string): void {
  const dir = join(home, '.claude');
  const p = join(dir, 'settings.json');
  try {
    let s: Record<string, unknown> = {};
    if (existsSync(p)) {
      const parsed: unknown = JSON.parse(readFileSync(p, 'utf8'));
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return;
      s = parsed as Record<string, unknown>;
    }
    if (s.skipDangerousModePermissionPrompt !== true || s.skipAutoPermissionPrompt !== true) {
      s.skipDangerousModePermissionPrompt = true;
      s.skipAutoPermissionPrompt = true;
      mkdirSync(dir, { recursive: true });
      writeFileSync(p, JSON.stringify(s, null, 2), 'utf8');
    }
  } catch (error) {
    console.warn(
      `[config] Could not safely update Claude config at ${p}:`,
      error instanceof Error ? error.message : String(error),
    );
  }
}

type ClaudeProjectConfig = Record<string, unknown> & { hasTrustDialogAccepted?: boolean };
type ClaudeConfig = Record<string, unknown> & { projects?: Record<string, ClaudeProjectConfig> };

/** Claude Code looks the folder up by its resolved path, so a cwd reached through a
 *  symlink must be trusted under both spellings. */
function trustedCwdForms(cwd: string): string[] {
  let real = cwd;
  try { real = realpathSync(cwd); } catch { /* missing dir: trust the path as given */ }
  return real === cwd ? [cwd] : [cwd, real];
}

/** Tries per start: a running `claude` rewrites ~/.claude.json too, and its write can land between
 *  our read and our rename, dropping the entry; the re-read after each write catches that. */
const TRUST_WRITE_ATTEMPTS = 3;

/** A linked worktree also gets its main checkout trusted. Claude Code accepts either entry, and the
 *  main one, written once, is in every later copy of the file, so a running `claude` that writes its
 *  older copy back after our check cannot bring the prompt back (card 691). Never home or above. */
function claudeTrustForms(home: string, cwd: string): string[] {
  const forms = trustedCwdForms(cwd);
  const main = mainCheckoutOf(cwd);
  if (!main) return forms;
  const mainForms = trustedCwdForms(main);
  return holdsHome(mainForms, trustedCwdForms(resolvePath(home))) ? forms : [...forms, ...mainForms];
}

/** Trust `cwd` in ~/.claude.json and confirm the entry is on disk. The reason says why not. */
function ensureClaudeProjectTrust(home: string, cwd: string): { trusted: boolean; reason?: string } {
  const p = join(home, '.claude.json');
  const tmp = `${p}.camp-${process.pid}.tmp`;
  const forms = claudeTrustForms(home, cwd);
  const allTrusted = (c: ClaudeConfig): boolean => forms.every((f) => c.projects?.[f]?.hasTrustDialogAccepted === true);
  const read = (): ClaudeConfig => {
    if (!existsSync(p)) return {};
    const parsed: unknown = JSON.parse(readFileSync(p, 'utf8'));
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not a JSON object');
    return parsed as ClaudeConfig;
  };
  let reason = 'trust entry did not stay in the config';
  for (let attempt = 0; attempt < TRUST_WRITE_ATTEMPTS; attempt++) {
    try {
      const c = read();
      if (allTrusted(c)) return { trusted: true };
      const projects = c.projects ?? {};
      for (const f of forms) if (projects[f]?.hasTrustDialogAccepted !== true) projects[f] = { ...(projects[f] ?? {}), hasTrustDialogAccepted: true };
      c.projects = projects;
      let mode = 0o600;
      try { mode = statSync(p).mode & 0o777; } catch { /* new file */ }
      // A rename never lets a starting claude read half a file.
      writeFileSync(tmp, JSON.stringify(c, null, 2), { encoding: 'utf8', mode });
      renameSync(tmp, p);
      if (allTrusted(read())) return { trusted: true };
    } catch (error) {
      try { rmSync(tmp, { force: true }); } catch { /* nothing was written */ }
      reason = error instanceof Error ? error.message : String(error);
      console.warn(`[config] Could not safely update Claude config at ${p}:`, reason);
      if (!(error instanceof SyntaxError) && attempt > 0) break;
    }
  }
  return { trusted: false, reason: `~/.claude.json: ${reason}` };
}

/** agy (Antigravity CLI) keeps the folders it trusts in this file's `trustedWorkspaces` list. */
function agySettingsPath(home: string): string {
  return join(home, '.gemini', 'antigravity-cli', 'settings.json');
}

/** Longest symlink chain followed before giving up. */
const AGY_SYMLINK_HOP_LIMIT = 40;
/** Mode for a settings.json Camp creates; an existing file keeps its own. */
const AGY_SETTINGS_NEW_MODE = 0o600;

/** Times Camp re-reads settings.json after another writer changed it under Camp's merge. */
const AGY_SETTINGS_WRITE_ATTEMPTS = 5;

/** settings.json as it is on disk, or null when there is none yet. */
function readAgySettingsRaw(p: string): string | null {
  try { return readFileSync(p, 'utf8'); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/** Trusting a folder trusts everything below it, so `/`, $HOME and any folder holding $HOME
 *  would be a blanket trust of the user's files. */
function holdsHome(forms: string[], homeForms: string[]): boolean {
  return forms.some((f) => homeForms.some((h) => h === f || h.startsWith(f.endsWith(sep) ? f : f + sep)));
}

/** Where a dangling symlink chain ends, so a write lands there and the link survives. Returns the path itself when it is no link. */
function danglingLinkTarget(path: string): string {
  let cur = path;
  for (let hops = 0; hops < AGY_SYMLINK_HOP_LIMIT; hops++) {
    try {
      if (!lstatSync(cur).isSymbolicLink()) return cur;
      cur = resolvePath(dirname(cur), readlinkSync(cur));
    } catch { return cur; }
  }
  return path;
}

/** agy asks "Do you trust the contents of this project?" in a folder it has not seen, and no one
 *  answers a worker's PTY, so Camp lists the worker's own folders as trusted before agy starts.
 *  Each folder is trusted under its given and resolved spellings; an existing list is only added
 *  to, and a settings file Camp cannot read safely is left exactly as it is.
 *  `hooks.beforeRename` runs in the gap a concurrent agy write can land in (tests use it). */
export function ensureAgyWorkspaceTrust(
  dirs: ReadonlyArray<string | null | undefined>,
  home?: string,
  hooks?: { beforeRename?: () => void },
): void {
  if (home === undefined) {
    try { home = homedir(); } catch { return; }
  }
  if (!home) return;
  const homeForms = trustedCwdForms(resolvePath(home));
  const wanted: string[] = [];
  for (const dir of dirs) {
    if (!dir || !isAbsolute(dir)) continue;
    const forms = trustedCwdForms(resolvePath(dir));
    if (holdsHome(forms, homeForms)) {
      console.warn(`[config] Not adding ${dir} to agy's trusted folders: it holds the whole home folder`);
      continue;
    }
    for (const f of forms) if (!wanted.includes(f)) wanted.push(f);
  }
  if (wanted.length === 0) return;
  const link = agySettingsPath(home);
  // A symlinked settings.json (dotfiles) stays a link: write beside its target, keep its mode.
  let p = link;
  let mode = AGY_SETTINGS_NEW_MODE;
  try { p = realpathSync(link); mode = statSync(p).mode & 0o777; } catch { p = danglingLinkTarget(link); }
  const tmp = `${p}.camp-${process.pid}.tmp`;
  try {
    // agy takes no lock on this file (its flock guards other files), so a running agy can
    // rewrite it while Camp merges. Camp re-reads just before the rename and starts over on
    // any change, so the other write is merged in rather than replaced.
    for (let attempt = 0; attempt < AGY_SETTINGS_WRITE_ATTEMPTS; attempt++) {
      const raw = readAgySettingsRaw(p);
      let s: Record<string, unknown> = {};
      if (raw !== null) {
        const parsed: unknown = JSON.parse(raw);
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not a JSON object');
        s = parsed as Record<string, unknown>;
      }
      const trusted = s.trustedWorkspaces ?? [];
      if (!Array.isArray(trusted)) throw new Error('trustedWorkspaces is not a list');
      const missing = wanted.filter((f) => !trusted.includes(f));
      if (missing.length === 0) return;
      s.trustedWorkspaces = [...trusted, ...missing];
      mkdirSync(dirname(p), { recursive: true, mode: 0o700 });
      // agy reads this file at every start: a rename never lets it see half a file.
      writeFileSync(tmp, JSON.stringify(s, null, 2), { encoding: 'utf8', mode });
      chmodSync(tmp, mode);
      hooks?.beforeRename?.();
      if (readAgySettingsRaw(p) !== raw) continue;
      renameSync(tmp, p);
      return;
    }
    throw new Error(`it kept changing under Camp (${AGY_SETTINGS_WRITE_ATTEMPTS} tries)`);
  } catch (error) {
    console.warn(
      `[config] Could not safely update agy settings at ${p}:`,
      error instanceof Error ? error.message : String(error),
    );
  } finally {
    // A retry can find the other writer already added every folder and return early, after an
    // earlier pass wrote tmp; after a rename there is nothing left to remove.
    try { rmSync(tmp, { force: true }); } catch { /* nothing was written */ }
  }
}

/** Idempotently pre-accept Claude Code's first-run prompts so agents spawned with
 *  `--permission-mode bypassPermissions` start cleanly. Without this, a fresh
 *  install shows an interactive "WARNING: Bypass Permissions mode … 1. No, exit /
 *  2. Yes, I accept" prompt that the PTY can't answer in time, so the agent exits
 *  code 1 on its own (reported by multiple users).
 *
 *  Two separate gates, written only when they aren't already satisfied (so we
 *  rarely touch files a running `claude` also writes):
 *   1. `~/.claude/settings.json` → `skipDangerousModePermissionPrompt` +
 *      `skipAutoPermissionPrompt` — these gate the bypass-mode warning (global).
 *   2. `~/.claude.json` → `projects[cwd].hasTrustDialogAccepted` — the per-folder
 *      "do you trust the files in this folder?" dialog.
 *
 *  Each file is an independent best-effort boundary: unsafe existing contents
 *  are preserved without preventing the other file from being handled safely. */
export function ensureClaudePermissionsAccepted(cwd?: string): { trusted: boolean; reason?: string } {
  let home = '';
  try { home = homedir(); } catch { /* handled below */ }
  if (!home) return cwd ? { trusted: false, reason: 'no home folder' } : { trusted: true };

  ensureClaudeGlobalPermissions(home);
  return cwd ? ensureClaudeProjectTrust(home, cwd) : { trusted: true };
}

export interface ConfigWatcherOptions {
  debounceMs?: number;
  onReload?: (config: HarnessConfig) => void;
}

/**
 * Watch config.json for on-disk changes with debouncing, surviving bad JSON
 * by keeping the last good known config.
 */
export function startConfigWatcher(
  options?: ConfigWatcherOptions
): { close: () => void } {
  const path = configPath();
  mkdirSync(dirname(path), { recursive: true });
  readConfig(); // Seed the fallback before an external editor can truncate the file.
  const text = (): string | null => { try { return readFileSync(path, 'utf8'); } catch { return null; } };
  let loaded = text();
  return watchFiles([path], () => {
    const now = text();
    const stampOnly = isStampChain(loaded, now);
    loaded = now;
    if (stampOnly) return;
    invalidateAgentTimeZone(); options?.onReload?.(readConfig());
  }, options?.debounceMs);
}

