// Merge reviewer, Boss SDK gate and bootstrapHiveServices (split out of index.ts by card 4500)
import { setStallSink, stallProbe } from './stallProbeInstall';
import { installMainProfiler } from './mainProfiler';
import { app, ipcMain, nativeImage, campArgv, campPid } from './electronBridge';
import { CampBuildQueue } from './campBuildQueue';
import { readCampRestartArgs, readCampBuildSha, recordCampRestartStartup } from './campRestart';
import { checkOrphanLaunchers } from './campLauncherOrphans';
import { clearRestartPendingAtStart } from './restartPending';
import { syncMergeOnlyFile } from './mergeOnly';
import { pressEnterUntilSubmitted, SUBMIT_CONFIRM_MS } from '../shared/promptSubmit';
import { hiveScratchRoot, mergeRepos, mergeProjects, campRepo, soleVault } from './workspacePaths';
import { WwrReferenceRegen, execRunner } from './wwrReferenceRegen';
import { type BossSdkGate, bossSdkGateOf } from './agentSdkScheduler';
import { sdkEnrolledFor } from '../shared/sdkAgentView';
import { reviewAuthorOf } from './reviewAuthor';
import { type MergeReviewJob, MergeReviewer, MERGE_REVIEW_CARD, type MergeReviewVerdicts, type MergeReviewState } from './mergeReview';
import { SdkRoute } from './mergeReviewRoute';
import { git as approvedGit } from './approvedMerge';
import { cardBase } from './cardRange';
import { commitPatchId } from './cleanRebase';
import { archiveMergeReviewFiles } from './mergeReviewArchive';
import { findOnPath } from './unityBroker';
import { CLAUDE_CLI_ENGINE, runEngineReview, DIFF_REVIEW_PROMPT, ENGINE_REVIEW_TIMEOUT_MS, routedRunReview, routeReview, designReviewEngine, runDesignReviewOnEngine } from './reviewRoute';
import { runHelperCommand } from './cardExploration';
import { JobRunner } from './jobRunner';
import { BACKGROUND_PRIORITY, inAgentScope, inJobScope, inUnityScope, killJobScope } from './agentScope';
import { AgentSessions, agentSessionsHive, configureAgentSessions } from './agentSession';
import { withJail } from './agentJail';
import { bossJailOn } from './bossJail';
import { UNITY_RESULTS_PRUNE_EVERY_MS, pruneUnityResults, unityResultsDirs } from './unityResultsPrune';
import { execFile, execFileSync } from './childProcess';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { removeTreeSync } from './removeTree';
import { logRows } from './jsonlFollow';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { Session as InspectorSession } from 'node:inspector';
import { modelCatalogWarnings } from '../shared/modelCatalogCheck';
import { engineFor, getEngineThresholds } from './engineChoice';
import { createDesignReview, type DesignReviewJob } from './designReview';
import { readConfig } from './config';
import { claudeConfigDir } from './claudeConfigFence';
import { expandTilde } from './fs';
import { FOCUS_BACKFILL_DELAY_MS } from './hiveTypes';
import { providerKeyRef } from './backendKeys';
import { nativeImageResizer } from './contextSavers';
import { armLive, stopLive } from './timings';
import * as integrations from './integrations';
import { inboxNudgeText } from '../shared/hiveNudge';
import { getMessageRoute } from './messageRoutes';
import { VAULT_PASS_PARK_GRACE_MS, VAULT_PASS_PUMP_MS } from './vaultPass';
import { providerPreset } from '../shared/agentProvider';
import { armAlwaysOnBeats, control, hive, hookServer, liveTimers, promptSubmits, ptyManager, restartPending, spawns, telemetry, watchRosterHome } from './mainBoot';
import { integrationBroker, isKnownAgent, liveWorkers, memory, preservedWorktrees, reflector, syncMissions, teardownPty, externalRestartRecovered } from './mainPty';
import { ensureDefaultMissions, ptyForAgent, syncContextTriggers, syncDormancyWithRoster } from './mainBeats';
import { startWebhookDoneObserver, gotInstanceLock } from './mainSlack';
import { agentJail } from './mainSpawn';
import { exhaustedEngines } from './mainIpc';
import { campInstallDir, closingTime, fileCampFailureCard, mailCampBoss, parkExternalRestartAgents } from './mainStall';
import { bootResume, reconcileMergeOnly } from './mainPool';
import { agentWalk, engineTurns, pinUsable, stepBoundary } from './mainEngine';
import { startEphemeralWorkerWatcher, workerTokensUsed } from './mainSpawnRequests';
import { agentSdkScheduler, agentSdkWorker, ASK_RELAY_POLL_MS, askRelayTick, creditsJobBroker, creditsLedger, gamingModeMonitor, libvirtBroker, startDropFolderWatcher, unityBroker } from './mainBrokers';
import { defaultUserData } from './appIdentity';
import { startCrashGuard } from './campCrashGuard';
import { externalRestartToken, EXTERNAL_RESTART_FILE, recoverExternalRestart } from './campExternalRestart';

/** The Boss's headless fallback gate: exhausted once no PTY rung of its walk is usable; ptyLive while its PTY session runs. */
export function bossSdkGate(): BossSdkGate | undefined {
  const godId = hive.registry().godId;
  if (!godId) return undefined;
  const now = Date.now();
  const cfg = readConfig();
  // The headless agent-sdk Boss has no jail: held while the Boss jail is on (card 2449).
  if (bossJailOn(cfg)) return undefined;
  const walk = agentWalk({ id: godId, isGod: true, tier: 'strong' }, now, false).walk.map((w) => w.entry);
  // The PTY engines with a usable walk entry; the shared ladder function decides the SDK fallback from them.
  const usable = new Set<string>();
  const exhaustion = exhaustedEngines(now);
  for (const e of walk) {
    const id = engineFor(e.provider, e.model);
    if (id && pinUsable(godId, true, e, now, exhaustion)) usable.add(id);
  }
  // A PTY Boss still spawning has no session yet, but it is live for the inbox: no headless wake may start beside it (card 1904).
  return bossSdkGateOf({
    id: godId,
    ladder: cfg.bossLadder ?? [],
    usable,
    installed: (p) => ptyManager.isCommandAvailable(providerPreset(p).defaultCommand),
    options: { engines: cfg.engines, thresholds: getEngineThresholds(cfg) },
    ptyLive: !!ptyForAgent(godId),
    spawning: spawns.active().includes(godId)
  });
}
/** The ids the SDK state publishes now: the configured workers, plus the Boss while its headless wake runs. */
export function sdkEnrolledNow(): string[] {
  const godId = hive.registry().godId;
  return sdkEnrolledFor(readConfig().agentSdkAgents ?? [], godId ?? undefined, !!godId && agentSdkWorker.isActive(godId));
}
export function runAgentSdkBeat(): void {
  if (!hive.enabled()) return;
  void agentSdkScheduler.tick().catch((e) => console.error('[agent-sdk beat]', e));
}
// Second-opinion review of each merge on the promo credit (main/mergeReview.ts), until it expires.
export const MERGE_REVIEW_TIMEOUT_SEC = 900;
export const MERGE_REVIEW_MAX_BUDGET_USD = 0.5;
export let MERGE_REVIEW_DEFAULT_SDK_DIR!: ReturnType<typeof join>;
let sdkRoute!: SdkRoute;
/** Why merge and design reviews must skip the API credit and run on a subscription engine, or null. */
const reviewCreditRefusal = (): string | null => creditsLedger.refusalFor('merge-review') ?? sdkRoute.refusal();

/** Load-time steps of index.ts, run in their original order (index.ts calls installServices). */
export function installServices(): void {
  MERGE_REVIEW_DEFAULT_SDK_DIR = join(homedir(), '.hive-scratch', 'credits-probe');
  const sdkRoutePath = join(app.getPath('userData'), 'merge-review-route.json');
  sdkRoute = new SdkRoute({
    load: () => { try { return JSON.parse(readFileSync(sdkRoutePath, 'utf8')); } catch { return {}; } },
    save: (s) => { try { writeFileSync(sdkRoutePath, JSON.stringify(s)); } catch { /* retried at the next review */ } },
    now: () => Date.now(),
    log: (e) => hive.appendLog(e as never),
  });
  mergeReviewer = new MergeReviewer({
    repos: () => {
      const merge = mergeRepos(hive.root());
      return [merge.Camp, merge.GT, ...(readConfig().mergeReviewRepos ?? [])].filter(Boolean);
    },
    enabled: () => !!integrations.getSecret(providerKeyRef('anthropic')) || !!reviewEngine(),
    creditLeft: () => `~$${creditsLedger.remaining().toFixed(2)} (estimate, list price)`,
    creditRefusal: reviewCreditRefusal,
    now: () => Date.now(),
    git: mergeReviewGit,
    patchId: (repo, rev) => commitPatchId(repo, rev, approvedGit),
    cardBase: (repo, target, head) => cardBase(repo, target, head, approvedGit),
    runReview: (job) => withMergeReviewTree(job, async (tree) => {
        const script = app.isPackaged ? join(process.resourcesPath, 'merge-review.mjs') : join(app.getAppPath(), 'resources', 'merge-review.mjs');
        const out = await creditsJobBroker.runCamp(script, [tree, readConfig().mergeReviewSdkDir || MERGE_REVIEW_DEFAULT_SDK_DIR, String(MERGE_REVIEW_MAX_BUDGET_USD)], MERGE_REVIEW_TIMEOUT_SEC, `merge-review-${job.head.slice(0, 9)}`, hive.mergeReviewRunOptions(job.cardId));
        sdkRoute.record(out);
        return out;
    }),
    fallback: {
      engine: () => reviewEngine(),
      run: (job) => withMergeReviewTree(job, (tree) => runEngineReview({ prompt: DIFF_REVIEW_PROMPT, cwd: tree, run: runHelperCommand, signal: AbortSignal.timeout(ENGINE_REVIEW_TIMEOUT_MS) }))
    },
    notifyBoss: (subject, body) => { hive.send({ to: 'god', act: 'inform', subject, body, requires_reply: false }, 'merge-review'); },
    log: (event) => hive.appendLog(event),
    postResult: (text) => {
      const card = (hive.tasks() as { tasks?: Array<{ id?: string; results?: unknown[] }> }).tasks?.find((t) => t?.id === MERGE_REVIEW_CARD);
      hive.patchTask(MERGE_REVIEW_CARD, { results: [...(Array.isArray(card?.results) ? card!.results! : []), { text, label: 'check', at: new Date().toISOString() }] } as never);
    },
    verdicts: () => { try { return JSON.parse(readFileSync(join(hive.root() ?? '', 'merge-review-verdicts.json'), 'utf8')) as MergeReviewVerdicts; } catch { return {}; } },
    authorOf: (q) => reviewAuthorOf((hive.tasks() as { tasks?: unknown }).tasks, q),
    cardInfo: (id) => { const c = (hive.tasks() as { tasks?: Array<{ id?: string; status?: string; project?: string }> }).tasks?.find((t) => t?.id === id); return c ? { status: c.status, project: c.project } : undefined; },
    reviewHistory: () => logRows(hive.root() ?? '').rows('merge-review').flatMap((row) => {
      const e = row as { ts?: number; repo?: string; head?: string; ok?: boolean; findings?: number; costUsd?: number; cardId?: string; assignee?: string };
      return e.head && e.repo ? [{ repo: e.repo, head: e.head, at: e.ts ?? 0, ok: !!e.ok, findings: e.findings ?? 0, costUsd: e.costUsd ?? 0, cardId: e.cardId, assignee: e.assignee }] : [];
    }),
    approvedText: (id) => (hive.tasks() as { tasks?: Array<{ id?: string; playerTextApproved?: string[] }> }).tasks?.find((t) => t?.id === id)?.playerTextApproved ?? [],
    publishFindings: (f) => { writeFileSync(join(hive.root() ?? '', 'merge-review-scorecard.json'), JSON.stringify(f, null, 1)); },
    findingsLanded: (f) => hive.recordLandedFindings(f),
    loadState: () => { try { return JSON.parse(readFileSync(mergeReviewStatePath(), 'utf8')) as MergeReviewState; } catch { return {}; } },
    saveState: (s) => { try { writeFileSync(mergeReviewStatePath(), JSON.stringify(s)); } catch { /* retried at the next review */ } }
  });
  wwrReferenceRegen = new WwrReferenceRegen({
    gt: () => { const p = mergeProjects(hive.root()); return { repo: p.repos.GT ?? '', branch: p.bases.GT ?? 'master' }; },
    vault: () => soleVault(readConfig().registeredRepos ?? []),
    dotnet: () => findOnPath('dotnet'),
    run: execRunner((file, args) => inAgentScope(file, args, BACKGROUND_PRIORITY)),
    makeScratch: () => { mkdirSync(hiveScratchRoot(), { recursive: true }); return mkdtempSync(join(hiveScratchRoot(), 'wwr-reference-')); },
    removeScratch: (dir) => removeTreeSync(dir),
    loadState: () => { try { return JSON.parse(readFileSync(wwrReferenceStatePath(), 'utf8')); } catch { return {}; } },
    saveState: (s) => { writeFileSync(wwrReferenceStatePath(), JSON.stringify(s)); },
    log: (e) => hive.appendLog(e),
    cards: () => (hive.tasks() as { tasks?: Array<{ id?: unknown; status?: unknown; description?: unknown }> }).tasks ?? [],
    addCard: (card) => hive.addTask(card as never),
    mailBoss: (subject, body) => mailCampBoss(subject, body)
  });
  hive.setMergeListener((m) => { void wwrReferenceRegen.onMerged(m); });
  hive.setMergeReviewListener((m) => { void mergeReviewer.onMerged(m); });
  designReview = createDesignReview({
    now: () => Date.now(),
    newScopeLastRound: () => readConfig().designNewScopeLastRound,
    card: (id) => ((hive.tasks() as { tasks?: Array<Record<string, unknown>> }).tasks ?? []).find((t) => t?.id === id) ?? null,
    runReview: routedRunReview<DesignReviewJob>({
      refusal: reviewCreditRefusal,
      hasKey: () => !!integrations.getSecret(providerKeyRef('anthropic')),
      // Card 5561: with no Claude CLI on PATH, a Codex (or ~/.local Claude) subscription still takes the review.
      engine: () => designReviewEngine(reviewEngine(), (n) => findOnPath(n, designReviewSubscriptionPath())),
      log: (e) => hive.appendLog(e as never),
      runEngine: async (job, engine) => {
        const tree = mkdtempSync(join(hiveScratchRoot(), 'design-review-'));
        try {
          const metadataDir = join(tree, '.merge-review');
          mkdirSync(metadataDir, { recursive: true });
          writeFileSync(join(metadataDir, 'PROMPT.md'), job.prompt);
          writeFileSync(join(metadataDir, 'CARD.md'), job.brief);
          const pathVar = designReviewSubscriptionPath();
          return await runDesignReviewOnEngine({
            engine, prompt: job.prompt, cwd: tree, run: runHelperCommand, signal: AbortSignal.timeout(ENGINE_REVIEW_TIMEOUT_MS),
            find: (n) => findOnPath(n, pathVar), timeoutSec: MERGE_REVIEW_TIMEOUT_SEC,
            exec: (bin, args, o) => new Promise((res) => {
              const p = execFile(bin, args, { cwd: o.cwd, timeout: o.timeoutSec * 1000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => res({ code: err ? ((err as { code?: number }).code ?? 1) : 0, stdout: String(stdout ?? '') }));
              p.stdin?.end(o.input ?? '');
            })
          });
        } finally { removeTreeSync(tree); }
      },
      runCredit: async (job) => {
      const tree = mkdtempSync(join(hiveScratchRoot(), 'design-review-'));
      try {
        const metadataDir = join(tree, '.merge-review');
        mkdirSync(metadataDir, { recursive: true });
        writeFileSync(join(metadataDir, 'PROMPT.md'), job.prompt);
        writeFileSync(join(metadataDir, 'CARD.md'), job.brief);
        const script = app.isPackaged ? join(process.resourcesPath, 'merge-review.mjs') : join(app.getAppPath(), 'resources', 'merge-review.mjs');
        const out = await creditsJobBroker.runCamp(script, [tree, readConfig().mergeReviewSdkDir || MERGE_REVIEW_DEFAULT_SDK_DIR, String(MERGE_REVIEW_MAX_BUDGET_USD)], MERGE_REVIEW_TIMEOUT_SEC, `design-review-${job.cardId}`, hive.mergeReviewRunOptions(job.cardId));
        sdkRoute.record(out);
        return out;
      } finally { removeTreeSync(tree); }
      }
    }),
    patchCard: (id, fields) => { hive.patchTask(id, fields as never, { actor: 'harness' }); },
    sendBack: (cardId, agentId, subject, body) => hive.sendDesignBack(cardId, agentId, subject, body),
    fileFollowUp: (cardId, findings) => hive.followUpFromDesignReview(cardId, findings),
    holdForBoss: (cardId, round, findings) => hive.holdDesignForBoss(cardId, round, findings),
    advance: (agentId, cardId, from, to) => stepBoundary.onStepAdvance(agentId, cardId, from, to),
    tell: (agentId, _cardId, text, subject) => { hive.send({ to: agentId, act: 'inform', subject: subject ?? 'Design review did not run', body: text, requires_reply: false }, 'harness'); },
    notifyBoss: (subject, body) => { hive.send({ to: 'god', act: 'inform', subject, body, requires_reply: false }, 'design-review'); },
    ledger: (row) => { try { hive.appendLog(row as Parameters<typeof hive.appendLog>[0]); } catch { /* log unavailable */ } },
    heldOff: (cardId) => hive.heldOffId(cardId)
  });
  hive.claudeWritableSetting = () => readConfig().claudeWritableDirs;
  hive.claudeConfigDir = claudeConfigDir();
  hive.setDesignReviewObserver((cardId) => { void designReview.run(cardId).catch((e) => console.error('[design-review]', e)); });
  hive.setMergeReviewer(mergeReviewer);
  jobRunner = new JobRunner({
    hiveRoot: () => hive.root(),
    agentCwd: (id) => expandTilde(hive.workspaceOf(id)?.cwd ?? homedir()),
    wrap: (agentId, argv, cwd) => {
      const jail = agentJail(agentId, hive.agentProvider(agentId), cwd, false, hive.isReviewerAgent(agentId) ? 'reviewer' : 'worker');
      if (!jail.ok) throw new Error(jail.error);
      const [file, ...args] = argv;
      return withJail(file, args, jail.plan);
    },
    card: (id) => hive.cardRecord(id),
    activeCardsOf: (id) => hive.activeCardsOf(id),
    jobStarted: (agentId, cardId, jobId) => hive.markJobWaiting(cardId, agentId, `job ${jobId} queued; the result lands on this card`),
    jobResult: (agentId, cardId, entry, move) => hive.recordJobResult({ agentId, cardId, entry, move }),
    notify: (id, subject, body, cardId) => { hive.send({ to: id, act: 'inform', subject, body, requires_reply: false, ...(cardId ? { cardId } : {}) }, 'job-runner'); },
    log: (event) => hive.appendLog(event),
    maxConcurrent: () => readConfig().unityMaxConcurrent,
    scope: inJobScope,
    killScope: killJobScope,
    // A SplatSprites export: the Unity runs' workspace check, memory gate and scope limits, on the graphics card.
    splat: {
      agent: (id) => {
        const ws = hive.workspaceOf(id);
        return ws ? { cwd: expandTilde(ws.cwd), extraDirs: [...ws.extraDirs, join(hiveScratchRoot(), id)] } : null;
      },
      busyReason: () => unityBroker.memoryBusyReason(),
      scope: (unit, file, args) => inUnityScope(`${unit}.scope`, gamingModeMonitor.isActive(), file, args)
    }
  });

  /** List live ephemeral workers (+ preserved worktrees awaiting GC) for the tab. */
  ipcMain.handle('workers:list', (): { live: WorkerSnapshot[]; preserved: PreservedSnapshot[]; maxWorkers: number } => {
    const cfg = readConfig();
    const defaultCap = typeof cfg.defaultWorkerTokenCap === 'number' && cfg.defaultWorkerTokenCap > 0
      ? cfg.defaultWorkerTokenCap : 0;
    const now = Date.now();
    const live: WorkerSnapshot[] = [...liveWorkers.values()].map((rec) => {
      const idle = ptyManager.idleFor(rec.workerId);
      const effCap = (rec.tokenCap && rec.tokenCap > 0) ? rec.tokenCap : (defaultCap > 0 ? defaultCap : 0);
      return {
        workerId: rec.workerId,
        reqId: rec.reqId,
        name: rec.name ?? rec.workerId,
        baseBranch: rec.baseBranch,
        spawnedAt: rec.spawnedAt,
        ageMs: Math.max(0, now - rec.spawnedAt),
        idleMs: idle === undefined ? null : idle,
        tokensUsed: workerTokensUsed(rec.workerId),
        tokenCap: effCap > 0 ? effCap : null,
        hasSlack: !!rec.slack,
        releasing: !!rec.releasing,
        status: rec.releasing ? 'releasing' : 'working'
      };
    });
    const preserved: PreservedSnapshot[] = [...preservedWorktrees.values()].map((e) => ({
      workerId: e.workerId, wtPath: e.wtPath, baseBranch: e.baseBranch, preservedAt: e.preservedAt
    }));
    return { live, preserved, maxWorkers: Math.max(1, cfg.maxConcurrentWorkers ?? 4) };
  });

  /** Manually stop a live ephemeral worker. Mirrors the done-release path: mark
   *  releasing, then kill + teardownPty runs the SAFETY-GATED worktree teardown
   *  (committed work is preserved, never force-discarded). Idempotent. teardownPty
   *  is called explicitly (D10) rather than left to the PTY's natural exit: kill()
   *  frees the manager's id slot synchronously, so by the time the process's real
   *  exit arrives the exit-handler's stale-id guard already misreads it as a
   *  reclaimed id and skips teardown — the worker would stay "live" in registry.json
   *  and fleet.json forever after this call. */
  ipcMain.handle('workers:stop', (_evt, workerId: string): { ok: boolean; error?: string } => {
    if (typeof workerId !== 'string' || !workerId) return { ok: false, error: 'invalid worker id' };
    const rec = liveWorkers.get(workerId);
    if (!rec) return { ok: false, error: 'no such live worker' };
    if (rec.releasing) return { ok: true }; // already stopping
    rec.releasing = true;
    console.log(`[worker] manual stop requested for ${workerId}`);
    try { ptyManager.kill(workerId, { caller: 'services:worker-stop', reason: 'worker stop request' }); } catch (e) { return { ok: false, error: String(e) }; }
    teardownPty(workerId, { caller: 'worker-reap:manual-stop', reason: 'manual stop' });
    return { ok: true };
  });
  campStartupRestart = readCampRestartArgs(campArgv);
  externalStartupToken = externalRestartToken(campArgv);
  externalRestartPath = join(app.getPath('userData'), EXTERNAL_RESTART_FILE);
}
export const mergeReviewStatePath = (): string => join(app.getPath('userData'), 'merge-review.json');
/** The GT tip the WWR Reference was last generated from. */
export const wwrReferenceStatePath = (): string => join(app.getPath('userData'), 'wwr-reference-regen.json');
export function mergeReviewGit(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}
/** A scratch tree holding the changed files and review metadata of one job; removed when run settles. */
export async function withMergeReviewTree<T>(job: MergeReviewJob, run: (tree: string) => Promise<T>): Promise<T> {
  const tree = mkdtempSync(join(hiveScratchRoot(), 'merge-review-'));
  try {
    mkdirSync(tree, { recursive: true });
    archiveMergeReviewFiles({
      repo: job.repo,
      base: job.base,
      head: job.head,
      changedFiles: job.changedFiles,
      dest: tree,
      runGit: (args, options) => execFileSync('git', args, options),
      runArchive: (args, options) => execFileSync('bash', [
        '-e', '-o', 'pipefail', '-c',
        'git archive "$1" -- "${@:3}" | tar -x -C "$2"',
        'merge-review-archive', args[2], options.dest, ...args.slice(4)
      ], { cwd: options.cwd, env: { ...process.env, ...options.env }, maxBuffer: 64 * 1024 * 1024 })
    });
    const metadataDir = join(tree, '.merge-review');
    mkdirSync(metadataDir, { recursive: true });
    writeFileSync(join(metadataDir, 'COMMIT.diff'), job.diff);
    writeFileSync(join(metadataDir, 'CHANGED_FILES.txt'), job.changedFiles.join('\n'));
    if (job.card) writeFileSync(join(metadataDir, 'CARD.md'), job.card);
    return await run(tree);
  } finally { removeTreeSync(tree); }
}
/** Card 5365: the subscription engine that reviews while the API credit is refused: the Claude CLI on the plan, when installed. */
export function reviewEngine(): string | null { return findOnPath('claude') ? CLAUDE_CLI_ENGINE : null; }
function designReviewSubscriptionPath(): string {
  const home = process.env.HOME ?? '';
  return [process.env.PATH ?? '', join(home, '.local/bin'), join(home, '.npm-global/bin')].join(':');
}
const designEngineUp = (): boolean => routeReview({ refusal: reviewCreditRefusal(), hasKey: !!integrations.getSecret(providerKeyRef('anthropic')), engine: designReviewEngine(reviewEngine(), (n) => findOnPath(n, designReviewSubscriptionPath())) }).via !== 'none';
export let mergeReviewer!: MergeReviewer;
// Card 2228: the design step's table goes to the same reviewer with a design prompt; no Boss turn.
export let designReview!: ReturnType<typeof createDesignReview>;
export let wwrReferenceRegen!: WwrReferenceRegen;
export function startCreditsJobBroker(): void {
  if (liveTimers.creditsJobTimer || !hive.enabled()) return;
  armLive(liveTimers, 'creditsJobTimer', () => { void creditsJobBroker.tick(); void libvirtBroker.tick(); void mergeReviewer.tickReport(); hive.retryUnrunnableReviews(); void hive.retryInfraHolds().catch((e) => console.error('[merge infra hold retry]', e)); hive.resumeApprovedMerges(); void hive.configApplySweep(); void designReview.retryNoEngine(((hive.tasks() as { tasks?: unknown[] }).tasks ?? []), designEngineUp).catch((e) => console.error('[design-review retry]', e)); });
  // Card 650: an approved ~/.claude change a death or a failed push left unfinished picks up again.
  void hive.configApplySweep();
  // Card 2441: a done waiting on its merge review or a replayed accept when the app stopped picks up again.
  void hive.resumeReviewWaits();
  hive.resumeClaudeChanges();
  // Card 658: after the replays above, so a merge one of them owns is not started twice.
  hive.resumeApprovedMerges();
  void designReview.resumePending(((hive.tasks() as { tasks?: unknown[] }).tasks ?? [])).catch((e) => console.error('[design-review resume]', e));
}
// Card 2493: long jobs (request_job) run here, in the agent's jail, never inside a worker's session.
export let jobRunner!: JobRunner;

export function startUnityBroker(): void {
  if (liveTimers.unityBrokerTimer || !hive.enabled() || process.platform !== 'linux') return;
  armLive(liveTimers, 'unityBrokerTimer', () => { void unityBroker.tick(); void jobRunner.tick(); });
  void jobRunner.recover();
  setTimeout(pruneOldUnityResults, UNITY_RESULTS_PRUNE_FIRST_DELAY_MS);
  setInterval(pruneOldUnityResults, UNITY_RESULTS_PRUNE_EVERY_MS);
}

export const UNITY_RESULTS_PRUNE_FIRST_DELAY_MS = 5 * 60_000;
export function pruneOldUnityResults(): void {
  try {
    const r = pruneUnityResults(unityResultsDirs(hive.root(), hiveScratchRoot()), Date.now());
    hive.appendLog({
      kind: 'unity-results-prune',
      deleted: r.deleted.map((d) => d.path),
      freedGB: Math.round(r.freedBytes / 1e7) / 100,
      kept: r.kept,
      ...(r.errors.length ? { errors: r.errors } : {})
    });
  } catch (e) { console.error('[unity-results prune]', e); }
}

export function stopEphemeralWorkerWatcher(): void {
  stopLive(liveTimers, 'workerWatchTimer');
}

/** Snapshot of one live ephemeral worker for the renderer Workers tab. */
export interface WorkerSnapshot {
  workerId: string;
  reqId: string;
  name: string;
  baseBranch: string;
  spawnedAt: number;
  ageMs: number;
  idleMs: number | null;        // null = PTY already gone
  tokensUsed: number;
  tokenCap: number | null;      // effective cap (per-request or config default); null = unlimited
  hasSlack: boolean;
  releasing: boolean;
  status: 'releasing' | 'working';
}
/** Snapshot of a preserved-but-not-yet-GC'd worktree for the tab. */
export interface PreservedSnapshot {
  workerId: string;
  wtPath: string;
  baseBranch: string;
  preservedAt: number;
}

const MERGE_ONLY_RECONCILE_MS = 2000;
export let campBuildPoll: NodeJS.Timeout | undefined;
export let campBuildQueue: CampBuildQueue | undefined;
export let campRepoMissingReported = false;

export function startCampBuildQueue(): void {
  if (campBuildPoll || process.platform !== 'linux' || !app.isPackaged) return;
  const repo = campRepo(hive.root());
  if (!repo) {
    // A packaged Camp with no PokeCamp repo never builds: say so to the Boss, once per launch.
    if (!campRepoMissingReported) {
      campRepoMissingReported = true;
      fileCampFailureCard('Camp build queue not started: no PokeCamp repo', `projects.json has no PokeCamp entry with a repo, so the build queue and the model catalog have no Camp repo to read. Set PokeCamp.repo in projects.json.`);
    }
    return;
  }
  const queue = new CampBuildQueue({
    repo,
    installDir: campInstallDir,
    log: (event) => hive.appendLog(event),
    mailBoss: fileCampFailureCard
  });
  campBuildQueue = queue;
  const poll = (): void => {
    if (hive.enabled() && !closingTime.isActive()) void queue.poll().catch((error) => console.error('[camp-build]', error));
  };
  poll();
  campBuildPoll = setInterval(poll, 2000).unref();
}

/** Start every hive-bound background service against the current harnessHome.
 *  Called on boot, and again to recover in place if a folder-change copy fails
 *  (config:changeHome tears these down before copying). No-op without a home. */
export let campStartupRestart!: ReturnType<typeof readCampRestartArgs>;
export let externalStartupToken!: ReturnType<typeof externalRestartToken>;
export let externalRestartPath!: string;

let crashGuardStarted = false;
/** One guard per Camp process; a changed harness home runs the startup log again. */
function guardAgainstCrash(): void {
  const root = hive.root();
  if (crashGuardStarted || process.platform !== 'linux' || !app.isPackaged || !root) return;
  crashGuardStarted = true;
  const onFailure = (reason: string): void =>
    void fileCampFailureCard('Camp crash guard is not running', `Camp will not restart itself if it crashes. ${reason}`);
  const repo = campRepo(root);
  if (!repo) return onFailure('Its script, tools/camp-restart, is in the Camp repo, which was not found.');
  startCrashGuard({
    pid: campPid, log: join(root, 'log.jsonl'), installDir: campInstallDir, script: join(repo, 'tools', 'camp-restart'), onFailure
  });
}

export function logCampStartup(restart?: typeof campStartupRestart, windowId?: number): void {
  const appPath = app.getAppPath();
  const sha = readCampBuildSha(appPath);
  recordCampRestartStartup({
    appStart: {
      kind: 'app-start', version: app.getVersion(), packaged: app.isPackaged,
      appPath, exePath: process.execPath, electron: process.versions.electron, platform: process.platform,
      ...(externalStartupToken ? { externalRestartToken: externalStartupToken, pid: campPid, windowId } : {})
    },
    sha,
    restart: restart?.expectedSha === sha ? restart : undefined,
    log: (event) => hive.appendLog(event),
    mailBoss: mailCampBoss
  });
  void checkOrphanLaunchers((event) => hive.appendLog(event), {
    packaged: app.isPackaged,
    appImage: process.env.APPIMAGE,
    defaultProfile: app.getPath('userData') === defaultUserData(app.getPath('appData')),
  });
  const modelWarnings = modelCatalogWarnings(readConfig());
  if (modelWarnings.length) hive.appendLog({ kind: 'model-catalog-warning', warnings: modelWarnings });
  if (restart || externalStartupToken) hive.flushWritesSync();
  guardAgainstCrash();
  setTimeout(() => {
    const filled = hive.backfillFocusOnStartup();
    if (filled) hive.appendLog({ kind: 'focus-backfill', cards: filled });
  }, FOCUS_BACKFILL_DELAY_MS);
}

/** Ends the sessions an earlier Camp or hive host left, before anything here can start one (agentSession.ts). */
function endLeftoverSessions(): void {
  const hiveRoot = hive.root();
  if (!hiveRoot || !gotInstanceLock || agentSessionsHive() === hiveRoot) return;
  const sessions = new AgentSessions({
    hiveRoot, ledgerFile: join(hiveRoot, 'agent-sessions.json'), campPid, log: (row) => hive.appendLog(row as never)
  });
  configureAgentSessions(sessions);
  // A sweep that threw is tried again by the first spawn, which then reports it.
  try { sessions.sweep(); } catch (e) { console.error('[agent-session] sweep:', e); }
}

export function bootstrapHiveServices(): void {
  if (!hive.enabled()) return;
  hive.standingDispatcher = true;
  hive.ensureHive();
  endLeftoverSessions();
  if (process.platform === 'linux' && gotInstanceLock) {
    const recovered = recoverExternalRestart(externalRestartPath, process.pid, hive.registry().agents,
      parkExternalRestartAgents, externalStartupToken);
    for (const id of recovered) externalRestartRecovered.add(id);
  }
  watchRosterHome();
  // Tell the hive what it is running inside, BEFORE anything spawns: the prompt
  // builder reads this, so an agent spawned earlier would never learn it.
  hive.setRuntimeInfo({ version: app.getVersion(), packaged: app.isPackaged, appPath: app.getAppPath() });
  hive.setOrchestratorMaySpawn(readConfig().orchestratorMaySpawn === true);
  { const root = hive.root(); if (root) { try { syncMergeOnlyFile(root, readConfig().mergeOnly === true); } catch { /* the Boss view is only a mirror */ } } }
  // Restart stage 1b: read the resume record before anything spawns (card 2418).
  bootResume.load();
  // An app-start marker in the event log. log.jsonl had twelve event kinds and
  // none of them meant "the app restarted", so a relaunch, and more importantly a
  // switch between a packaged build and a local one, was invisible to every agent
  // reading the feed. That gap cost a multi-hour investigation whose answer was
  // exactly this: a local build inherits the launching shell's umask, a
  // Finder-launched app does not.
  if (campStartupRestart) hive.sweepAllInboxesStaleWrapup();
  else if (!externalStartupToken) logCampStartup();
  const hiveRoot = hive.root();
  if (hiveRoot && !restartPending.state() && clearRestartPendingAtStart(hiveRoot)) {
    hive.appendLog({ kind: 'restart-pending-cleared', by: 'harness', reason: 'app-start' });
  }
  setStallSink((r) => hive.appendLog({ ...r }));
  // A heartbeat gap starts a sampling profile of the main thread for the minute after it; installed once per probe (card 2281).
  installMainProfiler(stallProbe, {
    openSession: () => { const s = new InspectorSession(); s.connect(); return s; },
    now: () => Date.now(),
    dir: () => join(app.getPath('userData'), 'main-profiles'),
    log: (row) => hive.appendLog({ ...row }),
    schedule: (fn, ms) => { setTimeout(() => { void fn(); }, ms); }
  });
  control.replaceAutoDeliveryPauses(readConfig().autoDeliveryPausedAgents ?? []);
  unparkAfterClosingTime();
  releaseWorkerWaits(true);
  try { hive.clearStaleBaseChecks(); } catch (e) { console.error('[base-check] stale clear failed:', e); }
  try { hive.restoreHeldState(); } catch (e) { console.error('[held-done] restore failed:', e); }
  try { hive.recoverStuckTestsHeadDones(); } catch (e) { console.error('[tests-head] recovery failed:', e); }
  try { hive.retireSupersededAsks(); } catch (e) { console.error('[retire-asks] failed:', e); }
  try { hive.dropInertNetworkFlags(); } catch (e) { console.error('[network-flag] migration failed:', e); }
  try { hive.migrateWorkerCwds(Object.values(mergeRepos(hive.root()))); } catch (e) { console.error('[worker-cwd] migration failed:', e); }
  try {
    const r = hive.moveNoticesToResults();
    if (r.error) console.error('[notices-to-results]', r.error);
    else if (r.moved.length || r.skipped.length) console.log(`[notices-to-results] moved ${r.moved.length}, skipped ${r.skipped.length}${r.backup ? `, backup ${r.backup}` : ''}`);
  } catch (e) { console.error('[notices-to-results] failed:', e); }
  try {
    const r = hive.migrateBlockedCardsToWaitingOn();
    if (r.migrated.length) console.log(`[blocked-migration] typed ${r.migrated.length} legacy blocked card(s), ${r.unexplained.length} to boss triage`);
  } catch (e) { console.error('[blocked-migration] failed:', e); }
  // Card 3390: this order. The hand-off migration first keeps a stored doing card's prior updatedAt as handedOff.at.
  try {
    const migrated = hive.migrateHandedOffDoingCards();
    if (migrated.length) console.log(`[handed-off-migration] ${migrated.length} handed-off card(s) left doing or were stamped: ${migrated.join(', ')}`);
  } catch (e) { console.error('[handed-off-migration] failed:', e); }
  try {
    const cleared = hive.sweepReviewCardWaits();
    if (cleared.length) console.log(`[review-card-wait-sweep] cleared a review wait on ${cleared.length} review card(s): ${cleared.join(', ')}`);
  } catch (e) { console.error('[review-card-wait-sweep] failed:', e); }
  try {
    const swept = hive.sweepOrphanedVerifying();
    if (swept.length) console.log(`[verifying-sweep] ${swept.length} card(s) lost their gate suite to the restart, rerouted: ${swept.join(', ')}`);
  } catch (e) { console.error('[verifying-sweep] failed:', e); }
  try {
    const migrated = hive.migrateBackloggedDoingCards();
    if (migrated.length) console.log(`[backlogged-doing-migration] moved ${migrated.length} backlogged doing card(s) to todo: ${migrated.join(', ')}`);
  } catch (e) { console.error('[backlogged-doing-migration] failed:', e); }
  try {
    const gated = hive.migratePendingGates();
    if (gated.length) console.log(`[pending-gate-migration] stamped ${gated.length} card(s): ${gated.join(', ')}`);
  } catch (e) { console.error('[pending-gate-migration] failed:', e); }
  try {
    const stamped = hive.migrateDailyReviewOrigins();
    if (stamped.length) console.log(`[daily-review-origin] stamped ${stamped.length} card(s): ${stamped.join(', ')}`);
  } catch (e) { console.error('[daily-review-origin] failed:', e); }
  try {
    const cleared = hive.clearStaleReviewHolds();
    if (cleared.length) console.log(`[stale-review-holds] cleared ${cleared.length} unassigned pool card hold(s): ${cleared.join(', ')}`);
  } catch (e) { console.error('[stale-review-holds] failed:', e); }
  // Before the holds and the open-ask sweep, which would keep a card blocked on an ask this withdraws.
  try {
    const withdrawn = hive.recheckOpenMergeAsks();
    if (withdrawn.length) console.log(`[merge-ask-recheck] withdrew ${withdrawn.length} merge ask(s): ${withdrawn.join(', ')}`);
  } catch (e) { console.error('[merge-ask-recheck] failed:', e); }
  try {
    const routed = hive.sweepBossHolds();
    if (routed.length) console.log(`[boss-hold-sweep] routed ${routed.length} Boss hold(s) off the Boss: ${routed.join(', ')}`);
  } catch (e) { console.error('[boss-hold-sweep] failed:', e); }
  try {
    const dead = hive.clearDeadReviewStamps();
    if (dead.length) console.log(`[review-stamp-cleared] dropped ${dead.length} dead reviewer stamp(s): ${dead.join(', ')}`);
  } catch (e) { console.error('[review-stamp-cleared] failed:', e); }
  try { hive.autoUnblockDependents(); } catch (e) { console.error('[auto-unblock] startup failed:', e); }
  try {
    // Card 858: every open review wait with no one to act (bare, 'boss', a gone reviewer) goes to the next actor once at startup.
    const r = hive.rerouteBareReviews();
    if (r.count) {
      console.log(`[review-wait-sweep] rerouted ${r.count} review wait(s): ${r.routed.map((x) => `${x.id}->${x.route}`).join(', ')}`);
      hive.send({ to: hive.bossId(), act: 'inform', subject: `Startup: ${r.count} review wait(s) rerouted`, body: `Camp rerouted ${r.count} review wait(s) that had no reviewer or Lime ask to act on them: ${r.routed.map((x) => `${x.id} -> ${x.route}`).join(', ')}. Nothing to do unless one looks wrong.` }, 'harness');
    }
  } catch (e) { console.error('[review-wait-sweep] failed:', e); }
  try { const swept = hive.sweepOpenAskCards(); if (swept.length) console.log(`[open-ask-sweep] blocked ${swept.length} card(s) with an open Lime ask: ${swept.join(', ')}`); } catch (e) { console.error('[open-ask-sweep] failed:', e); }
  syncDormancyWithRoster(true); // roster agents sleep until they have work; stale entries archive
  try { mkdirSync(join(hive.root()!, 'wake-requests'), { recursive: true }); } catch { /* no hive root yet */ }
  void logRows(hive.root() ?? '').rowsAsync('session'); // the first pass over log.jsonl, in chunks, before a caller needs it at once
  hive.startRouter();
  startCampBuildQueue();
  void wwrReferenceRegen.request(); // commits made into GT while Camp was down
  // Merge-only mirror follows a direct config.json edit; runs in every build, not only the packaged-linux build queue.
  const mergeOnlyTick = (): void => { try { reconcileMergeOnly(); } catch (error) { console.error('[merge-only]', error); } };
  mergeOnlyTick();
  setInterval(mergeOnlyTick, MERGE_ONLY_RECONCILE_MS).unref();
  startEphemeralWorkerWatcher(); // poll HIVE_ROOT/spawn-requests → ephemeral workers
  startDropFolderWatcher(); // config-declared drop folders → mail (vault-inbox, card-proposals, ...)
  setInterval(askRelayTick, ASK_RELAY_POLL_MS).unref();
  const vaultPassTick = (): void => { try { hive.pumpVaultPasses(); } catch (error) { console.error('[vault-pass]', error); } };
  setInterval(vaultPassTick, VAULT_PASS_PUMP_MS).unref();
  // The verdict ends the keeper's session the way a card close parks a worker; the next pump starts it fresh on the next card.
  hive.vaultKeeperParker = (agentId) => {
    const ptyId = ptyForAgent(agentId);
    if (!ptyId) return;
    setTimeout(() => {
      if (ptyForAgent(agentId) !== ptyId) return;
      ptyManager.kill(ptyId, { caller: 'teardown-dormant:card-close-park', reason: 'vault keeper recorded its verdict' });
      teardownPty(ptyId, { dormant: true, caller: 'teardown-dormant:card-close-park', reason: 'vault keeper recorded its verdict' });
      hive.appendLog({ kind: 'vault-pass-park', agentId });
      vaultPassTick();
    }, VAULT_PASS_PARK_GRACE_MS).unref();
  };
  startCreditsJobBroker(); // poll agents/<id>/credits-requests → node scripts on the Console key
  startUnityBroker(); // poll agents/<id>/unity-requests → batch Unity runs
  gamingModeMonitor.start();
  // Phase 2: the loopback secret broker. Bind it BEFORE workers spawn so each spawn can
  // be granted a capability token + the broker URL in its env. Loopback-only, idempotent.
  void integrationBroker.start().then((r) => {
    if (r.ok) console.log('[broker] integration broker listening on', integrationBroker.url());
    else console.error('[broker] failed to start:', r.error);
  });
  ensureDefaultMissions(); // one-time: seed the built-in hourly ops standup
  syncMissions(); // arm recurring auto-dispatch missions now the router is live
  syncContextTriggers(); // …and the context trigger's own compact/clear cadences
  // Pair replies to inbound webhook messages in the ledger. Tied to the FEATURE
  // (any endpoint configured), not to the server: an approved message's card can
  // finish long after the operator switched the public surface back off, and its
  // reply still belongs in the history.
  if ((readConfig().webhookTriggers ?? []).length > 0) startWebhookDoneObserver();
  hookServer.setImagePreviewDeps({ resize: nativeImageResizer(nativeImage) });
  hookServer.start();
  // Bind the telemetry collector BEFORE the renderer spawns any agent, then point
  // the hive at it so every subsequent spawn is instrumented. Best-effort — a bind
  // failure just leaves telemetry off (transcript reconciler stays). No breaker.start():
  // the breaker is POLICY-only, ticked by the heartbeat beat (#1, ships disabled).
  void telemetry.start().then((r) => {
    if (r.ok && r.endpoint) { hive.setOtelEndpoint(r.endpoint); console.log('[telemetry] collector listening', r.endpoint); }
    else console.error('[telemetry] collector failed to start:', r.error);
  });
  memory.start(); // init shared palace + mine loop (no-op without mempalace)
  reflector.start(); // bound oversized memory.md files on a timer (no-op until threshold)

  armAlwaysOnBeats();
}

/** Lifts the worker parks that ended (card 2400): restart parks at this app start, date and card parks on the
 *  worker-wake beat. The released cards are open again, so the next wake beat starts their workers. */
export function releaseWorkerWaits(appStart: boolean): void {
  try {
    const released = hive.releaseWorkerWaits({ now: new Date().toISOString(), appStart, engineTurns });
    if (released.length) console.log(`[worker-wait] released ${released.length} park(s): ${released.join(', ')}`);
  } catch (e) { console.error('[worker-wait] release failed:', e); }
  // At an app start resumeReviewWaits settles the accepted cards first; the first beat takes the waiting merges.
  if (appStart) return;
  try { hive.retryMergeWaits(); } catch (e) { console.error('[merge-wait] retry failed:', e); }
}

/** Closing time parks open cards as blocked; reopening the floor puts them back to todo
 *  so their workers wake, and tells the Boss which ones. */
export function unparkAfterClosingTime(): void {
  try {
    const restored = hive.unparkClosingTimeCards();
    if (!restored.length) return;
    hive.send({
      to: getMessageRoute('wrapUp', readConfig(), isKnownAgent), act: 'inform', digest: true, subject: 'Wrap-up over: parked cards are back to todo',
      body: `These cards were parked as blocked at wrap-up and are todo again, so their workers start on them: ${restored.join(', ')}. Cards that still wait on Lime (an open question), on an unfinished dependency or in the Backlog stay blocked.`
    }, 'harness');
  } catch (e) { console.error('[unpark] failed:', e); }
}

/** Cadence of the worker inbox-wake watchdog (#151). Well under the renderer's
 *  own nudge cooldown so a throttled window is caught within ~15s of a stall. */
export const WORKER_WAKE_POLL_MS = 15_000;

/** Type the renderer's guarded nudge into one worker's PTY — text first, Enter a
 *  tick later (the exact submitToPty pattern: a single-chunk write would land the
 *  "\r" inside the input box and never submit). With `confirm` the Enter is repeated until
 *  a UserPromptSubmit hook proves the prompt went in (a TUI still loading swallows it).
 *  Best-effort + never throws. */
/** True once the nudge text reached the pty. */
export async function nudgeWorker(ptyId: string, agentId: string, ids: string[] = [], bracketed = false, closing = false, confirm = false): Promise<boolean> {
  // Same text the renderer queues (#187's inboxNudgeText), so the two wake paths
  // produce byte-identical nudges: the queue's one-pending rule recognises either
  // via isInboxNudge, and a watchdog nudge names its ids so the agent can still
  // tell "I filed this last turn" from "woken for nothing".
  // Codex drops characters from a long line typed raw and never submits it, so
  // it gets the bracketed-paste form (the renderer's submitToPty does the same).
  const text = inboxNudgeText(ids, 'worker', closing);
  const wrote = ptyManager.write(ptyId, bracketed ? `\x1b[200~${text}\x1b[201~` : text);
  if (!wrote.ok) { console.warn(`[worker-wake] write failed for ${ptyId}: ${wrote.error}`); return false; }
  await new Promise((r) => setTimeout(r, 140));
  const pressEnter = async (): Promise<void> => {
    const submitted = ptyManager.write(ptyId, '\r');
    if (!submitted.ok) throw new Error(submitted.error ?? `pty write failed: ${ptyId}`);
  };
  try {
    if (!confirm) { await pressEnter(); return true; }
    const ok = await pressEnterUntilSubmitted(pressEnter, () => promptSubmits.arm(agentId), SUBMIT_CONFIRM_MS);
    if (!ok) console.warn(`[worker-wake] no UserPromptSubmit from ${agentId} after repeated Enter; nudge may be sitting unsent`);
  } catch (e) { console.warn(`[worker-wake] submit failed for ${ptyId}:`, e); }
  return true;
}
