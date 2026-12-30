/**
 * HookServer — the bridge between `claude` lifecycle hooks and the harness.
 *
 * Each spawned agent is launched with `--settings` pointing its hooks at a tiny
 * shim (see HOOK_SHIM in hive.ts) that forwards the hook payload to the Unix
 * domain socket this server listens on. We then:
 *   - drive avatar state from PreToolUse/PostToolUse/Notification/etc., and
 *   - report lifecycle boundaries while renderer-side guarded queues deliver
 *     inbox work only after the session reaches a safe idle prompt.
 *
 * Runs in the Electron main process.
 */
import { holdsWorker, heldCards } from '../shared/settleHandoff';
import { createServer, type Server } from 'node:net';
import { existsSync, readFileSync, rmSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { app, Notification } from './electronBridge';
import { type WebContents } from 'electron';
import type { HiveManager } from './hive';
import type { HarnessConfig } from './config';
import type { ControlRegistry } from './control';
import type { CircuitBreaker } from './breaker';
import { estimateCostUsd } from './pricing';
import { validateHookEvent } from '../shared/hookEvents';
import { toolDetail } from '../shared/toolDetail';
import { readLastAssistantText } from './transcript';
import { noteLiveRateLimits } from './claudeLimits';
import { ghGithubLogins, guardPatch, guardShellCommand, patchTextOf, shellCommandOf, shellTimeoutMs, toolWorkdirOf } from './agentGuard';
import type { ToolCallStart } from './restartPending';
import { projectRepos } from './projects';
import { hiveScratchRoot } from './workspacePaths';
import { isJailed } from './agentJail';
import { AGY_JUDGE_NET_HOSTS, bossWebDecision, netDecision } from './netAllow';
import { isArtWorkKind } from '../shared/workKind';
import { campToolCall, campToolEngine } from '../shared/campToolCall';
import { isCompactionCommand } from '../shared/providerAutomation';
import { agyGuardDeny } from './agyGuard';
import { blenderGuardDeny } from './blenderGuard';
import { UNITY_GUARD_ID, unityGuardDeny } from './unityGuard';
import { protectedKeeperFiledCopies, verifiedKeeperOriginals } from './vaultKeeper';
import { memoryWriteConflict } from './hiveSendReceipt';
import { matchingLines } from './jsonlFollow';
import { MEMORY_GUARD_ID, memoryInPlaceEditDeny, memoryWriteEnded, memoryWriteStarted } from './memoryGuard';
import { IDENTITY_GUARD_ID, identityEditDeny } from './identityGuard';
import { MempalaceUse } from './mempalaceUse';
import { checkBossStopGuard } from './bossStopGuard';
import { LostSendWatch, denyReasonFor } from './lostSend';
import { checkFailedDeny, runStudioHooks, type StudioHookEvent, type StudioHookInput, type StudioHookOptions, type StudioHookResult } from './studioHooks';
import { studioHookLimits, type StudioHookLimits } from './studioHookLimits';
import type { HelperMode, HelperPlan } from './claudeHelper';
import { capSpillRead, discardShimSaves, excerptToolOutput, ImagePreviews, TOOL_OUTPUT_DIR, type ImageResize } from './contextSavers';
import { baseRefNotice, baseRefFailureText } from './baseRefNotice';
import { projectBases } from './projects';
import { CHROME_NET_HOSTS, cardNeedsOf } from '../shared/cardNeeds';
import { cutHidesCommand, MAX_HOOK_FRAME_BYTES } from './hookFrame';
import { unityWaitingCardIds } from './unityBroker';

/** Bytes of a rejected frame searched for the sender's agent id and event name. */
const REJECTED_FRAME_PREFIX_BYTES = 4096;
const AGY_ADVISORY_TTL_MS = 5 * 60_000;
const MAX_AGY_ADVISORY_SESSIONS = 64;
const MAX_AGY_ADVISORIES_PER_SESSION = 8;

/** Every field here is one a shim may send: hookFrame.ts HOOK_PAYLOAD_FIELDS must list the same names. */
interface HookPayload {
  hook_event_name?: string;
  agent_id?: string | null;
  /** The cth-hook shim's AGENT_ID: the hive agent whose process made the call, also when agent_id is its subagent's. */
  owner_agent_id?: string;
  provider?: string;
  helper_mode?: HelperMode;
  reset_at_ms?: number;
  session_id?: string;
  pool_launch_id?: string;
  transcript_path?: string;
  last_assistant_message?: string;
  /** Status-line payloads only: the session's live context accounting. */
  context_window?: { total_input_tokens?: number; context_window_size?: number };
  /** Status-line payloads only: account-wide 5h/7d usage, null on some sessions. */
  rate_limits?: unknown;
  cwd?: string;
  tool_name?: string;
  tool_input?: unknown;
  /** PostToolUse only: what the tool returned (REPL {code,result,stdout,stderr}, Bash {stdout,stderr,isImage,...}). */
  tool_response?: unknown;
  /** PostToolUseFailure only: the failed call's error text. */
  error?: unknown;
  /** "toolu_..." for a model call, "repl_..." for a call made inside a REPL script. */
  tool_use_id?: string;
  /** The Claude session's scratchpad folder, where cut outputs and image previews are written. */
  scratchpad_dir?: string;
  stop_hook_active?: boolean;
  prompt?: string;
  source?: string;
  notification_type?: string;
  /** Notification hook text, e.g. "Claude is waiting for your input" (idle) vs a
   *  permission request. Used to tell "needs you" from "just done / lingering". */
  message?: string;
  /** CostSample payloads only (synthesized by the proxy-bridge sidecar for
   *  qwen). Raw token counts for one response, fed to the cost ledger. */
  model?: string;
  input?: number;
  output?: number;
  cache_read?: number;
  cache_creation?: number;
  /** Set by the shim when the frame was over MAX_HOOK_FRAME_BYTES: the paths it cut or dropped ("tool_response", "tool_input.content"). */
  truncated?: string[];
  saved_output?: Record<string, { file?: string; chars?: number; lines?: number }>;
}

/** Engines whose bridge closes its side right after sending (hiveDocs PI_EXTENSION, OPENCODE_PLUGIN): a hang-up there refused nothing. */
const SEND_ONLY_BRIDGES = new Set<string>(['pi', 'opencode']);

/** The agent id and event name in the first bytes of a frame (shims send them first). */
function frameSender(prefix: Buffer): { agentId: string | null; event: string | null } {
  const head = prefix.subarray(0, REJECTED_FRAME_PREFIX_BYTES).toString('utf8');
  const field = (name: string): string | null => {
    const m = new RegExp(`"${name}"\\s*:\\s*"([^"\\\\]{1,128})"`).exec(head);
    return m ? m[1] : null;
  };
  return { agentId: field('agent_id'), event: field('hook_event_name') };
}

/** What the restart banner needs from a call as it opens: what it does and, for a shell call, when it returns at the latest. */
function toolCallStart(tool: string | undefined, input: unknown): ToolCallStart {
  const detail = toolDetail(tool, input);
  const timeoutMs = shellTimeoutMs(tool, input);
  return { ...(detail ? { detail } : {}), ...(timeoutMs !== undefined ? { timeoutMs } : {}) };
}

/** Tools whose file_path write is an intended edit of that file. */
const FILE_WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit']);
/** True when a Write/Edit/MultiEdit call targets the agent's own memory.md. */
function writesOwnMemory(tool: string | undefined, input: unknown, cwd: string | undefined | null, agentDir: string): boolean {
  if (!tool || !FILE_WRITE_TOOLS.has(tool)) return false;
  const raw = (input as { file_path?: unknown } | null | undefined)?.file_path;
  if (typeof raw !== 'string' || !raw) return false;
  const target = isAbsolute(raw) ? raw : cwd ? resolve(cwd, raw) : null;
  return target === join(agentDir, 'memory.md');
}

/** Per-agent spacing of hook-event log lines for the high-rate tool events. */
export const HOOK_EVENT_LOG_INTERVAL_MS = 60_000;
const THROTTLED_HOOK_EVENTS = new Set(['PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'CostSample']);

type ContextWindow = { tokens: number; limit: number; ts: number };

const MAX_CONSECUTIVE_ASK_BLOCKS = 3;
/** The CLIs' own ask-the-user tools: Codex 0.172 request_user_input(_async) and agy 1.5.24
 *  ask_question. No flag or config key removes them, but both CLIs' PreToolUse hooks fire
 *  for them and honour a deny (probed live). */
const BOSS_DENIED_ASK_TOOLS = new Set(['request_user_input', 'request_user_input_async', 'ask_question']);
const BOSS_ASK_TOOL_DENY_REASON = 'Denied by Camp: the Boss does not ask Lime through this tool. '
  + 'Put the question on the ASK ME board with ask_lime instead.';

/** Repos the Boss may push from and the GitHub owners it may push to. The Bash push guard and
 *  the Boss jail allowlist (card 2449) read this one scope. */
export function bossPushScope(root: string, cfg: HarnessConfig | null | undefined): { repos: string[]; owners: string[] } {
  const repos = [...new Set([
    ...projectRepos(root),
    ...(Array.isArray(cfg?.registeredRepos) ? cfg.registeredRepos : []),
    ...(Array.isArray(cfg?.mergeReviewRepos) ? cfg.mergeReviewRepos : [])
  ].filter((r): r is string => typeof r === 'string' && r.length > 0))];
  const owners = Array.isArray(cfg?.bossPushOwners) ? cfg.bossPushOwners : ghGithubLogins(homedir());
  return { repos, owners };
}

/** Card 639: a worker whose turn ends with a card still doing and no exit is told once. */
const MAX_WORKER_STOP_BLOCKS = 1;

/** How often the server checks that its socket file is still there. */
const SOCKET_CHECK_MS = 5_000;

export class HookServer {
  /** Consecutive bossAskMeGuard Stop blocks per agent (loop-breaker). */
  private bossAskBlocks = new Map<string, number>();
  /** The first doing card this agent holds that nothing covers: no Camp or Boss wait, no accepted ask or done since its prompt,
   *  and no done of its own still in process (held in the outbox by a check). */
  private silentDoingCard(agentId: string): string | null {
    if (this.hive.registry?.()?.agents?.[agentId]?.onHold) return null;
    const ledger = this.hive.tasks?.() as { tasks?: Array<Record<string, unknown>> } | undefined;
    if (!ledger) return null;
    const exits = this.hive.exitSignals?.(agentId) ?? [];
    // A card parked on a Unity run or job is covered while the broker still holds its request (queued or running).
    const waiting = unityWaitingCardIds(this.hive.root(), agentId);
    for (const t of heldCards(agentId, (ledger.tasks ?? []) as never[]) as Array<Record<string, unknown>>) {
      if (t.baseCheck) continue;
      // A done Camp has received but not yet accepted (precheck, size, typecheck, ff-merge) is finished work for its card.
      if (this.hive.doneHeld(agentId, String(t.id))) continue;
      // Its project is off: the turn ends and the card waits as it is.
      if (this.hive.heldOffId?.(String(t.id))) continue;
      const parked = (t.unityBroker !== undefined && t.unityBroker !== null) || t.openBrokerRequest === true;
      if (parked && waiting.has(String(t.id))) continue;
      if (exits.some((e) => e.cardId === null || e.cardId === t.id)) continue;
      return String(t.id);
    }
    return null;
  }
  /** Agents whose outbox-writing command a guard denied (lostSend.ts). */
  readonly lostSends = new LostSendWatch();
  /** Marks which returned `mempalace search` notes an agent went on to open. */
  private memoryUse = new MempalaceUse();
  /** Replaces the studioHookLimits setting for every studio hook run; a test on a starved machine widens the limits here. */
  studioHookOptions: StudioHookOptions = {};
  private refusedHookLimits: string | undefined;
  private codexBossResume: { agentId: string; sessionId: string } | null = null;
  /** agent|event → when its last hook-event line was written and how many were skipped since. */
  private hookEventLogged = new Map<string, { ts: number; suppressed: number }>();
  private server: Server | null = null;
  // PreToolUse cannot return context without changing Antigravity's permission decision.
  private agyAdvisories = new Map<string, { expiresAt: number; messages: Set<string> }>();
  /** agy sessions whose Boss already got the roster this turn; cleared at Stop so the next turn gets a fresh one. */
  private agyRosterSent = new Set<string>();
  /** agentId → the live session's transcript file, learned from hook payloads.
   *  Lets the harness read per-agent telemetry (e.g. current context size)
   *  even when several agents share one cwd. */
  private transcriptPaths = new Map<string, string>();
  /** Each agent's tool call in flight, from PreToolUse to its end (the Boss's net-deny log names it). */
  private inFlight = new Map<string, string>();
  /** agentId → the latest context-window accounting from the statusLine shim
   *  (current tokens + the REAL window size — 200k vs 1M, which nothing else
   *  exposes). The renderer already gets this pushed live on `hive:contextUpdate`;
   *  we also retain the last value here so a main-side read (the voice read-layer's
   *  get_agent_detail / list_agents) can report "how full is each agent's context"
   *  without depending on a renderer round-trip. */
  private contextById = new Map<string, ContextWindow>();
  /** Claude workers' image previews; null until setImagePreviewDeps wires a resizer. */
  private imagePreviews: ImagePreviews | null = null;
  constructor(
    private hive: HiveManager,
    private getWebContents: () => WebContents | null,
    private getConfig: () => HarnessConfig,
    /** #7C — operator control state. Optional so tests can omit it. */
    private control?: ControlRegistry,
    /** Circuit breaker (Lane A #6.6b) — fed the hook-derived signals (session id,
     *  repeated identical tool calls). Optional so the server still runs without it. */
    private breaker?: CircuitBreaker,
    /** Optional observer of every hook boundary. The
     *  worker inbox-wake watchdog (workerWake.ts) feeds on this to learn when an
     *  agent is parked on a permission/HITL prompt so it never types into it. */
    private onEvent?: (agentId: string | undefined, event: string, message: string | undefined, source?: string, sessionId?: string, poolLaunchId?: string, tool?: string, call?: ToolCallStart) => void,
    /** undefined uses status-line data, null means the provider has no reading yet. */
    private readContext?: (agentId: string) => ContextWindow | null | undefined,
    private helper?: {
      plan: (agentId: string, mode: HelperMode) => HelperPlan;
      refusal: (agentId: string, provider: string | undefined, model: string | undefined, message: string | undefined, resetAtMs: number | undefined) => void;
      /** One helper run's spend, for the cost ledger under the agent's card (card 2479). */
      usage?: (agentId: string, usage: { model: string; input: number; output: number; cacheRead: number; cacheCreation: number }) => void;
    }
  ) {}

  private socketCheck?: ReturnType<typeof setInterval>;

  start(): void {
    const sock = this.hive.sockPath();
    if (!sock || this.server) return;
    this.socketCheck ??= setInterval(() => this.restoreSocket(), SOCKET_CHECK_MS);
    this.socketCheck.unref?.();
    // Clear a stale socket file left by a previous run.
    try { if (existsSync(sock)) rmSync(sock); } catch { /* noop */ }

    this.server = createServer((conn) => {
      let pending = Buffer.alloc(0);
      let handled = false;
      const rejectOversizedFrame = (bytes: number): void => {
        const { agentId, event } = frameSender(pending);
        this.hive.appendLog({
          kind: 'hook-frame-rejected',
          reason: 'frame-too-large',
          bytes,
          limit: MAX_HOOK_FRAME_BYTES,
          agentId,
          event,
        });
        conn.destroy();
      };
      conn.on('data', async (chunk) => {
        if (handled) return;
        pending = Buffer.concat([pending, chunk]);
        const nl = pending.indexOf(0x0a);
        if (nl === -1) {
          if (pending.length > MAX_HOOK_FRAME_BYTES) rejectOversizedFrame(pending.length);
          return; // wait for the full line
        }
        // The byte limit covers the JSON payload and excludes its newline.
        if (nl > MAX_HOOK_FRAME_BYTES) {
          rejectOversizedFrame(nl);
          return;
        }
        // Hook shims send one newline-delimited request per connection and stop writing.
        // conn.end() below closes the connection after that single frame is handled.
        handled = true;
        const frame = pending.subarray(0, nl).toString('utf8');
        pending = Buffer.alloc(0);
        let payload: HookPayload = {};
        try { payload = JSON.parse(frame); } catch { /* ignore */ }
        const startedAt = Date.now();
        let replied = false;
        conn.on('close', () => { if (!replied) this.logShimGaveUp(payload, Date.now() - startedAt); });
        let res: unknown = {};
        try { res = await this.handle(payload); } catch (e) { res = this.checkFailed(payload, e, Date.now() - startedAt); }
        if (!conn.destroyed) conn.end(JSON.stringify(res ?? {}), (err?: Error | null) => { if (!err) replied = true; });
      });
      conn.on('error', () => { /* shim hung up — ignore */ });
    });
    this.server.on('error', (e) => console.error('[hive] hook server error:', e));
    this.server.listen(sock);
  }

  /** Listens again when the socket file is gone: the server stays up on a deleted file, and no agent can reach it. */
  restoreSocket(): void {
    const sock = this.hive.sockPath();
    if (!sock || process.platform === 'win32' || !this.server?.listening || existsSync(sock)) return;
    try { this.server.close(); } catch { /* noop */ }
    this.server = null;
    this.start();
    this.hive.appendLog({ kind: 'hook-socket-restored' });
  }

  stop(): void {
    clearInterval(this.socketCheck);
    this.socketCheck = undefined;
    try { this.server?.close(); } catch { /* noop */ }
    this.server = null;
    this.agyAdvisories.clear();
    this.agyRosterSent.clear();
    this.codexBossResume = null;
    const sock = this.hive.sockPath();
    try { if (sock && existsSync(sock)) rmSync(sock); } catch { /* noop */ }
  }

  /** The transcript file of an agent's CURRENT session, if any hook has fired. */
  transcriptPath(agentId: string): string | undefined {
    return this.transcriptPaths.get(agentId);
  }

  /** The latest measured context-window occupancy, when available. */
  contextFor(agentId: string): ContextWindow | undefined {
    const reading = this.readContext?.(agentId);
    return reading === undefined ? this.contextById.get(agentId) : reading ?? undefined;
  }

  /** PreToolUse deny output from the agent guard, or null to carry on. */
  private guardDecision(agentId: string, p: HookPayload): unknown {
    const root = this.hive.root();
    if (!root) return null;
    const shell = shellCommandOf(p.tool_name, p.tool_input);
    const patch = shell === null ? patchTextOf(p.tool_name, p.tool_input) : null;
    const command = shell ?? patch;
    if (command === null) return null;
    const workdir = toolWorkdirOf(p.tool_input);
    const cwd = workdir === null ? p.cwd ?? null
      : isAbsolute(workdir) ? workdir : p.cwd ? resolve(p.cwd, workdir) : null;
    const isBoss = this.hive.isGod(agentId);
    const cfg = isBoss ? this.getConfig() : null;
    const pushScope = isBoss ? bossPushScope(root, cfg) : null;
    const bossPushRepos = pushScope?.repos;
    const bossPushOwners = pushScope?.owners;
    const ctx = {
      cwd,
      home: homedir(),
      // The path variables Hive.spawn gives every agent's shell.
      env: { AGENT_ID: agentId, HIVE_ROOT: root, AGENT_DIR: join(root, 'agents', agentId) },
      deleteRoots: [join(hiveScratchRoot(), agentId), join(root, 'agents', agentId), join(root, 'research'), tmpdir()],
      deleteFiles: verifiedKeeperOriginals(agentId, root),
      noOverwriteFiles: protectedKeeperFiledCopies(root),
      pushRepos: [join(homedir(), '.claude')],
      bossPushRepos,
      bossPushOwners,
      isBoss
    };
    const memoryDeny = shell !== null ? memoryInPlaceEditDeny(shell, root) : null;
    if (memoryDeny) {
      this.hive.appendLog({ kind: 'guard-deny', agentId, command, reason: memoryDeny, guard: MEMORY_GUARD_ID });
      return this.denied(agentId, command, memoryDeny);
    }
    // Ahead of guardShellCommand, so HIVE_GUARD_OVERRIDE never lifts it.
    const unityDeny = shell !== null ? unityGuardDeny(shell, ctx) : null;
    if (unityDeny) {
      this.hive.appendLog({ kind: 'guard-deny', agentId, command, reason: unityDeny, guard: UNITY_GUARD_ID });
      return this.denied(agentId, command, unityDeny);
    }
    const possibleMemoryEdit = command.includes('memory.md') && /(?:>>?|\btee\b|\bsed\s+-i\b|apply_patch|\*\*\* (?:Update|Add) File:)/.test(command);
    const conflict = possibleMemoryEdit ? memoryWriteConflict(command, ctx.env.AGENT_DIR, () => {
      const log = join(root, 'log.jsonl');
      const messages = matchingLines(log, ['"kind":"message"']);
      if (messages.length) return messages.join('\n');
      // A log with rows but no messages is still a log; only a missing or empty one reads as unavailable.
      return statSync(log, { throwIfNoEntry: false })?.size ? '{}' : '';
    }) : null;
    if (conflict) {
      const reason = `Denied by Camp: memory edit says send ${conflict.id} failed, but the delivery log contradicts it: ${JSON.stringify(conflict.row)}`;
      this.hive.appendLog({ kind: 'guard-deny', agentId, command, reason, guard: 'memory-send-claim' });
      return this.denied(agentId, command, reason);
    }
    let verdict = shell !== null ? guardShellCommand(shell, ctx) : guardPatch(command, ctx);
    // Codex also runs apply_patch as a shell call, the patch in a heredoc or argv.
    if (!verdict.deny && shell !== null && /\bapply_patch\b/.test(shell) && shell.includes('*** Begin Patch')) {
      verdict = { ...guardPatch(shell, ctx), override: verdict.override };
    }
    if (verdict.override) {
      this.hive.appendLog({ kind: 'guard-override', agentId, command, reason: verdict.override });
    }
    if (!verdict.deny) return null;
    this.hive.appendLog({ kind: 'guard-deny', agentId, command, reason: verdict.deny, guard: verdict.guard ?? null });
    return this.denied(agentId, command, verdict.deny);
  }

  /** The PreToolUse deny answer; a command that wrote outbox files also says they were not sent, and the loss is remembered for the agent's Stop. */
  private denied(agentId: string, command: string, reason: string): unknown {
    this.lostSends.note(agentId, command, Date.now());
    return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: denyReasonFor(reason, command) } };
  }

  /** A shell command or patch the shim had to cut to fit the frame: the guard cannot see all of it, so deny. */
  private truncatedCommandDecisionFor(p: HookPayload): unknown {
    if (!cutHidesCommand(p.tool_name, p.truncated)) return null;
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: `Denied by Camp: this command is over Camp's ${MAX_HOOK_FRAME_BYTES}-byte hook limit, so the guard could not check all of it. Write the long part to a file first and run a short command.`
      }
    };
  }

  /** PreToolUse deny for the Boss calling a CLI's own ask-the-user tool: the Boss asks
   *  Lime on the ASK ME board through ask_lime. Workers are not affected. */
  private bossAskToolDecisionFor(agentId: string, p: HookPayload): unknown {
    if (typeof p.tool_name !== 'string' || !BOSS_DENIED_ASK_TOOLS.has(p.tool_name)) return null;
    if (!this.hive.isGod(agentId)) return null;
    const reason = BOSS_ASK_TOOL_DENY_REASON;
    this.hive.appendLog({ kind: 'guard-deny', agentId, tool: p.tool_name, reason, guard: 'boss-ask-tool' });
    return {
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason }
    };
  }

  /** PreToolUse deny for the Boss reading the web (card 2448): web tools and shell network tools. Runs before
   *  the guard, so HIVE_GUARD_OVERRIDE never reaches it. Workers are not affected. */
  private bossWebDecisionFor(agentId: string, p: HookPayload): unknown {
    if (!this.hive.isGod(agentId)) return null;
    const reason = bossWebDecision(p.tool_name, p.tool_input);
    if (!reason) return null;
    this.hive.appendLog({ kind: 'guard-deny', agentId, tool: p.tool_name, reason, guard: 'boss-web' });
    return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } };
  }

  /** Card 2396: the Boss writing a task-patch or task-create into its outbox that the harness would refuse is
   *  denied in the same turn with the reason, instead of a refusal mail that wakes it later. An edit with a
   *  receiptId came from patch_card/create_card, whose receipt already answers in-turn. */
  private bossTaskEditDecisionFor(agentId: string, p: HookPayload): unknown {
    if (p.tool_name !== 'Write' || !this.hive.isGod(agentId)) return null;
    const root = this.hive.root();
    const input = p.tool_input as { file_path?: unknown; content?: unknown } | null | undefined;
    if (!root || typeof input?.file_path !== 'string' || typeof input.content !== 'string') return null;
    // A relative path is the tool's, so it is placed against the payload cwd (as guardDecision does), never Camp's own.
    const filePath = isAbsolute(input.file_path) ? input.file_path : p.cwd ? resolve(p.cwd, input.file_path) : null;
    if (filePath === null || dirname(resolve(filePath)) !== resolve(root, 'agents', agentId, 'outbox')) return null;
    let parsed: unknown;
    try { parsed = JSON.parse(input.content); } catch { return null; }
    if (!parsed || typeof parsed !== 'object') return null;
    const msg = parsed as { to?: unknown; act?: unknown; body?: unknown; receiptId?: unknown };
    if (msg.to !== 'harness' || (msg.act !== 'task-patch' && msg.act !== 'task-create') || msg.receiptId !== undefined) return null;
    const preview = this.hive.previewTaskMessage(agentId, msg.act, msg.body);
    if (preview.ok) return null;
    const tool = msg.act === 'task-create' ? 'create_card' : 'patch_card';
    const reason = `The harness would refuse this ${msg.act}: ${preview.reason ?? 'refused'}. Fix it and write it again, or send it with ${tool}.`;
    this.hive.appendLog({ kind: 'guard-deny', agentId, tool: p.tool_name, reason, guard: 'boss-task-edit' });
    return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } };
  }

  /** PreToolUse deny for a hand edit of an agent's name, id or character (identityGuard.ts). For the Boss too, and
   *  HIVE_GUARD_OVERRIDE does not lift it: a half-changed identity is what the rename exists to prevent. */
  private identityDecisionFor(agentId: string, p: HookPayload): unknown {
    const root = this.hive.root();
    if (!root) return null;
    let userData: string | null = null;
    try { userData = app.getPath('userData'); } catch { /* no app outside Camp: config.json is not guarded */ }
    const env = { HOME: homedir(), AGENT_ID: agentId, HIVE_ROOT: root, AGENT_DIR: join(root, 'agents', agentId) };
    const reason = identityEditDeny({ hiveRoot: root, userData, tool: p.tool_name, input: p.tool_input, cwd: p.cwd ?? null, env });
    if (!reason) return null;
    this.hive.appendLog({ kind: 'guard-deny', agentId, tool: p.tool_name, reason, guard: IDENTITY_GUARD_ID });
    return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } };
  }

  /** The merge reviewer, always jailed (card 2932); test hives may lack the method. */
  private reviewerId(): string | undefined {
    return this.hive.reviewerId?.();
  }

  /** PreToolUse deny for a jailed agent's raw `agy -p` or gemini-3.1-pro (main/agyGuard.ts),
   *  or `flatpak run org.blender.Blender` (main/blenderGuard.ts). */
  private jailShellDecisionFor(agentId: string, p: HookPayload): unknown {
    if (!isJailed(this.getConfig(), agentId, this.hive.isReviewerAgent?.(agentId) ? agentId : this.reviewerId())) return null;
    const command = shellCommandOf(p.tool_name, p.tool_input);
    const deny = command === null ? null : agyGuardDeny(command) ?? blenderGuardDeny(command);
    if (deny === null) return null;
    this.hive.appendLog({ kind: 'guard-deny', agentId, command, reason: deny });
    return {
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: deny }
    };
  }

  /** PreToolUse deny for a jailed agent fetching a host off its card's allowlist
   *  (main/netAllow.ts). The list is read per call, so a grant applies at once. */
  private netDecisionFor(agentId: string, p: HookPayload): unknown {
    if (!isJailed(this.getConfig(), agentId, this.hive.isReviewerAgent?.(agentId) ? agentId : this.reviewerId())) return null;
    const { allow, taskId } = this.jailAllow(agentId);
    const d = netDecision({ toolName: p.tool_name, input: p.tool_input, allow, taskId });
    if (!d.deny) return null;
    this.hive.appendLog({ kind: 'net-deny', agentId, tool: p.tool_name, hosts: d.blocked, taskId });
    return {
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: d.deny }
    };
  }

  /** Wires the image resizer behind Claude workers' image previews (Electron nativeImage in production). */
  setImagePreviewDeps(deps: { resize: ImageResize }): void {
    this.imagePreviews = new ImagePreviews(deps);
  }

  /** The command of an agent's tool call in flight (its last PreToolUse), or undefined between calls. */
  inFlightCommand(agentId: string): string | undefined {
    return this.inFlight.get(agentId);
  }

  /** A jailed agent's allowlist: config.netAllowDefault, the judge hosts on an art card,
   *  and its doing cards' netAllow. */
  jailAllow(agentId: string): { allow: string[]; taskId: string } {
    const cfg = this.getConfig();
    const ledger = this.hive.tasks() as { tasks?: Array<{ id?: unknown; status?: unknown; assignee?: unknown; netAllow?: unknown; kind?: unknown; handedOff?: unknown; review?: unknown; verifying?: unknown; approveAction?: unknown; workerWait?: unknown }> };
    const doing = (ledger.tasks ?? []).filter((t) => holdsWorker(t) && t.assignee === agentId && typeof t.id === 'string');
    const allow = [
      ...(Array.isArray(cfg.netAllowDefault) ? cfg.netAllowDefault : []),
      ...(doing.some((t) => isArtWorkKind(t.kind)) ? AGY_JUDGE_NET_HOSTS : []),
      ...(cardNeedsOf(doing, agentId).needs.includes('chrome') ? CHROME_NET_HOSTS : []),
      ...doing.flatMap((t) => Array.isArray(t.netAllow) ? t.netAllow.filter((h): h is string => typeof h === 'string') : [])
    ];
    const taskId = doing.length ? doing.map((t) => t.id as string).join(', ') : '(no doing card)';
    return { allow, taskId };
  }

  /** Holds a PreToolUse until main has checked the session; a string denies the call with that reason. */
  toolGate?: (agentId: string, sessionId: string | undefined, transcriptPath: string | undefined) => Promise<string | undefined>;

  private async handle(p: HookPayload): Promise<unknown> {
    const agentId = p.agent_id ?? undefined;
    const event = p.hook_event_name ?? 'Unknown';
    // Who HALT, the operator gate and the deny chain judge. A subagent's own id is in no registry,
    // so isGod and the jail would pass it. Everything else stays on agentId.
    const actor = p.owner_agent_id || agentId;
    if (event === 'HelperCandidates') return agentId && this.helper ? this.helper.plan(agentId, p.helper_mode === 'run' ? 'run' : 'read') : { candidates: [] };
    if (event === 'HelperUsage') {
      if (agentId) this.helper?.usage?.(agentId, { model: p.model ?? '', input: p.input ?? 0, output: p.output ?? 0, cacheRead: p.cache_read ?? 0, cacheCreation: p.cache_creation ?? 0 });
      return {};
    }
    if (event === 'HelperRefusal') {
      if (agentId) this.helper?.refusal(agentId, p.provider, p.model, p.message, p.reset_at_ms);
      return {};
    }
    const poolLaunchId = event === 'SessionStart' && typeof p.pool_launch_id === 'string' ? p.pool_launch_id : undefined;
    if (agentId && typeof p.transcript_path === 'string' && p.transcript_path) {
      this.transcriptPaths.set(agentId, p.transcript_path);
    }
    this.onEvent?.(agentId, event, p.message ?? (event === 'Stop' ? p.last_assistant_message : undefined), p.source, p.session_id, poolLaunchId, p.tool_name, event === 'PreToolUse' ? toolCallStart(p.tool_name, p.tool_input) : undefined);
    if (agentId && event === 'PreToolUse') {
      const command = shellCommandOf(p.tool_name, p.tool_input) ?? p.tool_name;
      if (command) this.inFlight.set(agentId, command); else this.inFlight.delete(agentId);
    } else if (agentId && (event === 'PostToolUse' || event === 'PostToolUseFailure' || event === 'Stop' || event === 'SessionStart')) {
      this.inFlight.delete(agentId);
    }
    // A Write/Edit of the agent's own memory.md is an intended change: the backstop holds off while it runs
    // and takes its result as the new last-good copy (card 2204).
    if (agentId && p.tool_name && FILE_WRITE_TOOLS.has(p.tool_name)
        && (event === 'PreToolUse' || event === 'PostToolUse' || event === 'PostToolUseFailure')) {
      const hiveRoot = this.hive.root();
      const agentDir = hiveRoot ? join(hiveRoot, 'agents', agentId) : null;
      if (agentDir && writesOwnMemory(p.tool_name, p.tool_input, p.cwd, agentDir)) {
        if (event === 'PreToolUse') memoryWriteStarted(agentDir); else memoryWriteEnded(agentDir);
      }
    }

    // Status-line payloads carry the session's EXACT context accounting —
    // current tokens AND the real window size (200k vs 1M, which nothing else
    // exposes). Forward to the renderer for the agent-card context gauge.
    // Handled FIRST and returned early: this is pure telemetry from the
    // statusLine shim, not a real hook boundary — it must never trip the
    // HALT gate or feed the breaker's loop detector below. The early return
    // also (deliberately) skips recordSession for status ticks: a statusLine
    // payload's session_id adds nothing the real hooks don't already record,
    // and telemetry should never write to the registry. transcript_path IS
    // still captured above, where every payload shape benefits from it.
    if (event === 'Status') {
      noteLiveRateLimits(p.rate_limits);
      const cw = p.context_window;
      if (agentId && cw && typeof cw.total_input_tokens === 'number'
        && typeof cw.context_window_size === 'number' && cw.context_window_size > 0) {
        // Retain for main-side reads (voice get_agent_detail / list_agents) …
        this.contextById.set(agentId, {
          tokens: cw.total_input_tokens,
          limit: cw.context_window_size,
          ts: Date.now()
        });
        // … and forward live to the renderer's agent-card context gauge.
        this.getWebContents()?.send('hive:contextUpdate', {
          agentId,
          tokens: cw.total_input_tokens,
          limit: cw.context_window_size
        });
      }
      return {};
    }
    this.logHookEvent(agentId, event);
    const memoryRoot = agentId && p.session_id ? this.hive.root?.() : null;
    if (agentId && p.session_id && memoryRoot) {
      this.memoryUse.observe({ hiveRoot: memoryRoot, agentId, sessionId: p.session_id, event, tool: p.tool_name, input: p.tool_input, cwd: p.cwd });
    }
    if (Array.isArray(p.truncated) && p.truncated.length) {
      this.hive.appendLog({ kind: 'hook-frame-truncated', agentId: agentId ?? null, event, tool: p.tool_name ?? null, fields: p.truncated });
    }

    // The turn ends here even when HALT returns early below, so the next turn gets a fresh roster.
    if (event === 'Stop' && agentId && p.provider === 'antigravity' && p.session_id) this.agyRosterSent.delete(JSON.stringify([agentId, p.session_id]));

    // 7C.3 — a graceful operator HALT overrides everything (incl. the inbox
    // drain below): stop the agent CLEANLY at this hook boundary rather than
    // killing the PTY. session_id is in the payload for a later --resume.
    if (actor && this.control?.shouldHalt(actor)) {
      this.emit(actor, event, p);
      return { continue: false, stopReason: 'Halted by the operator from the floor.' };
    }

    // Capture the Claude Code session id for idempotent --resume + cost dedup
    // (Lane A #6.6a). Cheap: recordSession writes only when it changes.
    if (agentId && p.session_id) this.hive.recordSession(agentId, p.session_id);

    // CostSample — synthesized by the proxy-bridge sidecar (qwen) on every
    // response with usage. Persist it to the SAME cost ledger as Claude's OTel
    // path, keyed by the synthesized session_id, then return early so cost stays
    // OUT of the Claude-only OTel/breaker/drain paths below. `usd` is the fallback
    // per-model estimate (a local model normally costs ~$0, but the row keeps the
    // accounting schema uniform). Pure telemetry — never feeds the loop detector.
    if (event === 'CostSample') {
      if (agentId && p.session_id) {
        const input = p.input ?? 0;
        const output = p.output ?? 0;
        const cacheRead = p.cache_read ?? 0;
        const cacheCreation = p.cache_creation ?? 0;
        this.hive.appendCostLedger({
          agentId,
          sessionId: p.session_id,
          ts: Date.now(),
          input,
          output,
          cacheRead,
          cacheCreation,
          model: p.model ?? '',
          usd: estimateCostUsd(p.model, {
            inputTokens: input,
            outputTokens: output,
            cacheReadTokens: cacheRead,
            cacheWriteTokens: cacheCreation
          })
        });
      }
      return {};
    }

    // Feed the breaker its hook-derived loop signal: a tool that actually ran.
    // A repeated identical (name+input) PostToolUse is the runaway-loop tell.
    if (event === 'PostToolUse' && agentId) {
      this.breaker?.recordToolUse(agentId, p.tool_name, p.tool_input);
    }

    // A human just spoke to this agent (issue #376): stamp the third progress
    // clock the no-progress arm reads. A conversation is prose in, prose out —
    // no hive file changes, no tool spans — which the arm otherwise reads as
    // "generating tokens without coordinating". A runaway loop is ONE prompt
    // followed by many tool calls, so this clock goes stale exactly when it
    // should and blinds nothing.
    if (event === 'UserPromptSubmit' && agentId) {
      this.breaker?.recordUserPrompt(agentId);
    }

    // Compaction exemption (issue #109): PreCompact opens it so the compaction
    // token burst can't trip the Δoutput arms; PostCompact — or any SessionStart,
    // since a fresh session makes in-flight compaction state moot — closes it
    // down to the trailing grace (a no-op when nothing was compacting).
    if (event === 'PreCompact' && agentId) this.breaker?.recordCompactStart(agentId);
    if ((event === 'PostCompact' || event === 'SessionStart') && agentId) {
      this.breaker?.recordCompactEnd(agentId);
    }

    if (agentId && event === 'UserPromptSubmit') this.hive.onPromptDelivered?.(agentId, p.session_id);
    else if (agentId) this.hive.noteSession?.(agentId, p.session_id);
    if (agentId && (event === 'PreToolUse' || event === 'PostToolUse')) this.hive.workerStopBlocks?.delete(agentId);
    if (agentId && (event === 'UserPromptSubmit' || event === 'PreToolUse'
      || event === 'PostToolUse' || event === 'PostToolUseFailure')) {
      this.bossAskBlocks.delete(agentId);
    }

    if ((event === 'Stop' || event === 'SubagentStop') && agentId) {
      // Respect any upstream Stop hook that already re-entered this boundary.
      if (p.stop_hook_active) { this.emit(agentId, event, p); return {}; }
      if (event === 'Stop' && this.hive.isGod(agentId)) {
        const block = checkBossStopGuard({
          hiveRoot: this.hive.root(),
          transcriptPath: p.transcript_path,
          lastAssistantMessage: p.last_assistant_message
        });
        if (block) {
          // Loop-breaker: a false positive must not trap the Boss forever.
          const n = (this.bossAskBlocks.get(agentId) ?? 0) + 1;
          const continuationLimit = block.continuationLimit ?? MAX_CONSECUTIVE_ASK_BLOCKS;
          if (n <= continuationLimit) {
            this.bossAskBlocks.set(agentId, n);
            this.emit(agentId, event, p, true);
            return block;
          }
          this.bossAskBlocks.delete(agentId);
          console.warn(`[hooks] bossAskMeGuard: releasing ${agentId} after ${continuationLimit} consecutive blocks`);
        } else {
          this.bossAskBlocks.delete(agentId);
        }
      }
      if (event === 'Stop' && !this.hive.isGod(agentId)) {
        const open = this.silentDoingCard(agentId);
        if (open) {
          // Block once per quiet stretch: a false positive must not trap the agent.
          const n = (this.hive.workerStopBlocks?.get(agentId) ?? 0) + 1;
          if (n <= MAX_WORKER_STOP_BLOCKS) {
            this.hive.workerStopBlocks?.set(agentId, n);
            this.emit(agentId, event, p, true);
            const engine = campToolEngine(this.hive.agentProvider?.(agentId) ?? p.provider);
            return { decision: 'block', reason: `card ${open} is still doing: send ${campToolCall('finish_card', engine)} with your result, or tell boss what blocks it` };
          }
        }
      }
      const stopProvider = this.hive.agentProvider?.(agentId) ?? p.provider ?? 'claude';
      if (event === 'Stop' && stopProvider !== 'claude') {
        const studioStop = await this.studioHooks('Stop', p, agentId, stopProvider);
        if (studioStop?.decision === 'block') {
          this.emit(agentId, event, p, true);
          return studioStop.response;
        }
      }
      // Never turn unread hive mail into a forced continuation at Stop. That old
      // path bypassed terminal-draft/HITL safety and could spend credits while a
      // user was answering a question. Inbox files remain durable; the renderer
      // wakes the agent later through its guarded idle-only delivery path.
      this.notify(agentId ?? 'Agent', 'finished — idle');
      this.emit(agentId, event, p);
      if (event === 'Stop') this.emitLastReply(agentId, p.transcript_path);
      return {};
    }

    // 7C.1 — HITL gate: deny a tool call at the PreToolUse boundary when the
    // agent is paused or this tool is gated. Race-free (immediate return, no
    // renderer round-trip → can't hit the shim timeout). Slow human APPROVAL is
    // deliberately left to Claude's native permission prompt.
    if (event === 'PreToolUse' && actor && this.control) {
      const d = this.control.toolDecision(actor, p.tool_name ?? '');
      if (d.deny) {
        this.emitControl(actor, p.tool_name, d.reason);
        this.emit(actor, event, p);
        return {
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'deny',
            permissionDecisionReason: d.reason ?? 'Denied by operator.'
          }
        };
      }
    }

    const held = event === 'PreToolUse' && agentId ? await this.toolGate?.(agentId, p.session_id, this.transcriptPaths.get(agentId)) : undefined;
    if (held) {
      this.emit(agentId, event, p);
      return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: held } };
    }

    const agySession = p.provider === 'antigravity' && agentId && p.session_id
      ? JSON.stringify([agentId, p.session_id]) : null;
    if (event === 'PreInvocation' && agySession) {
      const pending = this.agyAdvisories.get(agySession);
      this.agyAdvisories.delete(agySession);
      // agy has no SessionStart/UserPromptSubmit, so the Boss gets its roster (with ctx NN%) on the
      // first PreInvocation of each turn; later PreInvocations in the same turn stay quiet.
      const agyRoster = agentId && this.hive.isGod(agentId) && !this.agyRosterSent.has(agySession)
        ? this.hive.rosterContext((id) => this.contextFor(id)) : null;
      if (agyRoster) {
        if (this.agyRosterSent.size >= MAX_AGY_ADVISORY_SESSIONS) this.agyRosterSent.clear();
        this.agyRosterSent.add(agySession);
      }
      const live = pending && pending.expiresAt > Date.now() ? [...pending.messages] : [];
      const parts = [agyRoster, ...live].filter(Boolean);
      if (parts.length) {
        this.emit(agentId, event, p);
        return { hookSpecificOutput: { hookEventName: event, additionalContext: parts.join('\n\n') } };
      }
    }

    // Hard denies (hive-sandbox-1): no git push, no delete outside the agent's own
    // scratch, hive folder, hive research or temp. Covers Codex too: its shell
    // tools reach this same server through the cth-hook shim.
    if (event === 'PreToolUse' && !agentId) discardShimSaves(p.saved_output);
    if (event === 'PreToolUse' && agentId && actor) {
      const denied = this.truncatedCommandDecisionFor(p) ?? this.bossAskToolDecisionFor(actor, p) ?? this.bossWebDecisionFor(actor, p) ?? this.bossTaskEditDecisionFor(actor, p) ?? this.identityDecisionFor(actor, p) ?? this.guardDecision(actor, p) ?? this.jailShellDecisionFor(actor, p) ?? this.netDecisionFor(actor, p);
      if (denied) { this.emit(actor, event, p); return denied; }
      const provider = this.hive.agentProvider?.(agentId) ?? p.provider ?? 'claude';
      if (provider !== 'claude' || this.hive.isGod(agentId)) discardShimSaves(p.saved_output);
      if (provider !== 'claude') {
        const studio = await this.studioHooks('PreToolUse', { ...p, engine: provider }, agentId, provider);
        if (studio?.decision === 'deny') {
          this.hive.appendLog({ kind: 'guard-deny', agentId, tool: p.tool_name, reason: studio.reason, guard: studio.script ?? null });
          this.emit(agentId, event, p);
          return studio.response;
        }
        if (studio?.decision === 'context') {
          this.emit(agentId, event, p);
          if (p.provider === 'antigravity') {
            if (agySession && studio.additionalContext) this.deferAgyAdvisory(agySession, studio.additionalContext);
            return {};
          }
          return studio.response;
        }
      }
      // A Claude worker's first Read of a large image gets a scaled preview (card 2395).
      if (provider === 'claude' && p.tool_name === 'Read' && !this.hive.isGod(agentId)) {
        const preview = this.imagePreviews?.decide(p) ?? capSpillRead(p);
        if (preview) {
          this.emit(agentId, event, p);
          // No permissionDecision: updatedInput swaps the path on its own, and deny rules and
          // other hooks' denies still apply (checked live on claude 2.1.339, card 2395 r4).
          return { hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: preview.updatedInput, additionalContext: preview.additionalContext } };
        }
      }
    }

    // 7C.2 — mid-run steering: inject queued operator guidance as context on the
    // next eligible hook (no fragile typing into the TUI). Delivered once.
    // Merged with the roster line below so the two injections never displace each
    // other (only ONE additionalContext can be returned per hook).
    let steer: string | null = null;
    if ((event === 'UserPromptSubmit' || event === 'PostToolUse') && agentId && this.control) {
      steer = this.control.takeSteer(agentId) ?? null;
    }

    let studioPostContext: string | null = null;
    // A Claude worker's long REPL or Bash output part reaches it as head + tail + file path (card 2395).
    let updatedToolOutput: Record<string, unknown> | null = null;
    if (event === 'PostToolUse' && !agentId) discardShimSaves(p.saved_output);
    if (event === 'PostToolUse' && agentId) {
      const provider = this.hive.agentProvider?.(agentId) ?? p.provider ?? 'claude';
      if (provider !== 'claude' || this.hive.isGod(agentId)) discardShimSaves(p.saved_output);
      if (provider !== 'claude') {
        const studio = await this.studioHooks('PostToolUse', p, agentId, provider);
        if (studio?.additionalContext) studioPostContext = studio.additionalContext;
      } else if (!this.hive.isGod(agentId)) {
        const safeId = agentId.replace(/[^A-Za-z0-9_-]/g, '_');
        // The jail binds <scratchRoot>/<agentId> writable and mounts a tmpfs /tmp, so the spill goes there to be readable (card 1147).
        const own = join(hiveScratchRoot(), safeId);
        updatedToolOutput = excerptToolOutput(p, { fallbackDir: join(tmpdir(), TOOL_OUTPUT_DIR, safeId), ...(existsSync(own) ? { dir: join(own, TOOL_OUTPUT_DIR) } : {}) });
      }
    }
    // Card 3986: a worker whose git write to a project's base was refused by the jail is told the merge tool is the route.
    let baseRefContext: string | null = null;
    if ((event === 'PostToolUse' || event === 'PostToolUseFailure') && agentId && !this.hive.isGod(agentId) && !this.hive.isReviewerAgent?.(agentId)) {
      const root = typeof this.hive.root === 'function' ? this.hive.root() : null;
      const bases = root ? [...new Set(projectBases(root).map((b) => b.base))] : [];
      if (bases.length) baseRefContext = baseRefNotice([baseRefFailureText(p), p.tool_name === 'Bash' ? p.error : undefined], bases, campToolEngine(this.hive.agentProvider?.(agentId) ?? p.provider));
    }

    // Keep god's roster CURRENT. fleet.json is always fresh on disk, but god's
    // context is not: after a restart it resumes a transcript describing the old
    // floor and messages agents that are long gone. Push the live roster in as
    // additionalContext at the start of each session and on every prompt, so god
    // knows the floor all the time instead of only when it remembers to Read.
    // God-only and one line — every other agent is unaffected.
    const wantsRoster = (event === 'SessionStart' || event === 'UserPromptSubmit')
      && !!agentId && this.hive.isGod(agentId);
    // Hand the roster the LIVE context-window occupancy so each
    // agent line can carry a `ctx NN%` — god then sees whose context is nearly
    // full when it routes work, instead of guessing from cumulative token spend.
    const roster = wantsRoster
      ? this.hive.rosterContext((id) => this.contextFor(id))
      : null;

    let compactResume: string | null = null;
    if (agentId && p.session_id && this.hive.isGod(agentId)
        && (this.hive.agentProvider?.(agentId) ?? p.provider) === 'codex') {
      if (event === 'PostCompact') {
        this.codexBossResume = { agentId, sessionId: p.session_id };
      } else if (event === 'UserPromptSubmit' && p.prompt?.trim() && !isCompactionCommand(p.prompt)
          && this.codexBossResume?.agentId === agentId && this.codexBossResume.sessionId === p.session_id) {
        const line = this.hive.bossCompactLine();
        this.codexBossResume = null;
        if (line) {
          compactResume = line;
          this.hive.appendLog({ kind: 'compact-resume', agentId, delivery: 'next-prompt' });
        }
      }
    }

    if (steer || roster || studioPostContext || compactResume || updatedToolOutput || baseRefContext) {
      this.emit(agentId, event, p);
      const additionalContext = [roster, steer, studioPostContext, baseRefContext, compactResume].filter(Boolean).join('\n\n');
      return {
        hookSpecificOutput: {
          hookEventName: event,
          ...(additionalContext ? { additionalContext } : {}),
          ...(updatedToolOutput ? { updatedToolOutput } : {})
        }
      };
    }

    // A Notification hook that means "the agent is blocked waiting for the user"
    // (idle prompt) deserves a desktop toast too — distinct from a permission
    // request, which surfaces natively in the agent's own Claude Code session
    // (approvable remotely via /remote-control).
    if (
      event === 'Notification' &&
      (p.notification_type === 'idle' ||
        (p.message ?? '').toLowerCase().includes('waiting for your input'))
    ) {
      this.notify(agentId ?? 'Agent', p.message ?? 'needs your attention');
    }

    // Forward everything else to the renderer so avatars reflect real activity.
    this.emit(agentId, event, p);
    return {};
  }

  private deferAgyAdvisory(session: string, message: string): void {
    const now = Date.now();
    const pending = this.agyAdvisories.get(session);
    const messages = pending && pending.expiresAt > now ? pending.messages : new Set<string>();
    if (messages.size < MAX_AGY_ADVISORIES_PER_SESSION) messages.add(message);
    // Refresh insertion order so an abandoned conversation is evicted first.
    this.agyAdvisories.delete(session);
    this.agyAdvisories.set(session, { expiresAt: now + AGY_ADVISORY_TTL_MS, messages });
    if (this.agyAdvisories.size > MAX_AGY_ADVISORY_SESSIONS) {
      const oldest = this.agyAdvisories.keys().next();
      if (!oldest.done) this.agyAdvisories.delete(oldest.value);
    }
  }

  /** Fire a native desktop notification — gated on the user's `notifications`
   *  setting. Only the OS toast is gated; the hive:hookEvent emit is always sent
   *  so avatars/UI stay live regardless. Best-effort: never throw into the hook. */
  private notify(title: string, body: string): void {
    if (!this.getConfig().notifications) return;
    try {
      if (!Notification.isSupported()) return;
      new Notification({ title, body }).show();
    } catch { /* notifications unsupported on this platform — ignore */ }
  }

  /** The agent and engine of a tool call Camp guards for a non-Claude worker; null for any other event. */
  private guardedCall(p: HookPayload): { agentId: string; engine: string } | null {
    // A frame can be any JSON, null included.
    const agentId = p?.agent_id;
    if (!agentId || p.hook_event_name !== 'PreToolUse') return null;
    const engine = this.hive.agentProvider?.(agentId) ?? p.provider ?? 'claude';
    return engine === 'claude' || SEND_ONLY_BRIDGES.has(engine) ? null : { agentId, engine };
  }

  /** The answer when handle() threw: a guarded call is refused, anything else passes. */
  private checkFailed(p: HookPayload, e: unknown, ms: number): unknown {
    const guarded = this.guardedCall(p);
    if (!guarded) return {};
    const detail = e instanceof Error ? e.message : String(e);
    try {
      this.hive.appendLog({
        kind: 'studio-hook-unanswered', ...guarded, event: 'PreToolUse', tool: p.tool_name, hook: 'camp', hookKind: 'guard',
        reason: 'error', ms, refused: true, detail
      });
    } catch (err) { console.error('[hive] could not log a failed safety check:', err); }
    return checkFailedDeny(detail);
  }

  /** A non-Claude shim that closed a PreToolUse before Camp's answer reached it has refused the call. */
  private logShimGaveUp(p: HookPayload, ms: number): void {
    const guarded = this.guardedCall(p);
    if (!guarded) return;
    this.hive.appendLog({
      kind: 'studio-hook-unanswered', ...guarded, event: 'PreToolUse', tool: p.tool_name, hook: 'camp-shim', hookKind: 'guard',
      reason: 'shim-gave-up', ms, limitMs: this.hookLimits().shimMs, refused: true
    });
  }

  private hookLimits(): StudioHookLimits {
    const { limits, refused } = studioHookLimits(this.getConfig()?.studioHookLimits);
    if (refused !== this.refusedHookLimits) {
      this.refusedHookLimits = refused;
      if (refused !== undefined) this.hive.appendLog({ kind: 'studio-hook-limits-refused', used: limits, reason: refused });
    }
    return limits;
  }

  /** Runs the studio hooks of one event with the configured limits; each hook that gave no answer gets a log row. */
  private studioHooks(event: StudioHookEvent, input: StudioHookInput, agentId: string | undefined, engine: string): Promise<StudioHookResult | null> {
    const limits = this.hookLimits();
    const own = this.studioHookOptions;
    return runStudioHooks(event, input, {
      perHookTimeoutMs: limits.adviceMs,
      totalBudgetMs: limits.adviceTotalMs,
      guardBudgetMs: limits.guardMs,
      ...own,
      onWarn: (w) => {
        this.hive.appendLog({
          kind: 'studio-hook-unanswered', agentId, engine, event, tool: input.tool_name, hook: w.script, hookKind: w.kind,
          reason: w.reason, ms: w.ms, limitMs: w.limitMs, refused: w.refused, detail: w.detail
        });
        own.onWarn?.(w);
      },
      onUnlisted: (hook) => this.hive.appendLog({ kind: 'studio-hook-unlisted', event: 'PreToolUse', hook })
    });
  }

  /** Tell the renderer a tool call was gated/denied (#7C.1) so it can surface it
   *  (toast / control strip). Distinct from the avatar hook stream. */
  private emitControl(agentId: string, tool: string | undefined, reason: string | undefined): void {
    this.getWebContents()?.send('control:approvalRequest', { agentId, tool, reason });
  }

  /** The reply the agent just finished, for surfaces that show it (the desktop
   *  chat pop-up). Deferred so the hook answers first, and so the transcript's
   *  final record has been flushed. */
  private emitLastReply(agentId: string, transcriptPath: string | undefined): void {
    if (!transcriptPath) return;
    setTimeout(() => {
      const text = readLastAssistantText(transcriptPath);
      if (text) this.getWebContents()?.send('hive:lastReply', { agentId, text });
    }, 300);
  }

  private logHookEvent(agentId: string | undefined, event: string): void {
    if (!THROTTLED_HOOK_EVENTS.has(event)) {
      this.hive.appendLog({ kind: 'hook-event', agentId, event });
      return;
    }
    const key = `${agentId ?? ''}|${event}`;
    const now = Date.now();
    const last = this.hookEventLogged.get(key);
    if (last && now - last.ts < HOOK_EVENT_LOG_INTERVAL_MS) { last.suppressed++; return; }
    this.hive.appendLog({ kind: 'hook-event', agentId, event, ...(last?.suppressed ? { suppressed: last.suppressed } : {}) });
    this.hookEventLogged.set(key, { ts: now, suppressed: 0 });
  }

  private emit(agentId: string | undefined, event: string, p: HookPayload, blocked = false): void {
    const payload = {
      agentId,
      event,
      tool: p.tool_name,
      notificationType: p.notification_type,
      source: p.source,
      message: p.message,
      detail: event === 'PreToolUse' ? toolDetail(p.tool_name, p.tool_input) : undefined,
      blocked
    };
    if (!validateHookEvent(payload)) {
      console.warn('[hive] rejected invalid hook event:', event);
      return;
    }
    this.getWebContents()?.send('hive:hookEvent', payload);
  }
}
