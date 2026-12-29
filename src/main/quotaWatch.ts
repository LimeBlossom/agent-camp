import Database from 'better-sqlite3';
import { join } from 'node:path';
import { dormantWakeReason, type WakeMessage, type WakeReason, type WakeTask } from '../shared/dormantWake';
import { classifyAgyScreen, isAgyTrustPrompt } from './agyQuotaParse';

export const NO_PROGRESS_MS = 10 * 60_000;
/** A worker that ended its turn still holding cards gets its first stall nudge this soon, once per pending set. */
export const IDLE_NO_PROGRESS_MS = 2 * 60_000;
const NO_PROGRESS_SUBJECT = 'No model progress: ';
const CODEX_LOG_READ_TIMEOUT_MS = 50;
const CODEX_TRUST_ERROR = 'failed to persist trusted project state';
export const CODEX_TRUST_STALL_REASON = `a Codex onboarding error (${CODEX_TRUST_ERROR})`;

/** Alert once per uninterrupted episode of pending work without model activity. */
export class NoProgressWatch {
  private agents = new Map<string, { since: number; activity: number; told: boolean }>();
  check(id: string, pending: boolean, activity: number, now: number, thresholdMs = NO_PROGRESS_MS): boolean {
    if (!pending) { this.agents.delete(id); return false; }
    let state = this.agents.get(id);
    if (!state || activity > state.activity) {
      state = { since: now, activity, told: false }; this.agents.set(id, state);
    }
    if (state.told || now - state.since < thresholdMs) return false;
    state.told = true; return true;
  }
  /** Release the one-shot of a window whose stall was checked and found not to be one. The window keeps its start, so
   *  the next beat re-checks the same stall instead of timing a fresh window from this beat. */
  release(id: string): void { const state = this.agents.get(id); if (state) state.told = false; }
}

/** The no-progress alert, always addressed to the Boss. One about the Boss itself is
 *  marked wake: as passive inform mail it would sit unread in the inbox it reports on. */
export function noProgressMail(
  agent: { id: string; name: string; isGod?: boolean },
  detail: { reason: string; quotaBlocked: boolean; switchPending: boolean; pending?: WakeReason }
): { to: 'boss'; act: 'inform'; bossKind: 'no-model-progress'; subject: string; body: string; requires_reply: false; wake?: true; digest?: true } {
  const state = [detail.quotaBlocked ? 'Quota blocked: true;' : '', `switch pending: ${detail.switchPending}.`].filter(Boolean).join(' ');
  const pending = detail.pending
    ? ` Pending: ${[
      ...detail.pending.taskIds.map((id) => `card ${id}`),
      ...detail.pending.messageIds.map((id) => `message ${id}`)
    ].join('; ') || 'none'}.`
    : '';
  return {
    to: 'boss', act: 'inform', bossKind: 'no-model-progress', subject: `${NO_PROGRESS_SUBJECT}${agent.name}`,
    body: agent.isGod
      ? `You (${agent.id}) have pending work and ${detail.reason} for 10 minutes. ${state}${pending} Read your own inbox and my-tasks.md and act on what is pending.`
      : `${agent.id} has pending work and ${detail.reason} for 10 minutes. ${state}${pending} Inspect fleet.json and the agent's inbox.`,
    requires_reply: false,
    // A worker's stall is the stall ladder's to act on (card 2396): the Boss reads it as a digest line.
    ...(agent.isGod ? { wake: true as const } : { digest: true as const })
  };
}

/** Card 2396 (Boss ruling Q1): the Boss's own stall notice wakes it once per stuck spell and pending set.
 *  A notice is due when none went out yet, the pending set changed, or the Boss made progress (model
 *  activity) after the last one; anything else is a repeat, logged and not mailed. */
export class BossStallGate {
  private readonly mailed = new Map<string, { key: string; at: number }>();

  /** `progressAt` is the Boss's last model activity (ms); a due check is recorded as mailed at `now`. */
  check(agentId: string, pending: WakeReason | undefined, progressAt: number | undefined, now: number): { due: boolean; key: string } {
    const key = pending ? [...pending.taskIds.map((id) => `card ${id}`), ...pending.messageIds.map((id) => `message ${id}`)].sort().join(',') : '';
    const last = this.mailed.get(agentId);
    const due = !last || last.key !== key || (progressAt ?? 0) > last.at;
    if (due) this.mailed.set(agentId, { key, at: now });
    return { due, key };
  }
}

/** What Camp holds for one worker, read off the live hive: a pending base check, a queued suite, an open review card,
 *  a checkpoint restart still to land. Every field is optional so a partial hive (a stub) reads as "holds nothing". */
export interface CampHoldSources {
  redOnBasePending?: ReadonlyMap<string, string>;
  queuedBranchCards?: ReadonlyMap<string, { cardId: string }>;
  openReviewCardsOf?: (cardId: string) => readonly unknown[];
  doneHeld?: (agentId: string, cardId: string) => boolean;
  heldOffId?: (cardId: string) => boolean;
}

/** Card ids whose next move belongs to Camp (not the worker): the stall ladder neither nudges nor mails the Boss for them. */
export function campHeldCardIds(agentId: string, tasks: readonly WakeTask[], hive: CampHoldSources, checkpointRestartPending: boolean): Set<string> {
  const held = new Set<string>();
  for (const [id, who] of hive.redOnBasePending ?? []) if (who === agentId) held.add(String(id));
  const queued = new Set([...(hive.queuedBranchCards?.values() ?? [])].map((q) => String(q.cardId)));
  for (const t of tasks) {
    const id = String(t.id);
    if (t.assignee !== agentId || held.has(id)) continue;
    if (checkpointRestartPending || queued.has(id) || (hive.openReviewCardsOf?.(id).length ?? 0) > 0 || hive.doneHeld?.(agentId, id) || hive.heldOffId?.(id)) held.add(id);
  }
  return held;
}

/** A diagnostic alert may wake the Boss once, but cannot keep the watchdog armed. */
export function noProgressPendingWork(
  agentId: string,
  tasks: readonly WakeTask[],
  inbox: readonly (WakeMessage & { subject?: string })[],
  waitingOnRun: ReadonlySet<string> = new Set(),
  campHeld: ReadonlySet<string> = new Set()
): WakeReason | null {
  const reason = dormantWakeReason(agentId, tasks, inbox.filter((message) =>
    !(message.from === 'harness' && message.act === 'inform' && message.subject?.startsWith(NO_PROGRESS_SUBJECT))));
  if (!reason) return null;
  // dormantWakeReason already drops cards waiting on Lime (an open ask); only a running Unity request is filtered here.
  // A card whose done Camp holds on the base check is Camp's wait, not the worker's: no nudge, no Boss mail.
  const byId = new Map(tasks.map((t) => [String(t.id), t as { baseCheck?: unknown }]));
  const taskIds = reason.taskIds.filter((id) => !waitingOnRun.has(id) && !campHeld.has(id) && !byId.get(id)?.baseCheck);
  return taskIds.length || reason.messageIds.length ? { ...reason, taskIds } : null;
}

interface CodexStartup {
  codexHome: string;
  spawnedAt: number;
  now: number;
  hasRollout: boolean;
}

/** The persisted TUI error is useful before a session ID or rollout exists. Filter by
 *  launch time because the same CODEX_HOME keeps logs from earlier sessions. */
function codexTrustErrorSince({ codexHome, spawnedAt }: CodexStartup): boolean {
  const seconds = Math.floor(spawnedAt / 1000);
  const nanos = (spawnedAt % 1000) * 1_000_000;
  let db: Database.Database | undefined;
  try {
    db = new Database(join(codexHome, 'logs_2.sqlite'), {
      readonly: true, fileMustExist: true, timeout: CODEX_LOG_READ_TIMEOUT_MS,
    });
    return !!db.prepare(`
      SELECT 1 FROM logs
      WHERE (ts, ts_nanos) >= (?, ?)
        AND level = 'ERROR'
        AND target = 'codex_tui::onboarding::onboarding_screen'
        AND instr(feedback_log_body, ?) > 0
      LIMIT 1
    `).get(seconds, nanos, CODEX_TRUST_ERROR);
  } catch {
    return false;
  } finally {
    db?.close();
  }
}

interface AgyStartup {
  agyTrustCwd?: string;
}

/** How long a worker that met agy's trust prompt keeps antigravity off its re-pick. Camp trusts the
 *  worker's folders before every agy launch, so a prompt means that write did not take; after this,
 *  a later launch may try agy again. */
export const AGY_TRUST_FAILURE_HOLD_MS = 10 * 60_000;

/** Tracks Antigravity workers paused at the startup folder-trust prompt, deduplicating repeats.
 *  Everything is keyed to the launch (`launchAt`), so an earlier session cannot hide or fake a stall.
 *  A prompt is also an engine failure for that worker, held past `clear()` (teardown runs before
 *  the re-pick) until a launch gets past startup or the hold ends. */
export class AgyTrustWatch {
  /** The prompt visible now. */
  private stalled = new Map<string, { cwd: string; launchAt: number }>();
  /** The once-per-launch log marker; survives the prompt being repainted away and back. */
  private logged = new Map<string, { cwd: string; launchAt: number }>();
  private ready = new Map<string, number>();
  private failed = new Map<string, { cwd: string; launchAt: number; untilMs: number }>();

  /** `text` is the rendered current screen (ANSI applied, wrapped rows joined), never raw scrollback.
   *  Returns true only the first time this launch's prompt is seen, so the caller logs once. */
  observe(agentId: string, text: string, cwd: string, launchAt: number, now = Date.now()): boolean {
    if (this.ready.get(agentId) === launchAt) return false;
    const screen = classifyAgyScreen(text);
    const prompt = screen === 'trust' && isAgyTrustPrompt(text);
    if (screen === 'ready') {
      this.resolve(agentId, launchAt);
      return false;
    }
    if (!prompt) {
      if (text.trim() && this.stalled.get(agentId)?.launchAt === launchAt) this.stalled.delete(agentId);
      return false;
    }
    this.stalled.set(agentId, { cwd, launchAt });
    const seen = this.logged.get(agentId);
    if (seen && seen.cwd === cwd && seen.launchAt === launchAt) return false;
    this.logged.set(agentId, { cwd, launchAt });
    this.failed.set(agentId, { cwd, launchAt, untilMs: now + AGY_TRUST_FAILURE_HOLD_MS });
    return true;
  }

  /** The worker's standing trust-prompt failure, if its hold has not ended. */
  failure(agentId: string, now: number): { cwd: string; launchAt: number; untilMs: number } | undefined {
    const f = this.failed.get(agentId);
    if (!f) return undefined;
    if (now >= f.untilMs) {
      this.failed.delete(agentId);
      return undefined;
    }
    return { ...f };
  }

  isFailed(agentId: string, now: number): boolean {
    return this.failure(agentId, now) !== undefined;
  }

  get(agentId: string, launchAt: number): { cwd: string } | undefined {
    const s = this.stalled.get(agentId);
    return s && s.launchAt === launchAt ? { cwd: s.cwd } : undefined;
  }

  /** Startup succeeded: drop the stall but remember this launch is past the prompt. */
  resolve(agentId: string, launchAt: number): void {
    this.stalled.delete(agentId);
    this.ready.set(agentId, launchAt);
    const f = this.failed.get(agentId);
    if (f && f.launchAt <= launchAt) this.failed.delete(agentId);
  }

  clear(agentId: string): void {
    this.stalled.delete(agentId);
    this.logged.delete(agentId);
    this.ready.delete(agentId);
  }
}

/** Whether usage counts as startup evidence. Codex and Antigravity only count usage from the current launch. */
export function startupHasUsage(provider: string | undefined, usage: { ts: number } | undefined, session: { atMs: number } | undefined): boolean {
  if (!usage) return false;
  return (provider !== 'codex' && provider !== 'antigravity') || !session || usage.ts >= session.atMs;
}

/** The heartbeat's Antigravity trust decision: record launch readiness, then name a current-launch trust stall. */
export function agyTrustStartup(watch: AgyTrustWatch, agentId: string, hasUsage: boolean, session: { atMs: number } | undefined): AgyStartup | undefined {
  if (hasUsage) {
    if (session) watch.resolve(agentId, session.atMs);
    else watch.clear(agentId);
    return undefined;
  }
  const cwd = session && watch.get(agentId, session.atMs)?.cwd;
  return cwd ? { agyTrustCwd: cwd } : undefined;
}

/** What a headless SDK agent's no-progress notice names: its last failed wake, but only when that failure
 *  is newer than the agent's last progress and the agent is still opted in to the SDK engine. */
export function sdkStallReason(input: {
  enrolled: boolean;
  last: { exit: string; error: string; at: number } | undefined;
  activityAt: number;
}): string | undefined {
  const { enrolled, last, activityAt } = input;
  if (!enrolled || !last || last.at <= activityAt) return undefined;
  return `the last headless SDK wake was ${last.exit === 'refused' ? 'refused' : 'failed'}: ${last.error}`;
}

/** How long a stall window is, in words: whole minutes, or "less than a minute" below one. */
function stallWindowText(stallMs: number): string {
  const minutes = Math.floor(stallMs / 60_000);
  if (minutes < 1) return 'less than a minute';
  return minutes === 1 ? '1 minute' : `${minutes} minutes`;
}

/** What an enrolled headless SDK agent's no-progress notice names when no wake failure explains it: its
 *  own wake's stream, never a codex rollout (an SDK agent has no PTY or rollout to read). */
export function sdkWakeNoProgressReason(input: {
  enrolled: boolean;
  wake: { running: boolean; lastStreamAt: number | null };
  now: number;
  stallMs: number;
}): string | undefined {
  const { enrolled, wake, now, stallMs } = input;
  if (!enrolled) return undefined;
  if (!wake.running) return 'no headless SDK wake is running';
  if (wake.lastStreamAt === null) return 'its headless SDK wake is running but has streamed no output';
  if (now - wake.lastStreamAt > stallMs) return `its headless SDK wake has streamed no output for ${stallWindowText(stallMs)}`;
  return undefined;
}

export interface NoProgressReasonInput {
  enrolled: boolean;
  provider: string | undefined;
  hasUsage: boolean;
  startup?: CodexStartup | AgyStartup;
  last: { exit: string; error: string; at: number } | undefined;
  activityAt: number;
  wake: { running: boolean; lastStreamAt: number | null };
  now: number;
  stallMs: number;
  /** A card the scheduler stopped waking: named first, since it is why nothing runs. */
  givenUp?: { cardId: string; attempts: number; lastError: string };
  /** True when the SDK worker's wakes are held by creditsReservedFor. */
  reserveHeld?: boolean;
}

/** The no-progress notice's quota flag. A headless SDK worker has no quota engine: its wake path ignores quota,
 *  and a per-wake budget stop is not a hold, so only a PTY agent's quota state counts. */
export function noProgressQuotaBlocked(enrolledSdk: boolean, blocked: boolean): boolean {
  return !enrolledSdk && blocked;
}

/** The reason a no-progress notice names, or undefined when no notice is due. An enrolled headless SDK agent is
 *  described by its own wake alone: a failed wake, else its stream state. A healthy stream is no stall, so it gets
 *  no notice, and it never falls through to the codex rollout reason (an SDK agent has no rollout to read). */
export function noProgressReasonFor(input: NoProgressReasonInput): string | undefined {
  const { enrolled, reserveHeld, provider, hasUsage, startup, last, activityAt, wake, now, stallMs, givenUp } = input;
  if (!enrolled) return noProgressReason(provider, hasUsage, startup);
  if (reserveHeld) return undefined;
  if (givenUp) return `its card ${givenUp.cardId} was given up after ${givenUp.attempts} unfinished wakes${givenUp.lastError ? ` (last wake error: ${givenUp.lastError})` : ''}`;
  return sdkStallReason({ enrolled, last, activityAt })
    ?? sdkWakeNoProgressReason({ enrolled, wake, now, stallMs });
}

/** The state an agent's quota block is read from, as the fleet row and the no-progress notice both see it. */
export interface QuotaBlockState {
  id: string;
  checkpointRestarts: { has(key: string): boolean };
  limitWaits: { has(key: string): boolean };
  pendingSwitches: { has(key: string): boolean };
  /** Engine of the agent's current entry, when it has one. */
  engine?: string;
  engineLimitHits: { has(key: string): boolean };
  /** A standing antigravity refusal for the agent's current entry. */
  agyRefused: boolean;
  engineExhausted: boolean;
}

/** Why an agent is held. The first two are Camp's own switching; the rest are real provider limits. */
export type HoldReason = 'checkpoint-restart' | 'model-switch' | 'limit-wait' | 'engine-limit' | 'agy-refused';

/** Human label per hold reason, so the fleet and the Boss's agent view never call a switch a quota block. */
export const HOLD_LABELS: Record<HoldReason, string> = {
  'checkpoint-restart': 'checkpoint restart pending',
  'model-switch': 'model switch pending',
  'limit-wait': 'limit wait',
  'engine-limit': 'engine limit',
  'agy-refused': 'antigravity refusal'
};

/** The one hold an agent is under, or null. Switching holds come first: they are what a restart must clear. */
export function holdReason(s: QuotaBlockState): HoldReason | null {
  if (s.checkpointRestarts.has(s.id)) return 'checkpoint-restart';
  if (s.pendingSwitches.has(s.id)) return 'model-switch';
  if (s.limitWaits.has(s.id)) return 'limit-wait';
  if (s.engine !== undefined && (s.engineLimitHits.has(s.engine) || s.engineExhausted)) return 'engine-limit';
  if (s.agyRefused) return 'agy-refused';
  return null;
}

/** Whether a hold is a real provider limit. Derived from the typed reason, so a switch can never read as quota. */
export function isQuotaHold(reason: HoldReason | null): boolean {
  return reason === 'limit-wait' || reason === 'engine-limit' || reason === 'agy-refused';
}

/** Whether an agent is quota-blocked: only a real limit, wait or refusal counts, not Camp's own switching. */
export function quotaBlocked(s: QuotaBlockState): boolean {
  return isQuotaHold(holdReason(s));
}

/** A switch or checkpoint restart that has not finished by now is stuck, not in flight. */
export const STALE_SWITCH_MS = 10 * 60_000;

/** Tracks how long each agent has been under a switching hold, so a stuck one is reported failed and cleared. */
export class SwitchHoldClock {
  private since = new Map<string, number>();
  /** Record this beat's view: held starts or keeps the clock, not held resets it. */
  observe(id: string, held: boolean, now: number): void {
    if (!held) this.since.delete(id);
    else if (!this.since.has(id)) this.since.set(id, now);
  }
  /** True when the agent has been held for at least maxMs. */
  stale(id: string, now: number, maxMs = STALE_SWITCH_MS): boolean {
    const t = this.since.get(id);
    return t !== undefined && now - t >= maxMs;
  }
  clear(id: string): void { this.since.delete(id); }
}

/** Codex with an unreadable rollout has an unknown activity signal. */
export function noProgressReason(provider: string | undefined, hasUsage: boolean, startup?: CodexStartup | AgyStartup): string {
  if (hasUsage) return 'no model activity';
  if (provider === 'antigravity') {
    if (startup && 'agyTrustCwd' in startup && startup.agyTrustCwd) {
      return `an Antigravity folder-trust prompt for ${startup.agyTrustCwd}`;
    }
    return 'no model activity';
  }
  if (provider !== 'codex') return 'no model activity';
  if (startup && 'codexHome' in startup && !startup.hasRollout && startup.now - startup.spawnedAt >= NO_PROGRESS_MS && codexTrustErrorSince(startup)) {
    return CODEX_TRUST_STALL_REASON;
  }
  return 'activity unknown (codex): its rollout could not be read';
}
