// Spawn requests and ephemeral workers (split out of index.ts by card 4500)
import { spawnedForFromRequest, spawnWorkerId } from '../shared/spawnedWorkers';
import { isDifficulty, DIFFICULTIES, engineOrderFor } from '../shared/difficulty';
import { mkdirSync, renameSync, unlinkSync, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, basename, isAbsolute } from 'node:path';
import { isSafeCommandName } from './shellEnv';
import { pickAgentEntry } from './tierPick';
import { cardWalkFields, parseModelTiers } from '../shared/modelTiers';
import { agyOn, isSonnetOrBelow, noSonnetWork, WRITING_ENTRY } from '../shared/noSonnet';
import { isWorkKind, workKindError } from '../shared/workKind';
import { applyReservations, parseReservations } from '../shared/reservations';
import { isWeakModel } from '../shared/modelStrength';
import { resolveNamedModel } from '../shared/modelCatalogCheck';
import { SpawnParking } from './spawnParking';
import { spawnRequestEngines, imageMakingSpawnError, getEngines, parseEngineList, engineRefId, getEngineThresholds, chooseSpawnEngine, imageOnlySpawn } from './engineChoice';
import { sameEntry } from '../shared/modelBalance';
import { isExhausted } from './providerLimits';
import { advanceHoldClock, idleOutsideHold } from '../shared/limitHold';
import { readConfig } from './config';
import { expandTilde } from './fs';
import { getBranch, worktreeIsGcSafe, removeWorktree } from './git';
import { unlinkWorktreeDeps } from './worktreeDeps';
import type { AgentMeta } from './hive';
import { liveTimings, armLive } from './timings';
import * as integrations from './integrations';
import { buildWorkerLaunch, launchOffSonnet } from './workerLaunch';
import { renderMessageTemplate, BUNDLED_MESSAGE_TEMPLATES } from './messageTemplates';
import { inferAgentProvider, providerPreset } from '../shared/agentProvider';
import { hive, liveTimers, ptyManager, ptyToAgent, restartPending, usageProvider, turnsHeld } from './mainBoot';
import { informGod, integrationBroker, liveWorkers, preservedWorktrees, removeWorkerScratch, teardownPty } from './mainPty';
import { buildAutonomousRequestProtocol, liveWebContents, slackReplyScriptPath } from './mainBeats';
import { type AgentSpawnOptions, spawnAgentCore } from './mainSpawn';
import { appendEngineLedger, exhaustedEngines, nextOpenCard, spawnedEffort, type SpawnRequest } from './mainIpc';
import { agentWalk, candidateFor, engineReadings, engineUsage, limitWaits, refusedEntry } from './mainEngine';
import { HARD_SPAWN_RETRY_MS, hardSpawnRetryAt } from './mainLimits';

/** Polling cadence — matches the hive router. */
/** Re-entrancy guard so a slow tick (await spawn / git checks) never overlaps. */
export let workerTickRunning = false;
export let spawnParking!: SpawnParking;

/** Load-time steps of index.ts, run in their original order (index.ts calls installSpawnRequests). */
export function installSpawnRequests(): void {
  spawnParking = new SpawnParking();
}

/** HIVE_ROOT/spawn-requests — the queue dir god drops requests into. */
export function spawnRequestsDir(): string | null {
  const root = hive.root();
  return root ? join(root, 'spawn-requests') : null;
}

/** Move a processed request out of the queue so it's never reprocessed. */
export function archiveRequest(filePath: string, sub: '.done' | '.failed'): void {
  const queue = spawnRequestsDir();
  try {
    if (!queue) throw new Error('no hive root');
    const dir = join(queue, sub);
    mkdirSync(dir, { recursive: true });
    renameSync(filePath, join(dir, basename(filePath)));
  } catch (e) {
    // Last resort: delete it so a poison file can't loop forever.
    try { unlinkSync(filePath); } catch { /* noop */ }
    console.error('[worker] archiveRequest failed:', e);
  }
}

/** Did this worker post a terminal `act:"done"` yet? Scans its own outbox AND
 *  outbox/.sent (the router archives delivered mail there ~every 1.5s), so the
 *  signal is caught whether or not it's been routed out yet.
 *
 *  Stale-done guard: agent dirs persist after teardown, so REUSING a reqId would
 *  leave a PRIOR worker's `done` sitting in this same dir. Without a guard that
 *  stale signal would release the new worker on its very first tick — before it
 *  does anything or replies — causing a silent Slack hang. So we only count a
 *  `done` authored AFTER this worker spawned: by its `created_at` (the message's
 *  own timestamp), falling back to the file's mtime when `created_at` is missing
 *  or unparseable. When neither yields a usable timestamp we DON'T count it
 *  (fail toward keeping the worker alive — the idle reaper is the backstop). */
export function workerSignaledDone(workerId: string, spawnedAt: number): boolean {
  const root = hive.root();
  if (!root) return false;
  const base = join(root, 'agents', workerId, 'outbox');
  for (const dir of [base, join(base, '.sent')]) {
    if (!existsSync(dir)) continue;
    let files: string[];
    try { files = readdirSync(dir); } catch { continue; }
    for (const f of files) {
      if (!f.endsWith('.json')) continue;
      const fp = join(dir, f);
      try {
        const msg = JSON.parse(readFileSync(fp, 'utf8')) as { act?: string; created_at?: string };
        if (msg.act !== 'done') continue;
        let ts = Date.parse(msg.created_at ?? '');
        if (!Number.isFinite(ts)) {
          try { ts = statSync(fp).mtimeMs; } catch { ts = NaN; }
        }
        if (Number.isFinite(ts) && ts > spawnedAt) return true;
      } catch { /* skip unreadable/partial */ }
    }
  }
  return false;
}

/** Spin up one ephemeral worker from a spawn-request. Terminal failures (bad
 *  request, missing CLI, spawn error) archive to .failed and inform god WITH the
 *  Slack coords so god can post a 'couldn't start' reply. On success the worker is
 *  registered (for done-scan / reaping / safe teardown) and dispatched its
 *  objective via the standard inbox path. */
export async function processSpawnRequest(filePath: string): Promise<void> {
  const retryAt = hardSpawnRetryAt.get(filePath);
  if (retryAt !== undefined && Date.now() < retryAt) return;
  let raw: SpawnRequest;
  try {
    raw = JSON.parse(readFileSync(filePath, 'utf8')) as SpawnRequest;
  } catch (e) {
    console.error('[worker] unparseable spawn-request:', filePath, e);
    hardSpawnRetryAt.delete(filePath);
    informGod('[worker spawn rejected] unparseable request', `Could not parse spawn-request ${basename(filePath)} — ${String(e)}`);
    archiveRequest(filePath, '.failed');
    return;
  }
  const slack = raw.slack && typeof raw.slack.channel === 'string' && typeof raw.slack.thread_ts === 'string'
    ? { channel: raw.slack.channel, thread_ts: raw.slack.thread_ts } : undefined;
  const fail = (reason: string): void => {
    hardSpawnRetryAt.delete(filePath);
    spawnParking.forget(filePath);
    informGod(`[worker spawn rejected] ${reason}`, `Spawn-request ${basename(filePath)} rejected: ${reason}.`, slack);
    archiveRequest(filePath, '.failed');
  };

  const objective = typeof raw.objective === 'string' ? raw.objective.trim() : '';
  if (!objective) { fail('missing "objective"'); return; }
  const spawnedFor = spawnedForFromRequest(raw);
  if (!spawnedFor.ok) { fail(spawnedFor.reason); return; }
  const offCard = spawnedFor.cards.find((id) => hive.heldOffId(id));
  if (offCard) { fail(`${offCard} is in a project Lime switched off`); return; }

  const spawnId = spawnWorkerId(raw, basename(filePath).replace(/\.json$/i, ''), (id) => liveWorkers.has(id));
  if (!spawnId.ok) { fail(spawnId.reason); return; }
  const { workerId, reqId } = spawnId;

  // Worker request files are hand/LLM-authored, so `~/…` shows up here too — expand
  // before the existence check (Node reads `~` literally).
  const cwd = typeof raw.cwd === 'string' && raw.cwd.trim() ? expandTilde(raw.cwd) : '';
  if (!cwd || !existsSync(cwd)) { fail(`"cwd" missing or not found (${cwd || 'unset'})`); return; }

  // Request line → executable + argv (auto-mode inheritance, tokenization,
  // model-flag dedupe). Pure and unit-tested — see workerLaunch.ts for why this
  // translation earned a test.
  const cfgSpawn = readConfig();
  let engineNote = '';
  if (raw.difficulty !== undefined && !isDifficulty(raw.difficulty)) { fail(`"difficulty" must be one of ${DIFFICULTIES.join(', ')}`); return; }
  const card = nextOpenCard(workerId);
  const { difficulty: stepDifficulty, step } = cardWalkFields(card);
  const hard = stepDifficulty === 'hard';
  const difficulty = hard ? stepDifficulty : raw.difficulty;
  if (raw.kind !== undefined && !isWorkKind(raw.kind)) { fail(`"kind": ${workKindError(raw.kind)}`); return; }
  // Card 2235: Camp, not the Boss, picks the engines from the work kind; a named list or CLI still wins,
  // and a hard card keeps the tier walk Lime configured.
  const askedModel = raw.model;
  const tiers = parseModelTiers(cfgSpawn.modelTiers);
  const agy = agyOn(tiers);
  const sonnetBan = noSonnetWork({ kind: step?.kind ?? raw.kind, project: (card as { project?: unknown } | undefined)?.project });
  const kindEngines = spawnRequestEngines({ hard, engines: raw.engines, command: raw.command, provider: raw.provider, kind: raw.kind }, agy, cfgSpawn);
  if (kindEngines) raw.engines = kindEngines;
  const imageErr = imageMakingSpawnError({ ...raw, defaultCommand: cfgSpawn.defaultCommand });
  if (imageErr) { fail(imageErr); return; }
  const named = raw.command || raw.provider ? inferAgentProvider(raw.command, raw.provider) : undefined;
  const held = imageOnlySpawn(named, raw.engines, step?.kind ?? raw.kind, cfgSpawn);
  if ('error' in held) { fail(held.error); return; }
  if (held.engines) raw.engines = held.engines as typeof raw.engines;
  const engineTable = getEngines(cfgSpawn);
  const difficultyOrder = engineOrderFor(parseEngineList(raw.engines), difficulty, (ref) => isWeakModel(engineTable[engineRefId(ref)]?.model));
  const now = Date.now();
  const reservedEngines = applyReservations(difficultyOrder, parseReservations(cfgSpawn.reservations), hard ? step?.kind : raw.kind, now, (ref) => engineTable[engineRefId(ref)]);
  if (!hard && reservedEngines.blocked && !raw.command && !raw.provider) { fail(`no engine is free for this request: ${reservedEngines.blocked}`); return; }
  if (!hard && (raw.command || raw.provider)) {
    const named = applyReservations([{ provider: inferAgentProvider(raw.command, raw.provider), model: raw.model }], parseReservations(cfgSpawn.reservations), raw.kind, Date.now());
    if (named.blocked) { fail(`the named provider is reserved: ${named.blocked}`); return; }
  }
  const engines = reservedEngines.list;
  if (hard && !raw.command && !raw.provider) {
    const walk = agentWalk({ id: workerId, isGod: false, tier: 'strong' }, now);
    const requested = engines.map((r) => engineTable[engineRefId(r)]);
    const allowed = walk.walk.filter(({ entry }) => (!raw.model || raw.model === entry.model)
      && (!difficultyOrder.length || requested.some((e) => e && sameEntry({ provider: e.provider, model: raw.model ?? e.model }, entry))));
    const exhausted = exhaustedEngines(now);
    const pick = pickAgentEntry({
      walk: { ...walk, walk: allowed }, readings: engineReadings(now, cfgSpawn), nowMs: now,
      thresholds: getEngineThresholds(cfgSpawn),
      candidateOf: (e) => {
        const c = candidateFor(e, workerId);
        return isExhausted(exhausted, c.engine, now) ? { ...c, blocked: true } : c;
      }
    });
    if (!pick.entry) {
      if (retryAt === undefined) hive.appendLog({ kind: 'worker-hard-model-wait', agentId: workerId, reason: pick.reason });
      hardSpawnRetryAt.set(filePath, now + HARD_SPAWN_RETRY_MS);
      return;
    }
    raw.provider = pick.entry.provider;
    raw.command = providerPreset(pick.entry.provider).defaultCommand;
    raw.model = pick.entry.model;
    engineNote = pick.reason;
  } else if (engines.length && !raw.command && !raw.provider) {
    const chosen = chooseSpawnEngine(engines, engineReadings(Date.now(), cfgSpawn), (p) => ptyManager.isCommandAvailable(providerPreset(p).defaultCommand), (e) => refusedEntry({ provider: e.provider, model: raw.model ?? e.model })
      // With agy off a Sonnet engine there has nothing to be lifted to, so it is passed over.
      || (!!sonnetBan && !agy && e.provider === 'antigravity' && isSonnetOrBelow({ provider: e.provider, model: raw.model ?? e.model })), { engines: cfgSpawn.engines, thresholds: getEngineThresholds(cfgSpawn) });
    if ('error' in chosen) { fail(chosen.error); return; }
    if ('wait' in chosen) {
      hardSpawnRetryAt.set(filePath, Date.now() + HARD_SPAWN_RETRY_MS);
      if (spawnParking.park(filePath)) informGod(`[worker spawn parked] ${basename(filePath)} waits for engine capacity`, `Spawn-request ${basename(filePath)} is parked: ${chosen.wait}. It starts on its own when usage drops under the request's cap; no resubmit needed.`, slack);
      return;
    }
    const pick = chosen.choice;
    if (spawnParking.started(filePath)) informGod(`[worker spawn started] ${basename(filePath)} got capacity`, `Spawn-request ${basename(filePath)} was parked and is starting on engine ${pick.engine.id}.`, slack);
    // agent-sdk is blocked inside chooseSpawnEngine; engines like ['agent-sdk', 'claude'] fall through.
    raw.provider = pick.engine.provider;
    raw.command = providerPreset(pick.engine.provider).defaultCommand;
    if (pick.engine.model && !raw.model) raw.model = pick.engine.model;
    engineNote = `engine ${pick.engine.id}: ${pick.reason}${reservedEngines.notes.length ? `; ${reservedEngines.notes.join('; ')}` : ''}`;
  }
  hardSpawnRetryAt.delete(filePath);
  const namedModel = resolveNamedModel(inferAgentProvider(raw.command, raw.provider), raw.model);
  raw.model = namedModel.model;
  const modelNote = namedModel.note ?? '';
  if (sonnetBan) {
    const provider = inferAgentProvider(raw.command, raw.provider);
    // Writing on agy starts on the writing model, not the engine's own default.
    if (sonnetBan === 'writing' && agy && provider === 'antigravity' && !askedModel) raw.model = WRITING_ENTRY.model;
    const up = launchOffSonnet({ command: raw.command ?? '', args: raw.model ? ['--model', raw.model] : [] }, provider, tiers, sonnetBan);
    if ('error' in up) { fail(up.error); return; }
    if (up.lifted) {
      if (raw.command) raw.command = up.command;
      raw.model = up.lifted.to;
    }
  }
  let launch: ReturnType<typeof buildWorkerLaunch>;
  try {
    launch = buildWorkerLaunch({
      requestCommand: raw.command,
      requestProvider: raw.provider,
      requestModel: raw.model,
      defaultCommand: cfgSpawn.defaultCommand,
      autoMode: !!cfgSpawn.autoMode
    });
  } catch (e) { fail(e instanceof Error ? e.message : String(e)); return; }
  const bin = launch.bin;
  // Validate the executable name on the spawn path. A spawn-request file is
  // untrusted input (authored by the orchestrator, reachable by anything that can
  // write HIVE_ROOT/spawn-requests), so the bin must be a plain command token or
  // an absolute path — never a string a downstream shell `which`/`where` could
  // reinterpret. Rejected here, before any resolution; the resolver guards behind
  // it validate the same thing in depth.
  if (!isSafeCommandName(bin) && !isAbsolute(bin)) {
    fail(`refusing spawn: engine command "${bin}" is not a plain command name or an absolute path`);
    return;
  }
  // Missing-CLI → FAIL FAST. A headless worker has no human to watch an installer,
  // so we never run the cc49e1e install banner here — we reject and tell god.
  if (!ptyManager.isCommandAvailable(bin)) { fail(`engine CLI "${bin}" is not installed`); return; }

  const isolate = raw.isolate !== false; // default true
  // Base branch the worktree will be cut from (for the ahead-of-base safety check).
  let baseBranch = 'main';
  try { const br = await getBranch(cwd); if ('current' in br && br.current) baseBranch = br.current; } catch { /* keep default */ }

  const meta: AgentMeta = {
    id: workerId,
    name: typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : `Worker ${reqId.slice(0, 12)}`,
    provider: raw.provider,
    role: 'worker',
    cwd,
    spawnRequest: true,
    ...(spawnedFor.cards.length ? { spawnedFor: spawnedFor.cards } : {})
  };
  // Phase 2: grant this worker a broker capability over the currently-enabled
  // integrations and inject the broker URL + a per-worker capability TOKEN (a handle,
  // never a secret) into its env, so it can reach registered REST integrations through
  // the loopback secret broker without ever seeing a credential. Only when the broker
  // is up; the grant is revoked in teardownPty (and below if the spawn fails).
  const brokerEnv: Record<string, string> = {};
  if (integrationBroker.running()) {
    const token = integrationBroker.grant(workerId, integrations.enabledIds());
    brokerEnv.MD_BROKER_URL = integrationBroker.url();
    brokerEnv.MD_BROKER_TOKEN = token;
  }
  const spawnOpts: AgentSpawnOptions = {
    id: workerId, cwd, command: bin, cols: 120, rows: 32,
    args: launch.args,
    hive: meta, isolate, difficulty, provider: raw.provider, env: brokerEnv
  };

  let res: { ok: boolean; error?: string; worktreePath?: string };
  try {
    res = await spawnAgentCore(spawnOpts, liveWebContents());
  } catch (e) {
    res = { ok: false, error: String(e) };
  }
  if (!res.ok) { integrationBroker.revoke(workerId); fail(`spawn failed — ${res.error ?? 'unknown error'}`); return; }

  // A god-hired worker is a MAIN-initiated spawn, so the renderer would never
  // card it on its own (same reason as the voice-spawn broadcast): without this
  // the worker is invisible on the floor, never enters the roster, and after a
  // restart nothing offers to restore it. The card rides the normal agent
  // lifecycle from here — teardownPty broadcasts the matching archive. A card
  // RESTORED after an app quit revives through the renderer's normal spawn path
  // and never re-enters liveWorkers: ephemerality is a property of the hiring,
  // not of the card, so a restored worker is a regular agent (no reaping).
  try {
    liveWebContents()?.send('hive:agentSpawned', {
      id: workerId,
      name: meta.name,
      provider: raw.provider ?? 'claude',
      cwd: res.worktreePath ?? cwd,
      command: launch.command,
      role: meta.role,
      worktreePath: res.worktreePath,
      character: typeof raw.character === 'string' ? raw.character : undefined,
      accent: typeof raw.accent === 'string' ? raw.accent : undefined
    });
  } catch { /* window torn down */ }

  // Register for done-scan / idle-reap / token-cap / safe teardown (pty id == workerId).
  // tokenCap is optional plumbing (default unlimited) — only a positive finite cap is kept.
  const tokenCap = typeof raw.tokenCap === 'number' && Number.isFinite(raw.tokenCap) && raw.tokenCap > 0
    ? raw.tokenCap : undefined;
  const effort = spawnedEffort.get(workerId) ?? 'default';
  liveWorkers.set(workerId, { workerId, reqId, name: meta.name, slack, baseBranch, spawnedAt: Date.now(), tokenCap, difficulty, effort });
  if (spawnedFor.cards.length) hive.recordSpawnedFor(workerId, spawnedFor.cards);
  appendEngineLedger({
    kind: 'start', workerId, objective: objective.slice(0, 200),
    provider: raw.provider ?? inferAgentProvider(launch.command), model: raw.model,
    chosenBy: engineNote ? 'ladder' : 'named', workKind: raw.kind ?? 'code', engines: engines.length ? engines : undefined,
    reason: engineNote || undefined, difficulty, effort, usage: engineUsage()
  });

  // Dispatch the objective via the standard inbox path (zero new transport),
  // reusing the autonomous-request preamble so the worker gets the exact Slack
  // reply command + autonomy policy. `from: god` so the worker treats it as a god
  // dispatch per its protocol.
  try {
    const prefix = slack
      ? buildAutonomousRequestProtocol(slack.channel, slack.thread_ts, slackReplyScriptPath())
      : '[AUTONOMOUS WORKER TASK — no interactive human is watching. Work autonomously; do not ask interactive questions.] The task starts now: ';
    const suffix = `\n\n[CAPABILITIES] Before you start, consult your capability catalog — run the \`/capabilities\` skill (or read \`$AGENT_DIR/.claude/skills/capabilities/SKILL.md\`). It lists your temporal date-range skills (\`/today\`, \`/last30Days\`, \`/lastQuarter\`, …) and the integrations available to you (reached via the loopback broker) and how to call each. For any time-scoped work, resolve the dates with those skills instead of computing them by hand.\n\n[WORKER COMPLETION] When finished, signal done by sending ONE outbox message to the Boss ("to":"boss") with "act":"done" and a short result summary — that releases this ephemeral worker (terminal closed; your branch is handed to the Boss). Do NOT push to any remote; the Boss is the sole integrator.`;
    hive.send({ to: workerId, conversation: `worker-${reqId}`, act: 'request', subject: meta.name, body: `${prefix}${objective}${suffix}` }, 'god');
  } catch (e) {
    console.error('[worker] dispatch send failed:', e);
  }

  const spawnNotes = [engineNote, modelNote].filter(Boolean).join('; ');
  console.log(`[worker] spawned ${workerId} (cwd=${cwd}, base=${baseBranch}${slack ? ', slack' : ''}${spawnNotes ? `, ${spawnNotes}` : ''})`);
  informGod(`[worker spawned] ${workerId} (${meta.name}) on ${raw.provider}`, `${workerId}${spawnNotes ? `: ${spawnNotes}` : ''}.`, slack);
  archiveRequest(filePath, '.done');
}

/** Total tokens (input+output+cache) a worker has burned so far, from the usage
 *  provider — 0 when unknown. Mirrors the breaker's `tokensOf`. Used only by the
 *  (default-off) per-worker token cap. */
export function workerTokensUsed(workerId: string): number {
  const s = usageProvider.getAgentUsage(workerId);
  return s ? s.input + s.output + s.cacheRead + s.cacheCreation : 0;
}

/** Throttle for the GC sweep — git checks are cheap but pointless every 1.5s tick. */
export let lastGcSweepAt = 0;
export let gcSweepRunning = false;

/** Reclaim preserved worker worktrees (+ their scratch dirs) whose work is now
 *  integrated, or whose worktree was already removed by hand. Fail-safe: a worktree
 *  is removed ONLY when `worktreeIsGcSafe` proves it clean AND integrated; any doubt
 *  KEEPS it (never discards un-integrated work — god is the sole integrator). Runs
 *  inside the worker tick, throttled to gcSweepMs, and is a no-op when nothing is
 *  preserved (the common case → zero cost). */
export async function gcPreservedWorktrees(): Promise<void> {
  if (gcSweepRunning || preservedWorktrees.size === 0) return;
  gcSweepRunning = true;
  try {
    for (const [key, e] of [...preservedWorktrees]) {
      // A worker id that is live again (reqId reuse) → never GC its worktree or
      // scratch out from under the new run; leave the stale entry for a later sweep.
      if (liveWorkers.has(e.workerId)) continue;
      // (a) Worktree already gone (removed at clean teardown, or god removed it by
      //     hand per the preserve note) → just reclaim the scratch dir + drop tracking.
      if (!existsSync(e.wtPath)) {
        removeWorkerScratch(e.workerId);
        preservedWorktrees.delete(key);
        console.log(`[worker gc] ${e.workerId}: worktree already gone — reclaimed scratch`);
        continue;
      }
      // (b) Still on disk → reclaim ONLY when provably integrated + clean.
      const deps = await unlinkWorktreeDeps(e.origCwd, e.wtPath);
      if (!deps.ok) { console.error('[worker gc] dependency unlink failed (keeping):', deps.error); continue; }
      let safe: { gc: boolean; detail: string };
      try { safe = await worktreeIsGcSafe(e.wtPath, e.baseBranch); }
      catch (err) { console.error('[worker gc] gc-safe check threw (keeping):', err); continue; }
      if (!safe.gc) continue; // keep — fail-safe
      const r = await removeWorktree(e.origCwd, e.wtPath);
      if (!r.ok) { console.error(`[worker gc] removeWorktree failed (keeping ${e.workerId}):`, r.error); continue; }
      removeWorkerScratch(e.workerId);
      preservedWorktrees.delete(key);
      console.log(`[worker gc] reclaimed ${e.workerId} (${safe.detail})`);
      informGod(
        `[worker worktree reclaimed] ${e.workerId}`,
        renderMessageTemplate(hive.root(), 'workerWorktreeReclaimed', { workerId: e.workerId, detail: safe.detail, wtPath: e.wtPath }, BUNDLED_MESSAGE_TEMPLATES.workerWorktreeReclaimed),
        e.slack
      );
    }
  } finally {
    gcSweepRunning = false;
  }
}

/** One controller tick: (1) finish/reap live workers (frees slots), then (2) pull
 *  new requests up to the concurrency cap. Order matters so a freed slot is reused
 *  the same tick. */
export async function ephemeralWorkerTick(): Promise<void> {
  if (workerTickRunning) return;
  workerTickRunning = true;
  try {
    const cfg = readConfig();
    const maxWorkers = Math.max(1, cfg.maxConcurrentWorkers ?? 4);
    const idleTimeoutMs = Math.max(1, cfg.workerIdleTimeoutMinutes ?? 20) * 60_000;
    // Per-worker token cap. 0 = UNLIMITED (the default — wired but never throttles
    // unless a positive cap is set per-request or via defaultWorkerTokenCap).
    const defaultTokenCap = typeof cfg.defaultWorkerTokenCap === 'number' && cfg.defaultWorkerTokenCap > 0
      ? cfg.defaultWorkerTokenCap : 0;

    // (1) Finish or reap. Each release calls teardownPty EXPLICITLY after the
    //     kill, like every other kill site: ptyManager.kill() deletes the session
    //     synchronously, so when node-pty's async onExit later fires it fails the
    //     session-identity guard and the global exit handler (→ teardownPty)
    //     never runs. Relying on onExit here left released workers un-torn-down:
    //     no hive archive, no hive:agentArchived, frozen floor cards, and god
    //     kept mailing dead agents (seen live 2026-08-16 with worker-business/
    //     worker-qa/worker-bizreview). A double teardown is a harmless no-op.
    for (const [workerId, rec] of [...liveWorkers]) {
      if (rec.releasing) continue;
      // Parked by Lime's switch, not finished: release would drop its session and could remove its worktree.
      const switchedOff = hive.holdsHeldCard(ptyToAgent.get(workerId) ?? workerId);
      if (!switchedOff && workerSignaledDone(workerId, rec.spawnedAt)) {
        // Success: the worker already replied in-thread; just release it.
        rec.releasing = true;
        rec.outcome = 'done';
        console.log(`[worker] ${workerId} signaled done — releasing`);
        ptyManager.kill(workerId, { caller: 'spawn-requests', reason: 'spawn request ended the worker pty' });
        teardownPty(workerId, { caller: 'worker-reap:done', reason: 'worker signaled done' });
        continue;
      }
      // Token-cap reap (default-off plumbing). An effective cap > 0 → reap when the
      // worker's cumulative token use exceeds it; its committed work is preserved.
      const tokenCap = (rec.tokenCap && rec.tokenCap > 0) ? rec.tokenCap : defaultTokenCap;
      if (tokenCap > 0) {
        const used = workerTokensUsed(workerId);
        if (used > tokenCap) {
          rec.releasing = true;
          rec.outcome = 'reaped-token-cap';
          console.warn(`[worker] reaping ${workerId} — token cap (${used.toLocaleString()} > ${tokenCap.toLocaleString()})`);
          informGod(
            `[worker reaped — token cap] ${workerId}`,
            renderMessageTemplate(hive.root(), 'workerReapedTokenCap', { workerId, used: used.toLocaleString(), tokenCap: tokenCap.toLocaleString() }, BUNDLED_MESSAGE_TEMPLATES.workerReapedTokenCap),
            rec.slack
          );
          ptyManager.kill(workerId, { caller: 'spawn-requests', reason: 'spawn request ended the worker pty' });
          teardownPty(workerId, { caller: 'worker-reap:token-cap', reason: 'worker reaped at its token cap' });
          continue;
        }
      }
      const rawIdleMs = ptyManager.idleFor(workerId);
      if (rawIdleMs === undefined) continue; // PTY already gone; teardownPty cleans up
      const agentId = ptyToAgent.get(workerId) ?? workerId;
      const isHeld = limitWaits.has(agentId);
      rec.holdClock = advanceHoldClock(rec.holdClock ?? { heldMs: 0 }, isHeld, rawIdleMs, Date.now());
      const idleMs = idleOutsideHold(rawIdleMs, rec.holdClock);
      if (!switchedOff && !isHeld && idleMs > idleTimeoutMs) {
        rec.releasing = true;
        rec.outcome = 'reaped-idle';
        console.warn(`[worker] reaping idle ${workerId} (${Math.round(idleMs / 60000)}min idle)`);
        informGod(
          `[worker reaped — idle] ${workerId}`,
          renderMessageTemplate(hive.root(), 'workerReapedIdle', { workerId, idleMinutes: Math.round(idleMs / 60000), capMinutes: Math.round(idleTimeoutMs / 60000) }, BUNDLED_MESSAGE_TEMPLATES.workerReapedIdle),
          rec.slack
        );
        ptyManager.kill(workerId, { caller: 'spawn-requests', reason: 'spawn request ended the worker pty' });
        teardownPty(workerId, { caller: 'worker-reap:idle', reason: 'worker reaped idle' });
      }
    }

    // (2) Process new requests, honoring the concurrency cap (backpressure: leave
    //     the rest in the queue for a later tick).
    //
    //     Gated on config.orchestratorMaySpawn (default OFF): letting the
    //     orchestrator spin up agents unprompted is a SPEND decision, so the
    //     operator opts in. The gate sits HERE, on intake, and not on the watcher
    //     itself, because step (1) above owns the lifecycle of workers that are
    //     already running — reaping, teardown, the Slack failure notice — and
    //     turning the toggle off mid-flight must not strand them.
    //
    //     Declining also means declining to CONSUME. A request dropped in while
    //     this is off stays in the queue and runs when it is turned on, rather
    //     than being eaten and failed for a reason god never asked about.
    const dir = readConfig().orchestratorMaySpawn && !turnsHeld() ? spawnRequestsDir() : null;
    if (dir && existsSync(dir)) {
      let files: string[] = [];
      try { files = readdirSync(dir).filter(f => f.endsWith('.json')).sort(); } catch { /* dir vanished */ }
      if (hardSpawnRetryAt.size) {
        const paths = new Set(files.map((f) => join(dir, f)));
        for (const path of hardSpawnRetryAt.keys()) if (!paths.has(path)) { hardSpawnRetryAt.delete(path); spawnParking.forget(path); }
      }
      for (const f of files) {
        if ([...liveWorkers.keys()].filter((id) => !hive.holdsHeldCard(ptyToAgent.get(id) ?? id)).length >= maxWorkers) break;
        await processSpawnRequest(join(dir, f));
      }
    }

    // (3) GC preserved worktrees whose work has since integrated. Throttled to
    //     gcSweepMs and a no-op when nothing is preserved (the common case).
    const now = Date.now();
    if (preservedWorktrees.size > 0 && now - lastGcSweepAt >= liveTimings().gcSweepMs) {
      lastGcSweepAt = now;
      await gcPreservedWorktrees();
    }
  } catch (e) {
    console.error('[worker] tick error:', e);
  } finally {
    workerTickRunning = false;
  }
}

export function startEphemeralWorkerWatcher(): void {
  if (liveTimers.workerWatchTimer || !hive.enabled()) return;
  const dir = spawnRequestsDir();
  if (dir) { try { mkdirSync(dir, { recursive: true }); } catch { /* noop */ } }
  armLive(liveTimers, 'workerWatchTimer', () => { void ephemeralWorkerTick(); });
}
