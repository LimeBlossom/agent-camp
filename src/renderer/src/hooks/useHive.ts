import { hasExactBossBudget, passesContextPressure, type BossCodexCompactDue } from '../../../shared/contextPressure';
import { BOSS_HOLD_GAVE_UP_NOTE, bossHoldRetryDelay } from '../../../shared/bossHoldRetry';
import { BossInboxBatch } from '../../../shared/bossInboxBatch';
import { bossBootPrompts } from '../../../shared/bossBoot';
import { PICHU_ID, PICHU_MODEL, PICHU_NAME, PICHU_ROLE } from '../../../shared/bossLane';
import { DEFAULT_PRIORITY } from '../../../shared/taskPriority';
import { useEffect, useRef, useState } from 'react';
import { useStore, type Agent, type QueuedMessage, type StationKind, type ToolKind } from '@/store/store';
import {
  buildSpawnCommand,
  ASSISTANT_MODEL,
  inferAgentProvider,
  isClaudeProvider,
  tokenizeCommand,
  type HarnessConfig
} from '@/store/config';
import { freshEngine } from './freshEngine';
import {
  allowCompactionDelivery,
  clearCommandForProvider,
  compactionCommandForProvider,
  remoteControlCommandForProvider,
  terminalReadyToReceive
} from '../../../shared/providerAutomation';
import { DEFAULT_CONTEXT_TRIGGER, bossCompactionFocus, type ContextRule } from '../../../shared/triggers';
import type { AgentProvider } from '../../../shared/agentProvider';
import { isDurableRole, preferredAgentRole, roleForHiveSpawn } from '../../../shared/agentRole';
import { inboxNudgeText, isInboxNudge, liveWakeIds, isProgressOnly, isWorkStartPrompt, nudgeForWakeMode } from '../../../shared/hiveNudge';
import { dormantWakeReason, tasksOf, wakeRequestPlan } from '../../../shared/dormantWake';
import { deliveryHeldByLimit, type LimitWaits } from '../../../shared/limitHold';
import { queueHoldChanges, type QueueHold } from '../../../shared/queueHold';
import { createDrainTurnGate } from '../../../shared/queueTurnGate';
import i18n from '@/i18n';
import { resolveGodName } from '../../../shared/godIdentity';
import { acquireTerminal, disposeTerminal, resetTerminal, terminalAutomationBlockFor } from '@/components/terminalPool';
import { canDeliverToAgent, queueHoldReason, deliverWithAcknowledgement, checkPrecondition, checkSession, createPromptSubmitWatch, pressEnterUntilSubmitted, ptyPayload, runExclusive, SUBMIT_CONFIRM_MS } from './queueDelivery';
import { activeCast } from '@/scene/office/activeCast';
import { wakeDormantAgent } from './useRestoreTeam';
import { ControlVersionGate, controlSnapshotUpdates } from '@/store/liveControl';
import { agentJobsPollMs, refreshAgentJobTiles } from '@shared/agentJobsView';
import { agentJobsTileApi, agentJobsTileStore } from './agentJobsTiles';

const GOD_ID = 'god';
/** Accent palette for MAIN-spawned (voice-hired) agents — picked deterministically
 *  from the agent id so the same agent always gets the same colour. Mirrors the
 *  AddAgentModal palette. */
const SPAWN_ACCENTS = ['coral', 'mint', 'sky', 'lemon', 'lilac', 'peach'] as const;
const GOD_PTY = `pty-${GOD_ID}`;

const REMOTE_CONTROL_SETTLE_MS = 1500;
// Provider-agnostic PTY-quiescence idle fallback (#2e). A non-Claude bridge that
// fires a 'working' event but never its turn-end signal (Stop / session.idle /
// agent_end) would pin the agent 'working' forever → the idle-only inbox-wake nudge
// never fires → a god stops draining mail and the floor stalls. So a 'working'
// agent whose PTY has emitted NOTHING for this window is treated as turn-done and
// flipped idle. A streaming turn (incl. a long tool) keeps emitting bytes → stays
// working; only true silence drifts it idle. Hook events still win — a fresh
// PreToolUse/Stop refreshes status on the next event. Checked on QUIESCE_POLL_MS.
const QUIESCE_IDLE_MS = 12000;
const QUIESCE_POLL_MS = 4000;
// After a god/agent spawn, hold off the inbox-wake + queue-drain typers for this
// long while the readiness handshake + provider-specific boot sequence runs.
const BOOT_GRACE_MS = 35_000;
// Delay before typing a one-time TUI protocol seed into a fresh worker (3b) —
// long enough for the TUI to finish painting and surface any permission prompt.
// submitToPty additionally waits for the terminal's readiness handshake.
const SEED_BOOT_MS = 12_000;

// The first thing Michael (god) is told on a fresh spawn — orient him and put
// him to work running the floor. Kept terse and action-oriented.
// Only used when the hive is off: with it on, main builds the boot prompt (the spawn
// result's `kickoff`, or already on argv when `startDelivered`).
const INITIAL_GOD_PROMPT = [
  "You're online as Michael, the orchestrator of the hive. Keep the boot short:",
  '1. Read your memory.md and handle the messages pending in your inbox.',
  '2. Do not read board.md, tasks.json, fleet.json, registry.json or COMMANDS.md now; open them (with grep or jq, never in full) when a message or heartbeat needs them.',
  'Then wait for work. You are fully autonomous: there is no approval queue, so handle tool-permission prompts in this session yourself (the human can approve them remotely from their phone).'
].join('\n');

// Per-pty submission chain. Every submitToPty for a given pty is appended here so
// two callers (e.g. the boot sequence's /remote-control and the inbox-wake nudge)
// can NEVER interleave their text + Enter — which jammed them onto one line and
// produced "Unknown command: /remote-control<next prompt>".
const writeChains = new Map<string, Promise<void>>();
const readyPids = new Map<string, number>();
const promptSubmits = createPromptSubmitWatch();

async function waitForTerminalReady(
  ptyId: string,
  provider: AgentProvider,
  timeoutMs = 30_000
): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const live = await window.cth.listPtys();
    const pty = live.find((entry) => entry.id === ptyId);
    if (!pty) throw new Error(`PTY exited before becoming ready: ${ptyId}`);
    if (readyPids.get(ptyId) === pty.pid) return;
    if (terminalReadyToReceive(pty.hasOutput, Date.now() - started, provider)) {
      readyPids.set(ptyId, pty.pid);
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`PTY did not become ready within ${timeoutMs}ms: ${ptyId}`);
}

/**
 * Type a line into an agent's Claude Code TUI and actually submit it.
 *
 * Writing the text and the carriage return in a single chunk makes the TUI
 * treat the whole thing as a paste, so the "\r" lands as a newline inside the
 * input box instead of submitting — the command just sits there as text. We
 * send the text first, then the Enter as a separate keystroke a tick later so
 * the prompt is registered and executed. Idle autonomous agents thus act on a
 * dispatched instruction on their own.
 *
 * Submissions to the same pty are serialized (and each settles for `settleMs`
 * after Enter) so concurrent callers can't jam their input together.
 *
 * The text is wrapped in bracketed-paste markers (ESC[200~ … ESC[201~) so the
 * TUI treats it as ONE paste: embedded newlines land as literal newlines in the
 * input box. Without them, every "\n" in a multi-line message acted as Enter —
 * the message submitted line-by-line in fragments (the agent saw only the last
 * chunk). The closing Enter, sent a tick later, submits the whole block. (#24) */
function submitToPty(
  ptyId: string,
  text: string,
  provider: AgentProvider,
  settleMs = 250
): Promise<void> {
  const prev = writeChains.get(ptyId) ?? Promise.resolve();
  const next = prev.catch(() => { /* a failed prior write must not stall the chain */ }).then(async () => {
    // An installer may own this terminal; type only once the agent has replaced it.
    const installed = await window.cth.installSettled(ptyId);
    if (installed && !installed.ok) throw new Error(installed.error ?? `no agent in pty: ${ptyId}`);
    await waitForTerminalReady(ptyId, provider);
    const payload = ptyPayload(text, provider);
    // writePty NEVER rejects for a dead pty — it resolves { ok:false, error:
    // 'no pty: …' } — so an unchecked await here made every failed delivery look
    // successful (the queue-drain then destroyed the message it had already
    // popped, #36). Surface the failure as a rejection; the chain itself is
    // immune (the prev.catch above absorbs it for the next writer).
    const wrote = await window.cth.submitPty(ptyId, payload);
    if (!wrote?.ok) throw new Error(wrote?.error ?? `pty write failed: ${ptyId}`);
    await new Promise((r) => setTimeout(r, 140));
    const pressEnter = async (): Promise<void> => {
      const submitted = await window.cth.submitPty(ptyId, '\r');
      if (!submitted?.ok) throw new Error(submitted?.error ?? `pty write failed: ${ptyId}`);
    };
    // Engines whose hooks report UserPromptSubmit (Gemini and Antigravity translate
    // BeforeAgent to it) retry until it arrives; the rest have no signal and get one
    // Enter. Keep in step with runWorkerWakeBeat in main/index.ts.
    const acknowledges = provider === 'claude' || provider === 'codex' || provider === 'gemini' || provider === 'antigravity';
    const agentId = acknowledges
      ? useStore.getState().agents.find((a) => a.ptyId === ptyId)?.id
      : undefined;
    if (agentId) {
      const confirmed = await pressEnterUntilSubmitted(pressEnter, () => promptSubmits.arm(agentId), SUBMIT_CONFIRM_MS);
      if (!confirmed) console.warn(`[submit] no UserPromptSubmit from ${agentId} after a retried Enter; text may be sitting unsent`);
    } else {
      await pressEnter();
    }
    await new Promise((r) => setTimeout(r, settleMs));
  });
  writeChains.set(ptyId, next);
  return next;
}

/** A queued inbox nudge claimed its ids but never typed: give them back so the retry names the mail again. */
function releaseClaimedNudge(agentId: string, claimed: { ids: string[]; closing: boolean } | undefined): void {
  if (claimed?.ids.length) void window.cth.hiveReleaseNudgeIds(agentId, claimed.ids, claimed.closing).catch(console.error);
}

/** Wrap a user message as an enrich task for the assistant. The assistant's
 *  system prompt has the full instructions; this just frames the one task. */
function enrichTaskPrompt(text: string): string {
  return [
    `ENRICH TASK: ${text}`,
    '',
    '(Identify the relevant project, cd in, gather READ-ONLY context, then send the improved,',
    'self-contained prompt to Michael via an outbox message with "to":"boss". Do not do the task yourself.)'
  ].join('\n');
}

function terminalWorkOrderPrompt(msg: {
  id: string;
  from: string;
  act: string;
  subject: string;
  body: string;
  requiresReply: boolean;
  createdAt: string;
}): string {
  return [
    'WORK ORDER FROM HIVE',
    `Message: ${msg.id}`,
    `From: ${msg.from}`,
    `Subject: ${msg.subject}`,
    `Act: ${msg.act}${msg.requiresReply ? ' (reply expected)' : ''}`,
    `Issued: ${msg.createdAt}`,
    '',
    msg.body,
    '',
    'Notes:',
    '- This arrived through your terminal because this provider does not support hive inbox.',
    '- Work in your current cwd.',
    '- When done, report changes, validation, blockers, and next step in this terminal.'
  ].join('\n');
}

/** Tool name → where the avatar walks + what it carries. */
const TOOL_STATION: Record<string, { station: StationKind; carry?: ToolKind }> = {
  Read: { station: 'shelf', carry: 'Read' },
  Edit: { station: 'desk', carry: 'Edit' },
  Write: { station: 'desk', carry: 'Write' },
  Bash: { station: 'terminal', carry: 'Bash' },
  Grep: { station: 'shelf', carry: 'Grep' },
  Glob: { station: 'shelf', carry: 'Glob' },
  WebFetch: { station: 'web', carry: 'WebFetch' },
  WebSearch: { station: 'web', carry: 'WebSearch' },
  TodoWrite: { station: 'board', carry: 'TodoWrite' },
  // #5A — delegating to a sub-agent reads as "handing off at the outbox".
  Task: { station: 'mailbox', carry: 'TodoWrite' }
};

/** Resolve a tool name to its station/glyph. Falls back: any `mcp__*` tool →
 *  the MCP station (previously these silently sat at the desk, #5A gap); anything
 *  else → the desk. */
function stationForTool(tool: string): { station: StationKind; carry?: ToolKind } {
  if (TOOL_STATION[tool]) return TOOL_STATION[tool];
  if (tool.startsWith('mcp__')) return { station: 'mcp', carry: 'MCP' };
  // Heuristic fallback for non-Claude tool names (Antigravity sends run_command,
  // ListDir, write_file, … — its hook names differ from Claude's exact tags).
  // Match write/edit BEFORE read so "write_file" → desk, not shelf.
  const t = tool.toLowerCase();
  if (/command|bash|shell|exec|terminal|run_/.test(t)) return { station: 'terminal', carry: 'Bash' };
  if (/web|fetch|browser|http|url/.test(t)) return { station: 'web', carry: 'WebFetch' };
  if (/write|edit|create|patch|replace|apply/.test(t)) return { station: 'desk', carry: 'Write' };
  if (/read|list|view|dir|glob|grep|search|find|file|cat|\bls\b/.test(t)) return { station: 'shelf', carry: 'Read' };
  return { station: 'desk' };
}

/**
 * The renderer-side glue for the hive:
 *   1. spawns the god agent into Michael's room when none is running,
 *   2. drives avatar state from real Claude Code hook events, and
 *   3. wakes idle agents that have unread inbox messages so collaboration
 *      doesn't stall while an agent sits at its prompt.
 */
/** Card 4801: the row main rebuilt for an unarchived agent no list here holds. Its character and
 *  accent go through the cast like a spawn's, so a blank or retired look still renders. */
function castedUnarchiveEntry(id: string, entry: Record<string, unknown> | undefined): Agent | undefined {
  const raw = entry as Partial<Agent> | undefined;
  if (!raw || raw.id !== id) return undefined;
  const cast = activeCast();
  const castMember = (q?: string) =>
    q ? cast.members.find((m) => m.name === q || m.displayName.toLowerCase() === q)?.name : undefined;
  const character = castMember(raw.character?.trim().toLowerCase()) ?? castMember((raw.name || id).toLowerCase()) ?? cast.defaultCharacter;
  let h = 0;
  for (const ch of id) h = (h + ch.charCodeAt(0)) % SPAWN_ACCENTS.length;
  const accent = SPAWN_ACCENTS.find((a) => a === raw.accent) ?? SPAWN_ACCENTS[h];
  return { ...raw, character, accent } as Agent;
}

/** Pichu, the Dispatcher, is a registry agent main creates beside the Boss. Seat it on the
 *  restorable list so the dormant wake below starts it when Boss-lane mail lands for it. */
async function seatDispatcher(config: HarnessConfig): Promise<void> {
  const s = useStore.getState();
  if ([s.agents, s.restorableAgents, s.archivedAgents].some((list) => list.some((a) => a.id === PICHU_ID))) return;
  const reg = await window.cth.hiveRegistry().catch(() => null);
  const entry = reg?.agents?.[PICHU_ID] as { isDispatcher?: boolean; archived?: boolean; name?: string; cwd?: string } | undefined;
  if (!entry?.isDispatcher || entry.archived || !config.harnessHome) return;
  const seat = castedUnarchiveEntry(PICHU_ID, {
    id: PICHU_ID, name: entry.name ?? PICHU_NAME, description: PICHU_ROLE, project: 'hive', tmuxTarget: '',
    cwd: config.harnessHome, status: 'idle', action: 'dormant', progress: 0, provider: 'claude', model: PICHU_MODEL,
    command: buildSpawnCommand(config, PICHU_MODEL, 'claude').trim()
  });
  if (seat) useStore.getState().addRestorableAgent(seat);
}

export function useHive(config: HarnessConfig | null): void {
  // Per-agent dedup for the inbox-wake nudge: every inbox message id we have
  // already nudged this agent about. A SET, not a high-water mark.
  //
  // This used to hold one string — the lexicographically largest id in the inbox,
  // read as "the newest". Message ids are usually `<timestamp>-<rand>`, so that
  // held, but an agent may set its own `id` in the outbox JSON and the hive keeps
  // it verbatim (hive.ts normalize: `partial.id ?? ...`). One such id in god's
  // inbox — `dev15-progress-canvas-v4` — sorts above EVERY `2026-*` timestamp and
  // never drains, so the "newest" id was frozen on it: Michael was nudged once per
  // app launch and then never again, however much real mail piled up behind it.
  // Tracking the ids we have seen has no such ordering assumption, and it keeps
  // the property the high-water mark was there for: draining removes ids from the
  // INBOX without adding anything new, so a drain still produces no nudge.
  //
  // Note what this set does NOT do: it never shrinks. Ids accumulate for the life
  // of the window (a restart clears it), because forgetting an id we have already
  // nudged for would re-nudge the moment that message reappeared in a listing. The
  // cost is a few tens of bytes per message, which for a 24/7 floor is real but
  // negligible next to a stalled agent. Evicting ids that have left the inbox would
  // bound it exactly; deliberately not done here to keep this fix minimal.
  const nudged = useRef<Record<string, Set<string>>>({});
  const bossInboxBatch = useRef(new BossInboxBatch());
  const bossInboxConfig = useRef(config?.bossInboxNudge);
  bossInboxConfig.current = config?.bossInboxNudge;
  const localOnlyAgentsRef = useRef(config?.localOnlyAgents);
  localOnlyAgentsRef.current = config?.localOnlyAgents;
  // Agents whose last nudge was the closing-time text: when closing time ends
  // their seen ids are forgotten, so the mail they were told to leave is announced.
  const nudgedClosing = useRef<Set<string>>(new Set());
  // Per-agent context size at the last auto-/compact queued. See the latch note
  // in the context-trigger effect: an idle agent's token count is frozen, so
  // without this the pressure gate re-fires on the identical number every cycle.
  const lastCompactUsed = useRef<Record<string, number>>({});
  // Per-agent timestamp of the last queued-message we submitted. Guards against
  // re-sending the next message before the agent's hooks have flipped it to
  // 'working' (there's a short window where it still reads 'idle' right after we
  // type into it). One message per cooldown keeps delivery strictly one-by-one.
  const lastFlush = useRef<Record<string, number>>({});
  // Card snip-20261207-142632: when an automated nudge was last typed, and when the agent was last seen working.
  const turnGate = useRef(createDrainTurnGate((text) => isInboxNudge(text) || isWorkStartPrompt(text)));
  // Queue-drain delivery tracking (#36) lives inside the drain effect: a message
  // stays IN the queue until its PTY write chain resolves; `inFlight` (per agent)
  // stops a store-update burst double-sending the head, and a local `sendFailures`
  // bounds retries (MAX_SEND_ATTEMPTS, then dropped WITH a console.warn).
  // In-flight spawn guard so a re-render / StrictMode double-mount can't spawn
  // Michael twice (the window between the listPtys check and spawnPty is racy).
  const godSpawning = useRef(false);
  const godHoldAttempts = useRef(0);
  // Bumped to respawn the Boss after a limit switch ended its session: effect #1
  // re-runs, finds no live PTY and boots a fresh one, which re-balances its engine.
  const [godEpoch, setGodEpoch] = useState(0);
  // Agents held at a spent usage limit (main pushes the set). The drain (#4) types
  // nothing into them but "send now" messages, and #3a does not wake them.
  const limitWaits = useRef<LimitWaits>({});
  // Per-agent timestamp until which auto-typers (inbox-wake #3, queue-drain #4)
  // must leave the agent alone — set while its boot sequence is typing so nothing
  // collides with /remote-control + the orientation prompt.
  const bootGraceUntil = useRef<Record<string, number>>({});
  // Agents whose one-time TUI protocol seed (Crush, seedDelivery:'type-into-tui')
  // has already been typed — guards effect #3b against re-seeding. (ondev-b)
  const seeded = useRef<Set<string>>(new Set());
  const seenTerminalHandoffs = useRef<Set<string>>(new Set());
  // Per-pty timestamp guarding auto-revive (effect #7) against a double-respawn
  // when power-resume + screen-unlock arrive back-to-back: an id revived (or
  // mid-revive) within REVIVE_DEBOUNCE_MS is skipped. Set BEFORE the async spawn
  // so a re-entrant event can't race a second respawn for the same id.
  const reviving = useRef<Record<string, number>>({});
  // Reactive so the assistant bootstrap (effect #1b) re-runs once Michael is ready.
  const godStatus = useStore((s) => s.godStatus);
  // Per-pty `lastOutputAt`, refreshed by the quiescence sweep (#2e) and read by
  // the queue drain (#4) so it can tell a terminal parked at its prompt from one
  // mid-turn. Kept here rather than fetched again in #4 — #2e already polls
  // listPtys on exactly the cadence the drain needs, and one reading keeps the
  // two loops from disagreeing about whether an agent is quiet.
  const ptyLastOutput = useRef<Record<string, number>>({});
    /** How long this terminal has been silent, or null when we have no reading
   *  (never polled, PTY gone, or it has emitted nothing at all). canDeliverToAgent
   *  fails closed on null — unmeasured silence is not evidence of silence.
   *  Hook-level (not effect-local) because both the drain effect and the
   *  context-trigger effect gate delivery through the same check. */
  const ptyQuietMs = (ptyId: string, now: number): number | null => {
    const last = ptyLastOutput.current[ptyId];
    return typeof last === 'number' && last > 0 ? now - last : null;
  };
  // #5C/#7C.4 — latest circuit-breaker level per agent. When 'constrained'/
  // 'stopped' the avatar is pinned to 'looping' and hook events must NOT flip it
  // back to 'working' (the flicker the spec calls out); only a genuine Stop clears it.
  const breakerLevel = useRef<Record<string, string>>({});

  // 0) Heal roster `description` from hive `role` when the floor caption was
  //    overwritten by a status string ("on standby") after hire.
  useEffect(() => {
    if (!config?.onboardingComplete) return;
    void window.cth.hiveRegistry().then((reg) => {
      const roles: Record<string, string> = {};
      for (const [id, entry] of Object.entries(reg.agents ?? {})) {
        if (typeof entry.role === 'string' && entry.role.trim()) roles[id] = entry.role.trim();
      }
      useStore.getState().syncDescriptionsFromRoles(roles);
      const { agents, archivedAgents } = useStore.getState();
      for (const a of [...agents, ...archivedAgents]) {
        const next = preferredAgentRole(a.description, roles[a.id], !!a.isGod);
        if (isDurableRole(next) && next !== roles[a.id]) {
          void window.cth.hivePatchAgentRole(a.id, next);
        }
      }
    }).catch(() => { /* hive not ready yet */ });
  }, [config?.onboardingComplete]);

  useEffect(() => {
    if (!config?.onboardingComplete) return;
    return window.cth.onRosterChanged((event) => {
      if (event.source === 'roster') {
        const snapshot = window.cth.rosterReadSync();
        if (snapshot) useStore.getState().reloadRoster(snapshot);
      } else {
        void window.cth.hiveRegistry().then((reg) => {
          const state = useStore.getState();
          for (const agent of [...state.agents, ...state.restorableAgents]) {
            const entry = reg.agents[agent.id];
            if (!entry) continue;
            const patch: Partial<Agent> = {};
            if (entry.name && entry.name !== agent.name) patch.name = entry.name;
            if (entry.role && entry.role !== agent.description) patch.description = entry.role;
            if (Object.keys(patch).length) state.updateAgent(agent.id, patch);
          }
        }).catch(() => { /* malformed registry edits leave the current floor intact */ });
      }
    });
  }, [config?.onboardingComplete]);

  // 1) Bootstrap the god agent (source of truth = live PTYs, to dodge restarts).
  useEffect(() => {
    if (!config?.onboardingComplete || !config.harnessHome) return;
    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    useStore.getState().setGodStatus('booting');
    const startBoss = async (): Promise<void> => {
      useStore.getState().removeAgent(GOD_ID); // clear any stale restored entry

      // A prior rename (Edit Agent panel → renameAgent() → hive.ts's renameAgent())
      // persists straight into registry.json, so read it back here rather than
      // hardcoding DEFAULT_GOD_NAME below — otherwise a custom name reverts on
      // every respawn even though the registry still has it right.
      const reg = await window.cth.hiveRegistry().catch(() => null);
      const godName = resolveGodName(reg?.agents?.[GOD_ID]?.name);

      // A fresh boss may move along its camp tier walk; the config's godProvider/godModel
      // then follow it, as a worker's roster entry does.
      const savedProvider = config.godProvider ?? 'claude';
      const engine = await freshEngine(GOD_ID, true, {
        provider: savedProvider, model: config.godModel, command: buildSpawnCommand(config, config.godModel, savedProvider)
      }, config);
      const godProvider = engine.provider;
      const godModel = engine.model;
      const command = engine.command;
      if (engine.note) void window.cth.updateConfig({ godProvider, godModel }).catch(() => { /* next boot re-balances */ });
      const [exe, ...args] = tokenizeCommand(command.trim());
      const res = await window.cth.spawnPty({
        id: GOD_PTY,
        cwd: config.harnessHome!,
        command: exe,
        provider: godProvider,
        args,
        cols: 100,
        rows: 30,
        // Fresh session on purpose, same as the workers in useRestoreTeam: a resumed
        // boss reloads its whole prior conversation on every wake.
        resume: false,
        hive: { id: GOD_ID, name: godName, provider: godProvider, cwd: config.harnessHome!, isGod: true, role: 'orchestrator (boss)' }
      });
      if (cancelled) return;
      if (!res.ok) {
        if (res.held) {
          // Keep godStatus='booting' while the Boss SDK wake runs and retry so the Boss terminal starts once it ends.
          const delay = bossHoldRetryDelay(godHoldAttempts.current++);
          if (delay === null) { useStore.getState().setGodStatus('failed'); console.warn(BOSS_HOLD_GAVE_UP_NOTE); return; }
          useStore.getState().setGodStatus('booting');
          retryTimer = setTimeout(() => { if (!cancelled) setGodEpoch((n) => n + 1); }, delay);
          return;
        }
        useStore.getState().setGodStatus('failed');
        return;
      }
      godHoldAttempts.current = 0;
      const god: Agent = {
        id: GOD_ID,
        name: godName,
        character: activeCast().bossCharacter,
        accent: 'lemon',
        description: 'the Boss — runs the floor, triages requests, escalates only critical calls to you',
        project: 'hive',
        tmuxTarget: '',
        cwd: config.harnessHome!,
        status: 'idle',
        action: engine.note ?? 'running the floor',
        progress: 0,
        currentStation: 'desk',
        ptyId: GOD_PTY,
        command: command.trim(),
        provider: godProvider,
        model: godModel,
        isGod: true,
        recentTextTs: Date.now()
      };
      useStore.getState().addAgent(god);
      useStore.getState().setGodStatus('ready');

      // Kick Michael off once his TUI is up. Always re-enable remote control so
      // the human can approve permission prompts from their phone (best-effort — a
      // failed/unknown slash command just prints to his terminal and is harmless).
      // Then, ONLY on a genuinely fresh spawn, hand him the orientation prompt —
      // a RESUMED Michael already has his full context and must not be re-oriented
      // mid-thread (that would reset the floor's situational awareness). Both go
      // through the per-pty submit chain, so they're strictly sequential and can't
      // jam together; the boot-grace window keeps the inbox-wake/drain loops off
      // Michael until he's settled. The live-PTY branch above skips this entirely.
      // Held until the start prompts are in, however long an install takes.
      bootGraceUntil.current[GOD_ID] = Infinity;
      void (async () => {
        try {
          // Without the CLI this spawn was its installer; the start values come from the relaunch.
          const started = (await window.cth.installSettled(GOD_PTY)) ?? res;
          if (!started.ok) { useStore.getState().setGodStatus('failed'); return; }
          const resumedGod = started.resumed === true;
          bootGraceUntil.current[GOD_ID] = Date.now() + BOOT_GRACE_MS;
          const remoteCommand = remoteControlCommandForProvider(godProvider, godName);
          if (remoteCommand) {
            // settleMs pauses the chain ~1.5s after /remote-control before the
            // orientation prompt (fresh spawns only) is submitted next.
            await submitToPty(GOD_PTY, remoteCommand, godProvider, REMOTE_CONTROL_SETTLE_MS);
          }
          // A type-into-tui god (Crush) can't ride its hive protocol on argv, so the
          // main process hands it back as seedPrompt, typed FIRST (identity), then the
          // orientation kick; a boot-resumed Boss gets only its resume line (card 2418).
          // Serialized via writeChains so they can't jam. (ondev-b)
          const prompts = bossBootPrompts({ resumed: resumedGod, kickoff: started.kickoff, seedPrompt: started.seedPrompt, startDelivered: started.startDelivered, initialPrompt: INITIAL_GOD_PROMPT });
          for (const prompt of prompts) {
            if (cancelled) break;
            await submitToPty(GOD_PTY, prompt, godProvider);
          }
        } catch { /* PTY may have died during startup */ }
        finally { bootGraceUntil.current[GOD_ID] = 0; }
      })();
    };
    const t = setTimeout(async () => {
      if (cancelled) return;
      const live = await window.cth.listPtys().catch(() => []);
      if (live.some((p) => p.id === GOD_PTY)) { // already running — keep restored entry
        if (!cancelled) useStore.getState().setGodStatus('ready');
        return;
      }
      // Synchronous guard (no await between check and set) → exactly one spawn.
      if (cancelled || godSpawning.current) return;
      godSpawning.current = true;
      try {
        await startBoss();
      } catch (e) {
        console.warn('[boss] start failed', e);
        if (!cancelled) useStore.getState().setGodStatus('failed');
      } finally {
        godSpawning.current = false; // a flag left set would refuse every later respawn in this window
      }
    }, 1200);
    return () => { cancelled = true; clearTimeout(t); if (retryTimer) clearTimeout(retryTimer); };
  }, [config?.onboardingComplete, config?.harnessHome, godEpoch]);

  // Keep each card's model the one the session is really running, not the launch flag.
  useEffect(() => {
    if (!config?.onboardingComplete) return;
    const LIVE_MODEL_POLL_MS = 15_000;
    const poll = async (): Promise<void> => {
      const live = await window.cth.hiveLiveModels().catch(() => null);
      if (!live) return;
      const { agents, updateAgent } = useStore.getState();
      for (const a of agents) {
        const m = a.ptyId ? live[a.id] : undefined;
        if (m !== a.liveModel) updateAgent(a.id, { liveModel: m });
      }
    };
    void poll();
    const iv = setInterval(() => { void poll(); }, LIVE_MODEL_POLL_MS);
    return () => clearInterval(iv);
  }, [config?.onboardingComplete]);

  // 2) Drive avatars from real hook events emitted by each agent's shim.
  useEffect(() => {
    return window.cth.onHiveHookEvent((e) => {
      if (!e.agentId) return;
      const { updateAgent, agents } = useStore.getState();
      const self = agents.find((a) => a.id === e.agentId);
      if (!self) return;
      // Breaker precedence (#5C): a constrained/stopped agent stays 'looping'
      // regardless of in-flight tool/prompt/compact events.
      const blevel = breakerLevel.current[e.agentId];
      const breakerArmed = blevel === 'constrained' || blevel === 'stopped';
      // Hook events are the authoritative status source for real agents (the
      // pty-stream parser only refines the on-floor action/station).
      if (e.event === 'PreCompact') {
        // #5C — agent entered /compact; show it's boxing up context, not frozen.
        if (!breakerArmed) updateAgent(e.agentId, { status: 'compacting', action: 'compacting context', carrying: undefined });
      } else if (e.event === 'PostCompact') {
        if (!breakerArmed) updateAgent(e.agentId, { status: 'working', action: 'resumed', carrying: undefined });
      } else if (e.event === 'PreToolUse' && e.tool) {
        const m = stationForTool(e.tool);
        if (!breakerArmed) updateAgent(e.agentId, { status: 'working', currentStation: m.station, carrying: m.carry, action: e.detail ?? `using ${e.tool}` });
        useStore.getState().bumpToolCount(e.agentId); // usage proxy for the command center
      } else if (e.event === 'PostToolUse' || e.event === 'UserPromptSubmit') {
        if (e.event === 'UserPromptSubmit') promptSubmits.notify(e.agentId);
        // A turn is in progress (prompt submitted / tool just finished) — keep
        // it working so it doesn't flicker idle between tool calls.
        if (!breakerArmed) updateAgent(e.agentId, { status: 'working' });
      } else if (e.event === 'PreInvocation') {
        // Antigravity (agy): the model is being called — it's thinking/working.
        if (!breakerArmed) updateAgent(e.agentId, { status: 'working', action: 'thinking' });
      } else if (e.event === 'PostInvocation') {
        // agy's per-turn boundary. Unlike Claude, agy's Stop fires only on process
        // EXIT, so without this an agy worker would never register as idle and the
        // inbox-wake nudge (idle-only) could never reach it — its mail would sit
        // undrained. Treat it as idle; a follow-up tool/turn re-sets working.
        if (!breakerArmed) updateAgent(e.agentId, { status: 'idle', action: 'idle', carrying: undefined });
      } else if (e.event === 'Stop' || e.event === 'SubagentStop') {
        // A blocked Stop means the agent is being re-engaged to process its
        // inbox — it's NOT idle, so keep it working until it genuinely stops.
        if (e.blocked) {
          if (!breakerArmed) updateAgent(e.agentId, { status: 'working', action: 'reading inbox', carrying: undefined });
        } else {
          // A genuine stop clears any breaker override — the run is over.
          breakerLevel.current[e.agentId] = 'healthy';
          updateAgent(e.agentId, { status: 'idle', action: 'idle', carrying: undefined });
        }
      } else if (e.event === 'Notification' && !breakerArmed) {
        // Claude Code fires Notification for two very different situations:
        //   1. it genuinely needs the human (a permission / approval prompt), or
        //   2. the prompt has merely gone idle ("Claude is waiting for your
        //      input") — i.e. the agent answered and has nothing queued.
        // Only (1) is a real "needs you". Treating (2) as blocked made Michael
        // march to the door with a red "!" right after finishing, so detect the
        // idle case and let him linger on the floor instead.
        const msg = (e.message ?? '').toLowerCase();
        const idleWaiting = !msg
          || msg.includes('waiting for your input')
          || msg.includes('is idle')
          || msg.includes('waiting for input');
        const needsHuman = msg.includes('permission')
          || msg.includes('approve')
          || msg.includes('confirm')
          || msg.includes('needs your');
        if (needsHuman && !idleWaiting) {
          // Only the god agent escalates to the human; sub-agents are autonomous
          // and read as "waiting" (parked on god, not on you).
          updateAgent(e.agentId, { status: self.isGod ? 'blocked' : 'waiting' });
        } else {
          // Idle notification — responded, nothing to do. Linger, don't flag.
          updateAgent(e.agentId, { status: 'idle', action: 'idle', carrying: undefined });
        }
      }
    });
  }, []);

  // 2b) Consume circuit-breaker state (#7C.4/#5C). Lane A's breaker policy (#6)
  //     pushes BreakerState on `control:breakerState`; this gives it PRECEDENCE
  //     over hook-derived status: a constrained/stopped agent is pinned to
  //     'looping' (see the breakerArmed guard above) until it genuinely Stops.
  useEffect(() => {
    return window.cth.onBreakerState((s) => {
      breakerLevel.current[s.agentId] = s.level;
      const { updateAgent, agents } = useStore.getState();
      if (!agents.some((a) => a.id === s.agentId)) return;
      if (s.level === 'constrained' || s.level === 'stopped') {
        updateAgent(s.agentId, { status: 'looping', action: s.reason || 'breaker armed', carrying: undefined });
      }
      // 'healthy'/'steering' clear the pin; the next hook event refreshes status.
    });
  }, []);

  // 2c) Context gauge backfill: poll each live agent's current context size
  //     (tokens) from its session transcript — only until the status line
  //     (effect 2d) has delivered exact numbers for that agent.
  useEffect(() => {
    if (!config?.onboardingComplete) return;
    const poll = async () => {
      const { agents, updateAgent } = useStore.getState();
      for (const a of agents) {
        if (!a.ptyId) continue;
        // The status line pushes exact numbers after every response (effect
        // 2d) — this transcript poll only backfills agents whose status line
        // hasn't fired yet (e.g. freshly restored, no response so far).
        const codex = inferAgentProvider(a.command, a.provider) === 'codex';
        if (!codex && a.contextLimit !== undefined) continue;
        try {
          const ctx = await window.cth.agentContext(a.id);
          const current = useStore.getState().agents.find((agent) => agent.id === a.id);
          if (current?.ptyId !== a.ptyId) continue;
          if (typeof ctx === 'object') {
            if (ctx === null && !codex) continue;
            const progress = ctx ? Math.max(0, Math.min(8, Math.round((ctx.tokens / ctx.limit) * 8))) : 0;
            if (current?.contextTokens !== ctx?.tokens || current?.contextLimit !== ctx?.limit || current?.progress !== progress) {
              updateAgent(a.id, { contextTokens: ctx?.tokens, contextLimit: ctx?.limit, progress });
            }
            continue;
          }
          const hinted = /1m/i.test(a.model ?? '') ? 1_000_000 : 200_000;
          const limit = Math.max(hinted, ctx > 200_000 ? 1_000_000 : 0);
          const progress = Math.max(0, Math.min(8, Math.round((ctx / limit) * 8)));
          updateAgent(a.id, { contextTokens: ctx, progress });
        } catch { /* ignore — try again next tick */ }
      }
    };
    const t = setTimeout(poll, 3000); // first fill shortly after boot
    const iv = setInterval(poll, 15000);
    return () => { clearTimeout(t); clearInterval(iv); };
  }, [config?.onboardingComplete]);

  // 2c-jobs) Poll live background jobs under each agent's PTY process tree (card 2282)
  //          so idle/stopped tiles show running child commands instead of bare "stopped".
  useEffect(() => {
    if (!config?.onboardingComplete) return;
    let alive = true;
    // Jobs and the runaway notice both follow main, so a notice main dropped on a new
    // session or a clear leaves the tile too (card 2339).
    const tiles = {
      tiles: agentJobsTileStore.tiles,
      update: (id: string, patch: Parameters<typeof agentJobsTileStore.update>[1]) => { if (alive) agentJobsTileStore.update(id, patch); }
    };
    const poll = async () => {
      try {
        await refreshAgentJobTiles(agentJobsTileApi, tiles);
      } catch { /* ignore; try again next tick */ }
    };
    // Fast while any tile shows a job so a finished one leaves promptly; slow otherwise.
    let t: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      await poll();
      if (alive) t = setTimeout(() => { void tick(); }, agentJobsPollMs(agentJobsTileStore.tiles()));
    };
    t = setTimeout(() => { void tick(); }, 3000);
    const offKilled = window.cth.onAgentJobKilled((notice) => {
      if (!alive || !notice?.agentId) return;
      useStore.getState().updateAgent(notice.agentId, { jobKillNotice: notice });
      void poll();
    });
    return () => { alive = false; clearTimeout(t); offKilled(); };
  }, [config?.onboardingComplete]);

  // 2c) Operator controls (block tools / stop after this step) for the card badge.
  //     Reconcile from ControlRegistry on mount/roster-change so a tile can never
  //     drift from the main process after a reload or missed event.
  //     One snapshot for all agents; a control:changed event newer than it wins.
  const controlAgentIds = useStore((s) => s.agents.map((a) => a.id).join(','));
  const controlGate = useRef(new ControlVersionGate());
  useEffect(() => {
    let alive = true;
    const ids = controlAgentIds ? controlAgentIds.split(',') : [];
    if (ids.length) {
      void window.cth.controlFlagsSnapshot(ids).then((snap) => {
        if (!alive || !snap) return;
        const { agents, updateAgent } = useStore.getState();
        for (const u of controlSnapshotUpdates(snap, controlGate.current, agents)) {
          updateAgent(u.id, { toolsBlocked: u.toolsBlocked, halted: u.halted });
        }
      }).catch(() => { /* ignore */ });
    }
    return () => { alive = false; };
  }, [controlAgentIds]);

  useEffect(() => {
    return window.cth.onControlChanged(({ agentId, paused, halted, version }) => {
      if (!controlGate.current.acceptEvent(agentId, version)) return;
      useStore.getState().updateAgent(agentId, { toolsBlocked: paused, halted });
    });
  }, []);

  // 2d) Push-based context gauge: the status-line shim forwards the session's
  //     EXACT context accounting (tokens + real window size) after every
  //     response — no probing, no transcript guesswork.
  useEffect(() => {
    return window.cth.onHiveContextUpdate(({ agentId, tokens, limit }) => {
      // Defense-in-depth: the main process already filters limit > 0, but the
      // renderer must not trust IPC blindly — limit 0 would put NaN progress
      // into the store (NaN survives the Math.min/max clamp).
      if (!Number.isFinite(limit) || limit <= 0 || !Number.isFinite(tokens)) return;
      const progress = Math.max(0, Math.min(8, Math.round((tokens / limit) * 8)));
      useStore.getState().updateAgent(agentId, { contextTokens: tokens, contextLimit: limit, progress });
    });
  }, []);

  // 2e) Non-Claude providers cannot drain hive inbox. Direct hive mail to them
  //     arrives here as a terminal work order and is queued through the same
  //     idle-only PTY drain as human-composed messages.
  useEffect(() => {
    if (!config?.onboardingComplete) return;
    return window.cth.onHiveTerminalHandoff((msg) => {
      if (seenTerminalHandoffs.current.has(msg.id)) return;
      const { agents, enqueueMessage, messageQueues } = useStore.getState();
      const target = agents.find((a) => a.id === msg.to);
      if (target?.ptyId) {
        const marker = `Message: ${msg.id}`;
        if ((messageQueues[target.id] ?? []).some((queued) => queued.text.includes(marker))) return;
        seenTerminalHandoffs.current.add(msg.id);
        enqueueMessage(target.id, terminalWorkOrderPrompt(msg));
        return;
      }
      seenTerminalHandoffs.current.add(msg.id);
      enqueueMessage(
        GOD_ID,
        [
          `Terminal handoff failed for ${msg.to}: ${msg.subject}`,
          '',
          `Message ${msg.id} from ${msg.from} could not be queued because ${msg.to} has no live PTY. Route it manually or respawn the agent.`
        ].join('\n')
      );
    });
  }, [config?.onboardingComplete]);

  // 2e) PROVIDER-AGNOSTIC PTY-QUIESCENCE IDLE FALLBACK (the linchpin that makes
  //     canReceiveInbox:true safe for the live-unverified OpenCode/Crush/pi bridges).
  //     Hook events are the authoritative status source, but a bridge whose turn-end
  //     signal (Stop/session.idle/agent_end) doesn't fire leaves the agent pinned
  //     'working' — and BOTH delivery paths (#3 nudge, #4 queue-drain) are idle-gated,
  //     so the agent silently stops draining mail. usePtyParser has a 4s idle drift,
  //     but it's Claude-TUI-tuned AND only runs for the mounted terminal — a
  //     backgrounded god gets none. This is the floor-wide, provider-agnostic backstop:
  //     it reads each live PTY's lastOutputAt (already tracked in the main process) and
  //     flips any 'working' agent quiet for QUIESCE_IDLE_MS to idle so the nudge can
  //     drain it. Safe because a genuinely-working agent (incl. a long streaming tool)
  //     keeps emitting bytes; a false idle self-corrects on the next hook event.
  useEffect(() => {
    if (!config?.onboardingComplete) return;
    const iv = setInterval(async () => {
      const ptys = await window.cth.listPtys().catch(() => []);
      const lastOut: Record<string, number> = {};
      for (const p of ptys) lastOut[p.id] = p.lastOutputAt;
      // Publish BEFORE the early return and before the 'working' filter below,
      // so the drain (#4) also gets a reading for breaker-pinned agents — and so
      // a vanished PTY clears its entry instead of leaving a stale one.
      ptyLastOutput.current = lastOut;
      if (!ptys.length) return;
      const now = Date.now();
      const { agents, updateAgent } = useStore.getState();
      for (const a of agents) {
        if (!a.ptyId || a.status !== 'working') continue;
        // Never fight the breaker pin (a constrained/stopped agent stays 'looping')
        // or a still-booting agent (its boot sequence is mid-type).
        const bl = breakerLevel.current[a.id];
        if (bl === 'constrained' || bl === 'stopped') continue;
        if ((bootGraceUntil.current[a.id] ?? 0) > now) continue;
        const last = lastOut[a.ptyId];
        if (typeof last === 'number' && last > 0 && now - last > QUIESCE_IDLE_MS) {
          updateAgent(a.id, { status: 'idle', action: 'idle', carrying: undefined });
        }
      }
    }, QUIESCE_POLL_MS);
    return () => clearInterval(iv);
  }, [config?.onboardingComplete]);

  // 3) Wake agents holding unread inbox messages. The assistant is send-only
  //    (it never receives inbox mail), so it's excluded.
  //
  //    QUEUES the nudge rather than typing it. This loop used to write straight
  //    into the terminal, which made it the one automatic writer that could land
  //    on top of whatever the user was typing — its text fused onto the user's
  //    half-written line and the pair got submitted as one garbled prompt. Going
  //    through the queue means effect #4 owns every decision about when a
  //    terminal may be typed into: idle, off cooldown, past boot grace, delivery
  //    not paused, and no user draft in the way. One gate, one place, and this
  //    loop stops needing prompt logic of its own. /compact (effect #6) has
  //    always worked this way.
  useEffect(() => {
    if (!config?.onboardingComplete) return;
    const iv = setInterval(async () => {
      const agents = useStore.getState().agents.filter((a) => a.ptyId);
      // One batched mode read for the whole tick (card 1896), not one main-thread read per agent.
      const modes: Record<string, string> = agents.length ? await window.cth.hiveWakeModes(agents.map((a) => a.id)).catch(() => ({})) : {};
      for (const a of agents) {
        try {
          // An agent that ACKed closing time is not woken at all; its ids stay
          // unseen so they are announced once closing time ends.
          const mode = (modes[a.id] ?? 'normal') as 'normal' | 'closing' | 'skip';
          if (mode === 'skip') continue;
          if (mode === 'normal' && nudgedClosing.current.delete(a.id)) {
            delete nudged.current[a.id];
            if (a.isGod) bossInboxBatch.current = new BossInboxBatch();
          }
          const inbox = await window.cth.hiveInbox(a.id);
          // Nudge on any id we have not nudged for yet (#130's per-id Set).
          // Draining shrinks the set and introduces nothing new, so this POLL
          // stays quiet; a genuinely new message fires regardless of how its id
          // happens to sort.
          //
          // That reasoning covers the poll only — it does NOT survive the gap
          // between enqueue and delivery, which is why the nudge carries an
          // 'inbox-nonempty' precondition that the drain re-checks before typing.
          // Without it: mail lands and queues a nudge, the already-awake agent
          // drains the whole inbox in that same turn, and the nudge is typed into
          // an empty inbox afterwards — a wasted turn, and the most expensive one
          // on the floor when the agent is god.
          const seen = nudged.current[a.id] ?? (nudged.current[a.id] = new Set());
          const batch = a.isGod ? bossInboxBatch.current.inspect(inbox, Date.now(), bossInboxConfig.current, { closing: mode === 'closing' }) : undefined;
          const fresh = batch ? (batch.due ? inbox.filter((m) => batch.ids.includes(m.id)) : [])
            : inbox.filter((m) => m.id && !seen.has(m.id) && !isProgressOnly(m));
          if (fresh.length) {
            // Name the ids: the nudge is queued now and typed whenever the agent
            // next goes idle, so it can arrive long after the agent drained and
            // filed this very mail. Carrying the ids is what lets it tell
            // "already handled" from "woken for nothing". The queue keeps only
            // one nudge pending per agent (see enqueueMessage), so a suppressed
            // copy's ids stay unnamed — hence the text points at the pending
            // inbox as the authority rather than at the list.
            useStore.getState().enqueueMessage(
              a.id,
              inboxNudgeText(fresh.map((m) => m.id), a.isGod ? 'boss' : 'worker', mode === 'closing'),
              { precondition: 'inbox-nonempty' }
            );
            if (!a.isGod) for (const m of fresh) seen.add(m.id);
            if (mode === 'closing') nudgedClosing.current.add(a.id);
          }
        } catch { /* ignore */ }
      }
    }, 4000);
    return () => clearInterval(iv);
  }, [config?.onboardingComplete]);

  // 3a) Wake DORMANT agents. App launch spawns only the Boss; every other roster
  //     agent sits on the restorable list with no PTY until it has work: a
  //     todo/doing card assigned to it, or unread mail that is not a broadcast
  //     (shared/dormantWake.ts). Blocked cards never wake it. The Boss can also
  //     wake one by id through wake-requests/, which main validates and hands over
  //     here on the same poll, so a request filed before this window was ready
  //     still lands.
  //     Both go through wakeDormantAgent, which keeps the restore path's spawn
  //     recipe and worktree handling and refuses a second spawn of the same agent.
  //     Paused during closing time, so mail sent while the floor shuts down does
  //     not start agents that would only be told to stop.
  useEffect(() => {
    if (!config?.onboardingComplete) return;
    let closing = false;
    const offClosing = window.cth.onClosingTime?.((ev) => {
      // 'timeout' is still closing time (the human is asked whether to force quit).
      closing = ev.phase !== 'cancelled';
    });
    const iv = setInterval(async () => {
      if (closing) return;
      const requests = await window.cth.hiveTakeWakeRequests().catch(() => []);
      // Main keeps each reason for that agent's start prompt.
      // Main's PTY list, not this window's terminal, says whether a session is live.
      const livePtyIds = requests.length ? (await window.cth.listPtys().catch(() => null))?.map((p) => p.id) : [];
      for (const r of requests) {
        if (!livePtyIds) {
          void window.cth.hiveWakeRequestFailed?.(r.id, 'could not read the live session list').catch(() => {});
          continue;
        }
        const st = useStore.getState();
        const floorPtyId = st.agents.find((x) => x.id === r.id)?.ptyId;
        const plan = wakeRequestPlan({ floorPtyId, livePtyIds, restorable: st.restorableAgents.some((x) => x.id === r.id) });
        if ('refuse' in plan) {
          console.log('[dormant] wake request failed for', r.id, plan.refuse);
          void window.cth.hiveWakeRequestFailed?.(r.id, plan.refuse).catch(() => {});
          continue;
        }
        if (plan.sleepFirst && floorPtyId) {
          disposeTerminal(floorPtyId);
          useStore.getState().sleepAgent(r.id, { ptyId: floorPtyId });
        }
        wakeDormantAgent(r.id, config, true);
      }
      await seatDispatcher(config);
      const dormant = useStore.getState().restorableAgents.filter((a) => !a.isGod && !a.isAssistant && !limitWaits.current[a.id]);
      if (!dormant.length) return;
      try {
        const tasks = tasksOf(await window.cth.hiveTasks());
        const due: Array<{ a: (typeof dormant)[number]; why: NonNullable<ReturnType<typeof dormantWakeReason>> }> = [];
        for (const a of dormant) {
          const inbox = await window.cth.hiveInbox(a.id).catch(() => []);
          const why = dormantWakeReason(a.id, tasks, inbox);
          if (why) due.push({ a, why });
        }
        // Main is authoritative: this window may have missed the closing-time event. One batched read for the due agents (card 1896).
        const modes: Record<string, string> = due.length ? await window.cth.hiveDormantWakeModes(due.map((d) => d.a.id)).catch(() => ({})) : {};
        for (const { a, why } of due) {
          if ((modes[a.id] ?? 'normal') !== 'normal') continue;
          const claim = why.messageIds.length ? undefined : await window.cth.hivePoolClaim(a.id);
          if (wakeDormantAgent(a.id, config, false, claim)) {
            console.log('[dormant] waking', a.id, why);
          }
        }
      } catch { /* hive not ready yet; retry next tick */ }
    }, 5000);
    // A new card: main closes the worker about to start one and it wakes at once, so
    // the card starts in a fresh session on the engine the balancer picks. It stays on
    // the floor through the swap. Pending human input keeps the old session up; its
    // refusal schedules a retry, then a guarded reminder if it still cannot close.
    // A crashed worker goes back to sleep so its next card or mail restarts it; main holds
    // automatic wakes through a backoff (hiveWakeMode) and stops them after repeated crashes.
    const offCrashed = window.cth.onHiveAgentCrashed?.(({ agentId, ptyId }) => {
      const a = useStore.getState().agents.find((x) => x.id === agentId);
      if (!a || a.isGod || a.isAssistant || a.ptyId !== ptyId) return;
      disposeTerminal(ptyId);
      useStore.getState().sleepAgent(agentId);
      console.log('[dormant] crashed, asleep until its next work', agentId);
    });
    // Main ended a session the dormant way (limit switch, model check, card close): the
    // floor follows, keyed to that session so a newer one is never put to sleep.
    const offDormant = window.cth.onHiveAgentDormant?.(({ agentId, ptyId }) => {
      const a = useStore.getState().agents.find((x) => x.id === agentId);
      if (!a || a.isGod || a.isAssistant || a.ptyId !== ptyId) return;
      disposeTerminal(ptyId);
      useStore.getState().sleepAgent(agentId, { ptyId });
      console.log('[dormant] session closed, asleep until its next work', agentId);
    });
    const offCardClose = window.cth.onHiveCardCloseDue?.(async ({ agentId }) => {
      const refuse = (reason: string): void => { void window.cth.hiveCardCloseRefuse(agentId, reason).catch(() => {}); };
      if (closing) { refuse('closing-time'); return; }
      const s = useStore.getState();
      const a = s.agents.find((x) => x.id === agentId);
      if (!a) { refuse('missing-agent'); return; }
      if (!a.ptyId) { refuse('missing-pty'); return; }
      if (a.isGod || a.isAssistant) { refuse('boss-or-assistant'); return; }
      if (a.keepRunning) { refuse('keep-running'); return; }
      if (!a.cwd) { refuse('missing-cwd'); return; }
      if (s.messageQueues[a.id]?.length) { refuse('queued-message'); return; }
      if (s.drafts[a.id]?.trim()) { refuse('draft'); return; }
      const res = await window.cth.hiveCardClose(a.id).catch(() => ({ ok: false, wake: false }));
      if (!res.ok) return;
      disposeTerminal(a.ptyId);
      useStore.getState().sleepAgent(a.id, { rewaking: res.wake === true });
      if (res.wake) wakeDormantAgent(a.id, config, true);
      console.log('[dormant] closed at card boundary', a.id);
    });
    const offIdlePark = window.cth.onHiveIdleParkDue?.(async ({ agentId }) => {
      const s = useStore.getState();
      const a = s.agents.find((x) => x.id === agentId);
      const refuse = !a?.ptyId || a.isGod || a.isAssistant || !!a.keepRunning
        || !!s.messageQueues[agentId]?.length || !!s.drafts[agentId]?.trim();
      const ok = await window.cth.hiveIdlePark(agentId, refuse).catch(() => false);
      if (!ok || !a?.ptyId) return;
      disposeTerminal(a.ptyId);
      useStore.getState().sleepAgent(a.id);
      console.log('[dormant] asleep for closing time', a.id);
    });
    // A usage limit: main wrote the handoff and found another engine with room. The
    // worker sleeps and wakes at once, so its fresh start balances onto that engine
    // and reads the handoff; the Boss is respawned through effect #1 the same way.
    const offLimit = window.cth.onHiveLimitSwitchDue?.(async ({ agentId }) => {
      if (closing) return;
      const a = useStore.getState().agents.find((x) => x.id === agentId);
      if (!a?.ptyId) return;
      const res = await window.cth.hiveLimitSwitch(a.id).catch(() => ({ ok: false, wake: false }));
      if (!res.ok) return;
      disposeTerminal(a.ptyId);
      if (a.isGod) {
        useStore.getState().removeAgent(a.id);
        setGodEpoch((n) => n + 1);
      } else {
        useStore.getState().sleepAgent(a.id);
        // A cancelled restart closed the session dormant; its next card or mail wakes it.
        if (res.wake !== false) wakeDormantAgent(a.id, config, true);
      }
      console.log('[limit] switched', a.id);
    });
    // The Boss CLI died with no boot or limit switch to replace it: effect #1 starts a fresh one.
    const offBossRespawn = window.cth.onHiveBossRespawnDue?.(async () => {
      if (closing || godSpawning.current) return;
      const live = await window.cth.listPtys().catch(() => null);
      if (closing || !live || live.some((p) => p.id === GOD_PTY) || godSpawning.current) return;
      disposeTerminal(GOD_PTY);
      useStore.getState().removeAgent(GOD_ID);
      setGodEpoch((n) => n + 1);
      console.log('[boss] respawning, no live session');
    });
    // The Boss restarted a hung agent: main killed its process tree, so only the card
    // moves to the restorable list and wakes, balancing onto the model main stored.
    const offRestart = window.cth.onHiveAgentRestartDue?.(({ agentId, isGod }) => {
      if (closing || isGod) return;
      const a = useStore.getState().agents.find((x) => x.id === agentId);
      if (a?.ptyId) disposeTerminal(a.ptyId);
      if (a) useStore.getState().sleepAgent(a.id);
      wakeDormantAgent(agentId, config, true);
      console.log('[restart] woke', agentId);
    });
    const offResume = window.cth.onHiveLimitResume?.(({ agentId, text }) => {
      const ptyId = useStore.getState().agents.find((x) => x.id === agentId)?.ptyId;
      if (ptyId) useStore.getState().enqueueMessage(agentId, text, { forPtyId: ptyId });
    });
    const offTodo = window.cth.onHiveTodoNudge?.(({ agentId, text }) => {
      useStore.getState().enqueueMessage(agentId, text);
    });
    const offCompactResume = window.cth.onHiveCompactResume?.(({ agentId, text }) => {
      useStore.getState().enqueueMessage(agentId, text);
    });
    return () => { clearInterval(iv); offClosing?.(); offCardClose?.(); offIdlePark?.(); offCrashed?.(); offDormant?.(); offLimit?.(); offBossRespawn?.(); offRestart?.(); offResume?.(); offTodo?.(); offCompactResume?.(); };
  }, [config?.onboardingComplete]);

  // 3c) Track the agents held at a spent usage limit, and say so on a live one's card.
  useEffect(() => {
    if (!config?.onboardingComplete) return;
    const labelled = new Set<string>();
    const apply = (waits: LimitWaits): void => {
      limitWaits.current = waits;
      const { agents, updateAgent } = useStore.getState();
      for (const a of agents) {
        const w = waits[a.id];
        if (w) {
          const time = w.resetAtMs ? new Date(w.resetAtMs).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : '';
          updateAgent(a.id, {
            action: w.reason ?? (time
              ? i18n.t('agentControl.limitWaitingUntil', { provider: w.provider, time })
              : i18n.t('agentControl.limitWaiting', { provider: w.provider }))
          });
          labelled.add(a.id);
        } else if (labelled.delete(a.id)) {
          updateAgent(a.id, { action: 'idle' });
        }
      }
      useStore.setState((s) => {
        let changed = false;
        const restorableAgents = s.restorableAgents.map((a) => {
          const reason = waits[a.id]?.reason;
          if (!reason && !labelled.delete(a.id)) return a;
          if (reason) labelled.add(a.id);
          const action = reason ?? 'idle';
          if (action === a.action) return a;
          changed = true;
          return { ...a, action };
        });
        return changed ? { restorableAgents } : s;
      });
    };
    void window.cth.hiveLimitWaits?.().then(apply).catch(() => { /* main not ready */ });
    return window.cth.onHiveLimitWaits?.(apply);
  }, [config?.onboardingComplete]);

  // 3b) Seed a fresh "type-into-tui" worker (Crush) with the hive protocol. Its
  //     bare TUI rejects a positional seed (Cobra reads it as a subcommand →
  //     `Unknown command`), so the main process spawns it bare and hands the
  //     protocol back as `seedPrompt`; we TYPE it as the worker's first turn after a
  //     boot-grace (TUI finished painting), ONCE per agent. Routed through the SAME
  //     per-pty submit chain + boot-grace as the inbox-wake nudge so the seed and a
  //     nudge can never jam onto one line. (god-as-Crush is seeded in its own boot
  //     sequence above; this covers workers.) (ondev-b)
  useEffect(() => {
    if (!config?.onboardingComplete) return;
    const iv = setInterval(() => {
      const { agents, updateAgent } = useStore.getState();
      for (const a of agents) {
        if (!a.ptyId || a.isGod || !a.seedPrompt || seeded.current.has(a.id)) continue;
        seeded.current.add(a.id);
        const ptyId = a.ptyId;
        const seed = a.seedPrompt;
        // Hold the nudge/quiesce typers off this agent until the seed lands + settles.
        bootGraceUntil.current[a.id] = Date.now() + BOOT_GRACE_MS;
        // Clear the record now so it isn't re-seen (the ref also guards) or persisted.
        updateAgent(a.id, { seedPrompt: undefined });
        setTimeout(() => {
          // Permission-prompt safety (#5): if the worker surfaced an approval /
          // needs-human prompt while its TUI booted ('waiting'/'blocked'), the
          // seed's trailing Enter would confirm it. Put the seed back and let a
          // later tick retry once the prompt clears; if the agent vanished
          // (killed mid-boot), don't type into its orphaned pty at all.
          const live = useStore.getState().agents.find((x) => x.id === a.id);
          if (!live) return;
          if (live.status === 'waiting' || live.status === 'blocked') {
            seeded.current.delete(a.id);
            useStore.getState().updateAgent(a.id, { seedPrompt: seed });
            return;
          }
          submitToPty(
            ptyId,
            seed,
            inferAgentProvider(live.command, live.provider)
          )
            .catch(() => { /* pty may have died */ });
        }, SEED_BOOT_MS);
      }
    }, 1500);
    return () => clearInterval(iv);
  }, [config?.onboardingComplete]);

  // Every hold transition goes to log.jsonl, so a stalled queue names its gate.
  useEffect(() => {
    let prev = useStore.getState().queueHolds;
    return useStore.subscribe((state) => {
      const next = state.queueHolds;
      if (next === prev) return;
      const changes = queueHoldChanges(prev, next);
      prev = next;
      const now = Date.now();
      for (const { agentId, hold } of changes) {
        const agent = state.agents.find((a) => a.id === agentId);
        const quietMs = agent?.ptyId ? ptyQuietMs(agent.ptyId, now) : null;
        void window.cth.hiveQueueHold(agentId, hold, {
          status: agent?.status,
          quietMs: quietMs ?? undefined,
          queued: state.messageQueues[agentId]?.length ?? 0
        }).catch(() => { /* logging only */ });
      }
    });
  }, []);

  // 4) Drain each agent's queued messages to its terminal, one at a time, the
  //    moment the agent goes idle. This is what lets the user keep sending
  //    messages while the agent's "cloud terminal" is mid-run: the messages
  //    park in the store and get typed in (and submitted) as soon as it's free.
  useEffect(() => {
    if (!config?.onboardingComplete) return;
    const FLUSH_COOLDOWN_MS = 4500;
    // A message that fails this many PTY writes (dead/crashed pty that the store
    // still thinks is idle) is dropped WITH a console.warn — bounded so the drain
    // never spins forever on a corpse, loud so the loss is diagnosable. (#113)
    const MAX_SEND_ATTEMPTS = 3;
    const inFlight = new Set<string>();
    const sendFailures: Record<string, number> = {};
    let bossCompactDue: BossCodexCompactDue | undefined;

    // Send the front of `srcId`'s queue into `target`'s pty (verbatim or wrapped),
    // gated on the target being idle, free of interactive menus, and off
    // cooldown. The queue item is acknowledged only after BOTH PTY writes
    // succeed; failures stay visible and retry automatically (bounded by
    // MAX_SEND_ATTEMPTS so the drain never spins forever on a corpse).
    const dispatchHead = async (
      srcId: string,
      target: Agent | undefined,
      wrap?: (m: QueuedMessage) => string
    ): Promise<{ sent: boolean; message?: QueuedMessage }> => {
      const { messageQueues, removeQueuedMessage, setQueueHold } = useStore.getState();
      const dropQueuedMessage = (msgId: string): void => {
        removeQueuedMessage(srcId, msgId);
        if (!target?.isGod && !(useStore.getState().messageQueues[srcId]?.length)) {
          void window.cth.hiveQueueCleared?.(srcId).catch(() => {});
        }
      };
      const next = messageQueues[srcId]?.[0];
      if (!next || !target?.ptyId) return { sent: false };
      const held = (hold: QueueHold): { sent: false } => { setQueueHold(target.id, hold); return { sent: false }; };
      const now = Date.now();
      turnGate.current.sample(target, now);
      // Idle, or breaker-pinned with a terminal that has genuinely gone quiet.
      // This gate is a don't-type-mid-stream safety check, so `manual` does NOT
      // bypass it — "send now" releases the auto-delivery PAUSE below, not this.
      if (!canDeliverToAgent(target.status, ptyQuietMs(target.ptyId, now), QUIESCE_IDLE_MS)) return held('busy');
      const control = await window.cth.controlSnapshot(target.id);
      // The pause gate holds everything EXCEPT messages the user explicitly
      // released with "send now" (m.manual) — otherwise a paused floor leaves
      // the queue with no escape hatch at all. Idle/draft/picker safety below
      // still applies to manual messages; only the pause is bypassed.
      // An interrupt typing its prompt holds even a manual send: its message goes first.
      const controlHold = queueHoldReason(control, !!next.manual);
      if (controlHold) return held(controlHold);
      // Its provider would only refuse it; main sends one "continue" after the reset.
      if (deliveryHeldByLimit(limitWaits.current, target.id, next.manual)) return held('limit');
      // Hold queued messages until the target finishes its boot sequence.
      if ((bootGraceUntil.current[target.id] ?? 0) >= now) return held('boot');
      // The user owns the prompt: a draft they are writing, or a menu they
      // opened, holds delivery. Both blocks expire after half an hour, and when
      // one does we simply type after whatever is there — automation never
      // erases the user's text and never closes the user's menu.
      const block = terminalAutomationBlockFor(target.ptyId, now);
      if (block) return held(block);
      if (now - (lastFlush.current[target.id] ?? 0) < FLUSH_COOLDOWN_MS) return held('cooldown');
      // A nudge only reads idle until its turn starts: nothing is typed behind it until that turn has run.
      if (turnGate.current.holdFor(target.id, now)) return held('turn');
      // Last gate before we type: re-check the message's delivery-time
      // precondition. A queue item is decided at enqueue time and delivered an
      // arbitrary interval later, and the inbox nudge is only worth sending if
      // there is still something in the inbox — the agent routinely drains it in
      // the very turn the nudge was queued from. Stale ones are DROPPED, not
      // deferred, so they cannot park at the queue head and starve the rest.
      if (checkSession(next, target.ptyId) === 'drop' || await checkPrecondition(next, () => window.cth.hiveInbox(srcId)) === 'drop') {
        dropQueuedMessage(next.id);
        return { sent: false };
      }
      // A nudge queued before closing time started (or ended) carries the wrong
      // text, and one for a worker that has since ACKed must not wake it.
      let text = next.instruction ?? next.text;
      if (!(await allowCompactionDelivery(text, target.id, window.cth.hiveCanCompact))) {
        return held('busy');
      }
      let bossNudgeIds: string[] | undefined;
      // Card 2396: the digest lines this nudge types; main removes them only once the nudge is acknowledged.
      let bossDigestShown: string[] = [];
      let bossDigest: string[] = [];
      if (isInboxNudge(next.text) || isWorkStartPrompt(next.text)) {
        const mode = await window.cth.hiveWakeMode(target.id).catch(() => 'normal' as const);
        const pending = target.isGod && isInboxNudge(next.text) || mode === 'closing'
          ? await window.cth.hiveInbox(srcId) : [];
        if (target.isGod && isInboxNudge(next.text) && mode !== 'skip') {
          const batch = bossInboxBatch.current.inspect(pending, Date.now(), bossInboxConfig.current, { closing: mode === 'closing' });
          if (!batch.due) {
            dropQueuedMessage(next.id);
            return held('bossBatch');
          }
          bossNudgeIds = batch.ids;
          // Card 2396: the FYI mail the harness filed for the Boss rides this nudge as digest lines.
          const digest = await window.cth.hiveBossDigest().catch(() => [] as string[]);
          bossDigest = digest;
          text = inboxNudgeText(batch.ids, 'boss', mode === 'closing', digest);
          bossDigestShown = digest; // drained, not typed: the nudge carries no FYI block
        }
        const ids = pending.map((m) => m.id).filter(Boolean);
        const resolved = nudgeForWakeMode(text, mode, ids, target.isGod ? 'boss' : 'worker');
        if (resolved === null) {
          dropQueuedMessage(next.id);
          delete nudged.current[target.id];
          console.log('[closing-time] dropped queued', isInboxNudge(next.text) ? 'inbox nudge for acked' : 'work prompt for', target.id);
          return { sent: false };
        }
        // A rebuilt nudge no longer carries the digest lines, so none are taken.
        if (resolved !== text) bossDigestShown = [];
        text = resolved;
        // A worker whose session drifted off its allowed models is closed instead, and
        // its mail wakes it fresh on one; the fresh session reads its inbox itself.
        if (!target.isGod) {
          const check = await window.cth.hiveModelCheck(target.id).catch(() => ({ closed: false }));
          if (check.closed) {
            dropQueuedMessage(next.id);
            delete nudged.current[target.id];
            return { sent: false };
          }
        }
      }
      // Card snip-20261207-151431: name only the ids no earlier nudge (watchdog or renderer)
      // or the session's start message named; with none left, this nudge is a repeat.
      let claimedNudge: { ids: string[]; closing: boolean } | undefined;
      if (isInboxNudge(next.text) && !wrap) {
        const closing = (await window.cth.hiveWakeMode(target.id).catch(() => 'normal' as const)) === 'closing';
        const ids = bossNudgeIds ?? liveWakeIds(await window.cth.hiveInbox(srcId));
        if (useStore.getState().messageQueues[srcId]?.[0]?.id !== next.id) return { sent: false };
        const claimed = await window.cth.hiveClaimNudgeIds(target.id, ids, closing).catch(() => ids);
        if (!claimed.length) {
          dropQueuedMessage(next.id);
          if (bossNudgeIds) bossInboxBatch.current.acknowledge(bossNudgeIds);
          console.log('[queue-drain] dropped repeat inbox nudge for', target.id);
          return { sent: false };
        }
        claimedNudge = { ids: claimed, closing };
        if (claimed.length !== ids.length) {
          text = inboxNudgeText(claimed, target.isGod ? 'boss' : 'worker', closing, bossDigest);
          bossDigestShown = target.isGod ? bossDigest : [];
        }
      }
      // The awaits above can outlast a whole delivery: if the head moved on,
      // `next` was already typed or removed and must not be typed again.
      if (useStore.getState().messageQueues[srcId]?.[0]?.id !== next.id) {
        releaseClaimedNudge(target.id, claimedNudge);
        return { sent: false };
      }
      lastFlush.current[target.id] = now;
      const sent = await deliverWithAcknowledgement(
        // `instruction` (when present) is the authoritative text to type into
        // the PTY; UI/card surfaces continue to show the readable `text`.
        () => submitToPty(
          target.ptyId!,
          wrap ? wrap(next) : text,
          inferAgentProvider(target.command, target.provider)
        ),
        () => {
          // Stamped in the same step the nudge leaves the queue: a human message that joined
          // behind it mid-write is head from this instant, and must already see the turn gate.
          turnGate.current.delivered(target.id, next.text, Date.now());
          dropQueuedMessage(next.id);
          // Zero the gauge on a DELIVERED /clear — the new session's context
          // isn't known until statusLine fires after the first post-clear
          // response, so leaving it at the old value shows a stale-full bar.
          if (next.text.trim().toLowerCase() === '/clear') {
            useStore.getState().updateAgent(target.id, {
              contextTokens: 0,
              contextLimit: undefined,
              progress: 0
            });
          }
        }
      );
      if (!sent) releaseClaimedNudge(target.id, claimedNudge);
      if (sent) {
        setQueueHold(target.id, undefined);
        if (bossNudgeIds) {
          bossInboxBatch.current.acknowledge(bossNudgeIds);
          void window.cth.hiveBossNudgeDelivered(target.id, bossNudgeIds).catch(console.error);
          if (bossDigestShown.length && !wrap) void window.cth.hiveBossDigestDelivered(bossDigestShown).catch(console.error);
        }
        delete sendFailures[next.id];
        return { sent: true, message: next };
      }
      // Failed write (dead/crashed pty the store still thinks is idle): retry
      // on the next cooldown-spaced flush, but only MAX_SEND_ATTEMPTS times —
      // then drop LOUDLY so the loss is diagnosable. (#113/#36)
      const attempts = (sendFailures[next.id] ?? 0) + 1;
      sendFailures[next.id] = attempts;
      if (attempts >= MAX_SEND_ATTEMPTS) {
        delete sendFailures[next.id];
        dropQueuedMessage(next.id);
        console.warn(
          `[queue-drain] dropping message ${next.id} for ${target.id} after ${attempts} failed pty writes ` +
          `("${next.text.slice(0, 80)}${next.text.length > 80 ? '…' : ''}")`
        );
      }
      return { sent: false };
    };

    // One dispatch per target at a time, claimed before the first await. The
    // flush fires on every store change; unclaimed, a second dispatch starts
    // while the first sits in its IPC gates and types the same head again.
    const dispatch = async (
      srcId: string,
      target: Agent | undefined,
      wrap?: (m: QueuedMessage) => string
    ): Promise<{ sent: boolean; message?: QueuedMessage }> =>
      (target && await runExclusive(inFlight, target.id, () => dispatchHead(srcId, target, wrap))) ?? { sent: false };

    // Promote a genuine Slack-origin work item to a stamped kanban card the first
    // time it's dispatched to the office. The card carries slack:{channel,thread_ts}
    // (origin thread) so the main-process done-observer can post its one summary
    // reply in-thread once the card later reaches 'done'. ADDITIVE + idempotent +
    // best-effort: a failure here never affects the dispatch that already happened,
    // and only dispatched work items land here (slash commands/acks never do).
    type SlackTaskCard = Parameters<typeof window.cth.hiveAddTask>[0];
    const ensureSlackCard = async (m: QueuedMessage): Promise<void> => {
      const slack = m.slack;
      if (!slack) return;
      try {
        const raw = await window.cth.hiveTasks();
        const existing: SlackTaskCard[] =
          raw && typeof raw === 'object' && Array.isArray((raw as { tasks?: unknown }).tasks)
            ? (raw as { tasks: SlackTaskCard[] }).tasks
            : [];
        const id = `slack-${slack.thread_ts}-${m.id}`;
        if (existing.some((t) => t.id === id)) return; // already promoted — no dup
        const title = m.text.length > 80 ? `${m.text.slice(0, 79)}…` : m.text;
        const card: SlackTaskCard = {
          id,
          title,
          description: m.text,
          status: 'todo',
          dependsOn: [],
          priority: DEFAULT_PRIORITY,
          createdAt: new Date().toISOString(),
          slack
        };
        await window.cth.hiveAddTask(card);
      } catch { /* best-effort: card promotion must never sink dispatch */ }
    };

    const flush = () => {
      const { agents, messageQueues } = useStore.getState();
      const byId = (id: string) => agents.find((a) => a.id === id);
      const now = Date.now();

      for (const a of agents) {
        turnGate.current.sample(a, now);
        // Same gate as dispatch() — this pre-filter runs first, so relaxing only
        // the one inside dispatch would have changed nothing.
        if (!a.ptyId || !canDeliverToAgent(a.status, ptyQuietMs(a.ptyId, now), QUIESCE_IDLE_MS)) continue;
        if (!messageQueues[a.id]?.length) {
          const offer = bossCompactDue;
          if (offer?.agentId !== a.id || offer.ptyId !== a.ptyId || now >= offer.expiresAt || !a.isGod || a.status !== 'idle'
              || inferAgentProvider(a.command, a.provider) !== 'codex'
              || deliveryHeldByLimit(limitWaits.current, a.id, false)
              || (bootGraceUntil.current[a.id] ?? 0) >= now
              || terminalAutomationBlockFor(a.ptyId, now, true)
              || now - (lastFlush.current[a.id] ?? 0) < FLUSH_COOLDOWN_MS) continue;
          void runExclusive(inFlight, a.id, async () => {
            bossCompactDue = undefined;
            lastFlush.current[a.id] = now;
            await window.cth.hiveBossCodexCompact(offer.offerId);
          }).catch(console.error);
          continue;
        }
                void dispatch(a.id, a).then(({ sent, message }) => {
          if (sent && message?.slack) void ensureSlackCard(message);
          // Write the compact latch only once delivery genuinely happened — see
          // the comment in fire() above.
          if (sent && message?.compactUsed !== undefined) {
            lastCompactUsed.current[a.id] = message.compactUsed;
          }
        });
      }
    };

    // Run on every store change (status flips, new queue items) — debounced so a
    // burst of pty-stream updates coalesces — plus a periodic backstop.
    let debounce: ReturnType<typeof setTimeout> | null = null;
    const schedule = () => {
      if (debounce) return;
      debounce = setTimeout(() => { debounce = null; flush(); }, 200);
    };
    const unsub = useStore.subscribe(schedule);
    const offCompact = window.cth.onBossCodexCompactDue((offer) => {
      bossCompactDue = offer;
      schedule();
    });
    const iv = setInterval(flush, 3000);
    schedule();
    return () => { unsub(); offCompact(); if (debounce) clearTimeout(debounce); clearInterval(iv); };
  }, [config?.onboardingComplete]);

  // 5) Pipe inbound Slack messages into Michael's queue. The main-process Slack
  //    webhook server pushes each verified message here via IPC; enqueueing to
  //    GOD_ID lands it in Michael's queue exactly as if the user had typed it
  //    into the composer — effect #4 above then drains it to his PTY.
  //    We immediately ack in the triggering thread and stash the thread coords
  //    so the office can post its summary back later.
  useEffect(() => {
    if (!config?.onboardingComplete) return;
    return window.cth.onSlackMessage((msg) => {
      const hasFiles = Array.isArray(msg.files) && msg.files.length > 0;
      if (!msg?.text?.trim() && !hasFiles) return;
      let text = msg.text.trim();
      // Append local file paths so the agent (Claude Code) can Read them directly.
      if (hasFiles) {
        const fileLines = msg.files!.map((f) => `- ${f.path} (${f.name})`).join('\n');
        text = text ? `${text}\n\nAttached files:\n${fileLines}` : `Attached files:\n${fileLines}`;
      }
      const slack = { channel: msg.channel, thread_ts: msg.thread_ts };
      // `text` (raw user request + any attachment lines) drives the human-facing
      // kanban card title/description. The autonomy preamble — supplied verbatim
      // by main, the authoritative source — is prepended ONLY to god's working
      // instruction (what gets typed into his PTY), so the board stays readable
      // while every Slack-origin god-session runs under the autonomy policy. When
      // main sends no preamble (older build), god just gets the raw text.
      const instruction = msg.autonomyPreamble ? `${msg.autonomyPreamble}${text}` : undefined;
      useStore.getState().enqueueMessage(GOD_ID, text, { slack, instruction });
      // Immediate "queued" acknowledgement in the originating Slack thread.
      void window.cth.slackReply({
        channel: msg.channel,
        thread_ts: msg.thread_ts,
        text: ':hourglass_flowing_sand: *Received.* Your request has been queued — the team is on it and will reply here when done.'
      });
    });
  }, [config?.onboardingComplete]);

  // 5b) Pipe hive tasks addressed to non-Claude agents (e.g. Codex) into their
  //     terminal queues. When main routes a message to a non-claude provider it
  //     emits 'hive:enqueueToAgent' instead of bouncing; we enqueue the raw
  //     task text here so effect #4 types it into the REPL when the agent idles.
  //     No inbox nudge, no /compact — just the verbatim subject+body text.
  useEffect(() => {
    if (!config?.onboardingComplete) return;
    return window.cth.onHiveEnqueue?.((msg) => {
      if (!msg?.targetId || !msg?.text?.trim()) return;
      useStore.getState().enqueueMessage(msg.targetId, msg.text.trim());
    });
  }, [config?.onboardingComplete]);

  // 5b) MAIN-initiated roster changes (rt-5 voice spawn/kill). The renderer store is
  //     only mutated by renderer-initiated hires (AddAgentModal); a voice hire/kill
  //     runs in MAIN (spawnAgentCore / teardownPty, owner=null) and would otherwise
  //     be invisible on the floor. Main broadcasts; we build/archive the card here.
  useEffect(() => {
    if (!config?.onboardingComplete) return;
    const offSpawn = window.cth.onHiveAgentSpawned?.((rec) => {
      if (!rec?.id) return;
      // addAgent is idempotent, but bail early if the renderer already carded it.
      if (useStore.getState().agents.some((a) => a.id === rec.id)) return;
      // An explicit character wins; otherwise infer it from the name, which is
      // what makes "spawn one called Meredith" land on the Meredith avatar with
      // nothing else asked for. The explicit field covers what inference cannot
      // express: an agent named something else that should still look like a
      // particular character. Unknown values fall through to the inference rather
      // than breaking the card.
      const cast = activeCast();
      const castMember = (q?: string) =>
        q ? cast.members.find((m) => m.name === q || m.displayName.toLowerCase() === q)?.name : undefined;
      const character =
        castMember(rec.character?.trim().toLowerCase()) ??
        castMember((rec.name || rec.id).toLowerCase()) ??
        cast.defaultCharacter;
      // Accent is otherwise hashed from the worker id, which is stable but not
      // choosable. An unrecognised accent keeps the hash.
      const askedAccent = SPAWN_ACCENTS.find((a) => a === rec.accent?.trim().toLowerCase());
      let h = 0;
      for (const ch of rec.id) h = (h + ch.charCodeAt(0)) % SPAWN_ACCENTS.length;
      const project = (rec.cwd || '').split(/[\\/]/).filter(Boolean).pop() || 'hive';
      const agent: Agent = {
        id: rec.id,
        name: rec.name || rec.id,
        character,
        accent: askedAccent ?? SPAWN_ACCENTS[h],
        description: rec.role || 'a fresh harness',
        project,
        tmuxTarget: '',
        cwd: rec.cwd,
        status: 'idle',
        action: 'starting up',
        progress: 0,
        currentStation: 'desk',
        ptyId: rec.id,
        command: rec.command,
        provider: rec.provider as Agent['provider'],
        isGod: false,
        recentTextTs: Date.now()
      };
      useStore.getState().addAgent(agent);
    });
    const offArchive = window.cth.onHiveAgentArchived?.((e) => {
      if (e?.id) useStore.getState().archiveAgent(e.id);
    });
    const offUnarchive = window.cth.onHiveAgentUnarchived?.((e) => {
      if (e?.id) useStore.getState().reopenArchivedAgent(e.id, e.entry && castedUnarchiveEntry(e.id, e.entry));
    });
    const offAgentConfig = window.cth.onHiveAgentConfigChanged?.((e) => {
      if (!Array.isArray(e?.patches)) return;
      const { updateAgent } = useStore.getState();
      for (const p of e.patches) {
        if (!p?.id) continue;
        updateAgent(p.id, {
          ...(p.tier ? { tier: p.tier } : {}),
          ...(p.pin !== undefined ? { pin: p.pin ?? undefined } : {}),
          ...(p.engineChanged ? { provider: p.provider, model: p.model, ...(p.command ? { command: p.command } : {}) } : {})
        });
      }
    });
    return () => { offSpawn?.(); offArchive?.(); offUnarchive?.(); offAgentConfig?.(); };
  }, [config?.onboardingComplete]);

  // 6) CONTEXT TRIGGERS (compact / clear). Main decides WHEN — cadence, and which
  //    half of the rule fired — and pushes `{action, rule}`; this decides WHO, then
  //    queues the provider's own command so the drain (#4) delivers it only at an
  //    idle prompt, never jamming a working terminal.
  //
  //    Dedupe generalises to both actions: keyed on the command's own verb, so a
  //    queued `/compact` blocks a second compact without blocking a `/clear`.
  useEffect(() => {
    if (!config?.onboardingComplete) return;

    const fire = async (action: 'compact' | 'clear', rule: ContextRule, targetAgentId?: string, legacy = false): Promise<void> => {
      const { agents, enqueueMessage } = useStore.getState();
      const now = Date.now();
      for (const a of agents) {
        if (!a.ptyId) continue;
        if (targetAgentId && a.id !== targetAgentId) continue;
        // Gate #109-2: don't enqueue a context command for an agent that cannot
        // currently receive one (e.g. god 'blocked' on a human prompt). Enqueuing
        // anyway left a stuck /compact at the head of the queue that dedupe then
        // collapsed every subsequent hourly attempt against, forever — the exact
        // same check the drain itself uses immediately before typing, so a
        // command is never queued in a state the drain would refuse to deliver.
        if (!canDeliverToAgent(a.status, ptyQuietMs(a.ptyId, now), QUIESCE_IDLE_MS)) continue;
        const provider = inferAgentProvider(a.command, a.provider);
        // Exact Codex Boss budgets use the completed-rollout boundary. The
        // parameterless alias must never substitute the default percentage.
        if (action === 'compact' && a.isGod && provider === 'codex' && (legacy || hasExactBossBudget(rule))) continue;
        // Pikachu compacts after a decision (main's maybeCompactBossAfterDecision), never on the cadence tick.
        if (action === 'compact' && a.isGod && !targetAgentId && isClaudeProvider(provider)) continue;
        const command = action === 'clear'
          ? clearCommandForProvider(provider, rule.message)
          : compactionCommandForProvider(provider, a.isGod ? bossCompactionFocus(rule.message) : rule.message);
        // No trustworthy command for this CLI (Crush's palette-only TUI, Copilot's
        // print mode, an unknown custom binary) — leave its terminal alone.
        if (!command) continue;
        const localOnly = Array.isArray(localOnlyAgentsRef.current) && localOnlyAgentsRef.current.includes(a.id);
        if (!passesContextPressure({ ...a, localOnly }, rule)) continue;
        if (action === 'compact' && !(await allowCompactionDelivery(command, a.id, window.cth.hiveCanCompact))) {
          continue;
        }
        const live = useStore.getState();
        const currentAgent = live.agents.find((x) => x.id === a.id);
        if (!currentAgent?.ptyId || currentAgent.ptyId !== a.ptyId) continue;
        const verb = command.trimStart().split(/\s+/)[0];
        const queued = live.messageQueues[a.id] ?? [];
        if (queued.some((m) => m.text.trimStart().startsWith(verb))) continue;
        const used = currentAgent.contextTokens ?? 0;
        if (action === 'compact' && lastCompactUsed.current[a.id] === used) continue;
        enqueueMessage(
          a.id,
          command,
          action === 'compact' ? { compactUsed: used, forPtyId: a.ptyId } : { forPtyId: a.ptyId }
        );
      }
    };

    // The typed `onContextTrigger` arrives with the main-process/preload change
    // that emits it; access it defensively so this lands independently of that.
    const off = (window.cth as unknown as {
      onContextTrigger?: (
        cb: (p: { action: 'compact' | 'clear'; rule: ContextRule; agentId?: string }) => void
      ) => () => void;
    }).onContextTrigger?.((p) => {
      if (!p?.rule) return;
      void fire(p.action === 'clear' ? 'clear' : 'compact', p.rule, p.agentId);
    });

    // LEGACY fallback: main still emits the old parameterless auto-compact until
    // it switches over. Treat it as the default compact rule so behaviour is
    // continuous across that landing. Harmless if both fire — the dedupe above
    // drops the duplicate.
    const offLegacy = window.cth.onAutoCompact(
      () => { void fire('compact', DEFAULT_CONTEXT_TRIGGER.compact, undefined, true); }
    );

    return () => { off?.(); offLegacy?.(); };
  }, [config?.onboardingComplete]);

  // 7) Auto-revive wedged PTYs after the Mac sleeps/locks. Kevin's main-process
  //    keepalive catches up its schedules on wake and DETECTS terminals that were
  //    live before sleep but went silent after resume — it reports those ids on
  //    `power:resume`. We respawn EXACTLY those, resuming each agent's prior CLI
  //    session (--resume) so the terminal self-heals instead of the user clicking
  //    "Restart & Continue". This reuses the same resume-spawn flow as that button
  //    (CommandCenterPanel.restartWithModel) and restoreTeam's worktree handling.
  //    Pure addition: an empty `dead[]` is a no-op; healthy PTYs are never touched.
  useEffect(() => {
    if (!config?.onboardingComplete) return;
    // Skip an id we revived (or are mid-reviving) within this window — coalesces
    // a resume + unlock that arrive back-to-back (main also coalesces on its side).
    const REVIVE_DEBOUNCE_MS = 8000;
    let cancelled = false;
    const retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
    const holdAttempts = new Map<string, number>();

    const revive = async (deadId: string): Promise<void> => {
      const now = Date.now();
      if (now - (reviving.current[deadId] ?? 0) < REVIVE_DEBOUNCE_MS) return;
      reviving.current[deadId] = now; // claim BEFORE any await so re-entry can't double-spawn
      // Only respawn a PTY we actually own; never touch an unknown/healthy id.
      const a = useStore.getState().agents.find((x) => x.ptyId === deadId);
      if (!a) { delete reviving.current[deadId]; return; } // the agent vanished: free the stamp so a later revive is not blocked
      try {
        const cfg = await window.cth.getConfig();
        // Isolated agents run inside their worktree (a.cwd is the base repo); re-enter
        // it if it still exists, else fall back to the base cwd — same as restoreTeam.
        let cwd = a.cwd;
        if (a.worktreePath && (await window.cth.gitIsRepo(a.worktreePath))) cwd = a.worktreePath;
        await window.cth.killPty(deadId);
        // Soft-reset the pooled xterm in place (no-op if none): re-arm input and
        // clear the stale frame so the revived TUI paints clean — like the button.
        resetTerminal(deadId);
        const provider = inferAgentProvider(a.command, a.provider);
        // Prefer the agent's exact recorded command (same model/flags); fall back to
        // a rebuilt one only if it predates the persisted `command` field.
        const command = (a.command ?? '').trim() || buildSpawnCommand(cfg, a.model, provider);
        const [exe, ...args] = tokenizeCommand(command);
        const hive = a.isGod
          ? { id: a.id, name: a.name, cwd, provider, isGod: true, role: roleForHiveSpawn(a) }
          : a.isAssistant
          ? { id: a.id, name: a.name, cwd, provider, isAssistant: true, role: roleForHiveSpawn(a) }
          : { id: a.id, name: a.name, cwd, provider, role: roleForHiveSpawn(a) };
        // Spawn at the terminal's real grid so the TUI's absolute cursor moves land
        // in the right cells (a size mismatch scatters the redraw).
        const entry = acquireTerminal(deadId);
        let cols = 100, rows = 30;
        try { entry.fit.fit(); cols = entry.term.cols; rows = entry.term.rows; } catch { /* host not sized yet */ }
        const res = await window.cth.spawnPty({
          id: deadId,
          cwd,
          command: exe,
          provider,
          args,
          cols,
          rows,
          // The worktree (if any) already exists on disk — re-enter it, do NOT
          // re-isolate (that conflicts on the existing path/branch).
          isolate: false,
          // Reattach the agent's prior session so no context is lost on revive.
          resume: true,
          hive
        });
        if (res.ok) {
          holdAttempts.delete(deadId);
          reviving.current[deadId] = Date.now(); // re-stamp so the debounce covers the spawn
          const launched = res.engine;
          useStore.getState().updateAgent(a.id, {
            ...(launched ? { ...launched, command: buildSpawnCommand(cfg, launched.model, launched.provider) } : {}),
            status: 'idle', action: 'revived after sleep'
          });
          // Main sends a kickoff only to a fresh session or a boot resume (resultKickoff).
          if (launched && res.kickoff) useStore.getState().enqueueMessage(a.id, res.kickoff);
        } else if (res.held) {
          // Boss PTY respawn is held while its headless SDK wake runs; schedule a retry without logging a failure alarm.
          const attempt = holdAttempts.get(deadId) ?? 0;
          holdAttempts.set(deadId, attempt + 1);
          const delay = bossHoldRetryDelay(attempt);
          if (delay === null) {
            // Bound spent: one visible notice on the tile, then stop; the debounce stamp clears so a later power:resume can try again.
            holdAttempts.delete(deadId);
            delete reviving.current[deadId];
            useStore.getState().updateAgent(a.id, { action: BOSS_HOLD_GAVE_UP_NOTE });
            return;
          }
          reviving.current[deadId] = Date.now();
          const prev = retryTimers.get(deadId);
          if (prev) clearTimeout(prev);
          retryTimers.set(deadId, setTimeout(() => {
            retryTimers.delete(deadId);
            if (cancelled) return;
            delete reviving.current[deadId];
            void revive(deadId);
          }, delay));
        } else {
          delete reviving.current[deadId]; // let a later power:resume retry it
          console.error('[autorevive] respawn failed for', a.id, res.error);
        }
      } catch (err) {
        delete reviving.current[deadId];
        console.error('[autorevive] respawn threw for', deadId, err);
      }
    };

    const off = window.cth.onPowerResume?.((e) => {
      const dead = Array.isArray(e?.dead) ? e.dead : [];
      if (!dead.length) return; // healthy wake — nothing wedged, no-op
      for (const id of dead) void revive(id);
    });
    return () => {
      cancelled = true;
      off?.();
      for (const timer of retryTimers.values()) clearTimeout(timer);
      retryTimers.clear();
    };
  }, [config?.onboardingComplete]);
}
