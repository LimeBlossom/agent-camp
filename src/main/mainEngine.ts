// Engine choice, agent picker, restarter and model switcher (split out of index.ts by card 4500)
import { checkpointWaits } from './projectSwitches';
import { ipcMain } from './electronBridge';
import type { WaitEngine } from '../shared/waitingOn';
import { capturePage } from './pageCapture';
import { openCaptureWindow } from './pageCaptureWindow';
import { isEffortLevel, ledgerEffort } from '../shared/effort';
import { atEffort } from '../shared/modelCatalogCheck';
import { effortFor, settingEffort } from './effortSetting';import { SDK_AGENT_MODEL_CHOICE } from './agentSdkScheduler';
import { type HelperMode, type HelperPlan, claudeWorkerHelperPlan, planHelperCandidatesFromWalk, helperRunCapabilityReason, HELPER_READ_GUIDANCE } from './claudeHelper';
import { CODEX_INSPECTION_MODELS, codexInspectionReady } from './codexHelperInspection';
import { JAIL_PROVIDERS, isJailed, type JailPlan } from './agentJail';
import { probeJailProxy } from './jailProxy';
import { readFileSync, appendFileSync, statSync, openSync, readSync, closeSync, readdirSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { open as openAsync, stat as statAsync } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { ClaudeResetGrantNotices } from './claudeLimits';
import { sessionRoots, CodexResetCreditNotices, recentDateDirs } from './codexLimits';
import { AgyRefusalStore } from './agyRefusals';
import { readAgyRefusals } from './agyRefusalDb';
import { NoProgressWatch, NO_PROGRESS_MS, BossStallGate, AgyTrustWatch, campHeldCardIds, SwitchHoldClock, type HoldReason, isQuotaHold, HOLD_LABELS } from './quotaWatch';
import { StallLadder, type LadderNudge, type QuietHold, createStallNudgeHandler } from './stallLadder';
import { fleetHoldReason } from './fleetEngine';
import { AgyRefusalTerminal } from './agyRefusalTerminal';
import { cardEngineNote, cardEngineSkip, hardStepEntry, hardStepEntryHasRoom } from './tierPick';
import { type Tier, type AgentWalk, resolveAgentWalk, artWalkSettings, parseModelTiers, agentTierOf, CARD_ENGINE_WAIT, HARD_MODEL_WAIT, isTier, TIERS, needsTierMigration, withTopTier, planTierMigration, walkMayFallToClaude, cardWalkFields } from '../shared/modelTiers';
import { parseReservations } from '../shared/reservations';
import { ReservationExpiryNotices } from './reservationExpiry';
import { isLocalOnlyAgent, isLocalModel, LOCAL_ENTRY } from './localEngine';
import { buildSwitchChoices } from './switchChoices';
import { type EngineReadings, getEngineThresholds, type EngineId, readEngine, type EngineUsage, lockoutText, engineFor, SEVEN_DAYS_MS } from './engineChoice';
import { type AgentModelEntry, type AgentPlacement, entryExclusion, entryLabel, cleanModelList, type AgentBalancerPatch, sameEntry, type AgentBalancerState } from '../shared/modelBalance';
import { createModelSwitcher } from './modelSwitch';
import { createTestsCheckpoint, judgeHead } from './testsCheckpoint';
import { branchChangedFiles } from './approvedMerge';
import { redAtHead, tipPast } from './redOnBase';
import { createCheckpointMail } from './restartGuard';
import { createAgentPicker, claudeFallback, restartResumeEntry, resumeEntryOnTier } from './agentPick';
import { cardEngineEntry, parseModelEntry } from '../shared/modelEntry';
import { createStepBoundary } from './stepBoundary';
import { type CurrentStep, type StepsCard, reservedPinError, currentStep } from '../shared/cardSteps';
import { isSonnetOrBelow, noSonnetWork, sonnetRefusal, type NoSonnetWork } from '../shared/noSonnet';
import modelCatalogData from '../shared/modelCatalog.json';
import { liveModelFromLog } from '../shared/liveModel';
import { applyExhaustion, isExhausted, hitUntil, type ExhaustionMap, type Exhaustion, LimitLockNotices, type LimitHit, codexLimitHit, claudeLimitHit } from './providerLimits';
import { LimitWaitTable } from './limitWaitTable';
import { activeLimitHold, type LimitWait } from '../shared/limitHold';
import { readConfig, writeConfig } from './config';
import { createAgentRestarter } from './agentRestart';
import { KILL_GRACE_MS, isAlive, hardKillTree } from './procKill';
import { isCreditsOnly } from './creditsOnly';
import { liveTimings } from './timings';
import { projectDir } from './transcript';
import { rosterBackupDir } from './roster';
import { WORKER_WAKE_IDLE_MS } from './workerWake';
import { stallWorkFor, type StallWork } from './stallWork';
import { openCards, type NudgeCard } from './todoNudge';
import { tasksOf } from '../shared/dormantWake';
import { PICHU_ID, PICHU_MODEL } from '../shared/bossLane';
import { agyUsageSample } from './agyUsage';
import { codexUsageSample, codexRolloutTail } from './codexUsage';
import { CodexPollGuard } from './codexPollGuard';
import { providerPreset, isClaudeProvider, type AgentProvider, buildSpawnCommand, inferAgentProvider } from '../shared/agentProvider';
import { loadRuntimeModelCatalog } from './runtimeModelCatalog';
import { control, engineOutages, hive, hookServer, ptyManager, ptyToAgent, roster, spawnStallWatch, stuckEscalator, telemetry, todoNudger, toolCalls, turnsHeld } from './mainBoot';
import { allWindows, persist, teardownPty } from './mainPty';
import { breakerToast, lastWorkAt, liveWebContents, ptyForAgent } from './mainBeats';
import { type AgentSpawnOptions, creditsOnlyEntry, creditsOnlyPinRefusal, jailProxies, restartAgentJailProxy, spawnsJailed, endAgentSession } from './mainSpawn';
import { agentJobManager, appendEngineLedger, cardDifficulty, cardStep, engineWindows, ensurePhoneServer, exhaustedEngines, forCardOf, nextOpenCard, phoneToken, phoneUrl, sessionCard, spawnModelArg } from './mainIpc';
import { agentAtRest, closingTime, lastAgyModelOutput, logStallRung, nudgeStalled, runtimeCatalogSources } from './mainStall';
import { bootResume } from './mainPool';
import { waitForFreshStart } from './restartWait';
import { liveModelOf, writeHandoff } from './mainLimits';
import { agentSdkScheduler, isAgentSdkAgent, unityBroker } from './mainBrokers';

/** Each engine's reading for engine choice: the tighter window, with a window that has
 *  reset or resets within RESET_SOON_MS reading 0%, and an exhausted engine reading full
 *  until its reset whatever its meter last said. */
export function engineReadings(nowMs = Date.now(), cfg = readConfig()): EngineReadings {
  const options = { thresholds: getEngineThresholds(cfg) };
  const windows = engineWindows();
  const readings: EngineReadings = {};
  for (const id of Object.keys(windows) as EngineId[]) readings[id] = readEngine(windows[id], nowMs, options);
  return applyExhaustion(readings, exhaustedEngines(nowMs, windows), nowMs);
}

/** Percent used of each engine's tighter window, for the ledger. */
export function engineUsage(): EngineUsage {
  const r = engineReadings();
  const out: EngineUsage = {};
  for (const id of Object.keys(r) as EngineId[]) if (r[id]?.percent !== undefined) out[id] = r[id]!.percent;
  return out;
}

/** Each engine's pace (projected percent at reset, rounded) for the ledger. */
export function enginePace(r: EngineReadings): Partial<Record<EngineId, number>> {
  const out: Partial<Record<EngineId, number>> = {};
  for (const id of Object.keys(r) as EngineId[]) if (r[id]?.pace !== undefined) out[id] = Math.round(r[id]!.pace!);
  return out;
}

/** Each engine's projected lockout for the ledger, as the reason writes it ("~4.1d", "none"). */
export function engineLockout(r: EngineReadings): Partial<Record<EngineId, string>> {
  const out: Partial<Record<EngineId, string>> = {};
  for (const id of Object.keys(r) as EngineId[]) {
    const ms = r[id]?.lockoutMs;
    if (ms !== undefined) out[id] = ms > 0 ? lockoutText(ms) : 'none';
  }
  return out;
}

/** Why an agent cannot run an entry (its registry settings, or the CLI is not installed), or null. */
export function exclusionFor(agentId: string, isGod: boolean): (e: AgentModelEntry) => string | null {
  const cfg = readConfig();
  const localOnly = isLocalOnlyAgent(cfg, agentId);
  const ws = hive.workspaceOf(agentId);
  const sb = hive.codexSandboxOf(agentId);
  const placement: AgentPlacement = {
    unity: ws?.unity === true,
    extraDirs: ws?.extraDirs.length ?? 0,
    codexSandbox: sb.stored && cfg.agentSandbox === true ? sb.level : undefined,
    isGod,
    ...(spawnsJailed(cfg, agentId) ? { jailProviders: JAIL_PROVIDERS } : {})
  };
  return (e) => (localOnly ? 'the local-only trial has ended; explicitly clear this stale worker policy'
    : isLocalModel(e.model) ? 'the triage-local trial has ended' : entryExclusion(e, placement))
    ?? (ptyManager.isCommandAvailable(providerPreset(e.provider).defaultCommand) ? null : `${providerPreset(e.provider).defaultCommand} is not installed`);
}

/** The entries of a model list an agent can run on, plus why each other one is ruled out. */
export function allowedModelEntries(agentId: string, isGod: boolean, models: AgentModelEntry[]): {
  allowed: AgentModelEntry[]; excluded: Array<{ entry: AgentModelEntry; reason: string }>;
} {
  const why = exclusionFor(agentId, isGod);
  const excluded: Array<{ entry: AgentModelEntry; reason: string }> = [];
  const allowed: AgentModelEntry[] = [];
  for (const e of models) {
    const r = why(e);
    if (r) excluded.push({ entry: e, reason: r }); else allowed.push(e);
  }
  return { allowed, excluded };
}

/** Why a session of this agent may not run on Sonnet, from its role and the step it works (shared/noSonnet.ts). */
export function noSonnetFor(agentId: string, card: (StepsCard & { project?: unknown }) | undefined = sessionCard(agentId)): NoSonnetWork | undefined {
  const reg = hive.registry();
  if (reg.agents[agentId]?.isGod || agentId === reg.godId) return undefined;
  return noSonnetWork({ kind: card ? currentStep(card).kind : undefined, project: card?.project, role: reg.agents[agentId]?.role });
}

/** A manual pick on Sonnet for design or writing work: refused when offered or asked, not only dropped at the next pick. */
function sonnetPickRefusal(agentId: string, e: AgentModelEntry): string | null {
  const work = noSonnetFor(agentId);
  return work && isSonnetOrBelow(e) ? sonnetRefusal(work) : null;
}

/** An agent's tier walk for a fresh start (shared/modelTiers.ts): its card's difficulty
 *  (the Boss ignores it) and kind, the camp reservations, and what it cannot run. Without
 *  `forCard` it is the normal-card walk fleet.json and the Edit Agent modal show. */
export function agentWalk(a: { id: string; isGod: boolean; tier: Tier }, nowMs: number, forCard = true, card: (StepsCard & { project?: unknown; engine?: unknown }) | undefined = forCard ? sessionCard(a.id) : undefined): AgentWalk {
  const cfg = readConfig();
  const step = card ? currentStep(card) : null;
  // The card's difficulty and escalation both shape a worker's walk; the Boss ignores both.
  // An escalation applies at any difficulty (shared/modelTiers.ts cardEscalation).
  const onCard = forCard && !a.isGod;
  const difficulty = onCard ? step?.difficulty : undefined;
  if (isLocalOnlyAgent(cfg, a.id)) {
    return { tiers: [a.tier], walk: [], excluded: [{ entry: LOCAL_ENTRY, tier: a.tier, reason: 'retired local-only trial; choose a supported engine explicitly' }], notes: [], reservedAway: [] };
  }
  const escalation = onCard ? forCardOf(a.id)?.escalation : undefined;
  const cardEngine = onCard ? cardEngineEntry(card) : null;
  const walk = resolveAgentWalk({
    ...(cardEngine ? { cardEngine } : {}),
    tiers: parseModelTiers(cfg.modelTiers),
    agentTier: a.tier,
    isGod: a.isGod,
    difficulty,
    ...(escalation ? { escalation } : {}),
    nowMs,
    exclusion: exclusionFor(a.id, a.isGod),
    noSonnet: noSonnetFor(a.id, card),
    ...artWalkSettings(cfg),
    ...(forCard ? { reservations: parseReservations(cfg.reservations), kind: step?.kind } : {})
  });
  return walk;
}

/** The engines `agentId` could start its next card on now: those on its walk, and Claude when the pick may fall back
 *  to it, less the refused and the spent ones. Engine holds are not applied here (main/engineOutage.ts reads this). */
export function usableEnginesOf(agentId: string, nowMs: number): EngineId[] {
  const { live, dormant } = limitRosterAgents();
  const view = [...live, ...dormant].find((a) => a.id === agentId);
  if (!view) return [];
  const walk = agentWalk(view, nowMs);
  const spent = exhaustedEngines(nowMs);
  const engines = walk.walk.filter((w) => !refusedEntry(w.entry, nowMs, agentId)).map((w) => engineFor(w.entry.provider, w.entry.model));
  if (walkMayFallToClaude(walk)) engines.push('claude');
  return [...new Set(engines)].filter((e): e is EngineId => !!e && !isExhausted(spent, e, nowMs));
}

// Helper refusals affect helper launches only. The parent PTY's turn and quota
// restoration flow continue to use their own observations.
export const helperRefusedUntil = new Map<EngineId, number>();

/** The plan carries the effort: the helper runs in its own process, which cannot read the setting. */
export function campHelperPlanAtEffort(agentId: string, mode: HelperMode): HelperPlan {
  return { ...campHelperPlan(agentId, mode), effort: effortFor(sessionCard(agentId)) };
}

export function campHelperPlan(agentId: string, mode: HelperMode): HelperPlan {
  const cfg = readConfig();
  const session = liveSessions.get(agentId);
  if (!session) return { candidates: [], reasonCodes: ['session_unavailable'] };
  if (isCreditsOnly(cfg, agentId)) return { candidates: [], reasonCodes: ['credits_only'] };
  const hasBwrap = process.platform !== 'linux' || ptyManager.isCommandAvailable('bwrap');
  const hasSocat = process.platform !== 'linux' || ptyManager.isCommandAvailable('socat');
  const claudeCanRun = mode === 'read' || process.platform === 'darwin'
    || (process.platform === 'linux' && hasBwrap && hasSocat);
  if (isLocalOnlyAgent(cfg, agentId) || session.jail?.net?.localInference === true) return { candidates: [], reasonCodes: ['local_only'] };
  if (isClaudeProvider(session.provider) && !hive.isGod(agentId)) {
    // A Claude worker's helper is pinned to a cheap model by step kind: its own model would save nothing per token (card 2479).
    const pinned = claudeWorkerHelperPlan(cardStep(agentId)?.kind);
    const engine = engineFor('claude', pinned.candidates[0]?.model);
    const now = Date.now();
    if (!claudeCanRun || !ptyManager.isCommandAvailable('claude') || !engine || isExhausted(exhaustedEngines(now), engine, now) || (helperRefusedUntil.get(engine) ?? 0) > now) {
      return { candidates: [], reasonCodes: ['claude_unavailable'] };
    }
    return pinned;
  }
  if (session.provider !== 'codex' || (isJailed(cfg, agentId, hive.isReviewerAgent?.(agentId) ? agentId : hive.reviewerId()) && !session.jail?.net)) return { candidates: [], reasonCodes: ['agent_ineligible'] };
  const view = limitRosterAgents().live.find((v) => v.id === agentId);
  if (!view) return { candidates: [], reasonCodes: ['agent_ineligible'] };
  const now = Date.now();
  const walk = agentWalk(view, now);
  if (walk.blocked) return { candidates: [], reasonCodes: ['walk_blocked'] };
  const readings = engineReadings(now, cfg);
  const exhaustion = exhaustedEngines(now);
  const codexCommand = mode === 'read' && session.jail?.net
    ? ptyManager.commandPath('codex') : null;
  let codexReadReady: boolean | undefined;
  const claudeCli = ptyManager.isCommandAvailable('claude');
  const unavailable: 'available' | 'cli_missing' | 'quota_or_policy' = !claudeCli ? 'cli_missing' : 'quota_or_policy';
  const plan = planHelperCandidatesFromWalk(walk.walk, {
    mode,
    codexReadReady: !!codexCommand,
    codexNetworkJailAvailable: !!session.jail?.net,
    codexCommandAvailable: !!codexCommand,
    claudeRunReady: claudeCanRun,
    codexModelSupported: walk.walk.some(({ entry }) => entry.provider === 'codex' && !!entry.model && CODEX_INSPECTION_MODELS.includes(entry.model)),
    availability: { claude: unavailable },
    isAvailable: (entry) => {
      if (entry.provider === 'claude' && (!claudeCanRun || !claudeCli)) return false;
      const engine = engineFor(entry.provider, entry.model);
      if (!engine || isExhausted(exhaustion, engine, now) || refusedEntry(entry, now, agentId)
          || (helperRefusedUntil.get(engine) ?? 0) > now) return false;
      const used = readings[engine]?.percent ?? 0;
      if (used >= Math.min(100, entry.maxPercent ?? 100)) return false;
      if (entry.provider !== 'codex') return true;
      if (!codexCommand || !entry.model || !CODEX_INSPECTION_MODELS.includes(entry.model)) return false;
      codexReadReady ??= codexInspectionReady(codexCommand, session.codexHome);
      return codexReadReady;
    }
  });
  const candidates = plan.candidates;
  if (candidates.length > 0) return { candidates, reasonCodes: plan.reasonCodes, ...(codexReadReady && codexCommand ? { codexCommand } : {}) };
  const reason = mode === 'run'
    ? helperRunCapabilityReason({ platform: process.platform, hasBwrap, hasSocat })
    : HELPER_READ_GUIDANCE;
  return { candidates, reason, reasonCodes: plan.reasonCodes };
}

export function noteCampHelperRefusal(agentId: string, provider: string | undefined, model: string | undefined, message: string | undefined, resetAtMs: number | undefined): void {
  if (provider !== 'claude') return;
  if (message !== 'weekly limit' && message !== 'usage limit') return;
  if (liveSessions.get(agentId)?.provider !== 'codex' || isLocalOnlyAgent(readConfig(), agentId)) return;
  const engine = engineFor(provider, model);
  if (!engine) return;
  const atMs = Date.now();
  const validReset = typeof resetAtMs === 'number' && resetAtMs > atMs && resetAtMs <= atMs + SEVEN_DAYS_MS ? resetAtMs : undefined;
  helperRefusedUntil.set(engine, Math.max(helperRefusedUntil.get(engine) ?? 0, hitUntil({ atMs, message, resetAtMs: validReset })));
}

/** The retired triage-local trial is never eligible, including stale persisted pins. */
export const localDown = (e: AgentModelEntry): boolean => isLocalModel(e.model);

/** Whether an agent's pin to `e` still has room: not ruled out, refused, exhausted or held after an engine failure. */
export function pinUsable(agentId: string, isGod: boolean, e: AgentModelEntry, nowMs = Date.now(), exhaustion?: ExhaustionMap): boolean {
  const engine = engineFor(e.provider, e.model);
  return !localDown(e) && !exclusionFor(agentId, isGod)(e) && !refusedEntry(e, nowMs, agentId) && !isExhausted(exhaustion ?? exhaustedEngines(nowMs), engine, nowMs)
    && !engineOutages.blocks(agentId, engine, nowMs);
}

export const isGodAgent = (id: string): boolean => id === hive.registry().godId || !!hive.registry().agents[id]?.isGod;

export function workerTierForCurrent(current: AgentModelEntry | undefined) {
  return agentTierOf(undefined, parseModelTiers(readConfig().modelTiers), current);
}

/** Final authority for restore, direct restart/resume and main-initiated worker spawns.
 *  Validate the CLI argv against the card this launch is for without consuming a pin or repicking. */
export function hardLaunchError(opts: AgentSpawnOptions, provider: AgentProvider): string | undefined {
  const id = opts.hive?.id;
  if (!id || isGodAgent(id) || cardWalkFields(hive.launchCard(id)).difficulty !== 'hard') return;
  const current = { provider, model: spawnModelArg(provider, opts.args) };
  const now = Date.now();
  const walk = agentWalk({ id, isGod: false, tier: 'strong' }, now);
  const entry = hardStepEntry(walk, current);
  if (!entry) return `${HARD_MODEL_WAIT}. ${entryLabel(current)} is ineligible${walk.blocked ? `: ${walk.blocked}` : ''}.`;
  const readings = engineReadings(now);
  const c = candidateFor(entry, id);
  if (isExhausted(exhaustedEngines(now), c.engine, now) || !hardStepEntryHasRoom({ candidateOf: () => c, readings }, entry)) {
    return `${HARD_MODEL_WAIT}. ${entryLabel(entry)} has no quota available.`;
  }
}

/** Fresh-start picks over the tier walk for the next card's current step (main/agentPick.ts);
 *  one pick holds across card hops. Every call is logged to engine-ledger.jsonl. */
export let agentPicker!: ReturnType<typeof createAgentPicker>;

/** Load-time steps of index.ts, run in their original order (index.ts calls installEngine). */
export function installEngine(): void {
  agentPicker = createAgentPicker({
    exclusion: (id, e) => exclusionFor(id, isGodAgent(id))(e),
    now: () => Date.now(),
    nextCard: (id) => sessionCard(id),
    noteCard: noteCardOnce,
    walk: (id, _step, card, req) => {
      const view = [...limitRosterAgents().live, ...limitRosterAgents().dormant].find((v) => v.id === id);
      const cfg = readConfig();
      const tier: Tier = req.isGod
        ? (isTier(cfg.godTier) ? cfg.godTier : 'strong')
        : (view?.tier ?? workerTierForCurrent(req.current));
      return agentWalk({ id, isGod: req.isGod, tier }, Date.now(), true, card);
    },
    // A pin sticks while its entry has room and is not refused; it applies again after a reset.
    pin: (id) => modelSwitcher.pinned(id, (e) => pinUsable(id, isGodAgent(id), e)),
    usable: (id, e) => pinUsable(id, isGodAgent(id), e),
    fallback: (id) => claudeFallbackFor(id, isGodAgent(id)),
    limitTarget: (id) => { const t = limitTargets.get(id); return t && Date.now() - t.atMs < LIMIT_TARGET_TTL_MS ? t.entry : null; },
    readings: () => engineReadings(),
    candidateOf: (id, e) => candidateFor(e, id),
    thresholds: () => getEngineThresholds(readConfig()),
    ledger: appendEngineLedger,
    log: (row) => {
      const sessionId = hive.registry().agents[String(row.agentId)]?.sessionId;
      hive.appendLog({ ...row, ...(sessionId ? { sessionId } : {}) } as Parameters<typeof hive.appendLog>[0]);
    },
    reportPin: (id, text) => hive.send({ to: 'god', act: 'inform', subject: `${hive.registry().agents[id]?.name ?? id}: pin ignored for the current step`, body: text, requires_reply: false }, 'harness'),
    cloneRefusal: (id, cardId) => { const r = hive.lastCloneRefusal.get(id); return r && r.card === cardId ? r : null; },
    reportSwitchLoop: (id, text) => hive.send({ to: 'god', act: 'inform', subject: `${hive.registry().agents[id]?.name ?? id}: model switch is looping`, body: text, requires_reply: false }, 'harness'),
    fixedEntry: (id) => creditsOnlyEntry(id),
    ledgerExtras: (id, entry, walk) => {
      const readings = engineReadings();
      const difficulty = walk.difficulty;
      const view = [...limitRosterAgents().live, ...limitRosterAgents().dormant].find((v) => v.id === id);
      const card = forCardOf(id);
      return {
        tier: view?.tier, difficulty, usage: engineUsage(), pace: enginePace(readings), lockout: engineLockout(readings),
        effort: entry ? ledgerEffort(entry.provider, effortFor(sessionCard(id)), atEffort(entry.provider, entry.model ?? '', effortFor(sessionCard(id)))) : undefined,
        ...(card ? { sendBacks: card.sendBacks ?? 0 } : {})
      };
    }
  });

  ipcMain.handle('engine:chooseForAgent', (_evt, req: unknown) => {
    const r = (req ?? {}) as { agentId?: unknown; isGod?: unknown; current?: unknown };
    if (typeof r.agentId !== 'string' || !r.agentId) return null;
    const agentId = r.agentId;
    if (isLocalOnlyAgent(readConfig(), agentId)) {
      return { entry: null, quotaBlocked: false, reason: 'the local-only trial has ended; explicitly clear this stale worker policy', excluded: [] };
    }
    // A headless agent-sdk worker picks its model at each SDK wake (sdkWakeModelOf); no fresh-start pick here.
    if (isAgentSdkAgent(agentId)) return SDK_AGENT_MODEL_CHOICE;
    if (agentId === PICHU_ID) return { entry: { provider: 'claude', model: PICHU_MODEL }, quotaBlocked: false, reason: 'Pichu runs on its pinned dispatcher model', excluded: [] };
    const view = [...limitRosterAgents().live, ...limitRosterAgents().dormant].find((v) => v.id === agentId);
    const current = cleanModelList([r.current])[0] ?? view?.current;
    const isGod = view?.isGod ?? r.isGod === true;
    // A session waiting to resume after a Camp restart keeps the engine that recorded it (card 2418).
    const recorded = bootResume.pending(agentId);
    const recordedEntry = restartResumeEntry(recorded, current, isGod, exclusionFor(agentId, true), noSonnetFor(agentId));
    if (recordedEntry) {
      const entry = resumeEntryOnTier(recordedEntry, isGod, () => agentPicker.choose({ agentId, isGod, current, live: !!ptyForAgent(agentId) }).entry);
      if (!ptyForAgent(agentId)) hive.notePickedCard(agentId, sessionCard(agentId)?.id);
      return { entry, quotaBlocked: false, reason: 'resuming its session after the Camp restart', excluded: [] };
    }
    const pick = agentPicker.choose({ agentId, isGod, current, live: !!ptyForAgent(agentId) });
    // The start prompt names this card first, so the model and the session work the same card (card 2271).
    if (!ptyForAgent(agentId)) hive.notePickedCard(agentId, sessionCard(agentId)?.id);
    const difficulty = pick.walk.difficulty;
    if (pick.quotaBlocked && !ptyForAgent(agentId)) {
      if (pick.cardEngineWait) holdDormantCardEngine(agentId);
      else if (difficulty === 'hard') holdDormantHardStep(agentId, current?.provider);
    }
    return { entry: pick.entry, quotaBlocked: pick.quotaBlocked, reason: difficulty ? `${difficulty} card; ${pick.reason}` : pick.reason, excluded: pick.excluded };
  });
  agyRefusals = new AgyRefusalStore();
  codexPollGuard = new CodexPollGuard();
  noProgressWatch = new NoProgressWatch();
  stallLadder = new StallLadder({ rungMs: NO_PROGRESS_MS });
  bossStallGate = new BossStallGate();
  agyTrustWatch = new AgyTrustWatch();
  stallNudgeHandler = createStallNudgeHandler({
    getProxy: (agentId) => jailProxies.get(agentId),
    probe: (sock) => probeJailProxy(sock),
    restartProxy: (agentId, expectedPtyId) => restartAgentJailProxy(agentId, expectedPtyId),
    readState: (agentId) => {
      const now = Date.now();
      const reg = hive.registry();
      const agent = reg.agents[agentId];
      const { live } = limitRosterAgents();
      const isLive = live.some((x) => x.id === agentId);
      const { pending, pendingKey, waitKey } = stallWorkOf(agentId, tasksOf(hive.tasks()), Boolean(agent?.onHold), now);
      const usage = telemetry.snapshot().usage.find((u) => u.agentId === agentId)
        ?? offTranscriptUsage(agentId, agent?.provider, agent?.sessionId);
      const workAt = lastWorkAt(agentId);
      const activityAt = Math.max(workAt, modelActivityAt(agentId, usage ? usage.input + usage.output + usage.cacheRead + usage.cacheCreation : 0, now));
      return { live: isLive, pending, pendingKey, waitKey, activityAt, workAt, now };
    },
    recordIdleNudged: (agentId, pendingKey) => { idleStallNudged.set(agentId, pendingKey); },
    recordLadderNudge: (agentId, record) => { ladderNudges.set(agentId, record); },
    sendNudge: (agentId, reason, pending) => nudgeStalled(agentId, reason, pending),
    logProxyRestart: (agentId, d) => { logStallRung(agentId, 'proxy-restart', d); },
    onError: (_agentId, err) => { console.error('[stall-ladder] proxy health-check failed:', err); }
  });
  limitWaits = new LimitWaitTable<LimitWait & { engine?: EngineId; resumeAtMs?: number; refused: boolean; atMs?: number; capacityRestored?: boolean }>((waits) => {
    try { liveWebContents()?.send('hive:limitWaits', waits); } catch { /* window torn down */ }
  });
  limitLockNotices = new LimitLockNotices(() => !!readConfig().notifications, breakerToast);
  codexResetCreditNotices = new CodexResetCreditNotices(() => !!readConfig().notifications, breakerToast, () => liveTimings().codexResetCreditAlertLeadMs);
  claudeResetGrantNotices = new ClaudeResetGrantNotices(() => !!readConfig().notifications, breakerToast, () => liveTimings().claudeResetGrantAlertLeadMs, () => liveTimings().claudeResetGrantFinalAlertLeadMs);
  reservationExpiryNotices = new ReservationExpiryNotices(
    () => !!readConfig().notifications,
    breakerToast,
    () => { try { const v = persist.getKv<string[]>(RESERVATION_EXPIRY_KV); return Array.isArray(v) ? v : []; } catch { return []; } },
    (keys) => { try { persist.setKv(RESERVATION_EXPIRY_KV, keys); } catch { /* DB best-effort */ } }
  );
  switchHoldClock = new SwitchHoldClock();

  ipcMain.handle('engine:clearPin', (_evt, agentId: unknown): boolean => {
    if (typeof agentId !== 'string' || !agentId) return false;
    return clearAgentPin(agentId);
  });

  ipcMain.handle('engine:pinModel', async (_evt, agentId: unknown, entry: unknown): Promise<{ ok: boolean; error?: string; noop?: boolean }> => {
    if (typeof agentId !== 'string' || !agentId || typeof entry !== 'object' || !entry) return { ok: false, error: 'bad request' };
    const r = await modelSwitcher.switchAgentModel(agentId, entry as AgentModelEntry, 'desktop', { confirmBoss: true });
    return r.ok ? { ok: true, noop: r.noop, ...(r.restartFailed ? { restartFailed: true } : {}) } : { ok: false, error: r.error };
  });
  ipcMain.handle('engine:queuedPick', (_evt, agentId: unknown): AgentModelEntry | null => (typeof agentId === 'string' ? modelSwitcher.queuedPick(agentId) : null));
  // A failed Engine Apply puts the pin it replaced back (null: there was none).
  ipcMain.handle('engine:restorePin', (_evt, agentId: unknown, entry: unknown): { ok: boolean; error?: string } => {
    const e = entry as AgentModelEntry | null;
    if (typeof agentId !== 'string' || !agentId || (e !== null && (typeof e !== 'object' || typeof e.provider !== 'string'))) return { ok: false, error: 'bad request' };
    return modelSwitcher.restorePin(agentId, e ? { provider: e.provider, ...(typeof e.model === 'string' && e.model ? { model: e.model } : {}) } : null);
  });
  modelSwitcher = createModelSwitcher({
    exclusion: (id, e) => exclusionFor(id, isGodAgent(id))(e) || sonnetPickRefusal(id, e),
    now: () => Date.now(),
    agent: switchAgentView,
    quiet: (id) => { const ptyId = ptyForAgent(id); return !!ptyId && Date.now() - (ptyManager.lastOutputAt(ptyId) ?? 0) >= WORKER_WAKE_IDLE_MS; },
    atRest: (id) => agentAtRest(id),
    queueChanged: (id) => {
      for (const w of allWindows) {
        if (w.isDestroyed() || w.webContents.isDestroyed()) continue;
        try { w.webContents.send('engine:queuedPickChanged', id); } catch { /* window gone */ }
      }
    },
    closing: () => closingTime.isActive(),
    choices: switchChoices,
    persistPin: (id, entry) => persistPin(id, entry),
    persistEngine: (id, entry) => persistAgentEntry(id, entry),
    storedPin: (id) => [...limitRosterAgents().live, ...limitRosterAgents().dormant].find((v) => v.id === id)?.pin ?? null,
    clearStoredPin: (id) => { const r = clearAgentPinDetailed(id); return r.ok ? { ok: true } : { ok: false, error: r.error }; },
    restart: async (id, from, to, why) => {
      const a = limitRosterAgents().live.find((x) => x.id === id);
      if (!a || !ptyForAgent(id) || closingTime.isActive()) return false;
      limitWaits.delete(id);
      const proposal = { from, to, proposedAt: Date.now(), manual: true };
      switchHoldClock.observe(id, true, proposal.proposedAt);
      pendingSwitches.set(id, proposal);
      await writeHandoff(a, from, why?.repick ? '' : to, undefined, why?.reason === 'step' ? 'step' : checkpointRestarts.has(id) ? 'checkpoint' : 'manual');
      if (pendingSwitches.get(id) !== proposal) return false;
      try { liveWebContents()?.send('hive:limitSwitchDue', { agentId: id, isGod: a.isGod }); } catch { /* window torn down */ }
      console.log('[model] proposing switch', id, from, '->', to);
      return true;
    },
    ledger: appendEngineLedger,
    pinRefusal: (id, entry) => {
      const credits = creditsOnlyPinRefusal(id, entry);
      if (credits) return credits;
      const next = nextOpenCard(id);
      return reservedPinError({
        entry, agent: hive.registry().agents[id]?.name ?? id, cardId: next?.id, step: next ? currentStep(next) : null,
        reservations: parseReservations(readConfig().reservations), nowMs: Date.now()
      }) ?? null;
    }
  });
  checkpointMail = createCheckpointMail((cardId, agentId) => hive.sendCheckpointMail(cardId, agentId), {
    read: () => { const root = hive.root(); if (!root) return {}; try { const j = JSON.parse(readFileSync(join(root, 'checkpoint-mail-held.json'), 'utf8')); return j && typeof j === 'object' ? j : {}; } catch { return {}; } },
    write: (held) => { const root = hive.root(); if (root) hive.atomicWriteJson(join(root, 'checkpoint-mail-held.json'), held); }
  });
  try { checkpointMail.recoverPending(); } catch { /* best effort */ }
  testsCheckpoint = createTestsCheckpoint({
    agent: (id) => {
      const v = switchAgentView(id);
      return v ? { ...v, role: hive.registry().agents[id]?.role } : null;
    },
    card: (id) => (tasksOf(hive.tasks()) as Array<{ id: string; assignee?: string; testsCheckpoint?: unknown }>).find((t) => t.id === id) ?? null,
    writeHandoff: async (id) => {
      const v = switchAgentView(id);
      if (v) await writeHandoff(v, entryLabel(v.current), entryLabel(v.current), undefined, 'checkpoint');
    },
    settle: (cardId, note, outcome, head, fixInHead) => hive.settleTestsCheckpoint(cardId, note, outcome, head, fixInHead),
    unsettle: (cardId, agentId) => hive.unsettleTestsCheckpoint(cardId, agentId),
    holdsFix: async (ready) => judgeHead({ ...ready, head: await tipPast(ready.worktree, ready.branch, ready.head) }, { changedFiles: (r) => branchChangedFiles(r.worktree, r.branch, r.head), redAtHead: (r) => redAtHead(r.worktree, r.head) }),
    holdMail: (id, cardId) => checkpointMail.hold(id, cardId),
    releaseMail: (id) => checkpointMail.release(id),
    tell: (id, cardId, body) => { hive.send({ to: id, act: 'inform', subject: `${cardId}: no restart, continue the card`, body, requires_reply: false }, 'harness'); },
    switcher: {
      freshRestart: (id, reason, opts) => holdForRestart(id, modelSwitcher.freshRestart(id, reason, opts))
    },
    turnsHeld: () => turnsHeld(),
    heldOff: (cardId) => hive.heldOffId(cardId),
    waits: checkpointWaits(() => hive.root()),
    ledger: (event) => { try { hive.appendLog(event as Parameters<typeof hive.appendLog>[0]); } catch { /* log unavailable */ } }
  });
  hive.setTestsReadyObserver((sender, cardId, ready) => testsCheckpoint.observe(sender, cardId, ready));
  stepBoundary = createStepBoundary({
    agent: switchAgentView,
    baseEffort: (cardId) => {
      const c = (tasksOf(hive.tasks()) as Array<{ id: string; effort?: unknown }>).find((t) => t.id === cardId);
      return isEffortLevel(c?.effort) ? c.effort : settingEffort();
    },
    needsHardRepick: (id) => {
      const a = limitRosterAgents().live.find((v) => v.id === id);
      if (!a) return true;
      const model = agentLiveModel(id) ?? a.current.model;
      return !hardStepEntry(agentWalk(a, Date.now()), { ...a.current, model });
    },
    writeHandoff: async (id) => {
      const v = switchAgentView(id);
      if (v) await writeHandoff(v, entryLabel(v.current), '', undefined, 'step');
    },
    announce: (id, _cardId, text) => hive.send({ to: id, act: 'inform', subject: 'Step boundary: your next session takes the next step', body: text, requires_reply: false }, 'harness'),
    switcher: {
      freshRestart: (id, reason, opts) => holdForRestart(id, modelSwitcher.freshRestart(id, reason, opts))
    },
    ledger: appendEngineLedger
  });
  hive.setStepObserver((sender, cardId, from, to) => { void stepBoundary.onStepAdvance(sender, cardId, from, to); });
  agentRestarter = createAgentRestarter({
    now: () => Date.now(),
    bossId: () => hive.registry().godId ?? null,
    recentActivityMs: () => liveTimings().restartRecentActivityMs,
    agent: (id) => {
      const v = switchAgentView(id);
      if (!v) return null;
      const row = ((hive.fleet() as { agents?: Array<{ id?: string; lastActiveSecAgo?: number | null }> } | null)?.agents ?? []).find((a) => a.id === id);
      const secAgo = typeof row?.lastActiveSecAgo === 'number' ? row.lastActiveSecAgo : undefined;
      const view = [...limitRosterAgents().live, ...limitRosterAgents().dormant].find((x) => x.id === id);
      const now = Date.now();
      // An engine held for this agent (card 2410) is off its restart ladder, so a restart lands on one that answers.
      const walk = view ? agentWalk(view, now).walk.map((w) => w.entry).filter((e) => !engineOutages.blocks(id, engineFor(e.provider, e.model), now)) : [];
      return { id: v.id, isGod: v.isGod, current: v.current, ladder: walk.length ? walk : [v.current], dormant: !v.live, ...(secAgo !== undefined ? { lastActivityAt: Date.now() - secAgo * 1000 } : {}) };
    },
    currentCard: (id) => {
      const card = sessionCard(id) as { id?: string; status?: string; title?: string; brief?: string } | undefined;
      return card?.id ? { id: card.id, status: card.status, title: card.title, brief: card.brief } : null;
    },
    choices: switchChoices,
    blocked: (id, force) => {
      if (closingTime.isActive()) return 'closing time is running; restart after the wrap-up';
      if (switchingHeld(id) && !expireSwitchHold(id, Date.now())) {
        return `a model switch for ${id} is already in flight`;
      }
      if (activeLimitHold(limitWaits.get(id), Date.now()) && !force) return `${id} is held at a usage limit, not hung; pass force:true to restart anyway`;
      return null;
    },
    writeHandoff: async (id, data) => {
      const v = switchAgentView(id);
      if (!v) throw new Error('agent not on the floor');
      await writeHandoff(v, entryLabel(data.from), entryLabel(data.to), undefined, 'manual');
      const root = hive.root();
      if (!root) throw new Error('no hive root');
      const file = join(root, 'agents', id, 'handoff.md');
      const last = data.lastActivityAt ? new Date(data.lastActivityAt).toISOString() : 'unknown';
      const section = [
        '', '## Boss restart', '',
        `Your session was restarted by the Boss: ${data.reason}`,
        `Last session activity: ${last}. Model: ${entryLabel(data.from)} -> ${entryLabel(data.to)}.`,
        `Resume card \`${data.card.id}\`${data.card.title ? ` (${data.card.title})` : ''}.`,
        ...(data.card.brief ? ['', 'Card brief:', '', data.card.brief] : []), ''
      ].join('\n');
      appendFileSync(file, section, 'utf8');
    },
    stopTree: async (id) => {
      const ptyId = ptyForAgent(id);
      limitWaits.delete(id);
      pendingSwitches.delete(id);
      clearCheckpointRestart(id);
      modelSwitcher.completed(id);
      if (!ptyId) return true;
      const pid = ptyManager.list().find((p) => p.id === ptyId)?.pid;
      try { agentJobManager.markSessionEnded(id); } catch { /* best-effort */ }
      ptyManager.kill(ptyId, { caller: 'engine-switch', reason: 'engine switch parks the PTY' });
      teardownPty(ptyId, { dormant: true, caller: 'teardown-dormant:engine-switch', reason: 'engine switch parks the PTY' });
      if (typeof pid === 'number') {
        const deadline = Date.now() + KILL_GRACE_MS + 2_000;
        while (isAlive(pid) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 200));
        if (isAlive(pid)) { hardKillTree(pid); await new Promise((r) => setTimeout(r, 300)); }
        if (isAlive(pid)) return false;
      }
      return true;
    },
    startFresh: async (id, model, cardId) => {
      if (hive.heldOffId(cardId)) return { error: `${cardId} is in a project that is switched off` };
      const v = switchAgentView(id);
      if (!v) return false;
      if (!sameEntry(v.current, model)) modelSwitcher.restartOn(id, model);
      const a = limitRosterAgents().live.find((x) => x.id === id) ?? limitRosterAgents().dormant.find((x) => x.id === id);
      liveWebContents()?.send('hive:agentRestartDue', { agentId: id, cardId, isGod: !!a?.isGod });
      return waitForFreshStart({
        now: () => Date.now(),
        sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
        timeoutMs: RESTART_WAKE_TIMEOUT_MS,
        pollMs: 500,
        live: () => !!ptyForAgent(id),
        refusal: (s) => spawnStallWatch.lastRefusal(id, s),
        spawnedSince: (s) => spawnStallWatch.spawnedSince(id, s),
        spawnInFlight: () => spawnStallWatch.spawnInFlight(id)
      });
    },
    appendLog: (e) => hive.appendLog(e),
    noteCard: (cardId, note) => hive.appendCardNote(cardId, note)
  });
  hive.setRestartAgentHook((sender, body) => agentRestarter.restart(sender, body));
  hive.setArchiveAgentGuard((id, endSession) => {
    if (![...ptyToAgent.values()].includes(id)) return null;
    if (!endSession) return 'it has a live terminal session (close its tab, or pass endSession: true to end it)';
    return toolCalls.active().includes(id) ? 'it is mid-tool-call (try again once the call returns)' : null;
  });
  hive.setArchiveSessionEnder((id) => endAgentSession(id));
  hive.setClearPinHook((_sender, req) => clearAgentPinDetailed(req.agentId));
  // capture-page (card 2340): the phone page rendered offscreen in-process; the token stays in main.
  hive.setCapturePageHook(async (req) => {
    const hiveRoot = hive.root();
    if (!hiveRoot) return { ok: false, error: 'the hive is not enabled' };
    ensurePhoneServer();
    return capturePage(req, { pageUrl: () => phoneUrl, token: phoneToken, hiveRoot, openWindow: openCaptureWindow, log: (line) => console.info(line) });
  });
  // A rework message and a send-back task-patch can land in one tick: the first restart wins.
  // Claimed before the handoff write so the TodoNudger (limitHeld) cannot close it meanwhile.
  hive.setFreshStartHook((agentId, _cardId, repick = true) => {
    // An escalation landing on a restart still queued must not be lost with the second ask.
    if (checkpointRestarts.has(agentId)) { if (repick) modelSwitcher.repickQueued(agentId); return; }
    const token = holdCheckpointRestart(agentId);
    void (async () => {
      try {
        const v = switchAgentView(agentId);
        // A live worker's note is written by the restart itself, from its last state.
        if (v && !v.live) await writeHandoff(v, entryLabel(v.current), entryLabel(v.current), undefined, 'checkpoint');
        if (checkpointRestarts.get(agentId) === token) await holdForRestart(agentId, modelSwitcher.freshRestart(agentId, 'checkpoint', { repick }));
      } catch (e) {
        if (checkpointRestarts.get(agentId) === token) clearCheckpointRestart(agentId);
        console.error('[answer-hold] fresh restart failed:', e);
      }
    })();
  });

  hive.setAgentBalancerAdapter({
    readAgents: () => {
      const cfg = readConfig();
      const reg = hive.registry();
      const views = limitRosterAgents();
      const out: Record<string, AgentBalancerState> = {};
      for (const v of [...views.live, ...views.dormant]) {
        const ws = hive.workspaceOf(v.id);
        const sb = hive.codexSandboxOf(v.id);
        out[v.id] = {
          id: v.id,
          provider: v.current.provider,
          ...(v.current.model ? { model: v.current.model } : {}),
          tier: v.tier,
          isGod: v.isGod,
          isAssistant: v.pinned,
          archived: reg.agents[v.id]?.archived === true,
          onRoster: true,
          placement: {
            unity: ws?.unity === true,
            extraDirs: ws?.extraDirs.length ?? 0,
            codexSandbox: sb.stored && cfg.agentSandbox === true ? sb.level : undefined,
            isGod: v.isGod,
            ...(spawnsJailed(cfg, v.id) ? { jailProviders: JAIL_PROVIDERS } : {})
          }
        };
      }
      const godId = reg.godId ?? 'god';
      if (!out[godId] && (reg.godId || reg.agents[godId])) {
        const godProvider = cfg.godProvider ?? 'claude';
        const godModel = cfg.godModel;
        const ws = hive.workspaceOf(godId);
        const sb = hive.codexSandboxOf(godId);
        out[godId] = {
          id: godId,
          provider: godProvider,
          ...(godModel ? { model: godModel } : {}),
          ...(isTier(cfg.godTier) ? { tier: cfg.godTier } : {}),
          isGod: true,
          onRoster: true,
          placement: {
            unity: ws?.unity === true,
            extraDirs: ws?.extraDirs.length ?? 0,
            codexSandbox: sb.stored && cfg.agentSandbox === true ? sb.level : undefined,
            isGod: true,
            ...(spawnsJailed(cfg, godId) ? { jailProviders: JAIL_PROVIDERS } : {})
          }
        };
      }
      return out;
    },
    apply: applyBalancerPatches
  });
}

// Provider usage limits: hold, hand off and switch.

/** Engines whose CLI refused work in an agent's session log or terminal, until their
 *  reset; `atMs` is when the refusal was recorded. */
export const limitHits = new Map<EngineId, Exhaustion & { atMs: number }>();
export const previouslyExhausted = new Map<EngineId, number>();
export const restoredAt = new Map<EngineId, number>();
export let agyRefusals!: AgyRefusalStore;
/** Each engine's latest turn the fleet snapshot read (an Antigravity context reading's db write time), for engine parks. */
export const engineTurns: Partial<Record<WaitEngine, number>> = {};
/** Usage for engines with no Claude transcript: Antigravity's conversation db, Codex's rollout. */
export function offTranscriptUsage(id: string, provider: string | undefined, sessionId: string | undefined) {
  return agyUsageSample(id, provider, sessionId) ?? codexUsageSample(id, provider, sessionId, hive.root());
}

export function agyContextWindow(usage: ReturnType<typeof agyUsageSample>) {
  if (usage?.contextUsed === undefined || usage.contextLimit === undefined) return undefined;
  return { tokens: usage.contextUsed, limit: usage.contextLimit, ts: usage.ts };
}

/** Read the current registry session on demand for the roster and pressure checks. */
export function readAgyContext(id: string) {
  if (liveSessions.get(id)?.provider !== 'antigravity') return undefined;
  const a = hive.registry().agents[id];
  if (a?.provider !== 'antigravity' || a.archived || a.dormant || !a.sessionId) return null;
  const raw = a.isGod
    ? readConfig().godModel
    : roster.read()?.agents.find((x): x is { id?: unknown; model?: unknown } => !!x && typeof x === 'object' && (x as { id?: unknown }).id === id)?.model;
  const model = typeof raw === 'string' && raw ? raw : undefined;
  return agyContextWindow(agyUsageSample(id, a.provider, a.sessionId, model)) ?? null;
}
export let codexPollGuard!: CodexPollGuard;
/** Codex polls never reach PreToolUse, so a run of empty write_stdin / wait calls is read
 *  off the rollout and the worker is steered at its next hooked tool call. */
export function checkCodexPolls(id: string, provider: string | undefined, sessionId: string | undefined): void {
  if (provider !== 'codex') return;
  const tail = codexRolloutTail(sessionId, sessionRoots(join(homedir(), '.codex'), hive.root()));
  const hit = tail ? codexPollGuard.check(id, tail.text) : null;
  if (!hit) return;
  hive.appendLog({ kind: 'codex-poll-streak', agentId: id, sessionId, streak: hit.streak });
  control.steer(id, hit.message);
}
/** Codex with no readable rollout: the activity signal is missing, not absent. */
export let noProgressWatch!: NoProgressWatch;
export let stallLadder!: StallLadder;
/** The pending set each idle worker was last ladder-nudged for: the short idle window fires once per set, then the usual one. */
export const idleStallNudged = new Map<string, string>();
/** The last ladder nudge per agent, and the wait key the Boss was last told about, so a worker that answers with no work is not nudged every window. */
export const ladderNudges = new Map<string, LadderNudge>();
export const quietWaitTold = new Map<string, string>();
/** Quiet-wait record per agent: card set, first-seen time, escalation sent (stallLadder.quietHoldStep). */
export const quietHolds = new Map<string, QuietHold>();
/** Card 2396: the Boss's stall notices, so a repeat within one stuck spell is logged, not mailed. */
export let bossStallGate!: BossStallGate;
export let agyTrustWatch!: AgyTrustWatch;
export const modelActivity = new Map<string, { tokens: number; at: number }>();
/** When each agent's tokens were last seen to rise; unlike `modelActivity.at`, a first sighting does not count. */
export const modelGrowthAt = new Map<string, number>();
export function modelActivityAt(id: string, tokens: number, now: number): number {
  const prev = modelActivity.get(id);
  // A rise from 0 is the placeholder for "no sample yet" meeting an old or resumed total, not new output.
  if (prev && prev.tokens > 0 && tokens > prev.tokens) modelGrowthAt.set(id, now);
  // A fresh session starts at 0 tokens; resetting from non-zero to 0 is not model progress.
  if (prev && tokens === 0) {
    if (prev.tokens !== 0) modelActivity.set(id, { tokens: 0, at: prev.at });
    return prev.at;
  }
  if (!prev || prev.tokens !== tokens) { modelActivity.set(id, { tokens, at: now }); return now; }
  return prev.at;
}
export let stallNudgeHandler!: ReturnType<typeof createStallNudgeHandler>;
export const refusalTerminals = new Map<string, AgyRefusalTerminal>();

export let refusalHydratedRoot: string | null = null;
export function refreshAgyRefusals(): void {
  for (const [id, a] of Object.entries(hive.registry().agents)) {
    if (a.archived || a.provider !== 'antigravity') continue;
    for (const r of readAgyRefusals(id, a.sessionId, Date.now())) agyRefusals.record(r);
  }
}

export function ensureRefusalsLoaded(): void {
  const root = hive.root();
  if (!root) return;
  agyRefusals.load(join(root, 'agy-model-refusals.json'));
  if (refusalHydratedRoot !== root) {
    refreshAgyRefusals();
    refusalHydratedRoot = root;
  }
}

export function refusedEntry(e: AgentModelEntry, now = Date.now(), agentId?: string): boolean {
  ensureRefusalsLoaded();
  const engine = engineFor(e.provider, e.model);
  const agyRef = e.provider === 'antigravity'
    ? (e.model ? agyRefusals.active(e.model, now) : agentId ? agyRefusals.forAgent(agentId, undefined, now) : undefined)
    : undefined;
  const agyEngine = agyRef ? (engineFor('antigravity', agyRef.model) ?? engine) : engine;
  const agyActive = agyRef && (!agyEngine || (restoredAt.get(agyEngine) ?? 0) < agyRef.atMs);
  const trustFailed = e.provider === 'antigravity' && !!agentId && agyTrustWatch.isFailed(agentId, now);
  return (engine && limitHits.has(engine)) === true || !!agyActive || trustFailed;
}

/** The agent's current engine and whether a refusal for that entry stands, for restoredNoticeDue. */
export function currentForNotice(id: string, now: number): { engine: string | undefined; refused: boolean } | undefined {
  const { live, dormant } = limitRosterAgents();
  const entry = [...live, ...dormant].find((a) => a.id === id)?.current;
  return entry ? { engine: engineFor(entry.provider, entry.model), refused: refusedEntry(entry, now, id) } : undefined;
}

export function candidateFor(e: AgentModelEntry, agentId: string) {
  const engine = engineFor(e.provider, e.model);
  const now = Date.now();
  return { engine, label: entryLabel(e), blocked: refusedEntry(e, now, agentId) || engineOutages.blocks(agentId, engine, now), ...(e.maxPercent !== undefined ? { maxPercent: e.maxPercent } : {}) };
}

/** Each live agent's session: when its PTY started, on which CLI, in which folder. A
 *  refusal logged before `atMs` belongs to an earlier session. */
export const liveSessions = new Map<string, { atMs: number; provider: AgentProvider; cwd: string; codexHome?: string; codexThread?: string; jail?: JailPlan; spawned?: AgentModelEntry }>();
/** Card 2485: the model each agent's live PTY session was confirmed on by inference; cleared at spawn and teardown. */
export const confirmedModels = new Map<string, string>();
/** Agents held at a spent limit with nowhere to move (dormant ones included). */
export let limitWaits!: LimitWaitTable<LimitWait & { engine?: EngineId; resumeAtMs?: number; refused: boolean; atMs?: number; capacityRestored?: boolean }>;

/** Re-evaluated against the entire eligible walk on each limit beat. */
export function holdDormantHardStep(agentId: string, provider?: string): void {
  limitWaits.set(agentId, { provider: provider ?? 'unknown', refused: false, reason: HARD_MODEL_WAIT });
}

/** A card as the set-engine checks read it: a pool card, a headless wake's lead card or the session card. */
export type SetEngineCard = StepsCard & { engine?: unknown };

/** The engine Lime set on `card`, else on the card the agent works next. The Boss works no card of its own. */
export function engineSetOnCard(agentId: string, card?: SetEngineCard): AgentModelEntry | undefined {
  const own: SetEngineCard | undefined = isGodAgent(agentId) ? undefined : card ?? sessionCard(agentId);
  const raw = own?.engine;
  const parsed = typeof raw === 'string' && raw.trim() ? parseModelEntry(raw) : undefined;
  return parsed?.ok ? parsed.entry : undefined;
}

/** Writes `note` unless the card already carries it: a hold is checked again on every beat and after a restart. */
export function noteCardOnce(cardId: string, note: string): void {
  const notes = (hive.cardRecord(cardId) as { notes?: unknown } | null)?.notes;
  if (!JSON.stringify(notes ?? '').includes(JSON.stringify(note).slice(1, -1))) hive.appendCardNote(cardId, note);
}

/** Whether a dormant agent waits for its card's set engine or may start on it; null when the tier walk decides.
 *  Uses the picker's own checks: a looser one here releases the hold and the start is refused again on every beat. */
export function dormantCardEngine(agentId: string, walk: AgentWalk, exhaustion: ExhaustionMap, nowMs: number, card?: SetEngineCard): 'wait' | 'ready' | null {
  const engine = engineSetOnCard(agentId, card);
  if (!engine) return null;
  const skip = cardEngineSkip({
    walk, readings: engineReadings(nowMs),
    cardEngineRefusal: exclusionFor(agentId, false)(engine) ?? undefined,
    candidateOf: (e) => ({ ...candidateFor(e, agentId), blocked: !pinUsable(agentId, false, e, nowMs, exhaustion) })
  }, engine);
  if (skip?.why === 'refused') {
    // A held agent is never picked, so the hold says why itself. A queued pool card may still go to another worker.
    const held = (card ?? sessionCard(agentId)) as { id?: string; assignee?: string } | undefined;
    const note = cardEngineNote(skip, '');
    try { if (note && held?.id && held.assignee === agentId) noteCardOnce(held.id, note); } catch (e) { console.error(`[card-engine] could not note ${held?.id}:`, e); }
  }
  return !skip ? 'ready' : skip.waits ? 'wait' : null;
}

/** Why a headless SDK worker may not start `card` (default: the card it works next) now, because of the engine set on
 *  it; null when it may. The pool's claim and the wake both ask this, so a claimed card is one the wake will start. */
export function sdkCardEngineWait(agentId: string, card?: SetEngineCard, nowMs = Date.now(), exhaustion = exhaustedEngines(nowMs)): string | null {
  const engine = engineSetOnCard(agentId, card);
  // A credits-only agent runs its one fixed engine whatever the card says, as in the picker.
  if (!engine || creditsOnlyEntry(agentId)) return null;
  const { live, dormant } = limitRosterAgents();
  const view = [...live, ...dormant].find((v) => v.id === agentId);
  const work: SetEngineCard | undefined = card ?? sessionCard(agentId);
  const walk = agentWalk({ id: agentId, isGod: false, tier: view?.tier ?? workerTierForCurrent(view?.current) }, nowMs, true, work);
  const state = dormantCardEngine(agentId, walk, exhaustion, nowMs, card);
  if (state === 'wait') return `card engine ${entryLabel(engine)} is out or refused`;
  if (state === 'ready' && engine.provider !== 'claude') return `card engine ${entryLabel(engine)} cannot run headless: the agent-sdk engine runs Claude only`;
  return null;
}

/** Re-evaluated by dormantCardEngine on each limit beat. */
export function holdDormantCardEngine(agentId: string): void {
  limitWaits.set(agentId, { provider: engineSetOnCard(agentId)?.provider ?? 'unknown', refused: false, reason: CARD_ENGINE_WAIT });
}
/** The one toast per hold telling the human an agent is locked; kept in step with limitWaits. */
export let limitLockNotices!: LimitLockNotices;
/** Expiry alerts for earned Codex reset credits before they expire. */
export let codexResetCreditNotices!: CodexResetCreditNotices;
/** Expiry alerts for banked Claude limit resets (/limit-reset) before they expire. */
export let claudeResetGrantNotices!: ClaudeResetGrantNotices;
export const RESERVATION_EXPIRY_KV = 'engine.reservationExpiryNotified';
/** One toast per reservation when it ends; the notified keys persist so a restart stays quiet. */
export let reservationExpiryNotices!: ReservationExpiryNotices;
/** Agents proposed to the renderer for a limit switch, with what main expects them to move to. */
export let switchHoldClock!: SwitchHoldClock;
export const pendingSwitches = new Map<string, { from: string; to: string; toEntry?: AgentModelEntry; resetAtMs?: number; proposedAt: number; manual?: boolean }>();
/** A limit switch that exhausted its renderer retries leaves the PTY at its usage limit. */
export const failedLimitSwitchPtys = new Set<string>();
/** Where a limit switch just sent an agent: its next fresh pick keeps this when the walk has no room. */
export const limitTargets = new Map<string, { entry: AgentModelEntry; atMs: number }>();
export const LIMIT_TARGET_TTL_MS = 5 * 60_000;
/** Claude entries an agent may use when its own walk has no room (agentPick claudeFallback), minus what cannot run for it. */
export function claudeFallbackFor(agentId: string, isGod: boolean): AgentModelEntry[] {
  const out = exclusionFor(agentId, isGod);
  return claudeFallback(parseModelTiers(readConfig().modelTiers), isGod).filter((e) => !out(e));
}
/** Session-log tails already parsed, by path; re-read only when size or mtime changes. */
export const limitLogCache = new Map<string, { size: number; mtimeMs: number; hit: LimitHit | null }>();
export const LIMIT_TAIL_BYTES = 128 * 1024;
export const HANDOFF_LOG_BYTES = 1024 * 1024;
/** A switch the renderer has not carried out is proposed again after this long. */
export const SWITCH_REPROPOSE_MS = 60_000;

/** Every model an agent can be switched to: the camp tier entries it can run (strong first),
 *  its current engine, then every catalog model its settings and installed CLIs allow. */
export function switchChoices(agentId: string): AgentModelEntry[] {
  const a = [...limitRosterAgents().live, ...limitRosterAgents().dormant].find((x) => x.id === agentId);
  if (!a) return [];
  if (isLocalOnlyAgent(readConfig(), agentId)) return [];
  const known: AgentModelEntry[] = [];
  const providers = { ...modelCatalogData.providers, ...(loadRuntimeModelCatalog(runtimeCatalogSources(), lastAgyModelOutput)?.providers ?? {}) } as Record<string, Array<{ id?: string }>>;
  for (const [provider, models] of Object.entries(providers)) {
    for (const m of models) known.push({ provider: provider as AgentModelEntry['provider'], ...(m.id ? { model: m.id } : {}) });
  }
  const tiers = parseModelTiers(readConfig().modelTiers);
  return buildSwitchChoices({
    isBoss: a.isGod, tiers: TIERS.flatMap((t) => tiers[t]), current: a.current, catalog: known,
    allowed: (entries) => allowedModelEntries(agentId, a.isGod, entries).allowed.filter((e) => !sonnetPickRefusal(agentId, e))
  });
}

/** Store `entry` as the agent's engine, with `pin` its persisted pin or absent to keep the
 *  one it has, and tell the open windows. */
export function persistAgentEntry(id: string, entry: AgentModelEntry, pin?: AgentModelEntry): void {
  const isGod = id === (hive.registry().godId ?? 'god') || hive.registry().agents[id]?.isGod === true;
  const cfg = readConfig();
  const command = buildSpawnCommand({ defaultCommand: cfg.defaultCommand, autoMode: cfg.autoMode !== false }, entry.model, entry.provider);
  const view = [...limitRosterAgents().live, ...limitRosterAgents().dormant].find((v) => v.id === id);
  const effectiveLadder = view ? agentWalk(view, Date.now(), false).walk.map((w) => w.entry) : [entry];
  const patch: AgentBalancerPatch = { id, isGod, provider: entry.provider, model: entry.model, command, engineChanged: true, ...(pin ? { pin } : {}), effectiveLadder };
  applyBalancerPatches([patch]);
  for (const w of allWindows) {
    if (!w.isDestroyed() && !w.webContents.isDestroyed()) {
      try { w.webContents.send('hive:agentConfigChanged', { patches: [patch] }); } catch { /* window gone */ }
    }
  }
}

/** Lime's own switch (phone or desktop, through modelSwitch): engine and persisted pin. */
export function persistPin(id: string, entry: AgentModelEntry): void { persistAgentEntry(id, entry, entry); }

/** Clear an agent's model pin (in-memory, roster.json, and godPin for Boss) with no-op detection. */
export function clearAgentPinDetailed(agentId: string): { ok: true; cleared: boolean; previousPin?: AgentModelEntry } | { ok: false; error: string } {
  const view = [...limitRosterAgents().live, ...limitRosterAgents().dormant].find((v) => v.id === agentId);
  if (!view) return { ok: false, error: `unknown agent "${agentId}" (not found on the floor)` };
  const previousPin = view.pin ?? modelSwitcher.pinnedEntry(agentId, () => true) ?? undefined;
  const cancelled = modelSwitcher.cancelPick(agentId);
  if (!previousPin) return { ok: true, cleared: cancelled };
  modelSwitcher.clearPin(agentId);
  agentPicker.forget(agentId);
  const patch: AgentBalancerPatch = {
    id: agentId, isGod: view.isGod, provider: view.current.provider, model: view.current.model, engineChanged: false, pin: null,
    effectiveLadder: agentWalk(view, Date.now(), false).walk.map((w) => w.entry)
  };
  applyBalancerPatches([patch]);
  for (const w of allWindows) {
    if (!w.isDestroyed() && !w.webContents.isDestroyed()) {
      try { w.webContents.send('hive:agentConfigChanged', { patches: [patch] }); } catch { /* window gone */ }
    }
  }
  return { ok: true, cleared: true, previousPin };
}

/** Clear an agent's model pin, so its next fresh start follows its tier walk. Edit Agent, the phone, and clear_pin all call this. */
export function clearAgentPin(agentId: string): boolean {
  return clearAgentPinDetailed(agentId).ok;
}

/** How long a restarted agent has to show a live terminal again. */
export const RESTART_WAKE_TIMEOUT_MS = 30_000;

/** The agent as the model switcher and the tests checkpoint see it. */
export function switchAgentView(id: string) {
  const { live, dormant } = limitRosterAgents();
  const a = live.find((x) => x.id === id) ?? dormant.find((x) => x.id === id);
  if (!a) return null;
  return { id: a.id, name: a.name, isGod: a.isGod, current: a.current, walk: a.walk, live: live.some((x) => x.id === id) && !!ptyForAgent(id) };
}

/** Agents whose restart the tests checkpoint asked for and that has not happened yet. */
export const checkpointRestarts = new Map<string, symbol>();

/** switchModel(agentId, entry, reason): respawn a live agent on another model through the limit-switch path. */
export let modelSwitcher!: ReturnType<typeof createModelSwitcher>;

/** Keep automation off `id` while a checkpoint restart is queued or in flight; nothing is queued when it came back applied or refused. */
export async function holdForRestart<T extends { ok: boolean; state?: string }>(id: string, run: Promise<T>): Promise<T> {
  const token = holdCheckpointRestart(id);
  const r = await run;
  if (checkpointRestarts.get(id) === token && (!r.ok || r.state === 'applied')) clearCheckpointRestart(id);
  return r;
}

/** The checkpoint's "implement now" mail waits here until the agent's restart has run. */
export let checkpointMail!: ReturnType<typeof createCheckpointMail>;

export function switchingHeld(id: string): boolean {
  return pendingSwitches.has(id) || checkpointRestarts.has(id);
}

/** An agent's stall work and keys. The beat compares the key the nudge recorded, so both read it here. */
export function stallWorkOf(agentId: string, tasks: ReturnType<typeof tasksOf>, onHold: boolean, now: number): StallWork & { open: NudgeCard[] } {
  const sdkEnrolled = (): boolean => (readConfig().agentSdkAgents ?? []).includes(agentId);
  const open = openCards(agentId, tasks as unknown as NudgeCard[]);
  const work = stallWorkFor({
    agentId, paused: onHold || closingTime.isActive() || (switchingHeld(agentId) && !sdkEnrolled()), tasks, inbox: hive.wakingInbox(agentId), now,
    // As on the fleet row, the roster's limit wait says nothing about a headless wake that is running now.
    limitWait: agentSdkScheduler.isRunning(agentId) ? undefined : limitWaits.get(agentId),
    waitingOnRun: unityBroker.waitingCardIds(agentId), campHeld: campHeldCardIds(agentId, tasks, hive, checkpointRestarts.has(agentId)),
    // A card set the Boss was told is stuck gets no rungs until it changes or the Boss acts (card 2401).
    stuckHeld: open.length > 0 && stuckEscalator.holds(agentId, open),
    nameable: todoNudger.nudgeCards(agentId, open).map((c) => String(c.id))
  });
  return { ...work, open };
}

export function holdCheckpointRestart(id: string): symbol {
  const token = checkpointRestarts.get(id) ?? Symbol();
  switchHoldClock.observe(id, true, Date.now());
  checkpointRestarts.set(id, token);
  return token;
}

export function clearCheckpointRestart(id: string, timedOut = false): void {
  checkpointRestarts.delete(id);
  if (!timedOut) { try { testsCheckpoint?.restartSettled(id); } catch { /* recovery bookkeeping only */ } }
  if (!pendingSwitches.has(id)) switchHoldClock.clear(id);
}

/** Clear the proposal and the switcher's retry before recording the failure. */
export function expireSwitchHold(id: string, now: number): boolean {
  if (!switchingHeld(id) || !switchHoldClock.stale(id, now)) return false;
  const proposal = pendingSwitches.get(id);
  const hold = checkpointRestarts.has(id) ? 'checkpoint-restart' : 'model-switch';
  const ptyId = ptyForAgent(id);
  if (proposal && !proposal.manual && ptyId) failedLimitSwitchPtys.add(ptyId);
  pendingSwitches.delete(id);
  clearCheckpointRestart(id, true);
  modelSwitcher.failed(id);
  checkpointMail.drop(id);
  if (hold === 'checkpoint-restart') { try { testsCheckpoint.restartFailed(id); } catch (e) { console.error('[model]', id, 'checkpoint restart-failed recovery threw', e); } }
  const reason = 'restart timed out waiting for the switch to finish';
  hive.appendLog({ kind: 'model-switch-failed', agentId: id, hold, from: proposal?.from, to: proposal?.to, reason });
  console.error('[model]', id, HOLD_LABELS[hold], reason);
  return true;
}

/** Red tests committed by a senior that implements the same card: write the handoff, restart fresh on its current model. */
export let testsCheckpoint!: ReturnType<typeof createTestsCheckpoint>;
/** A stepDone moved a card onto a step that needs a fresh engine pick. */
export let stepBoundary!: ReturnType<typeof createStepBoundary>;
/** Boss-requested restart of a hung agent: handoff, kill the process tree, wake a fresh session on its card. */
export let agentRestarter!: ReturnType<typeof createAgentRestarter>;

/** The one hold an agent is under, as the fleet row and the no-progress notice both report it.
 *  `onWake` marks an entry a running headless wake runs on (fleetEngine.ts fleetHoldReason). */
export function holdReasonFor(id: string, current: AgentModelEntry, now: number, exhaustion: ExhaustionMap, onWake = false): HoldReason | null {
  ensureRefusalsLoaded();
  const engine = engineFor(current.provider, current.model);
  const rawRefusal = current.provider === 'antigravity' ? (current.model ? agyRefusals.active(current.model, now) : agyRefusals.forAgent(id, undefined, now)) : undefined;
  const refusalEngine = rawRefusal ? (engineFor('antigravity', rawRefusal.model) ?? engine) : engine;
  const agyRefused = !!(rawRefusal && (!refusalEngine || (restoredAt.get(refusalEngine) ?? 0) < rawRefusal.atMs));
  return fleetHoldReason({
    id, checkpointRestarts, limitWaits, pendingSwitches, engine, engineLimitHits: limitHits, agyRefused,
    engineExhausted: !!engine && isExhausted(exhaustion, engine, now)
  }, onWake);
}

/** Whether an agent is under a real provider limit; Camp's own switching does not count. */
export function quotaBlockedFor(id: string, current: AgentModelEntry, now: number, exhaustion: ExhaustionMap, onWake = false): boolean {
  return isQuotaHold(holdReasonFor(id, current, now, exhaustion, onWake));
}

/** True while nothing automatic may be typed into `agentId`: it waits at a limit or is
 *  about to be switched off one. */
export function limitHeld(agentId: string): boolean {
  return limitWaits.has(agentId) || switchingHeld(agentId);
}

export function readTailText(path: string, maxBytes: number): string | null {
  return readTailSnapshot(path, maxBytes)?.text ?? null;
}

export function readTailSnapshot(path: string, maxBytes: number): { text: string; truncated: boolean } | null {
  try {
    const st = statSync(path);
    const len = Math.min(st.size, maxBytes);
    const buf = Buffer.alloc(len);
    const fd = openSync(path, 'r');
    try {
      const offset = st.size - len;
      const bytesRead = readSync(fd, buf, 0, len, offset);
      return { text: buf.toString('utf8', 0, bytesRead), truncated: offset > 0 };
    } finally { closeSync(fd); }
  } catch { return null; }
}

/** The newest rollout in an agent's own CODEX_HOME, from the last two days' folders. */
export function newestAgentRollout(agentId: string, sessionId?: string): string | null {
  const root = hive.root();
  if (!root) return null;
  const sessions = join(root, 'agents', agentId, '.codex', 'sessions');
  let best: { path: string; mtimeMs: number } | null = null;
  for (const date of recentDateDirs(Date.now(), 2)) {
    let names: string[];
    try { names = readdirSync(join(sessions, date)); } catch { continue; }
    for (const n of names) {
      if (!n.startsWith('rollout-') || !n.endsWith('.jsonl') || (sessionId && !n.endsWith(`-${sessionId}.jsonl`))) continue;
      const path = join(sessions, date, n);
      try { const m = statSync(path).mtimeMs; if (!best || m > best.mtimeMs) best = { path, mtimeMs: m }; } catch { /* gone */ }
    }
  }
  return best?.path ?? null;
}

/** The session log of an agent's current (or just-ended) session: the path its hooks
 *  last reported, else the newest Codex rollout in its CODEX_HOME, else the Claude
 *  transcript of its recorded session id. agy keeps no log the harness can read. */
export function agentSessionLog(agentId: string, provider: AgentProvider, cwd: string): string | null {
  const hooked = hookServer.transcriptPath(agentId);
  const isRollout = (p: string): boolean => /[\\/]rollout-[^\\/]*\.jsonl$/.test(p);
  if (provider === 'codex') {
    const sid = hive.registry().agents[agentId]?.sessionId;
    if (hooked && isRollout(hooked) && (!sid || hooked.endsWith(`-${sid}.jsonl`)) && existsSync(hooked)) return hooked;
    return newestAgentRollout(agentId, sid);
  }
  if (isClaudeProvider(provider)) {
    if (hooked && !isRollout(hooked) && existsSync(hooked)) return hooked;
    const sid = hive.registry().agents[agentId]?.sessionId;
    if (sid && /^[A-Za-z0-9_-]+$/.test(sid)) {
      const path = join(projectDir(cwd), `${sid}.jsonl`);
      if (existsSync(path)) return path;
    }
  }
  return null;
}

/** The usage-limit refusal that ended the agent's current session's last turn, or null. */
export async function readTailTextAsync(path: string, maxBytes: number): Promise<string | null> {
  try {
    const fh = await openAsync(path, 'r');
    try {
      const { size } = await fh.stat();
      const len = Math.min(size, maxBytes);
      const buf = Buffer.alloc(len);
      await fh.read(buf, 0, len, size - len);
      return buf.toString('utf8');
    } finally { await fh.close(); }
  } catch { return null; }
}

/** agentLimitHit for the limit beat: the same answer and cache, with the stat and the
 *  transcript read off the main thread (transcripts sit on a disk others are writing). */
export async function agentLimitHitAsync(agentId: string): Promise<LimitHit | null> {
  const s = liveSessions.get(agentId);
  if (!s || s.provider === 'antigravity') return agentLimitHit(agentId);
  const path = agentSessionLog(agentId, s.provider, s.cwd);
  if (!path) return null;
  let st: { size: number; mtimeMs: number };
  try { st = await statAsync(path); } catch { return null; }
  const prev = limitLogCache.get(path);
  let hit: LimitHit | null;
  if (prev && prev.size === st.size && prev.mtimeMs === st.mtimeMs) hit = prev.hit;
  else {
    const text = await readTailTextAsync(path, LIMIT_TAIL_BYTES) ?? '';
    hit = s.provider === 'codex' ? codexLimitHit(text) : claudeLimitHit(text);
    limitLogCache.set(path, { size: st.size, mtimeMs: st.mtimeMs, hit });
  }
  return hit && hit.atMs >= s.atMs ? hit : null;
}

export function agentLimitHit(agentId: string): LimitHit | null {
  const s = liveSessions.get(agentId);
  if (!s) return null;
  if (s.provider === 'antigravity') {
    ensureRefusalsLoaded();
    const r = agyRefusals.forAgent(agentId, liveModelOf(agentId), Date.now());
    return r ?? null;
  }
  const path = agentSessionLog(agentId, s.provider, s.cwd);
  if (!path) return null;
  let st: ReturnType<typeof statSync>;
  try { st = statSync(path); } catch { return null; }
  const prev = limitLogCache.get(path);
  let hit: LimitHit | null;
  if (prev && prev.size === st.size && prev.mtimeMs === st.mtimeMs) hit = prev.hit;
  else {
    const text = readTailText(path, LIMIT_TAIL_BYTES) ?? '';
    hit = s.provider === 'codex' ? codexLimitHit(text) : claudeLimitHit(text);
    limitLogCache.set(path, { size: st.size, mtimeMs: st.mtimeMs, hit });
  }
  return hit && hit.atMs >= s.atMs ? hit : null;
}

export const liveModelCache = new Map<string, { size: number; mtimeMs: number; model: string | null }>();

/** The model the agent's live session is actually running, from its session log, or
 *  null when there is no live session or the log does not say. agy keeps no log. */
export function agentLiveModel(agentId: string): string | null {
  const s = liveSessions.get(agentId);
  if (!s || s.provider === 'antigravity') return null;
  const path = agentSessionLog(agentId, s.provider, s.cwd);
  if (!path) return null;
  let st: ReturnType<typeof statSync>;
  try { st = statSync(path); } catch { return null; }
  const prev = liveModelCache.get(path);
  if (prev && prev.size === st.size && prev.mtimeMs === st.mtimeMs) return prev.model;
  const model = liveModelFromLog(readTailText(path, LIMIT_TAIL_BYTES) ?? '', s.provider);
  liveModelCache.set(path, { size: st.size, mtimeMs: st.mtimeMs, model });
  return model;
}

/** Last model-close per agent, so a fresh session that still reads as off-list (an
 *  allowed list the balancer cannot honour) is not closed again on every delivery. */
export const lastModelClose = new Map<string, number>();
export const MODEL_CLOSE_COOLDOWN_MS = 10 * 60_000;

export interface LimitAgentView {
  id: string;
  name: string;
  isGod: boolean;
  /** Must keep its session: the prep assistant, or a worker the roster does not own. */
  pinned: boolean;
  current: AgentModelEntry;
  /** Its camp tier: stored, else the tier holding its current engine. */
  tier: Tier;
  /** Its persisted pin. */
  pin?: AgentModelEntry;
  /** Its normal-card tier walk, before placement exclusions; [current] when the tiers are empty. */
  walk: AgentModelEntry[];
}

/** Roster agents (live and dormant) as the limit watch sees them. The Boss's current
 *  engine, tier and pin live in config, every other agent's on its roster entry. */
export function limitRosterAgents(): { live: LimitAgentView[]; dormant: LimitAgentView[] } {
  const snap = roster.read();
  const cfg = readConfig();
  const tiers = parseModelTiers(cfg.modelTiers);
  const view = (raw: unknown): LimitAgentView | null => {
    if (!raw || typeof raw !== 'object') return null;
    const a = raw as { id?: unknown; name?: unknown; provider?: unknown; command?: unknown; model?: unknown; tier?: unknown; pin?: unknown; isGod?: unknown; isAssistant?: unknown };
    if (typeof a.id !== 'string' || !a.id) return null;
    const isGod = a.isGod === true;
    const provider = isGod
      ? (cfg.godProvider ?? 'claude')
      : inferAgentProvider(typeof a.command === 'string' ? a.command : undefined, typeof a.provider === 'string' ? a.provider as AgentProvider : undefined);
    const model = isGod ? cfg.godModel : typeof a.model === 'string' && a.model ? a.model : undefined;
    const fixed = creditsOnlyEntry(a.id);
    const current: AgentModelEntry = fixed ?? { provider, ...(model ? { model } : {}) };
    const tier = agentTierOf(isGod ? cfg.godTier : a.tier, tiers, current);
    const pin = cleanModelList([isGod ? cfg.godPin : a.pin])[0];
    const walk = resolveAgentWalk({ tiers, agentTier: tier, isGod, nowMs: 0, noSonnet: undefined, ...artWalkSettings(cfg) }).walk.map((w) => w.entry);
    return {
      id: a.id,
      name: typeof a.name === 'string' ? a.name : a.id,
      isGod,
      pinned: a.isAssistant === true || !!fixed,
      current,
      tier,
      ...(pin ? { pin } : {}),
      walk: fixed ? [fixed] : walk.length ? walk : [current]
    };
  };
  const pick = (list: unknown): LimitAgentView[] => (Array.isArray(list) ? list.map(view).filter((v): v is LimitAgentView => !!v) : []);
  return { live: pick(snap?.agents), dormant: pick(snap?.restorable) };
}

export function applyBalancerPatches(patches: AgentBalancerPatch[]): { ok: boolean; reason?: string } {
  const cfg = readConfig();
  const autoMode = cfg.autoMode !== false;
  const reg = hive.registry();
  const workerPatches: Array<{ id: string; patch: Record<string, unknown> }> = [];
  for (const p of patches) {
    const isGod = p.id === (reg.godId ?? 'god') || reg.agents[p.id]?.isGod === true;
    const cmd = buildSpawnCommand({ defaultCommand: cfg.defaultCommand, autoMode }, p.model, p.provider);
    if (isGod) {
      const nextCfg = writeConfig({
        ...(p.tier ? { godTier: p.tier } : {}),
        ...(p.pin !== undefined ? { godPin: p.pin ?? undefined } : {}),
        ...(p.engineChanged ? { godProvider: p.provider, godModel: p.model, defaultCommand: cmd } : {})
      });
      for (const w of allWindows) {
        if (!w.isDestroyed() && !w.webContents.isDestroyed()) {
          try { w.webContents.send('config:changed', nextCfg); } catch { /* window gone */ }
        }
      }
    }
    workerPatches.push({
      id: p.id,
      patch: {
        ...(p.tier ? { tier: p.tier } : {}),
        ...(p.pin !== undefined ? { pin: p.pin ?? undefined } : {}),
        ...(p.engineChanged ? { provider: p.provider, model: p.model, command: cmd } : {})
      }
    });
  }
  if (workerPatches.length) {
    roster.patchAgents(workerPatches);
  }
  return { ok: true };
}

/** One-shot move from per-agent ladders to camp tiers (shared/modelTiers.ts planTierMigration):
 *  back the old ladders up, write the tier lists and every agent's tier, then drop the ladders. */
export function migrateModelTiers(): void {
  const cfg = readConfig();
  if (!needsTierMigration(cfg)) {
    const withTop = withTopTier(cfg.modelTiers);
    if (withTop) writeConfig({ modelTiers: parseModelTiers(withTop) });
    return;
  }
  const snap = roster.read();
  const rows = [...(snap?.agents ?? []), ...(snap?.restorable ?? [])]
    .filter((r): r is Record<string, unknown> => !!r && typeof r === 'object' && typeof (r as { id?: unknown }).id === 'string');
  const reg = hive.registry();
  const agents = rows.filter((r) => r.isGod !== true).map((r) => ({
    id: r.id as string,
    provider: inferAgentProvider(typeof r.command === 'string' ? r.command : undefined, typeof r.provider === 'string' ? r.provider as AgentProvider : undefined),
    ...(typeof r.model === 'string' && r.model ? { model: r.model } : {}),
    models: r.models,
    archived: reg.agents[r.id as string]?.archived === true
  }));
  const plan = planTierMigration({ god: { provider: cfg.godProvider ?? 'claude', model: cfg.godModel, models: cfg.godModels }, agents });
  const home = cfg.harnessHome;
  if (home) {
    try {
      const dir = rosterBackupDir(home);
      mkdirSync(dir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      writeFileSync(join(dir, `ladders-${stamp}.json`), JSON.stringify({
        savedAt: new Date().toISOString(),
        godModels: cfg.godModels ?? null,
        agents: rows.map((r) => ({ id: r.id, models: r.models ?? null }))
      }, null, 2), 'utf8');
    } catch (e) {
      console.error('[model-tiers] could not back up the old ladders; migration skipped:', e);
      return;
    }
  }
  writeConfig({ modelTiers: plan.tiers, ...(plan.godTier ? { godTier: plan.godTier } : {}), godModels: undefined });
  const patches = rows.map((r) => ({ id: r.id as string, patch: { models: undefined, ...(plan.agentTiers[r.id as string] ? { tier: plan.agentTiers[r.id as string] } : {}) } }));
  if (snap && patches.length) roster.patchAgents(patches);
  hive.appendLog({ kind: 'model-tier-migration', tiers: Object.fromEntries(TIERS.map((t) => [t, plan.tiers[t].map(entryLabel)])), agentTiers: plan.agentTiers, godTier: plan.godTier });
  console.log('[model-tiers] migrated per-agent ladders to camp tiers', plan.agentTiers);
}
