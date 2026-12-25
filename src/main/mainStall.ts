// Stall ladder, backlog and Camp failure cards (split out of index.ts by card 4500)
import { heldCards } from '../shared/settleHandoff';
import { agentStamp } from './agentTime';
import { ipcMain, app, shell, BrowserWindow, dialog, clipboard } from './electronBridge';
import { type RestartResult, finishCampShutdown, type WatchdogRequest, type PreparedWatchdog } from './campRestart';
import { maintenanceReasons } from './restartPending';
import { campBuildLocked, campActivityHolders } from './campActivity';
import { autobuildBlocker } from './campBuildQueue';
import { campRepo } from './workspacePaths';
import { runBossPush } from './bossPush';
import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve, sep, basename } from 'node:path';
import { homedir } from 'node:os';
import { resolveCommand as resolveCliCommand, userShellPath } from './shellEnv';
import { agyCliEnv } from './agySignIn';
import { abortPendingRestart } from './updater';
import { drainCampFailures } from './campFailureDrop';
import { createCampFailureFiler, deliverStallNudge, restartStalledAgent, releaseStalledCards, releaseNote, appendCardNote } from './stallLadder';
import modelCatalogData from '../shared/modelCatalog.json';
import { readConfig } from './config';
import { expandTilde } from './fs';
import type { HiveTask } from './hive';
import { bossPushScope } from './hooks';
import { liveTimings } from './timings';
import type { NudgeCard } from './todoNudge';
import { tasksOf } from '../shared/dormantWake';
import { ClosingTimeController } from './closingTime';
import { type ToolStatus, toolCatalog } from '../shared/toolCatalog';
import { type LocalSkill, listLocalSkills, loadCatalog, installSkill, uninstallSkill } from './skills';
import { loadRuntimeModelCatalogWithAgy } from './runtimeModelCatalog';
import { poolClaimReleasePatch } from './poolWakeRetry';
import { DEFAULT_PRIORITY } from '../shared/taskPriority';
import { configWatcher, control, hive, hookServer, ptyManager, ptyToAgent, restartPending, rosterWatcher, telemetry, todoNudger, turnsHeld } from './mainBoot';
import { allowQuit, clearMissionTimers, integrationBroker, knowledge, memory, persist, reflector, setAllowQuit, externalRestartQuitting, setExternalRestartQuitting, teardownPty } from './mainPty';
import { openFloor } from './mainWindow';
import { clearContextTimers, liveWebContents, ptyForAgent, skillsResourceDir } from './mainBeats';
import { stopSlackServer, stopWebhookDoneObserver, stopWebhookServer } from './mainSlack';
import { campRestarts, closingWorkerStatus, restartCampNow, sendCampWrapUp } from './mainPool';
import { createCampWrapUp } from '../shared/campWrapUp';
import { agentRestarter, liveSessions, stallLadder } from './mainEngine';
import { writeHandoff } from './mainLimits';
import { campBuildQueue, nudgeWorker, stopEphemeralWorkerWatcher } from './mainServices';
import { sendTodoNudge } from './mainNudges';
import { agentSdkWorker } from './mainBrokers';
import { type QuitVia, createCampQuit, quitLog } from './campQuit';
import { createCloseDrain, createConfirmCloseHandler, drainBatchGate } from './closeDrain';
import { cutSuiteLanes } from './suiteLaneRuns';
import { createQuitWatchdog, createTeardownAndQuit } from './quitWatchdog';
import { createQuitForExternalRestart, externalRestartCapMs } from './campExternalRestart';
import { waitForGate } from './restartResume';
import type { BossMailKind } from '../shared/bossLane';

// ─── IPC: model catalog (runtime data, re-read per picker open) ─────────────
/** Each distinct catalog error is logged once, not on every picker open. */
export const loggedCatalogErrors = new Set<string>();
export function runtimeCatalogSources() {
  const repo = campRepo(hive.root());
  return {
    baked: modelCatalogData,
    catalogPath: repo ? join(repo, 'src', 'shared', 'modelCatalog.json') : null,
    codexModelsPath: join(homedir(), '.codex', 'models_cache.json'),
    log: (message: string) => {
      if (loggedCatalogErrors.has(message)) return;
      loggedCatalogErrors.add(message);
      console.error(`[model-catalog] ${message}`);
      try { hive.appendLog({ kind: 'model-catalog-error', message }); } catch { /* best-effort */ }
    }
  };
}

// Switch validation also runs synchronously. Use the listing the pickers last read.
export let lastAgyModelOutput: string | undefined;
export let agyModelsInFlight: Promise<string> | null = null;
export function readAgyModels(): Promise<string> {
  agyModelsInFlight ??= new Promise<string>((resolve, reject) => {
    execFile(resolveCliCommand('agy'), ['models'], {
      env: { ...agyCliEnv(process.env, userShellPath()), AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5000,
      killSignal: 'SIGKILL',
      maxBuffer: 64 * 1024
    }, (error, stdout) => {
      lastAgyModelOutput = error ? undefined : stdout;
      if (error) reject(error);
      else resolve(stdout);
    });
  }).finally(() => { agyModelsInFlight = null; });
  return agyModelsInFlight;
}

export function runtimeModelCatalog() {
  return loadRuntimeModelCatalogWithAgy({ ...runtimeCatalogSources(), readAgyModels });
}

/** Load-time steps of index.ts, run in their original order (index.ts calls installStall). */
export function installStall(): void {
  ipcMain.handle('models:catalog', async () => ({ catalog: await runtimeModelCatalog(), fetchedAt: Date.now(), stale: false }));

  // ─── IPC: skills (installed locally, and the browsable catalog) ─────────────
  /** Skills the CLIs on this machine can already use. Scans the registered repos
   *  plus the agent's own cwd, so a project-scoped skill shows up where it applies. */
  ipcMain.handle('skills:local', (_evt, cwd: unknown): LocalSkill[] => {
    const cfg = readConfig();
    const cwds = [
      ...(typeof cwd === 'string' && cwd ? [cwd] : []),
      ...(cfg.registeredRepos ?? [])
    ];
    try {
      return listLocalSkills({ cwds, bundledDir: skillsResourceDir() });
    } catch (e) {
      console.error('[skills] local scan failed:', e);
      return [];
    }
  });
  /** The skills catalog, parsed from its README and cached in userData.
   *  `force` is the explicit refresh button; everything else is served from a
   *  day-old cache so opening the tab never waits on the network. */
  ipcMain.handle('skills:catalog', async (_evt, force: unknown) => {
    const cachePath = join(app.getPath('userData'), 'skill-catalog.json');
    return loadCatalog(cachePath, { force: force === true });
  });

  /** Install one catalog skill into ~/.claude/skills. Structured refusals, never a
   *  throw: the UI distinguishes "not installable" from "install failed". */
  ipcMain.handle('skills:install', async (_evt, url: unknown, name: unknown) => {
    if (typeof url !== 'string' || typeof name !== 'string') {
      return { ok: false as const, error: 'bad request' };
    }
    return installSkill(url, name);
  });
  /** Delete an installed skill. The guard rails live in uninstallSkill — it refuses
   *  any path it cannot prove is a skill folder inside a skills root. */
  ipcMain.handle('skills:uninstall', (_evt, path: unknown) => {
    if (typeof path !== 'string') return { ok: false as const, error: 'bad request' };
    const cfg = readConfig();
    return uninstallSkill(path, { cwds: cfg.registeredRepos ?? [] });
  });
  /** Reveal a skill on disk. `openExternal` is deliberately https-only, so a
   *  file:// URL cannot (and should not) be smuggled through it. */
  ipcMain.handle('skills:reveal', (_evt, path: unknown) => {
    if (typeof path !== 'string' || !path.trim()) return { ok: false, error: 'bad request' };
    const skillRoots = [join(homedir(), '.claude', 'skills'), join(homedir(), '.config', 'opencode')];
    const target = resolve(path);
    const inRoot = skillRoots.some((r) => target.startsWith(resolve(r) + sep))
      || (readConfig().registeredRepos ?? []).some((c) => target.startsWith(resolve(c) + sep));
    if (!inRoot) return { ok: false, error: 'outside a managed skills directory' };
    shell.showItemInFolder(target);
    return { ok: true };
  });

  // ─── IPC: setup catalog (which external tools are actually here) ────────────
  /**
   * Probe every catalog row against THIS machine.
   *
   * Presence is a PATH resolution, not a spawn: running each candidate to read a
   * --version would be a dozen process launches on every panel open, and several of
   * these CLIs boot a TUI when invoked bare. `resolveCommand` returns its input
   * unchanged when it finds nothing, so "resolved to a real, existing path that is
   * not just the bare name" is the found test.
   *
   * mempalace is the one row that does NOT come from PATH: the memory subsystem
   * already resolves it (including uv/pip locations PATH may not carry for a
   * Finder-launched app) and knows whether the palace is initialised, so it is
   * authoritative and reused rather than re-probed differently here.
   */
  ipcMain.handle('tools:status', (): ToolStatus[] => {
    const win = process.platform === 'win32';
    const mem = (() => { try { memory.resetBinCache(); return memory.status(); } catch { return null; } })();
    return toolCatalog().map((spec): ToolStatus => {
      const installCommand = win ? spec.install.win32 : spec.install.posix;
      if (spec.id === 'mempalace') {
        return {
          ...spec,
          installCommand,
          found: !!mem?.available,
          path: mem?.bin ?? null,
          detail: mem?.available
            ? (mem.initialized ? 'palace initialised' : 'installed — palace not built yet')
            : undefined
        };
      }
      if (!spec.bin) return { ...spec, installCommand, found: false, path: null };
      let path: string | null = null;
      try {
        const resolved = resolveCliCommand(spec.bin);
        if (resolved !== spec.bin && existsSync(resolved)) path = resolved;
      } catch { /* a probe must never take the panel down */ }
      return { ...spec, installCommand, found: !!path, path };
    });
  });

  // ─── IPC: semantic memory (MemPalace CLI) ───────────────────────────────────
  // refresh() = resetBinCache + an idempotent start(). The poll is the one thing
  // that reliably notices mempalace being installed after boot, so it is what arms
  // the mine loop that boot's start() had to skip — otherwise the pill reads
  // "getting ready" until the app is restarted.
  ipcMain.handle('hive:memoryStatus', () => memory.refresh());
  ipcMain.handle('hive:searchMemory', (_evt, query: unknown, wing: unknown) => {
    if (typeof query !== 'string' || !query.trim()) return { ok: false, output: '', error: 'empty query' };
    return memory.search(query, { wing: typeof wing === 'string' ? wing : undefined });
  });
  ipcMain.handle('hive:memoryWakeUp', (_evt, wing: unknown) =>
    memory.wakeUp(typeof wing === 'string' ? wing : undefined));
  ipcMain.handle('hive:mineNow', () => { memory.mineNow(); return { ok: true }; });
  // Condense memory.md on demand: an explicit id condenses that one agent (skips
  // the size trigger — a "condense now" button); no id runs a full threshold scan.
  ipcMain.handle('memory:reflectNow', (_evt, id: unknown) =>
    reflector.reflectNow(typeof id === 'string' && id ? id : undefined));

  // ─── IPC: enterprise Knowledge Graph (multimodal context for agents) ─────────
  ipcMain.handle('kg:status', () => knowledge.status());
  ipcMain.handle('kg:list', () => knowledge.list());
  ipcMain.handle('kg:search', (_evt, query: unknown, limit: unknown) => {
    if (typeof query !== 'string' || !query.trim()) return [];
    return knowledge.search(query, typeof limit === 'number' ? limit : undefined);
  });
  ipcMain.handle('kg:get', (_evt, id: unknown) =>
    (typeof id === 'string' && id ? knowledge.get(id) : null));
  ipcMain.handle('kg:remove', (_evt, id: unknown) =>
    ({ ok: typeof id === 'string' && id ? knowledge.remove(id) : false }));
  // Ingest one or more files from disk. Best-effort per file; returns per-file
  // results so the UI can report partial success.
  ipcMain.handle('kg:ingestFiles', (_evt, payload: unknown) => {
    const p = (payload ?? {}) as { paths?: unknown; tags?: unknown };
    const paths = Array.isArray(p.paths) ? p.paths.filter((x): x is string => typeof x === 'string') : [];
    const tags = Array.isArray(p.tags) ? p.tags.filter((x): x is string => typeof x === 'string') : undefined;
    const results = paths.map((srcPath) => {
      try {
        const r = knowledge.ingestFile(srcPath, { tags });
        return { ok: true as const, srcPath, docId: r.docId, chunkCount: r.chunkCount };
      } catch (e) {
        return { ok: false as const, srcPath, error: e instanceof Error ? e.message : String(e) };
      }
    });
    return { results };
  });
  // Open a multi-file picker and ingest the chosen artifacts in one round-trip.
  ipcMain.handle('kg:addFiles', async (evt) => {
    const win = BrowserWindow.fromWebContents(evt.sender);
    if (!win) return { ok: false as const, error: 'no window' };
    const res = await dialog.showOpenDialog(win, {
      properties: ['openFile', 'multiSelections'],
      title: 'Add documents to the Knowledge Graph'
    });
    if (res.canceled || res.filePaths.length === 0) return { ok: false as const, error: 'cancelled' };
    const results = res.filePaths.map((srcPath) => {
      try {
        const r = knowledge.ingestFile(srcPath);
        return { ok: true as const, srcPath, docId: r.docId, chunkCount: r.chunkCount };
      } catch (e) {
        return { ok: false as const, srcPath, error: e instanceof Error ? e.message : String(e) };
      }
    });
    return { ok: true as const, results };
  });

  // ─── IPC: composer attachments (images + arbitrary files, attached by PATH) ──
  // The message queue pipes raw text into a Claude CLI PTY, so attachments travel
  // as a file PATH the agent reads with its Read tool (same convention as Slack).
  // Picker offers an Images group + All Files.
  ipcMain.handle('dialog:attachFiles', async (evt) => {
    const win = BrowserWindow.fromWebContents(evt.sender);
    if (!win) return { ok: false as const, error: 'no window' };
    const res = await dialog.showOpenDialog(win, {
      properties: ['openFile', 'multiSelections'],
      title: 'Attach images or files',
      filters: [
        { name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'heic', 'tiff', 'avif'] },
        { name: 'All Files', extensions: ['*'] }
      ]
    });
    if (res.canceled || res.filePaths.length === 0) return { ok: false as const, error: 'cancelled' };
    return { ok: true as const, files: res.filePaths.map((p) => ({ path: p, name: basename(p) })) };
  });

  // Persist the current native clipboard image to a temp PNG so a pasted
  // screenshot can be attached by PATH. Returns an error result when the
  // clipboard holds no image (e.g. a normal text paste).
  ipcMain.handle('clipboard:saveImage', async () => {
    try {
      const img = await clipboard.readImage(); // a promise in the hive host (main owns the clipboard)
      if (img.isEmpty()) return { ok: false as const, error: 'no image in clipboard' };
      const dir = join(app.getPath('temp'), 'cth-pastes');
      mkdirSync(dir, { recursive: true });
      const name = `paste-${Date.now()}.png`;
      const dest = join(dir, name);
      writeFileSync(dest, img.toPNG());
      return { ok: true as const, file: { path: dest, name } };
    } catch (e) {
      return { ok: false as const, error: e instanceof Error ? e.message : String(e) };
    }
  });

  // ─── IPC: command history (SQLite — every prompt submitted to an agent) ──────
  ipcMain.handle('history:add', (_evt, payload: unknown) => {
    const p = (payload ?? {}) as { agentId?: unknown; cwd?: unknown; text?: unknown };
    if (typeof p.agentId !== 'string' || typeof p.text !== 'string') return { ok: false, error: 'invalid args' };
    try {
      persist.addHistory({ agentId: p.agentId, cwd: typeof p.cwd === 'string' ? p.cwd : null, text: p.text });
      return { ok: true };
    } catch (e) { return { ok: false, error: e instanceof Error ? e.message : String(e) }; }
  });
  ipcMain.handle('history:list', (_evt, agentId: unknown, limit: unknown) =>
    persist.listHistory(
      typeof agentId === 'string' && agentId ? agentId : undefined,
      typeof limit === 'number' ? limit : undefined
    ));
  ipcMain.handle('history:search', (_evt, query: unknown, limit: unknown) =>
    persist.searchHistory(typeof query === 'string' ? query : '', typeof limit === 'number' ? limit : undefined));
  // Kill: terminate the PTYs and quit now. No wrap-up mail, no wait on the batch gate or the orchestrator.
  ipcMain.handle('app:confirmClose', createConfirmCloseHandler({ cancelCampShutdown: () => cancelCampShutdown('lime', 'the operator closed Camp'), closingTime: { cancel: () => closingTime.cancel() }, closeDrain: { kill: () => closeDrain.kill() } }));
  ipcMain.handle('app:cancelClose', () => {
    // The modal closes on the renderer side. The one thing main owes anybody here
    // is the truth about a restart-to-install: if this quit was one, it has just
    // been called off, and whoever is waiting on it needs to hear that rather than
    // sit disabled forever waiting for a process that is not going to die.
    abortPendingRestart();
    closeDrain.dismiss();
  });

  // Open a new floor (independent office window). Gated by the multiWindow flag
  // inside openFloor(); returns whether a window opened so a renderer button can
  // reflect availability. The app-menu "New Floor" item calls openFloor() directly.
  ipcMain.handle('window:newFloor', () => {
    const win = openFloor();
    return { ok: win != null };
  });
  closingTime = new ClosingTimeController(
    hive,
    // Roster source: agents with a live PTY right now (ptyToAgent is pruned on
    // every teardown). The registry alone would include ghost workers from
    // sessions that ended with a hard quit — never archived, never able to ACK.
    () => [...new Set(ptyToAgent.values())],
    () => liveWebContents(),
    () => {
      // Cancel from the dialog's closing phase clears "concluded": then do not quit.
      setTimeout(() => { if (closingTime.isConcluded()) finishClosingTime(); }, liveTimings().closingTeardownGraceMs);
    },
    // #7C.2 steering — the graceful interrupt that reaches deeply busy agents
    // at their next hook boundary instead of waiting for a Stop.
    control,
    closingWorkerStatus,
    {
      saveSnapshot: (id) => {
        const s = liveSessions.get(id);
        const label = s?.provider ?? 'session';
        return writeHandoff({ id, name: hive.registry().agents[id]?.name ?? id }, label, label, undefined, 'manual');
      }
    }
  );
  campInstallDir = join(homedir(), '.local', 'share', 'pokecamp');
  campFailureFiler = createCampFailureFiler({
    addTask: (card) => hive.addTask(card as unknown as HiveTask),
    mailBoss: mailCampBoss,
    priority: DEFAULT_PRIORITY
  });

  hive.setBossPushHook((request) => {
    const root = hive.root();
    if (!root) return { ok: false, error: 'no hive root' };
    const scope = bossPushScope(root, readConfig());
    return runBossPush(request, { repos: scope.repos.map(expandTilde), owners: scope.owners });
  });

  hive.setRestartCampHook((sender, request) => {
    if (request.cancel) return campRestarts.cancel(sender, 'the Boss cancelled it') || restartPending.cancel(sender) ? { ok: true } : { ok: false, error: 'Nothing is pending to cancel.' };
    return restartCampNow(sender, request);
  });
}

// ─── IPC: quit confirmation ─────────────────────────────────────────────────
/** Tear the harness down and quit. Shared by the hard "kill all & quit" path
 *  and the closing-time conclusion (after the god confirmed the floor saved). */
export function teardownAndQuit(via: QuitVia): void {
  teardownAndQuitWith(via);
}

const quitWatchdog = createQuitWatchdog({ exit: (code) => app.exit(code) });
const campQuit = createCampQuit({ log: quitLog(() => hive.root()), teardown: () => teardownNow() });
const teardownAndQuitWith = createTeardownAndQuit<QuitVia>({ setQuitting: (q) => { hive.quitting = q; }, watchdog: quitWatchdog, quit: (via) => campQuit(via) });

/** Card 857: a confirmed close holds the merge lanes and waits for the in-flight batch gate before it quits. */
const closeDrain = createCloseDrain({
  hive: { get gateDrainHolds() { return hive.gateDrainHolds; }, holdGateDrain: (o) => hive.holdGateDrain(o), releaseGateDrain: (o) => hive.releaseGateDrain(o) },
  drain: (requestedAtMs, isCancelled) => drainBatchGate(requestedAtMs, isCancelled, () => hive.batchGateRun, { onCap: () => cutSuiteLanes(hive, 'close') }),
  quit: (via) => (via === 'close' ? teardownAndQuit('close') : teardownAndQuit('close-now')),
  setQuitting: (quitting) => { hive.quitting = quitting; }
});

function teardownNow(): void {
  setAllowQuit(true);
  configWatcher?.close();
  rosterWatcher?.close();
  // Each teardown step is best-effort: a throw here (e.g. a dying child or a
  // half-torn-down socket) must never abort the quit or pop a crash dialog.
  try { clearMissionTimers(); } catch (e) { console.error('[quit] clearMissionTimers:', e); }
  try { clearContextTimers(); } catch (e) { console.error('[quit] clearContextTimers:', e); }
  try { stopWebhookDoneObserver(); } catch (e) { console.error('[quit] stopWebhookDoneObserver:', e); }
  try { stopEphemeralWorkerWatcher(); } catch (e) { console.error('[quit] stopWorkerWatcher:', e); }
  try { integrationBroker.stop(); } catch (e) { console.error('[quit] broker.stop:', e); }
  try { hive.stopRouter(); } catch (e) { console.error('[quit] stopRouter:', e); }
  try { hookServer.stop(); } catch (e) { console.error('[quit] hookServer.stop:', e); }
  try { telemetry.stop(); } catch (e) { console.error('[quit] telemetry.stop:', e); }
  try { stopSlackServer(); } catch (e) { console.error('[quit] slack.stop:', e); }
  try { stopWebhookServer(); } catch (e) { console.error('[quit] webhook.stop:', e); }
  try { memory.stop(); } catch (e) { console.error('[quit] memory.stop:', e); }
  try { hive.stopMcpProbes(); } catch (e) { console.error('[quit] stopMcpProbes:', e); }
  try { reflector.stop(); } catch (e) { console.error('[quit] reflector.stop:', e); }
  try { persist.close(); } catch (e) { console.error('[quit] persist.close:', e); }
  try { hive.stopAllProxyBridges(); } catch (e) { console.error('[quit] stopAllProxyBridges:', e); }
  try { ptyManager.killAll(); } catch (e) { console.error('[quit] killAll:', e); }
  app.quit();
}

export function parkExternalRestartAgents(ids: string[]): void {
  hive.setDormancy({ dormant: ids, archived: [] }, { caller: 'teardown-dormant:external-restart', reason: 'parked for an external restart' });
  const { agents } = hive.registry();
  for (const id of ids) {
    if (!agents[id]?.dormant || agents[id].archived) throw new Error(`Could not park ${id} for restart.`);
  }
  hive.flushWritesSync();
}

export const quitForExternalRestart = createQuitForExternalRestart({
  get capMs() { return externalRestartCapMs(hive); },
  quitting: () => externalRestartQuitting || allowQuit,
  setExternalRestartQuitting,
  setAllowQuit,
  setHiveQuitting: (value) => { hive.quitting = value; },
  watchdog: quitWatchdog,
  cancelShutdown: () => {
    const reason = 'an install restart (tools/camp-restart) replaced it';
    cancelCampShutdown('external', reason);
    closingTime.cancel(true);
    restartPending.cancel('external', reason);
  },
  holdLane: () => { hive.holdGateDrain('external'); campWrapUp.external(true); },
  releaseLane: () => { hive.releaseGateDrain('external'); campWrapUp.external(false); },
  // The gate ends at its lane's own bound, so this wait has no cap and cuts nothing.
  drain: () => waitForGate({ gate: () => hive.batchGateRun, isCancelled: () => false }).then(() => ({ capped: false })),
  log: (row) => hive.appendLog(row),
  parkAndQuit: () => parkAndQuitForExternalRestart(),
  onError: (error) => console.error('[camp-restart] external restart:', error)
});

/** Throws on a failed step so drainForExternalRestart releases the lane and clears the quit flags (card 857). */
function parkAndQuitForExternalRestart(): void {
  const sdkIds = Object.keys(hive.registry().agents).filter((id) => agentSdkWorker.isActive(id));
  parkExternalRestartAgents([...new Set([...ptyToAgent.values(), ...sdkIds])]);
  for (const id of ptyToAgent.keys()) teardownPty(id, { dormant: true, caller: 'teardown-dormant:external-restart', reason: 'parked for an external restart' });
  teardownAndQuit('external-restart');
}

// ─── IPC: closing time (graceful, data-loss-free shutdown) ──────────────────
// The third quit-dialog button. The god broadcasts closing time, every worker
// saves its memory and ACKs, the god concludes with CLOSING-TIME-COMPLETE —
// only then does the harness tear down. See closingTime.ts for the protocol.
export let closingTime!: ClosingTimeController;

export let campInstallDir!: ReturnType<typeof join>;
export let campShutdown: { label: 'restart' | 'shutdown'; complete: () => Promise<RestartResult>; cancel: () => void } | undefined;

export function mailCampBoss(subject: string, body: string, opts?: { digest?: boolean; bossKind?: BossMailKind }): void {
  hive.send({ to: 'boss', act: 'inform', subject, body, ...(opts?.digest ? { digest: true } : {}), ...(opts?.bossKind ? { bossKind: opts.bossKind } : {}) }, 'harness');
}

/** A Camp build or restart failure is a pool card (card 2233), so the Boss is not woken for it. A refused add falls back to mail. */
export let campFailureFiler!: ReturnType<typeof createCampFailureFiler>;
export function fileCampFailureCard(subject: string, body: string): void {
  campFailureFiler(subject, body);
}

/** The restart watchdog runs outside Camp and leaves its outcomes under <hive>/camp-failures (card 2284).
 *  Drained at start and on a beat: a rolled-back Camp is already up when the watchdog reports. */
export const CAMP_FAILURE_DRAIN_MS = 30_000;
export function drainCampFailureDrops(): void {
  const root = hive.root();
  if (!hive.enabled() || !root) return;
  try { drainCampFailures(root, fileCampFailureCard); } catch (e) { console.error('[camp-failures] drain failed:', e); }
}

/** Stall ladder rungs (card 2233): each one is a log row, so the digest can count what Camp did. */
export function logStallRung(agentId: string, rung: 'nudge' | 'restart' | 'restart-skipped' | 'release' | 'escalate' | 'proxy-restart', extra: Record<string, unknown> = {}): void {
  hive.appendLog({ kind: 'stall-ladder', agentId, rung, ...extra });
}

/** Rung 1: the guarded todo nudge for pending cards and the inbox nudge for pending mail, typed into a live session. */
export function nudgeStalled(agentId: string, reason: string, work: { taskIds: string[]; messageIds: string[] }): Promise<boolean> {
  // Asked again here: a hold set while the proxy probe ran still stops the nudge (and logs no undelivered row).
  if (turnsHeld()) return Promise.resolve(false);
  return deliverStallNudge(agentId, reason, work, {
    pty: ptyForAgent,
    todoCards: (id, taskIds) => todoNudger.nudgeCards(id, (tasksOf(hive.tasks()) as unknown as NudgeCard[]).filter((c) => taskIds.includes(String(c.id)))),
    sendTodo: (id, cards) => sendTodoNudge(id, cards, { ladder: true }),
    sendInbox: (pty, id, ids) => nudgeWorker(pty, id, ids, hive.registry().agents[id]?.provider === 'codex'),
    log: (id, rung, extra) => logStallRung(id, rung, extra),
    logUndelivered: (id, extra) => hive.appendLog({ kind: 'stall-nudge-undelivered', agentId: id, ...extra })
  });
}

/** Rung 2: a forced restart, handing the agent's card on to a fresh session. */
export function restartStalled(agentId: string, reason: string): boolean {
  // Asked again here: a restart or shutdown pending since the beat began kills no idle session.
  if (turnsHeld()) return false;
  return restartStalledAgent(
    agentId, reason, hive.registry().godId ?? undefined,
    (god, opts) => agentRestarter.restart(god, opts),
    (id, rung, extra) => logStallRung(id, rung, extra),
    (e) => console.error('[stall-ladder] restart failed:', e)
  );
}

/** Rung 3: returns the agent's unstarted todo cards to the pool. A doing card stays with its owner. */
export function releaseStalled(agentId: string, ids: string[]): void {
  releaseStalledCards(
    agentId, ids,
    (id, patch) => hive.patchTask(id, patch as Partial<HiveTask>),
    (id, rung, extra) => logStallRung(id, rung, extra),
    poolClaimReleasePatch,
    releaseNote(agentId, agentStamp(Date.now()), stallLadder.rungsRun(agentId).filter((r) => r !== 'release')),
    (id, note) => appendCardNote(tasksOf(hive.tasks()) as unknown as { id?: string; notes?: unknown }[], id, note, (cid, patch) => hive.patchTask(cid, patch as Partial<HiveTask>))
  );
}


/** Cancels a running shutdown, and a restart whatever its phase. */
export function cancelCampShutdown(by: string, reason: string): void {
  const shutdown = campShutdown;
  campShutdown = undefined;
  campWrapUp.wrapUp(undefined);
  shutdown?.cancel();
  campRestarts.cancel(by, reason);
}

export function finishClosingTime(): void {
  const shutdown = campShutdown;
  if (!shutdown) { if (!allowQuit) void closeDrain.confirm(); return; } // wrap-up conclusion waits out an in-flight batch gate
  void finishCampShutdown(shutdown, () => campShutdown === shutdown, (error) => {
    // A restart that fails ends and mails itself (campRestartRequest.ts), so only a shutdown gets here.
    cancelCampShutdown('harness', error);
    closingTime.cancel(true);
    mailCampBoss(`Camp ${shutdown.label} aborted`, error);
    restartPending.cancel('harness', 'restart aborted');
  });
}

export function startCampRestartWatchdog(request: WatchdogRequest, root: string): Promise<PreparedWatchdog> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(__dirname, 'campRestartWatchdog.js'), JSON.stringify(request), root, String(process.pid)], {
      detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'], cwd: homedir(),
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
    });
    const timer = setTimeout(() => fail(new Error('Camp watchdog did not become ready.')), 5_000);
    const fail = (error: Error): void => {
      clearTimeout(timer);
      child.kill();
      reject(error);
    };
    child.once('error', fail);
    child.once('exit', (code, signal) => fail(new Error(`Camp watchdog exited before startup (${signal ?? code}).`)));
    child.once('message', (message) => {
      if (message !== 'ready') { fail(new Error('Camp watchdog startup was invalid.')); return; }
      clearTimeout(timer);
      child.removeAllListeners('exit');
      child.removeListener('error', fail);
      child.on('error', (error) => console.error('[camp-restart] watchdog:', error));
      child.unref();
      resolve({
        arm: () => { child.send('launch'); },
        cancel: () => { child.kill(); }
      });
    });
  });
}

export function campMaintenanceBlockers(root: string, more: { spawning?: readonly string[]; wrapUp?: boolean; gates?: readonly string[] } = {}): string[] {
  const { autobuild, autobuildDetail } = autobuildBlocker(campBuildQueue, () => campBuildLocked(campInstallDir));
  return maintenanceReasons({ mergesBy: campActivityHolders(root, 'merge'), autobuild, autobuildDetail, spawning: more.spawning ?? [], wrapUp: more.wrapUp === true, gates: more.gates ?? [] });
}

/** Between turns: a Stop, or, holding no doing card, an idle Notification (todoNudge.ts). */
export function agentAtRest(agentId: string, tasks: readonly NudgeCard[] = tasksOf(hive.tasks()) as NudgeCard[]): boolean {
  return todoNudger.atRest(agentId, heldCards(agentId, tasks).length > 0);
}

/** Other modules assign campShutdown through this setter (an import cannot be assigned). */
export function setCampShutdown(value: typeof campShutdown): void {
  campShutdown = value;
  campWrapUp.wrapUp(value?.label);
}

/** What the restart banner draws; see campWrapUp.ts. */
export const campWrapUp = createCampWrapUp((state) => sendCampWrapUp(state));
