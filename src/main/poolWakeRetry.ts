import { SDK_AGENT_SPAWN_REFUSAL } from './agentSdkScheduler';
import { doneAwaitsBoss } from '../shared/poolCard';
import type { IdleReasonCode } from '../shared/poolIdle';
/** Pooled wakes refused at launch (card 1895). A refusal names the condition that failed, and the
 *  refused claim is released so the next pool pass claims the card again instead of leaving the
 *  worker sessionless. Pure helpers; index.ts supplies the facts and the timer. */

/** Facts about one pooled launch, read by index.ts at the moment of the check. */
export interface PoolWakeFacts {
  agentKnown: boolean;
  archived?: boolean;
  inRestorable: boolean;
  hasPty?: boolean;
  closing: boolean;
  restartPending: boolean;
  onHold?: boolean;
  paused?: boolean;
  halted?: boolean;
  autoDeliveryPaused?: boolean;
  limitHeld: boolean;
  breakerLevel: string;
  wakeMode: string;
  nextAssignment?: string;
  nextClaimMatches: boolean;
  nextHeldAnswer?: boolean;
  nextBacklogged?: boolean;
  nextSuperseded?: boolean;
  nextOpenAsk?: boolean;
}

/** Whether the agent already has a session other than the launch being checked: a pty owned by it, with a live
 *  process, that is not this launch's own registration. The launch registers its pty before its final check, and a record
 *  with no live process (left over from a restart) is no session (card camp-ghost-session-after-restart). */
/** Agents with at least one pty that still has a live process; a record left from a restart or a dead pty is no session. */
export function liveSessionOwners(owners: Iterable<readonly [string, string]>, livePtyIds: ReadonlySet<string>): string[] {
  const live = new Set<string>();
  for (const [ptyId, owner] of owners) if (livePtyIds.has(ptyId)) live.add(owner);
  return [...live];
}

export function otherLiveSession(agentId: string, ownPtyId: string, owners: Iterable<readonly [string, string]>, livePtyIds: ReadonlySet<string>): boolean {
  for (const [ptyId, owner] of owners) if (owner === agentId && ptyId !== ownPtyId && livePtyIds.has(ptyId)) return true;
  return false;
}

/** Typed code of a pooled refusal. 'has-session' is the only one that may keep a claim (card 1910). */
export const POOL_REFUSAL_HAS_SESSION = 'has-session';

/** A refused pooled wake: its reason in words, and a typed code the claim handling reads. */
export interface PoolWakeRefusal { code: string; reason: string }

/** The first condition that is false for a pooled wake; undefined when the wake is ready. */
export function poolWakeRefusal(f: PoolWakeFacts): PoolWakeRefusal | undefined {
  const no = (reason: string, code = 'other'): PoolWakeRefusal => ({ code, reason });
  if (!f.agentKnown) return no('agent is not registered');
  if (f.archived) return no('agent is archived');
  if (!f.inRestorable) return no('agent is not in the restorable roster');
  if (f.hasPty) return no('agent already has a session', POOL_REFUSAL_HAS_SESSION);
  if (f.closing) return no('closing time is active');
  if (f.restartPending) return no('Camp restart is pending');
  if (f.onHold) return no('agent is on hold');
  if (f.paused) return no('agent is paused');
  if (f.halted) return no('agent is halted');
  if (f.autoDeliveryPaused) return no('automatic delivery is paused');
  if (f.limitHeld) return no('agent is held by a usage limit');
  if (f.breakerLevel !== 'healthy') return no(`circuit breaker is ${f.breakerLevel}, not healthy`);
  if (f.wakeMode !== 'normal') return no(`wake mode is ${f.wakeMode}, not normal`);
  if (f.nextAssignment !== 'pool') return no(`the next open card is not a pool card (assignment ${f.nextAssignment ?? 'none'})`);
  if (!f.nextClaimMatches) return no('the next open card is not this pooled claim');
  if (f.nextHeldAnswer) return no('the next open card has a held answer');
  if (f.nextBacklogged) return no('the next open card is backlogged');
  if (f.nextSuperseded) return no('the next open card is superseded');
  if (f.nextOpenAsk) return no('the next open card has an open question');
  return undefined;
}

/** The first condition that is false for a pooled wake, in words; undefined when the wake is ready. */
export function poolWakeCondition(f: PoolWakeFacts): string | undefined {
  return poolWakeRefusal(f)?.reason;
}

/** How long a refused pooled claim waits before the next pool pass may claim its card again. */
export const POOL_WAKE_RETRY_MS = 30_000;

/** How long an SDK-routed pooled claim waits for the SDK scheduler to start a session before releasing (card 1926). */
export const SDK_ROUTE_START_DEADLINE_MS = 15_000;

/** The card fields a refused claim's release reads. */
export interface PoolClaimCard { status?: string; assignment?: string; assignee?: string; claimId?: string; review?: unknown; verifying?: unknown; approveAction?: unknown }

/** True when a refused claim is still the agent's todo claim and may be released. A started card is never released,
 *  nor one whose done awaits the Boss (card 2428). */
export function releasablePoolClaim(card: PoolClaimCard | undefined, agentId: string, claimId: string): boolean {
  return !!card && card.status === 'todo' && card.assignment === 'pool' && card.assignee === agentId && card.claimId === claimId &&
    !doneAwaitsBoss(card);
}

/** Every card a claim covers that can still be released (since card 2478 a claim covers one card). */
export function releasableClaimCards<T extends PoolClaimCard>(cards: readonly T[], agentId: string, claimId: string): T[] {
  return cards.filter((c) => releasablePoolClaim(c, agentId, claimId));
}

/** The card fields that return a refused claim to the pool. */
export function poolClaimReleasePatch(): { assignee: undefined; claimId: undefined; claimedAt: undefined; claimStartedAt: undefined } {
  return { assignee: undefined, claimId: undefined, claimedAt: undefined, claimStartedAt: undefined };
}

/** Injected dependencies for the retry state, so the hold, the release and the timer are testable. */
export interface PoolWakeRetryDeps {
  now(): number;
  /** Runs `fn` after `ms`. index.ts passes setTimeout. */
  schedule(fn: () => void, ms: number): void;
  /** The pool pass that claims cards again. */
  retry(): void;
  /** Whether the agent has a live session (not one shutting down). Only a typed 'has-session' refusal while this is true keeps its claim (cards 1902, 1910). */
  hasSession(agentId: string): boolean;
  /** Returns the card's pooled claim to the pool; true only when a release happened. */
  releaseClaim(agentId: string, claimId: string): boolean;
  /** Whether the agent has a live SDK session on this pooled claim (card 1926). */
  sdkSessionLive?(agentId: string, claimId: string): boolean;
  /** Whether the SDK scheduler has refused this agent since `sinceMs` (card 1926). */
  sdkRefused?(agentId: string, sinceMs: number): boolean;
}

/** Holds of refused pooled wakes, and the retry that follows them (card 1898). */
export class PoolWakeRetry {
  private readonly until = new Map<string, number>();
  private readonly pendingSdk = new Map<string, { claimId: string; token: number }>();
  private nextSdkToken = 0;

  constructor(
    private readonly deps: PoolWakeRetryDeps,
    private readonly retryMs: number = POOL_WAKE_RETRY_MS,
    private readonly sdkDeadlineMs: number = SDK_ROUTE_START_DEADLINE_MS
  ) {}

  now(): number {
    return this.deps.now();
  }

  /** A refused pooled wake: release its claim; hold and retry only when a release happened. Only the typed
   *  'has-session' refusal from a live session keeps the claim it started on; every other refusal releases it. */
  refused(agentId: string, claimId: string, code?: string): boolean {
    if (code === POOL_REFUSAL_HAS_SESSION && this.deps.hasSession(agentId)) return false;
    if (!this.deps.releaseClaim(agentId, claimId)) return false;
    if (this.pendingSdk.get(agentId)?.claimId === claimId) this.pendingSdk.delete(agentId);
    this.until.set(agentId, this.deps.now() + this.retryMs);
    this.deps.schedule(this.deps.retry, this.retryMs + 100);
    return true;
  }

  /** Bounds an SDK-routed claim: releases immediately if the SDK already refused, else schedules a start deadline (card 1926). */
  awaitSdkStart(agentId: string, claimId: string, sinceMs: number = this.deps.now()): void {
    if (this.deps.sdkRefused?.(agentId, sinceMs)) {
      this.refused(agentId, claimId);
      return;
    }
    if (!this.deps.sdkSessionLive) return;
    const token = ++this.nextSdkToken;
    this.pendingSdk.set(agentId, { claimId, token });
    this.deps.schedule(() => this.settleSdkDeadline(agentId, claimId, token), this.sdkDeadlineMs);
  }

  /** Called when the SDK scheduler refuses an agent; releases any pending SDK-routed claim immediately. */
  sdkRefused(agentId: string): boolean {
    const pending = this.pendingSdk.get(agentId);
    if (!pending) return false;
    this.pendingSdk.delete(agentId);
    return this.refused(agentId, pending.claimId);
  }

  private settleSdkDeadline(agentId: string, claimId: string, token: number): void {
    const pending = this.pendingSdk.get(agentId);
    if (!pending || pending.claimId !== claimId || pending.token !== token) return;
    this.pendingSdk.delete(agentId);
    if (this.deps.sdkSessionLive?.(agentId, claimId)) return;
    this.refused(agentId, claimId);
  }

  /** A pooled wake started: its hold is over. */
  succeeded(agentId: string): void {
    this.until.delete(agentId);
    this.pendingSdk.delete(agentId);
  }

  isHeld(agentId: string): boolean {
    return (this.until.get(agentId) ?? 0) > this.deps.now();
  }

  /** Drops holds of agents that no longer exist. */
  prune(isKnown: (agentId: string) => boolean): void {
    for (const id of [...this.until.keys()]) if (!isKnown(id)) this.until.delete(id);
    for (const id of [...this.pendingSdk.keys()]) if (!isKnown(id)) this.pendingSdk.delete(id);
  }

  holdCount(): number {
    return this.until.size;
  }
}

/** The PTY spawn refusal for an agent-sdk worker: the scheduler is its route to the card, so the claim stays with it. */
export function isSdkRouteRefusal(res: object): boolean {
  return (res as { error?: unknown }).error === SDK_AGENT_SPAWN_REFUSAL;
}

/** Runs one pooled spawn and settles its claim: a refused result releases it, a started one clears its hold. */
export async function settlePooledSpawn<T extends { ok: boolean; refusalCode?: string }>(
  retry: PoolWakeRetry, opts: { poolClaimId?: string; hive?: { id: string } }, run: () => Promise<T>
): Promise<T> {
  const agentId = opts.hive?.id;
  const claimId = opts.poolClaimId;
  const startedAt = retry.now();
  const res = await run();
  if (agentId && claimId) {
    if (res.ok) retry.succeeded(agentId);
    // A worker the SDK scheduler runs is routed, not refused immediately: bound the kept claim with a deadline (card 1926).
    else if (isSdkRouteRefusal(res)) retry.awaitSdkStart(agentId, claimId, startedAt);
    else retry.refused(agentId, claimId, res.refusalCode);
  }
  return res;
}

/** Whether a worker is on hold for the pool: the broker-side flags, or a refused pooled wake still in its hold. */
export function poolWorkerOnHold(p: PoolHoldFlags): boolean {
  return poolWorkerHoldWhy(p) !== null;
}

export interface PoolHoldFlags {
  agentOnHold: boolean; paused: boolean; halted: boolean; autoDeliveryPaused: boolean;
  breakerLevel: string; wakeMode: string; held: boolean;
}

/** Which flag holds a worker off the pool, or null; the window's idle line names it. */
export function poolWorkerHoldWhy(p: PoolHoldFlags): IdleReasonCode | null {
  if (p.agentOnHold) return 'onHold';
  if (p.halted) return 'halted';
  if (p.paused) return 'paused';
  if (p.autoDeliveryPaused) return 'delivery';
  if (p.breakerLevel !== 'healthy') return 'breaker';
  if (p.wakeMode !== 'normal') return 'wakeMode';
  return p.held ? 'wakeRefused' : null;
}
