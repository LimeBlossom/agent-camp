// Limit beat, handoff and limit switch (split out of index.ts by card 4500)
import { agentStamp } from './agentTime';
import { ipcMain } from './electronBridge';
import { isDesktopSender } from './desktop';
import { hiveScratchRoot } from './workspacePaths';
import { sdkWakeActivity, SDK_WAKE_STALL_MS } from './agentSdkScheduler';
import { writeFileSync, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { readClaudeResetGrants } from './claudeLimits';
import { noticeKey } from './agyRefusals';
import { startupHasUsage, noProgressPendingWork, campHeldCardIds, noProgressQuotaBlocked, IDLE_NO_PROGRESS_MS, noProgressReason, agyTrustStartup, noProgressReasonFor, CODEX_TRUST_STALL_REASON, noProgressMail } from './quotaWatch';
import { type StallRow, stallGate, answeredWithoutWork, runQuietBeat, sweepQuietHolds, readQuietHolds, writeQuietHolds, QUIET_HOLDS_FILE, unstartedTodoCardIds, createStallActs, runStallLadderBeat } from './stallLadder';
import { AgyRefusalTerminal } from './agyRefusalTerminal';
import { hardStepEntry, walkGroupOf, pickByTier, pickAgentEntry } from './tierPick';
import { parseReservations } from '../shared/reservations';
import { walkMayFallToClaude } from '../shared/modelTiers';
import { isLocalModel, isLocalOnlyAgent } from './localEngine';
import { FIRST_TURN_MS } from './engineOutage';
import { type EngineId, engineFor, getEngineThresholds, limitSwitchPick } from './engineChoice';
import { type AgentModelEntry, sameEntry, entryLabel } from '../shared/modelBalance';
import { restartVerdict } from './restartGuard';
import { switchLogRow } from './modelPick';
import { hitUntil, spentUntil, isCapacityRestored, createCapacityRestoredEvent, isExhausted, limitDecision, RESUME_GRACE_MS } from './providerLimits';
import { codexDigest, claudeDigest, type BoardCard, repoHints, buildHandoff } from './handoff';
import { gatherHandoff, logGapReason } from './handoffGather';
import { resolveLiveLimitStep } from './limitWaitTable';
import { canResumeLimitWait, restoredNoticeDue, limitResumeText, type LimitWaits } from '../shared/limitHold';
import { readConfig } from './config';
import { redactSecrets } from '../shared/redactSecrets';
import { isCreditsOnly } from './creditsOnly';
import { WORKER_WAKE_IDLE_MS } from './workerWake';
import { StallSkipLog } from './stallWork';
import { type NudgeCard } from './todoNudge';
import { tasksOf } from '../shared/dormantWake';
import type { AgentProvider } from '../shared/agentProvider';
import { engineOutages, firstTurnWatch, hive, ptyManager, ptyToAgent, readCodexLimits, spawnStallWatch, stuckEscalator, telemetry, todoNudger, turnsHeld } from './mainBoot';
import { liveWorkers, teardownPty } from './mainPty';
import { lastWorkAt, liveWebContents, ptyForAgent } from './mainBeats';
import { cardDifficulty, engineWindows, exhaustedEngines, nextOpenCard } from './mainIpc';
import { creditsOnlyEntry } from './mainSpawn';
import { agentAtRest, closingTime, logStallRung, releaseStalled, restartStalled } from './mainStall';
import { agentLimitHit, agentLimitHitAsync, agentRestarter, agentSessionLog, agentWalk, agyRefusals, agyTrustWatch, bossStallGate, candidateFor, checkpointMail, checkpointRestarts, claudeFallbackFor, claudeResetGrantNotices, codexResetCreditNotices, currentForNotice, engineReadings, ensureRefusalsLoaded, HANDOFF_LOG_BYTES, dormantCardEngine, holdDormantCardEngine, holdDormantHardStep, engineSetOnCard, idleStallNudged, ladderNudges, type LimitAgentView, limitHits, limitLockNotices, limitRosterAgents, limitTargets, limitWaits, liveSessions, modelActivityAt, modelGrowthAt, modelSwitcher, noProgressWatch, offTranscriptUsage, pendingSwitches, previouslyExhausted, quietWaitTold, quietHolds, quotaBlockedFor, readTailText, refreshAgyRefusals, refusalTerminals, refusedEntry, reservationExpiryNotices, restoredAt, stallLadder, stallNudgeHandler, stallWorkOf, SWITCH_REPROPOSE_MS, expireSwitchHold, switchingHeld, failedLimitSwitchPtys, switchHoldClock, clearCheckpointRestart } from './mainEngine';
import { agentSdkScheduler, creditsLedger, isAgentSdkAgent, unityBroker } from './mainBrokers';

export let limitStopTimer: ReturnType<typeof setTimeout> | null = null;

/** Write agents/<id>/handoff.md from the old session's log, the agent's cards, mail and
 *  memory, and its worktrees' git state. Best-effort: a note that cannot be written leaves
 *  the switch to go ahead without one. */
export async function writeHandoff(a: Pick<LimitAgentView, 'id' | 'name'>, from: string, to: string, resetAtMs: number | undefined, reason: 'limit' | 'manual' | 'checkpoint' | 'step' | 'restart' = 'limit', session?: { provider: AgentProvider; cwd: string }): Promise<void> {
  const root = hive.root();
  if (!root) return;
  // After a Camp restart no session is live yet; the resume record names the one that ran.
  const s = liveSessions.get(a.id) ?? session;
  const path = s ? agentSessionLog(a.id, s.provider, s.cwd) : null;
  const text = path ? readTailText(path, HANDOFF_LOG_BYTES) ?? '' : '';
  const digest = !text ? { messages: [], tools: [] } : s?.provider === 'codex' ? codexDigest(text) : claudeDigest(text);
  const nowMs = Date.now();
  try {
    const gathered = await gatherHandoff({
      hiveRoot: root, agentId: a.id, scratchRoot: hiveScratchRoot(), tasks: tasksOf(hive.tasks()) as BoardCard[], nowMs,
      extraDirs: repoHints(digest), fallbackDir: s?.cwd
    });
    const note = buildHandoff({
      agentName: a.name, from, to, resetAtMs, reason, nowMs, digest, ...gathered,
      stopDetail: reason === 'limit' ? agentLimitHit(a.id)?.message : undefined,
      logGap: logGapReason({ provider: s?.provider, hadSession: !!s, logPath: path, logChars: text.length })
    }, undefined, redactSecrets);
    writeFileSync(join(root, 'agents', a.id, 'handoff.md'), note, 'utf8');
  } catch (e) { console.error('[limit] handoff write failed:', e); }
}

/**
 * One pass of the limit watch, every limitPollMs and shortly after each Stop:
 * 1. Record any usage-limit refusal in a live agent's session log as its engine being
 *    exhausted until the reset the refusal names.
 * 2. For each live agent on an exhausted engine, once its terminal is quiet: when its
 *    model list has an allowed entry on another engine with room, write the handoff and
 *    propose the switch to the renderer (hive:limitSwitchDue); otherwise hold it.
 * 3. Hold dormant agents none of whose entries has room, so they are not woken into
 *    a refusal.
 * 4. Release a hold once its reset plus RESUME_GRACE_MS has passed; a live agent then
 *    gets one "continue" prompt (hive:limitResume).
 */
export let limitBeatRunning = false;

export async function runLimitBeat(): Promise<void> {
  if (!hive.enabled()) return;
  const now = Date.now();
  for (const id of new Set([...pendingSwitches.keys(), ...checkpointRestarts.keys()])) expireSwitchHold(id, now);
  if (limitBeatRunning) return;
  limitBeatRunning = true;
  try { await limitBeat(); await modelSwitcher.tick(); } finally { limitBeatRunning = false; }
}

/** The roster engine an agent runs on now. */
export function currentEngineOf(agentId: string): EngineId | undefined {
  const { live, dormant } = limitRosterAgents();
  const entry = [...live, ...dormant].find((a) => a.id === agentId)?.current;
  return entry ? engineFor(entry.provider, entry.model) : undefined;
}

/** Another live session on `engine` produced model output after `sinceMs`, while `agentId`'s start was silent. */
export function engineAnsweredSince(engine: string, agentId: string, sinceMs: number | undefined): boolean {
  if (sinceMs === undefined) return false;
  return limitRosterAgents().live.some((a) => a.id !== agentId && (modelGrowthAt.get(a.id) ?? 0) > sinceMs
    && engineFor(a.current.provider, a.current.model) === engine);
}

/** Card 2410: `engine` never answered `agentId`'s session. Hold it for that worker and restart onto the next engine
 *  on its walk; no nudge, and the stall ladder starts over on the new session. */
export function engineFailed(agentId: string, engine: string | undefined, reason: string, nowMs = Date.now(), silent: { sinceMs?: number; once?: boolean } = {}): void {
  if (engine) engineOutages.workerFailed(agentId, engine, reason, nowMs, { answering: engineAnsweredSince(engine, agentId, silent.sinceMs), once: silent.once });
  stallLadder.clear(agentId);
  const god = hive.registry().godId;
  if (!god) return;
  void agentRestarter.restart(god, { agentId, reason: `${engine ?? 'its engine'} did not answer: ${reason}`, force: true })
    .catch((e: unknown) => console.error('[engine-outage] restart failed:', e));
}

/** Bytes of the screen kept when a first turn fails: enough for a launch dialog or error, not a whole session. */
const FIRST_TURN_EVIDENCE_BYTES = 20_000;

/** Keep what the dead launch's terminal showed (an agy dialog, an auth error) so an engine failure can be diagnosed
 *  after the restart replaces the PTY. Best effort: a failed write must not stop the restart. */
function saveFirstTurnEvidence(agentId: string, engine: string | undefined, reason: string, now: number): void {
  try {
    const root = hive.root();
    const ptyId = ptyForAgent(agentId);
    if (!root || !ptyId) return;
    // Redact the whole scrollback before slicing so a secret cut by the tail boundary is still caught.
    const screen = redactSecrets(ptyManager.scrollback(ptyId) ?? '(none)').slice(-FIRST_TURN_EVIDENCE_BYTES);
    const file = join(root, 'agents', agentId, `first-turn-stall-${now}.txt`);
    writeFileSync(file, [`agent ${agentId} engine ${engine ?? 'unknown'}: ${reason}`, '--- scrollback (raw, tail) ---', screen].join('\n'), 'utf8');
    hive.appendLog({ kind: 'first-turn-evidence', agentId, engine, file } as never);
  } catch (e) { console.warn('[first-turn] evidence not saved:', e); }
}

/** Card 2410: a live worker with a card whose session gave no model output in its first FIRST_TURN_MS is an engine
 *  failure, settled before the stall ladder's nudge. Activity is token growth only: harness writes at spawn move the
 *  folder mtimes lastWorkAt reads. With every other engine on its walk held, the ladder keeps the session instead. */
export function checkFirstTurns(live: readonly LimitAgentView[], now: number): void {
  const reg = hive.registry();
  let tasks: ReturnType<typeof tasksOf> | undefined;
  for (const a of live) {
    const session = liveSessions.get(a.id);
    if (!session || a.isGod || firstTurnWatch.settled(a.id, session.atMs)) continue;
    // A CLI still starting has had no turn: the spawn-stall watch owns it until SessionStart or its own verdict.
    if (spawnStallWatch.starting(a.id)) continue;
    if (reg.agents[a.id]?.onHold || closingTime.isActive() || (readConfig().agentSdkAgents ?? []).includes(a.id)) continue;
    const provider = reg.agents[a.id]?.provider;
    const usage = telemetry.snapshot().usage.find((u) => u.agentId === a.id)
      ?? offTranscriptUsage(a.id, provider, reg.agents[a.id]?.sessionId);
    // An off-transcript sample older than this session belongs to the last one.
    const fresh = usage && startupHasUsage(provider, usage, session) ? usage : undefined;
    const tokens = fresh ? fresh.input + fresh.output + fresh.cacheRead + fresh.cacheCreation : 0;
    const engine = engineFor(a.current.provider, a.current.model);
    const hasPending = (): boolean => (noProgressPendingWork(a.id, tasks ??= tasksOf(hive.tasks()), hive.inbox(a.id), unityBroker.waitingCardIds(a.id), campHeldCardIds(a.id, tasks, hive, checkpointRestarts.has(a.id)))?.taskIds.length ?? 0) > 0;
    const isQuotaBlocked = (): boolean => quotaBlockedFor(a.id, a.current, now, exhaustedEngines(now));
    engineOutages.trialStarted(a.id, engine, now, () => hasPending() && !switchingHeld(a.id) && !isQuotaBlocked());
    const verdict = firstTurnWatch.check(a.id, {
      sessionAtMs: session.atMs,
      readyAtMs: spawnStallWatch.readyAt(a.id),
      activityAt: tokens > 0 ? modelActivityAt(a.id, tokens, now) : 0,
      nowMs: now,
      isBoss: false,
      // Read only at the window.
      get pending() { return hasPending(); },
      get switchPending() { return switchingHeld(a.id); },
      get quotaBlocked() { return isQuotaBlocked(); }
    });
    if (verdict === 'answered') { if (engine) engineOutages.answered(engine, now); continue; }
    if (verdict !== 'failed') continue;
    const reason = `no model output in its first ${FIRST_TURN_MS / 60_000} min`;
    const elsewhere = agentWalk(a, now).walk.some((w) => {
      const other = engineFor(w.entry.provider, w.entry.model);
      return other !== engine && !engineOutages.blocks(a.id, other, now);
    });
    saveFirstTurnEvidence(a.id, engine, reason, now);
    const silent = { sinceMs: session.atMs, once: true };
    if (elsewhere) { engineFailed(a.id, engine, reason, now, silent); continue; }
    if (engine) engineOutages.workerFailed(a.id, engine, reason, now, { answering: engineAnsweredSince(engine, a.id, silent.sinceMs), once: true });
    hive.appendLog({ kind: 'first-turn-failed', agentId: a.id, engine, restart: false, why: 'every other engine on its walk is held' } as never);
  }
}

export async function limitBeat(): Promise<void> {
  const now = Date.now();
  const reg = hive.registry();
  ensureRefusalsLoaded();
  refreshAgyRefusals();
  /** Live agents whose own last turn was refused: they were mid-task. */
  const refused = new Set<string>();
  for (const [ptyId, agentId] of [...ptyToAgent]) {
    const s = liveSessions.get(agentId);
    if (!s || !ptyId) continue;
    const hit = await agentLimitHitAsync(agentId);
    if (!hit) continue;
    const engine = engineFor(s.provider, liveModelOf(agentId));
    if (engine && (restoredAt.get(engine) ?? 0) >= hit.atMs) continue;
    refused.add(agentId);
    if (!engine || s.provider === 'antigravity') continue;
    const until = hitUntil(hit);
    const prevHit = limitHits.get(engine);
    const before = prevHit?.untilMs ?? 0;
    const beforeAt = prevHit?.atMs ?? 0;
    if (until > now && (until > before || hit.atMs > beforeAt)) {
      limitHits.set(engine, { untilMs: Math.max(until, before), source: `${agentId}: ${hit.message.slice(0, 120)}`, atMs: Math.max(hit.atMs, beforeAt) });
      if (until > before) hive.appendLog({ kind: 'limit-hit', agentId, engine, resetAt: new Date(until).toISOString() });
    }
  }

  let beatTasks: ReturnType<typeof tasksOf> | null = null;
  const hasWork = (id: string): boolean => hive.ownWorkReason(id, beatTasks ??= tasksOf(hive.tasks()), hive.inbox(id)) !== null;

  // A refused turn on a held card is not resumed either.
  const resumable = (id: string, refused: boolean): boolean => (refused && !hive.heldOffCards(id).length) || hasWork(id);

  const ALL_ENGINES: EngineId[] = ['codex', 'claude', 'agy', 'agy-claude'];
  const windows = engineWindows();
  const codexLimits = readCodexLimits();
  const ordinaryUsageAllowed = codexLimits?.ordinaryUsageAllowed;
  codexResetCreditNotices.check(codexLimits, now);
  reservationExpiryNotices.check(parseReservations(readConfig().reservations), now);
  claudeResetGrantNotices.check({ resetGrants: readClaudeResetGrants(now) }, now);

  for (const engine of ALL_ENGINES) {
    const spent = spentUntil(windows[engine], now);
    if (spent !== undefined) {
      const sampleAt = windows[engine]?.find((w) => w && typeof w.sampleAtMs === 'number')?.sampleAtMs ?? now;
      if ((restoredAt.get(engine) ?? 0) < sampleAt) {
        previouslyExhausted.set(engine, Math.max(previouslyExhausted.get(engine) ?? 0, sampleAt));
      }
    }
  }
  for (const [engine, ex] of limitHits) {
    previouslyExhausted.set(engine, Math.max(previouslyExhausted.get(engine) ?? 0, ex.atMs));
  }

  const allActiveAgyRefusals = agyRefusals.activeRecords(now);
  for (const engine of ALL_ENGINES) {
    const activeWaits = [...limitWaits.values()].filter((w) => w.engine === engine && !w.capacityRestored);
    const activeRefusals = allActiveAgyRefusals.filter((r) => engineFor('antigravity', r.model) === engine && r.atMs > (restoredAt.get(engine) ?? 0));
    const wasExhausted = previouslyExhausted.has(engine) || limitHits.has(engine) || activeWaits.length > 0 || activeRefusals.length > 0;
    if (!wasExhausted) continue;
    const exhaustedAtMs = Math.max(
      previouslyExhausted.get(engine) ?? 0,
      limitHits.get(engine)?.atMs ?? 0,
      ...activeWaits.filter((w) => typeof w.atMs === 'number').map((w) => w.atMs!),
      ...activeRefusals.map((r) => r.atMs)
    );
    if (isCapacityRestored(engine, windows[engine], { ordinaryUsageAllowed, wasExhausted: true, exhaustedAtMs })) {
      const sampleAtMs = windows[engine]?.find((w) => w && typeof w.sampleAtMs === 'number')?.sampleAtMs ?? now;
      limitHits.delete(engine);
      previouslyExhausted.delete(engine);
      restoredAt.set(engine, Math.max(restoredAt.get(engine) ?? 0, sampleAtMs));
      const wokenAgents: string[] = [];
      for (const [id, w] of limitWaits) {
        if (w.engine !== engine) continue;
        w.capacityRestored = true;
        if (!closingTime.isActive() && canResumeLimitWait(w, { capacityRestored: true, nowMs: now, resumeAtMs: w.resumeAtMs })) {
          wokenAgents.push(id);
          limitWaits.delete(id);
          if (ptyForAgent(id) && resumable(id, w.refused) && restoredNoticeDue(w, currentForNotice(id, now))) {
            hive.appendLog({ kind: 'limit-resume', agentId: id, provider: w.provider });
            try { liveWebContents()?.send('hive:limitResume', { agentId: id, text: limitResumeText(w.provider, 'capacity-restored') }); } catch { /* window torn down */ }
          }
        }
      }
      const evt = createCapacityRestoredEvent(engine, now, {
        ...(engine === 'codex' && ordinaryUsageAllowed !== undefined ? { ordinaryUsageAllowed } : {}),
        ...(wokenAgents.length ? { wokenAgents } : {})
      });
      hive.appendLog(evt);
    }
  }

  const map = exhaustedEngines(now, windows);
  const readings = engineReadings(now);
  const { live, dormant } = limitRosterAgents();
  const seen = new Set<string>();
  const thresholds = getEngineThresholds(readConfig());
  /** The agent's walk for its card, as entries and the tier group of each (walkGroupOf). */
  const walkOf = (a: LimitAgentView, w = a.pinned ? null : agentWalk(a, now)): { list: AgentModelEntry[]; groups: string[] } => {
    if (w?.difficulty === 'hard') {
      const eligible = w.walk.filter((x) => hardStepEntry(w, x.entry));
      return { list: eligible.map((x) => x.entry), groups: eligible.map((x) => x.fallback ? 'art fallback' : x.preferred ? 'reserved' : x.tier) };
    }
    const own = !w?.walk.length ? { list: [a.current], groups: [a.tier as string] } : { list: w.walk.map((x) => x.entry), groups: w.walk.map((x) => walkGroupOf(w, x)) };
    // Claude entries off the walk last: while one has room the agent is not held at a limit.
    // The local model ranks after them: it is the Boss's last resort, taken only when Claude is full too.
    const isLocal = (e: AgentModelEntry): boolean => e.provider === 'claude' && isLocalModel(e.model);
    const locals = own.list.filter(isLocal);
    if (locals.length) { own.groups = own.groups.filter((_, i) => !isLocal(own.list[i])); own.list = own.list.filter((e) => !isLocal(e)); }
    if (!a.pinned && walkMayFallToClaude(w)) for (const e of claudeFallbackFor(a.id, a.isGod)) if (!own.list.some((o) => sameEntry(o, e))) { own.list.push(e); own.groups.push('fallback'); }
    for (const e of locals) { own.list.push(e); own.groups.push('fallback'); }
    return own;
  };
  const decide = (a: LimitAgentView, mayLeave: boolean) => {
    // A credits-only or local-only agent never leaves its engine: it waits at the limit.
    const cfg = readConfig();
    const creditsOnly = isCreditsOnly(cfg, a.id);
    const canSwitch = mayLeave && !creditsOnly;
    // A worker on the engine set on its card waits there: a switch would only end its session.
    const cardEngine = engineSetOnCard(a.id);
    const onCardEngine = !!cardEngine && sameEntry(cardEngine, a.current);
    const allowSwitch = canSwitch && !isLocalOnlyAgent(cfg, a.id) && !onCardEngine;
    const walk = a.pinned ? null : agentWalk(a, now);
    const { list, groups } = walkOf(a, walk);
    const cands = list.map((e) => {
      const c = candidateFor(e, a.id);
      return walk?.difficulty === 'hard' && isExhausted(map, c.engine, now) ? { ...c, blocked: true } : c;
    });
    const pick = pickByTier(groups, cands, (l) => limitSwitchPick(l, readings, now, { thresholds }));
    const current = engineFor(a.current.provider, a.current.model);
    // A worker parked on agy's folder-trust prompt is an engine failure: move it like a refusal.
    const trustFail = a.current.provider === 'antigravity' ? agyTrustWatch.failure(a.id, now) : undefined;
    const rawNamed = a.current.provider === 'antigravity' ? (a.current.model ? agyRefusals.active(a.current.model, now) : agyRefusals.forAgent(a.id, undefined, now)) : undefined;
    const namedEngine = rawNamed ? (engineFor('antigravity', rawNamed.model) ?? current) : current;
    const named = rawNamed && (!namedEngine || (restoredAt.get(namedEngine) ?? 0) < rawNamed.atMs) ? rawNamed : undefined;
    if (named && namedEngine) previouslyExhausted.set(namedEngine, Math.max(previouslyExhausted.get(namedEngine) ?? 0, named.atMs));
    const blockedUntil = named ? hitUntil(named) : trustFail?.untilMs;
    const decision = blockedUntil !== undefined && !isExhausted(map, current, now)
      ? allowSwitch && pick && !cands[pick.index].blocked
        ? { kind: 'switch' as const, index: pick.index }
        : { kind: 'wait' as const, untilMs: blockedUntil }
      : limitDecision(current, cands, pick, map, now, allowSwitch, creditsOnly);
    return { current, decision, list, until: blockedUntil ?? (current ? map[current]?.untilMs : undefined), atMs: named?.atMs ?? (current ? (limitHits.get(current)?.atMs ?? previouslyExhausted.get(current)) : undefined) };
  };
  // `locked`: no entry on the list has room, so only the reset frees it. The other holds
  // wait for a quiet terminal or for work, then switch, and are not worth a toast.
  const hold = (a: LimitAgentView, engine: EngineId, untilMs: number | undefined, locked: boolean, atMs?: number): void => {
    const prev = limitWaits.get(a.id);
    const effUntilMs = prev && prev.engine === engine && prev.resetAtMs !== undefined && untilMs === now + 1 ? prev.resetAtMs : untilMs;
    const resumeAtMs = effUntilMs !== undefined ? effUntilMs + RESUME_GRACE_MS : undefined;
    const wasRefused = refused.has(a.id) || !!prev?.refused;
    const waitAtMs = atMs ?? prev?.atMs ?? limitHits.get(engine)?.atMs ?? previouslyExhausted.get(engine) ?? now;
    if (!prev || prev.resumeAtMs !== resumeAtMs || prev.refused !== wasRefused || prev.atMs !== waitAtMs) {
      limitWaits.set(a.id, {
        provider: a.current.provider,
        engine,
        refused: wasRefused,
        atMs: waitAtMs,
        ...(prev?.capacityRestored ? { capacityRestored: true } : {}),
        ...(effUntilMs !== undefined ? { resetAtMs: effUntilMs, resumeAtMs } : {})
      });
    }
    if (!prev) hive.appendLog({ kind: 'limit-hold', agentId: a.id, engine, resetAt: effUntilMs ? new Date(effUntilMs).toISOString() : undefined });
    if (locked) limitLockNotices.held(a.id, a.name, a.current.provider, effUntilMs);
  };
  // Spawn-request workers are not on the roster; they run their one engine to the end.
  const offRoster: LimitAgentView[] = [];
  for (const agentId of ptyToAgent.values()) {
    const s = liveSessions.get(agentId);
    if (!s || live.some((a) => a.id === agentId)) continue;
    const current: AgentModelEntry = { provider: s.provider };
    offRoster.push({ id: agentId, name: reg.agents[agentId]?.name ?? agentId, isGod: false, pinned: true, current, tier: 'medium', walk: [current] });
  }
  for (const a of [...live, ...offRoster]) {
    const ptyId = ptyForAgent(a.id);
    if (!ptyId) continue;
    seen.add(a.id);
    if (isLocalOnlyAgent(readConfig(), a.id)) {
      limitWaits.delete(a.id);
      continue;
    }
    const pending = pendingSwitches.get(a.id);
    if (pending && (pending.manual || now - pending.proposedAt < SWITCH_REPROPOSE_MS)) continue;
    const r = reg.agents[a.id];
    const canSwitch = !a.pinned && !liveWorkers.has(ptyId) && !r?.onHold && !failedLimitSwitchPtys.has(ptyId);
    const { current, decision, list, until, atMs } = decide(a, canSwitch);
    // Parked on the trust prompt, the worker has no turn to lose and its screen never goes quiet for long.
    const trustFailed = a.current.provider === 'antigravity' && agyTrustWatch.isFailed(a.id, now);
    const step = resolveLiveLimitStep({
      decisionKind: decision.kind,
      current,
      existingWait: limitWaits.get(a.id),
      closingTimeActive: closingTime.isActive(),
      refused: refused.has(a.id) || trustFailed,
      hasWork: hasWork(a.id),
      quiet: trustFailed || now - (ptyManager.lastOutputAt(ptyId) ?? 0) >= WORKER_WAKE_IDLE_MS
    });
    if (step.clearWait) limitWaits.delete(a.id);
    if (pending && step.action !== 'switch') {
      pendingSwitches.delete(a.id);
      if (!checkpointRestarts.has(a.id)) switchHoldClock.clear(a.id);
    }
    if (step.action === 'continue') {
      if (decision.kind === 'ok') failedLimitSwitchPtys.delete(ptyId);
      continue;
    }
    if (step.action === 'hold') {
      hold(a, current!, step.hard ? (decision as { kind: 'wait'; untilMs: number }).untilMs : until, step.hard, atMs);
      continue;
    }
    if (step.action !== 'switch' || decision.kind !== 'switch') continue;
    const to = entryLabel(list[decision.index]);
    const from = entryLabel(a.current);
    const resetAtMs = until;
    limitWaits.delete(a.id);
    const proposal = { from, to, toEntry: list[decision.index], resetAtMs, proposedAt: Date.now() };
    switchHoldClock.observe(a.id, true, proposal.proposedAt);
    pendingSwitches.set(a.id, proposal);
    await writeHandoff(a, from, to, resetAtMs);
    if (pendingSwitches.get(a.id) !== proposal) continue;
    try { liveWebContents()?.send('hive:limitSwitchDue', { agentId: a.id, isGod: a.isGod }); } catch { /* window torn down */ }
    console.log('[limit] proposing switch', a.id, from, '->', to);
  }
  for (const a of dormant) {
    seen.add(a.id);
    if (isLocalOnlyAgent(readConfig(), a.id) && cardDifficulty(a.id) !== 'hard') {
      limitWaits.delete(a.id);
      continue;
    }
    const walk = a.pinned ? null : agentWalk(a, now);
    // A pinned assistant still takes its card's engine, as in the picker; only a credits-only agent ignores it.
    // A hold skips an SDK worker whole, so its scheduler leaves out just the waiting card instead.
    const cardEngine = creditsOnlyEntry(a.id) || isAgentSdkAgent(a.id) ? null : dormantCardEngine(a.id, walk ?? agentWalk(a, now), map, now);
    if (cardEngine === 'wait') { holdDormantCardEngine(a.id); continue; }
    if (cardEngine === 'ready') { if (!closingTime.isActive()) limitWaits.delete(a.id); continue; }
    if (walk?.difficulty === 'hard') {
      const pick = pickAgentEntry({ walk, readings, nowMs: now, thresholds, candidateOf: (e) => {
        const c = candidateFor(e, a.id);
        return isExhausted(map, c.engine, now) ? { ...c, blocked: true } : c;
      } });
      if (pick.quotaBlocked) holdDormantHardStep(a.id, a.current.provider);
      else if (!closingTime.isActive()) limitWaits.delete(a.id);
      continue;
    }
    if (limitWaits.get(a.id)?.reason) limitWaits.delete(a.id);
    const { list } = walkOf(a, walk);
    const engines = list.map((e) => engineFor(e.provider, e.model));
    if (list.every((entry, i) => isExhausted(map, engines[i], now) || refusedEntry(entry, now, a.id))) {
      const soonest = Math.min(...list.map((entry, i) => Math.max(map[engines[i]!]?.untilMs ?? 0,
        entry.provider === 'antigravity' ? Math.max(hitUntil((entry.model ? agyRefusals.active(entry.model, now) : agyRefusals.forAgent(a.id, undefined, now)) ?? { atMs: 0, message: '' }), agyTrustWatch.failure(a.id, now)?.untilMs ?? 0) : 0)));
      hold(a, engines[0]!, soonest, true);
    } else if (!closingTime.isActive() && limitWaits.has(a.id)) {
      const w = limitWaits.get(a.id)!;
      const hasAlt = list.some((entry, i) => engines[i] !== w.engine && !isExhausted(map, engines[i], now) && !refusedEntry(entry, now, a.id));
      if (hasAlt || canResumeLimitWait(w, { capacityRestored: w.capacityRestored === true, nowMs: now, resumeAtMs: w.resumeAtMs })) {
        limitWaits.delete(a.id);
      }
    }
  }
  for (const [id, w] of limitWaits) {
    if (!seen.has(id)) { limitWaits.delete(id); continue; }
    if (!w.engine) continue;
    const entry = [...live, ...dormant].find((a) => a.id === id)?.current;
    if ((entry && refusedEntry(entry, now, id)) || isExhausted(map, w.engine, now) || !canResumeLimitWait(w, { capacityRestored: w.capacityRestored === true, nowMs: now, resumeAtMs: w.resumeAtMs })) continue;
    // A resume restarts the agent's work; the wait stays until closing time ends or is cancelled.
    if (closingTime.isActive()) continue;
    limitWaits.delete(id);
    if (ptyForAgent(id) && resumable(id, w.refused) && restoredNoticeDue(w, currentForNotice(id, now))) {
      hive.appendLog({ kind: 'limit-resume', agentId: id, provider: w.provider });
      try { liveWebContents()?.send('hive:limitResume', { agentId: id, text: limitResumeText(w.provider, w.capacityRestored ? 'capacity-restored' : undefined) }); } catch { /* window torn down */ }
    }
  }
  for (const id of pendingSwitches.keys()) if (!ptyForAgent(id)) { pendingSwitches.delete(id); modelSwitcher.completed(id); clearCheckpointRestart(id); }
  for (const r of agyRefusals.pendingNotices()) {
    if (hitUntil(r) <= now) { agyRefusals.markNotified(r); continue; }
    const id = `quota-${noticeKey(r)}-${r.source}`;
    const inbox = hive.root() ? join(hive.root()!, 'agents', reg.godId ?? 'god', 'inbox') : null;
    if (inbox && (existsSync(join(inbox, `${id}.json`)) || existsSync(join(inbox, '.done', `${id}.json`)))) {
      agyRefusals.markNotified(r); continue;
    }
    hive.send({ id, to: 'boss', act: 'inform', digest: true, bossKind: 'quota-refusal', subject: `Quota refusal: ${r.agentId}`,
      body: `${r.agentId}: antigravity/${r.model} refused work (${r.errorId}); resets ${agentStamp(hitUntil(r))}. Source: ${r.source}; first seen ${agentStamp(r.seenAtMs)}; switch pending: ${pendingSwitches.has(r.agentId)}.`,
      requires_reply: false }, 'harness');
    agyRefusals.markNotified(r);
  }
  // Per-beat stall ladder (stallLadder.ts, card 2233). Rows are built one agent at a time, so an agent's facts are read
  // only when the loop reaches it, and the reason and the rung's work are built only when the watch fires.
  const quietHoldsPath = hive.root() ? join(hive.root()!, QUIET_HOLDS_FILE) : '';
  let quietHoldsLoaded = quietHolds.size > 0;
  const stallSkipLog = new StallSkipLog();
  function* stallRows(): Generator<StallRow<NonNullable<ReturnType<typeof noProgressPendingWork>>>> {
    if (!quietHoldsLoaded) { quietHoldsLoaded = true; for (const [id, rec] of readQuietHolds(quietHoldsPath)) quietHolds.set(id, rec); }
    const visited = new Set<string>();
    let holdsDirty = false;
    stuckEscalator.sweepMoved();
    for (const a of [...live, ...dormant]) {
      visited.add(a.id);
      const sdkEnrolled = (): boolean => (readConfig().agentSdkAgents ?? []).includes(a.id);
      const provider = reg.agents[a.id]?.provider;
      const session = liveSessions.get(a.id);
      const usage = telemetry.snapshot().usage.find((u) => u.agentId === a.id)
        ?? offTranscriptUsage(a.id, provider, reg.agents[a.id]?.sessionId);
      const workActivity = Math.max(lastWorkAt(a.id), modelActivityAt(a.id, usage ? usage.input + usage.output + usage.cacheRead + usage.cacheCreation : 0, now));
      // session.atMs gives a fresh normal session a startup window while ok, but must not reset an active stall episode after restart.
      const activity = stallLadder.state(a.id) === 'ok' ? Math.max(workActivity, session?.atMs ?? 0) : workActivity;
      const { pending, skip, pendingKey, waitKey, open } = stallWorkOf(a.id, beatTasks ??= tasksOf(hive.tasks()), !!reg.agents[a.id]?.onHold, now);
      const skipRow = stallSkipLog.note(a.id, open.length ? String(open[0].id) : '', skip);
      if (skipRow) hive.appendLog({ kind: 'stall-watch-skip', ...skipRow } as never);
      const lastActivityAt = (): number => { const q = todoNudger.quietMs(a.id, now); return q === null ? 0 : now - q; };
      const { quiet, ladderPending, idleFirst } = stallGate({
        pending, isBoss: !!a.isGod, live: live.includes(a), nudgedKey: idleStallNudged.get(a.id), pendingKey,
        atRest: () => agentAtRest(a.id, beatTasks as unknown as NudgeCard[]),
        answered: () => answeredWithoutWork(ladderNudges.get(a.id), waitKey, lastActivityAt(), lastWorkAt(a.id), true),
      });
      if (quiet && pending) {
        const name = reg.agents[a.id]?.name ?? a.id;
        const doingIds = pending.taskIds.filter((id) => String((beatTasks as unknown as NudgeCard[]).find((t) => String(t?.id) === id)?.status) === 'doing');
        if (runQuietBeat({
          holds: quietHolds, agentId: a.id, name, waitKey, now, taskIds: pending.taskIds, messageIds: pending.messageIds, doingIds, told: quietWaitTold,
          appendLog: (row) => hive.appendLog(row as never),
          send: (m) => { hive.send(m as never, 'harness'); },
          patchTask: (id, patch) => { hive.patchTask(id, patch as never); }
        })) holdsDirty = true;
      } else if (!quiet && quietHolds.delete(a.id)) holdsDirty = true;
      const quotaBlocked = (): boolean => noProgressQuotaBlocked(sdkEnrolled(), quotaBlockedFor(a.id, a.current, now, exhaustedEngines(now)));
      yield {
        id: a.id,
        pending: ladderPending,
        activity,
        ...(idleFirst ? { thresholdMs: IDLE_NO_PROGRESS_MS } : {}),
        live: live.includes(a),
        isBoss: a.isGod === true,
        // Read only when the watch fires, so a healthy agent pays nothing for it.
        get quotaBlocked() { return quotaBlocked(); },
        // An enrolled headless SDK agent is described by its own wake alone (a failed wake, or its stream). A healthy
        // stream is no stall: the ladder clears and the watch's one-shot is released.
        reason: () => {
          let startup: Parameters<typeof noProgressReason>[2];
          const hasUsage = startupHasUsage(provider, usage, session);
          if (provider === 'antigravity') { const t = agyTrustStartup(agyTrustWatch, a.id, hasUsage, session); if (t && ptyForAgent(a.id)) startup = t; }
          if (!hasUsage && session?.provider === 'codex' && session.codexHome && ptyForAgent(a.id)) {
            const rollout = agentSessionLog(a.id, 'codex', session.cwd);
            let hasRollout = false;
            try {
              if (rollout) {
                const st = statSync(rollout);
                hasRollout = st.size > 0 && st.mtimeMs >= session.atMs;
              }
            } catch { /* rollout disappeared */ }
            startup = { codexHome: session.codexHome, spawnedAt: session.atMs, now, hasRollout };
          }
          const enrolled = sdkEnrolled();
          return noProgressReasonFor({
            enrolled, reserveHeld: enrolled && creditsLedger.reserveRefusal('sdk-wake') !== null,
            provider, hasUsage, startup,
            last: agentSdkScheduler.lastWakeFailure(a.id), givenUp: agentSdkScheduler.givenUp(a.id), activityAt: activity,
            wake: sdkWakeActivity(agentSdkScheduler, a.id, now), now, stallMs: SDK_WAKE_STALL_MS
          });
        },
        unstarted: () => unstartedTodoCardIds(a.id, beatTasks ??= tasksOf(hive.tasks()), new Set(unityBroker.waitingCardIds(a.id))),
        act: createStallActs(a.id, {
          nudger: stallNudgeHandler,
          restart: restartStalled,
          release: releaseStalled,
          escalate: (_id, reason, work) => {
            if (reason === CODEX_TRUST_STALL_REASON) hive.appendLog({ kind: 'codex-onboarding-stall', agentId: a.id, reason });
            logStallRung(a.id, 'escalate', { reason });
            // Card 2396 (Boss ruling Q1): the Boss's own stall notice wakes it once per stuck spell and pending set.
            if (a.isGod) {
              const gate = bossStallGate.check(a.id, work, activity, now);
              if (!gate.due) { hive.appendLog({ kind: 'boss-stall-repeat', agentId: a.id, reason, pending: gate.key }); return; }
            }
            hive.send(noProgressMail(a, { reason, quotaBlocked: quotaBlocked(), switchPending: pendingSwitches.has(a.id), pending: work }), 'harness');
          }
        })
      };
    }
    if (sweepQuietHolds(quietHolds, visited)) holdsDirty = true;
    if (holdsDirty) writeQuietHolds(quietHoldsPath, quietHolds);
  }
    checkFirstTurns(live, now);
  runStallLadderBeat(noProgressWatch, stallLadder, now, stallRows(), { held: turnsHeld });
  limitLockNotices.keepOnly(limitWaits.keys());
}

/** Load-time steps of index.ts, run in their original order (index.ts calls installLimits). */
export function installLimits(): void {

  // The DB reader supplies absolute timestamps even when terminal frames were missed.
  ptyManager.setOutputObserver((ptyId, data, tail) => {
    const agentId = ptyToAgent.get(ptyId);
    const session = agentId ? liveSessions.get(agentId) : undefined;
    if (!agentId || session?.provider !== 'antigravity') return;
    let terminal = refusalTerminals.get(ptyId);
    if (!terminal) { terminal = new AgyRefusalTerminal(); refusalTerminals.set(ptyId, terminal); }
    const geometry = ptyManager.geometry(ptyId);
    if (geometry) terminal.resize(geometry.cols, geometry.rows);
    const launchAt = session.atMs;
    const launchCwd = session.cwd;
    terminal.write(data, (r) => {
      if (ptyToAgent.get(ptyId) !== agentId) return;
      const model = liveModelOf(agentId);
      if (!r || !model || (r.resetInMs === undefined && !r.errorId)) return;
      try {
        ensureRefusalsLoaded();
        agyRefusals.terminal(agentId, model, r, Date.now());
        scheduleLimitBeat(500);
      } catch (e) { console.error('[limit] terminal refusal failed:', e); }
    }, (screen) => {
      if (ptyToAgent.get(ptyId) !== agentId || liveSessions.get(agentId)?.atMs !== launchAt) return;
      noteAgyTrustScreen(agentId, screen, launchCwd, launchAt);
    });
  });

  ipcMain.handle('hive:limitWaits', (): LimitWaits => limitWaits.snapshot());

  /** The renderer carries out a proposed limit switch: main ends the session the dormant
   *  way (worktree kept, registry dormant), and the renderer moves the card to the
   *  restorable list and wakes it, which balances it onto the new engine. */
  ipcMain.handle('hive:limitSwitch', (evt, agentId: unknown): { ok: boolean; wake?: boolean; error?: string } => {
    if (typeof agentId !== 'string' || isDesktopSender(evt.sender)) return { ok: false, error: 'invalid' };
    if (expireSwitchHold(agentId, Date.now())) return { ok: false, error: 'switch timed out' };
    const p = pendingSwitches.get(agentId);
    const ptyId = ptyForAgent(agentId);
    if (!p || !ptyId) return { ok: false, error: 'no switch pending' };
    if (closingTime.isActive()) return { ok: false, error: 'wrap-up' };
    pendingSwitches.delete(agentId);
    if (p.toEntry) limitTargets.set(agentId, { entry: p.toEntry, atMs: Date.now() });
    ptyManager.kill(ptyId, { caller: 'limits', reason: 'usage-limit handling ended the session' });
    teardownPty(ptyId, { dormant: true, caller: 'teardown-dormant:limit-switch', reason: 'engine limit switch parks the PTY' });
    const verdict = restartVerdict(agentId, p, nextOpenCard(agentId)?.id, hive.registry().godId);
    if (!verdict.run) {
      hive.appendLog(verdict.logRow as Parameters<typeof hive.appendLog>[0]);
      console.log('[model] restart cancelled', agentId, verdict.reason);
      checkpointMail.drop(agentId);
      modelSwitcher.completed(agentId);
      clearCheckpointRestart(agentId);
      // The session is already closed dormant; only the wake is cancelled.
      return { ok: true, wake: false, error: verdict.reason };
    }
    const switchRow = switchLogRow(p, agentId);
    if (switchRow) hive.appendLog(switchRow as Parameters<typeof hive.appendLog>[0]);
    console.log(p.manual ? '[model] switched' : '[limit] switched', agentId, p.from, '->', p.to);
    modelSwitcher.completed(agentId);
    clearCheckpointRestart(agentId);
    checkpointMail.release(agentId);
    return { ok: true };
  });
}

/** A rendered screen of a live agy launch. The trust prompt is an engine failure: log it once per
 *  launch and run the limit beat now, which moves the worker off agy instead of leaving it idle. */
export function noteAgyTrustScreen(agentId: string, screen: string, launchCwd: string, launchAt: number): void {
  if (!agyTrustWatch.observe(agentId, screen, launchCwd, launchAt)) return;
  hive.appendLog({ kind: 'agy-folder-trust-stall', agentId, cwd: launchCwd, engineFailure: true });
  scheduleLimitBeat(500);
}

export function scheduleLimitBeat(delayMs = 1500): void {
  if (limitStopTimer) return;
  limitStopTimer = setTimeout(() => {
    limitStopTimer = null;
    void runLimitBeat().catch((e) => console.error('[limit beat]', e));
  }, delayMs);
}

/** The model the agent's live session runs, from its roster entry (the Boss's from config). */
export function liveModelOf(agentId: string): string | undefined {
  const { live } = limitRosterAgents();
  return live.find((a) => a.id === agentId)?.current.model
    ?? agyRefusals.forAgent(agentId, undefined, Date.now())?.model;
}
/** Automatic hard-card requests stay queued while their eligible models are unavailable. */
export const hardSpawnRetryAt = new Map<string, number>();
export const HARD_SPAWN_RETRY_MS = 60_000;
