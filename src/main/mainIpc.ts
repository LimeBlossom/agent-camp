// IPC handlers: pty, credits, hive and phone server (split out of index.ts by card 4500)
import { app, ipcMain, shell, nativeImage, Notification, globalShortcut, inHiveHost, campPid, campArgv } from './electronBridge';
import { rpc } from './hostElectron';
import { migratedSnipHotkey, SNIP_DEFAULTS_VERSION, snipHotkeyOf } from '../shared/snip';
import { readCinnamonBindings } from './cinnamonKeys';
import { createSnipHotkey } from './snipHotkey';
import { cinnamonSnipKey, desktopShortcuts, listenForSnips } from './snipDesktopKey';
import { fileQueuedSnips } from './snipQueue';
import { type SnipOutcome, createSnipSession } from './snipSession';
import { snipSessionDeps, createSnipWindows, snipContextDeps } from './snip';
import { fileSnipCard, type SnipInput } from './snipCard';
import { publishedState, enqueueToPrimary, isDesktopSender } from './desktop';
import { type InstalledThemePack, scanThemePacks, themePacksDir, setInstalledThemePacks, installedThemePacks, readThemePackAsset, brandTitle } from './themePacks';
import { launchAppImageAfterExit } from './campAppImageLaunch';
import { relaunchCamp } from './campRelaunch';
import { ipcRetireVerdict } from './archive-cause';
import { newPhoneToken, startPhoneServer } from './phone';
import { actionSince } from './agentActionClock';
import { type FeedbackReport, listFeedbackReports, createFeedbackCardPayload, dismissFeedbackReport, saveFeedbackNote } from '../shared/feedbackBoard';
import { type EffortLevel, isEffortLevel, launchEffort, ledgerEffort } from '../shared/effort';
import { atEffort } from '../shared/modelCatalogCheck';
import { effortFor } from './effortSetting';
import { queueHoldLogEntry } from '../shared/queueHold';
import { reviewWaitView } from '../shared/reviewWait';
import type { Difficulty } from '../shared/difficulty';
import { campRepo, exportWorkspaceRoot } from './workspacePaths';
import { SDK_WAKE_STALL_MS } from './agentSdkScheduler';
import { sdkStateSnapshot } from '../shared/sdkAgentView';
import { existsSync, cpSync, statSync, writeFileSync, readFileSync, readdirSync, mkdirSync, unlinkSync, appendFileSync } from 'node:fs';
import { realpath, stat as statAsync } from 'node:fs/promises';
import { fileOpenRoute } from '../shared/fileOpenRoute';
import { patchTaskFromUi } from './hivePatchTaskIpc';
import { answerAskFromUi } from './answerAskIpc';
import { askReplyFailureRow } from '../shared/askDrafts';
import { randomBytes } from 'node:crypto';
import { resolve, sep, join, isAbsolute, dirname } from 'node:path';
import { homedir } from 'node:os';
import { readClaudeLimits } from './claudeLimits';
import { readLastAgyQuota } from './agyQuota';
import { formatAllLimits } from '../shared/engineLimits';
import { agyPoolWindows } from './agyQuotaParse';
import { validateModelTiers, TIER_LABEL, type Escalation, cardWalkFields } from '../shared/modelTiers';
import type { WorkKind } from '../shared/workKind';
import { parseReservations } from '../shared/reservations';
import { LOCAL_ENTRY, localMcpConfig } from './localEngine';
import { LOCAL_MODEL_LABEL } from '../shared/localModel';
import { getEngines, KIND_ENGINES, type EngineId, type UsageWindow, FIVE_HOURS_MS, SEVEN_DAYS_MS } from './engineChoice';
import { type AgentModelEntry, sameEntry, entryLabel } from '../shared/modelBalance';
import { gatherUsageLedger, userUsageHomes } from './usageLedger';
import { type CurrentStep, currentStep } from '../shared/cardSteps';
import { formatAgentUsage7d } from '../shared/usageFormat';
import { type ExhaustionMap, noteExhaustion, spentUntil } from './providerLimits';
import { ledgerSummaryMarkdown, summarizeLedger } from './engineLedger';
import { renameHold } from './agentRenameFiles';
import { queuedRename } from './agentRenameRequest';
import { type HarnessConfig, readConfig, writeConfig, configPath, setAgentTokenCap, setAgentAutoCompactAt, setContextLimit, ensureHarnessHome } from './config';
import { expandTilde, listDir, readFileText, readFileBinary, writeFileText, statAbs } from './fs';
import { isRepo, mainRepoRoot, getBranch, getStatus, getLog, getBranches, getAheadBehind, getDiff, getLogGraph, getCommitFiles, getFileAtRev, compareRefs, listWorktrees, checkoutRef } from './git';
import { createAgentJobManager } from './agentJobs';
import type { AgentJob, AgentJobKillNotice, AgentJobClearResult } from '../shared/agentJobsView';
import type { AgentMeta, HiveTask, HiveMessage } from './hive';
import { providerKeyRef, setBackendKey } from './backendKeys';
import { directAssignMeta } from './poolEnroll';
import { type ContextRule, type WebhookTrigger, DEFAULT_TRIGGER_MODE, DEFAULT_WEBHOOK_SCHEMA, type TriggerMode, DEFAULT_ORG_TRIGGER, type OrgTriggerConfig, type TriggerHistoryEntry } from '../shared/triggers';
import { listTriggerHistory, clearTriggerHistory, updateTriggerHistory } from './triggerHistory';
import { DEFAULT_GROQ_MODEL, transcribeWithGroq } from './freeflow';
import { analytics } from './analytics';
import * as integrations from './integrations';
import { type NudgeCard, openCards } from './todoNudge';
import { getMessageRoute } from './messageRoutes';
import { tasksOf } from '../shared/dormantWake';
import { agyConversationDb } from './agyUsage';
import { providerPreset, type AgentProvider } from '../shared/agentProvider';
import { loadHero } from './hero';
import { DEFAULT_PRIORITY, TASK_PRIORITIES, isTaskPriority } from '../shared/taskPriority';
import { type BacklogAddResult, buildBacklogCard } from '../shared/backlog';
import { getValidProjects } from './campTools';
import { hive, hookServer, isDev, LAUNCH_WORKSPACE_ROOT, ptyManager, ptyToAgent, readAgyQuota, readCodexLimits, restartPending, roster, todoNudger, turnsHeld } from './mainBoot';
import { allowQuit, clearMissionTimers, integrationBroker, isKnownAgent, memory, persist, reflector, setAllowQuit, type WorkerRec } from './mainPty';
import { clearContextTimers, crashTracker, liveWebContents, ptyForAgent, syncDormancyWithRoster } from './mainBeats';
import { dispatchWebhookWork, heldTokenHashFor, heldTokens, lastWebhookUrl, notifyTriggerHistoryUpdated, persistHeldTokens, pruneHeldTokens, reconcileWebhookServer, startSlackServer, startWebhookServer, stopSlackServer, stopWebhookDoneObserver, stopWebhookServer, webhookEndpointUrls, webhookServer } from './mainSlack';
import { jailRefusals } from './mainSpawn';
import { closingTime, runtimeModelCatalog } from './mainStall';
import { campRestarts, mergeOnlyOn, projectFocusNow, projectSwitchesNow, setMergeOnlyByLime, setProjectFocusByLime, setProjectSwitchByLime, setRestartPending } from './mainPool';
import { agentSessionLog, clearAgentPin, engineReadings, exclusionFor, limitHits, limitRosterAgents, limitWaits, liveSessions, modelSwitcher, previouslyExhausted, switchChoices } from './mainEngine';
import { workerTokensUsed } from './mainSpawnRequests';
import { agentSdkScheduler, gamingModeMonitor, opportunityDeps } from './mainBrokers';
import { cardList, changeOpportunityNow, readOpportunities } from './opportunityStore';
import { startOpportunityTask } from './opportunityTask';
import { localDay, opportunityViews, type OpportunityChange } from '../shared/opportunities';
import { bootstrapHiveServices, runAgentSdkBeat, sdkEnrolledNow, stopEphemeralWorkerWatcher } from './mainServices';

// ─── IPC: theme packs ───────────────────────────────────────────────────────
// Installed office themes in <userData>/themes (see main/themePacks.ts). The list
// rescans, so a pack installed while the app runs shows up on the next reload.
function themePackWarn(reason: string): void {
  console.warn(reason);
  if (hive.enabled()) hive.appendLog({ kind: 'theme-pack-skipped', reason });
}

export function rescanThemePacks(): InstalledThemePack[] {
  const packs = scanThemePacks(themePacksDir(app.getPath('userData')), themePackWarn);
  setInstalledThemePacks(packs);
  return packs;
}

/** Load-time steps of index.ts, run in their original order (index.ts calls installIpc). */
export function installIpc(): void {
  ipcMain.handle('themePacks:list', (): InstalledThemePack[] => rescanThemePacks());
  ipcMain.handle('themePacks:asset', (_evt, id: unknown, rel: unknown): Buffer | null => {
    if (typeof id !== 'string' || typeof rel !== 'string') return null;
    if (!installedThemePacks().some((p) => p.id === id)) {
      themePackWarn(`[themePacks] cannot read '${rel}' of theme pack '${id}': not in the last scan`);
      return null;
    }
    return readThemePackAsset(themePacksDir(app.getPath('userData')), id, rel, themePackWarn);
  });

  // ─── IPC: config ────────────────────────────────────────────────────────────
  ipcMain.handle('config:get', (): HarnessConfig => readConfig());
  ipcMain.handle('config:update', (_evt, patch: Partial<HarnessConfig>) => {
    // FIRST RUN: every hive-bound service is started by bootstrapHiveServices(),
    // which runs once at app-ready and early-returns on `!hive.enabled()` — i.e.
    // whenever harnessHome is still null, which is exactly the state a fresh
    // install boots in. Onboarding then sets harnessHome through THIS handler and
    // nothing re-bootstrapped, so the hook server, message router, telemetry
    // collector and mission scheduler all stayed dead for the rest of the session.
    //
    // Symptom: agents spawn and run (the PTY is not hive-bound), but no hook ever
    // reaches the app — no `hooks.sock` on disk, so no SessionStart, which means
    // recordSession() is never called and "Restart & Continue" fails with "No
    // recorded session ID"; the cards also sit on "ctx no status tick yet" and 0
    // tool calls. Everything healed on the next app launch, which is what hid it.
    //
    // changeHome() has always handled this by relaunching; onboarding does not
    // relaunch, so bootstrap here on the null → set transition. Gated on the
    // transition so ordinary config writes never re-enter it.
    const hiveWasEnabled = hive.enabled();
    const wasOnboarded = readConfig().onboardingComplete;
    if (patch && 'modelTiers' in patch) {
      const v = validateModelTiers(patch.modelTiers);
      if (!v.ok) { console.warn('[config] modelTiers refused:', v.reason); patch = { ...patch, modelTiers: undefined }; delete patch.modelTiers; }
      else patch = { ...patch, modelTiers: v.tiers };
    }
    if (patch && 'effort' in patch && !isEffortLevel(patch.effort)) { console.warn('[config] effort refused:', patch.effort); patch = { ...patch }; delete patch.effort; }
    const next = writeConfig(patch);
    exportWorkspaceRoot(next, process.env, LAUNCH_WORKSPACE_ROOT);
    // Live opt-in/out from Settings → Privacy (TELEMETRY.md).
    if (typeof patch?.telemetryEnabled === 'boolean') analytics.setEnabled(patch.telemetryEnabled);
    // Activation funnel (v0.4.6): onboarding just finished (false → true) — the top of
    // the launch → first-agent funnel. `provider` is the engine chosen in the wizard.
    // Fired here (main), not in the renderer, so it rides the same allowlist as the rest.
    if (!wasOnboarded && next.onboardingComplete) {
      analytics.track('onboarding_completed', { provider: next.godProvider ?? 'claude' });
    }
    // Keep the hive's mirror of the spawn gate current. The queue itself reads
    // config per tick so it gates immediately; this is for the PROMPT, which is
    // built per spawn, so flipping the toggle reaches god the next time he starts.
    if (typeof patch?.orchestratorMaySpawn === 'boolean') hive.setOrchestratorMaySpawn(patch.orchestratorMaySpawn);
    if (!hiveWasEnabled && hive.enabled()) {
      console.log('[hive] harnessHome configured — bootstrapping hive services');
      try { bootstrapHiveServices(); } catch (e) { console.error('[hive] bootstrap after onboarding:', e); }
    }
    return next;
  });
  /** Read-only: which agents run headless on the agent-sdk engine and which wakes are running now. */
  ipcMain.handle('agent-sdk:transcript', (_e, agentId: string) => agentSdkScheduler.transcriptOf(String(agentId)));
  ipcMain.handle('agent-sdk:state', () => sdkStateSnapshot(sdkEnrolledNow(), agentSdkScheduler, Date.now(), SDK_WAKE_STALL_MS));
  /** The user's Stop on a running or stalled headless wake: aborts the SDK run; the fleet row returns to idle. */
  ipcMain.handle('agent-sdk:stop', (_evt, agentId: unknown) => ({ ok: typeof agentId === 'string' && agentSdkScheduler.stop(agentId) }));
  ipcMain.handle('agent-sdk:create', async (_evt, raw: unknown) => {
    const input = (raw && typeof raw === 'object' ? raw : {}) as { name?: unknown; cwd?: unknown; role?: unknown; capabilities?: unknown; model?: unknown; directAssignOnly?: unknown };
    if (typeof input.name !== 'string' || !input.name.trim() || typeof input.cwd !== 'string' || !input.cwd.trim()) {
      return { ok: false, error: 'Enter an agent name and project folder.' };
    }
    if (!integrations.hasSecret(providerKeyRef('anthropic'))) {
      return { ok: false, error: 'Add an Anthropic API key in Settings → Connections before creating an Agent SDK worker. No Claude Code subscription worker was created.' };
    }
    if (!hive.enabled()) return { ok: false, error: 'Enable the hive in Settings before creating an Agent SDK worker.' };
    const requestedId = `${input.name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${Date.now().toString(36)}`;
    try {
      const meta: AgentMeta = {
        id: requestedId, name: input.name.trim(), provider: 'claude', cwd: input.cwd,
        role: typeof input.role === 'string' ? input.role : undefined,
        capabilities: Array.isArray(input.capabilities) ? input.capabilities.filter((v): v is string => typeof v === 'string') : undefined,
        ...directAssignMeta(input.directAssignOnly)
      };
      await hive.ensureAgent(meta, {
        mcpDefaults: readConfig().mcpDefaults,
        campConfigPath: configPath()
      });
      const agentId = hive.registry().agents[requestedId]?.id ?? requestedId;
      const current = readConfig();
      const enrolled = current.agentSdkAgents ?? [];
      writeConfig({
        agentSdkAgents: [...enrolled, ...(enrolled.includes(agentId) ? [] : [agentId])],
        ...(typeof input.model === 'string' && input.model.trim()
          ? { agentSdkModels: { ...(current.agentSdkModels ?? {}), [agentId]: input.model.trim() } }
          : {})
      });
      // The enrolled id is picked up by the existing agentSdkScheduler wake path.
      runAgentSdkBeat();
      return { ok: true, agentId, cwd: hive.registry().agents[agentId]?.cwd ?? input.cwd };
    } catch (e) {
      console.error('[agent-sdk] Add Agent enrollment failed:', e);
      return { ok: false, error: `Agent SDK enrollment failed: ${e instanceof Error ? e.message : String(e)}. No subscription worker was started.` };
    }
  });
  ipcMain.handle('config:setAgentAutoCompactAt', (_evt, agentId: unknown, tokens: unknown) =>
    setAgentAutoCompactAt(agentId, tokens)
  );
  ipcMain.handle('config:setContextLimit', (_evt, key: unknown, tokens: unknown) =>
    setContextLimit(key, tokens)
  );
  ipcMain.handle('config:setAgentTokenCap', (_evt, agentId: unknown, tokenCap: unknown) =>
    setAgentTokenCap(agentId, tokenCap)
  );
  ipcMain.handle('config:ensureHome', (_evt, path: unknown) => {
    if (typeof path !== 'string' || path.length === 0) return { ok: false, error: 'invalid path' };
    return ensureHarnessHome(path);
  });

  // Change the harnessHome folder. Because every derived path (hive root, palace,
  // sock, agent dirs) resolves lazily through getHome(), the only real work is
  // optionally MOVING the existing hive + palace and relaunching so every service
  // re-binds against the new root. mode: 'move' copies the data (old kept as a
  // safety net), 'fresh' just re-points and bootstraps an empty home.
  ipcMain.handle('config:changeHome', async (_evt, payload: unknown) => {
    const p = (payload ?? {}) as { newHome?: unknown; mode?: unknown };
    if (typeof p.newHome !== 'string' || !p.newHome) return { ok: false, error: 'invalid newHome' };
    const mode: 'move' | 'fresh' = p.mode === 'fresh' ? 'fresh' : 'move';
    // expandTilde BEFORE resolve: both UI callers feed a folder-dialog result
    // (always absolute), but the hive picker's recents list can serve a literal
    // "~/…" persisted by a pre-#140 build — resolve() would anchor that at cwd
    // and the app would relaunch against a real directory named "~". Same
    // defence-in-depth-at-the-consumer rule as expandTilde's own doc.
    const newHome = resolve(expandTilde(p.newHome));
    const oldRaw = readConfig().harnessHome;
    const oldHome = oldRaw ? resolve(oldRaw) : null;

    // Guard against same-folder / nested-folder (a move would self-copy forever).
    if (oldHome) {
      if (newHome === oldHome) return { ok: false, error: 'That is already the current home folder.' };
      const a = newHome + sep, b = oldHome + sep;
      if (a.startsWith(b) || b.startsWith(a)) {
        return { ok: false, error: 'Pick a folder that is not inside (or a parent of) the current home.' };
      }
    }

    const ensured = ensureHarnessHome(newHome);
    if (!ensured.ok) return ensured;

    // Tear down everything bound to the OLD root before copying, so nothing writes
    // mid-copy — a live git commit into hive/.git would otherwise be copied as a
    // half-written object and corrupt the moved repo.
    try { clearMissionTimers(); } catch (e) { console.error('[changeHome] clearMissionTimers:', e); }
    try { clearContextTimers(); } catch (e) { console.error('[changeHome] clearContextTimers:', e); }
    try { stopWebhookDoneObserver(); } catch (e) { console.error('[changeHome] stopWebhookDoneObserver:', e); }
    try { stopEphemeralWorkerWatcher(); } catch (e) { console.error('[changeHome] stopWorkerWatcher:', e); }
    try { integrationBroker.stop(); } catch (e) { console.error('[changeHome] broker.stop:', e); }
    try { hive.stopRouter(); } catch (e) { console.error('[changeHome] stopRouter:', e); }
    try { hookServer.stop(); } catch (e) { console.error('[changeHome] hookServer.stop:', e); }
    try { stopSlackServer(); } catch (e) { console.error('[changeHome] slack.stop:', e); }
    try { stopWebhookServer(); } catch (e) { console.error('[changeHome] webhook.stop:', e); }
    try { memory.stop(); } catch (e) { console.error('[changeHome] memory.stop:', e); }
    try { reflector.stop(); } catch (e) { console.error('[changeHome] reflector.stop:', e); }

    if (mode === 'move' && oldHome) {
      try {
        // roster.json + its backups ride along with hive/palace: the roster is the
        // renderer's half of the same state, and leaving it behind would move the
        // agents' sessions and memory to the new home while their names, notes and
        // worktree paths stayed at the old one.
        for (const sub of ['hive', 'palace', 'roster.json', 'roster-backups']) {
          const src = join(oldHome, sub);
          if (!existsSync(src)) continue;
          // cpSync copies the whole tree incl. .git and is cross-device safe (unlike
          // renameSync, which throws EXDEV across volumes). We COPY, never delete —
          // the old folder stays as a safety net the user removes manually.
          cpSync(src, join(newHome, sub), { recursive: true, force: true, dereference: false });
        }
      } catch (e) {
        // Copy failed: recover IN PLACE against the unchanged old home (config never
        // repointed) so the user loses nothing, and surface the error — no relaunch.
        bootstrapHiveServices();
        const cfg = readConfig();
        if (cfg.slackEnabled && cfg.slackSigningSecret) void startSlackServer();
        reconcileWebhookServer();
        return { ok: false, error: `Could not copy data: ${e instanceof Error ? e.message : String(e)}` };
      }
    }

    // Repoint config and relaunch so every service re-bootstraps against newHome.
    // (Identical recovery path to resetAll — relaunch is the clean re-bind.)
    setAllowQuit(true);
    writeConfig({ harnessHome: newHome });
    try { ptyManager.killAll(); } catch (e) { console.error('[changeHome] killAll:', e); }
    relaunchCamp({ appImage: process.env.APPIMAGE, args: campArgv, pid: campPid, app, launchAfterExit: launchAppImageAfterExit });
    app.exit(0);
    return { ok: true as const }; // unreachable (process exits) — typed for the renderer
  });

  // ─── IPC: filesystem (sandboxed to a root) ──────────────────────────────────
  ipcMain.handle('fs:listDir', (_evt, root: unknown, rel: unknown) => {
    if (typeof root !== 'string' || typeof rel !== 'string') return { ok: false, error: 'invalid args' };
    return listDir(root, rel);
  });
  ipcMain.handle('fs:readFile', (_evt, root: unknown, rel: unknown) => {
    if (typeof root !== 'string' || typeof rel !== 'string') return { ok: false, error: 'invalid args' };
    return readFileText(root, rel);
  });
  // Raw bytes for files the text reader refuses (images). The renderer cannot
  // load them off disk itself — the CSP has no `file:` source and no file
  // protocol is registered — so the bytes come through here and become a `blob:`
  // URL on the other side. Same root confinement as every other fs handler.
  ipcMain.handle('fs:readBinary', (_evt, root: unknown, rel: unknown) => {
    if (typeof root !== 'string' || typeof rel !== 'string') return { ok: false, error: 'invalid args' };
    return readFileBinary(root, rel);
  });
  ipcMain.handle('fs:writeFile', (_evt, root: unknown, rel: unknown, content: unknown) => {
    if (typeof root !== 'string' || typeof rel !== 'string' || typeof content !== 'string') {
      return { ok: false, error: 'invalid args' };
    }
    return writeFileText(root, rel, content);
  });
  // v0.3.4: existence check for the terminal ⌘-click markdown flow (metadata only).
  ipcMain.handle('fs:statAbs', (_evt, p: unknown) => {
    if (typeof p !== 'string' || p.length > 4096 || p.includes('\0')) {
      return { exists: false, isFile: false, path: '' };
    }
    return statAbs(p);
  });

  /** Reveal a path in the OS file browser — Finder, Explorer, or whatever the
   *  Linux desktop registers. Backs ⌘-click on a terminal path we cannot open
   *  ourselves (an image, an archive, an unknown extension).
   *
   *  `showItemInFolder`, NEVER `shell.openPath`, for a file. The path arrives
   *  from agent output, and openPath hands an arbitrary file to its default
   *  application: a printed `installer.dmg` or `.desktop` would be one click from
   *  executing. Revealing only ever opens a file browser, so the worst an agent
   *  can achieve by printing a path is a window at a folder the user could
   *  already open themselves.
   *
   *  openPath IS used for a directory, and only after statAbs has confirmed it is
   *  one — a directory has no default application to launch, so the execution
   *  argument above does not apply, and revealing a folder inside its parent is
   *  not what "open this folder" means to anyone. */
  ipcMain.handle('fs:revealPath', async (_evt, p: unknown) => {
    if (typeof p !== 'string' || !p.length || p.length > 4096 || p.includes('\0')) {
      return { ok: false, error: 'bad request' };
    }
    const st = await statAbs(p);
    if (!st.exists) return { ok: false, error: 'not found' };
    if (st.isFile) { shell.showItemInFolder(st.path); return { ok: true }; }
    const err = await shell.openPath(st.path);
    return err ? { ok: false, error: err } : { ok: true };
  });

  /** Opens a file clicked on an ASK ME card. A file the in-app viewer takes comes back as
   *  route 'viewer' for the renderer to open; HTML and allowlisted files over the viewer's
   *  ceiling go to the system's default app; anything else is revealed. The file must sit
   *  under a folder the card links from (home, the harness home, registered repos, agent
   *  folders), checked on the resolved path so a symlink cannot lead out of them. */
  ipcMain.handle('fs:openCardFile', async (_evt, p: unknown) => {
    if (typeof p !== 'string' || !p.length || p.length > 4096 || p.includes('\0')) {
      return { ok: false, error: 'bad request' };
    }
    const st = await statAbs(p);
    if (!st.exists || !st.isFile) return { ok: false, error: 'not found' };
    let real: string;
    let size: number;
    try { real = await realpath(st.path); size = (await statAsync(real)).size; } catch { return { ok: false, error: 'not found' }; }
    const cfg = readConfig();
    const roots = [homedir(), cfg.harnessHome, ...(cfg.registeredRepos ?? []),
      ...Object.values(hive.registry().agents).map((a) => a.cwd)]
      .filter((r): r is string => typeof r === 'string' && isAbsolute(expandTilde(r)));
    const inside = await Promise.all(roots.map(async (r) => {
      try { const rr = await realpath(expandTilde(r)); return real === rr || real.startsWith(rr.endsWith(sep) ? rr : rr + sep); } catch { return false; }
    }));
    if (!inside.some(Boolean)) return { ok: false, error: 'outside the linked folders' };
    const route = fileOpenRoute(real, size);
    if (route === 'system') {
      const err = await shell.openPath(real);
      return err ? { ok: false, error: err } : { ok: true, route, path: real };
    }
    if (route === 'reveal') shell.showItemInFolder(real);
    return { ok: true, route, path: st.path };
  });

  // ─── IPC: git ───────────────────────────────────────────────────────────────
  ipcMain.handle('git:isRepo', (_evt, cwd: unknown) => {
    if (typeof cwd !== 'string') return false;
    return isRepo(cwd);
  });

  // The repo a cwd belongs to, following a linked worktree back to its main
  // checkout — the renderer groups the agent roster by this.
  ipcMain.handle('git:mainRepo', (_evt, cwd: unknown) => {
    if (typeof cwd !== 'string' || !cwd) return null;
    return mainRepoRoot(cwd);
  });
  ipcMain.handle('git:branch', (_evt, cwd: unknown) => {
    if (typeof cwd !== 'string') return { error: 'invalid cwd' };
    return getBranch(cwd);
  });
  ipcMain.handle('git:status', (_evt, cwd: unknown) => {
    if (typeof cwd !== 'string') return { error: 'invalid cwd' };
    return getStatus(cwd);
  });
  ipcMain.handle('git:log', (_evt, cwd: unknown, n: unknown) => {
    if (typeof cwd !== 'string') return { error: 'invalid cwd' };
    const count = typeof n === 'number' ? Math.min(500, Math.max(1, n)) : 50;
    return getLog(cwd, count);
  });
  ipcMain.handle('git:branches', (_evt, cwd: unknown) => {
    if (typeof cwd !== 'string') return { error: 'invalid cwd' };
    return getBranches(cwd);
  });
  ipcMain.handle('git:aheadBehind', (_evt, cwd: unknown) => {
    if (typeof cwd !== 'string') return { error: 'invalid cwd' };
    return getAheadBehind(cwd);
  });
  ipcMain.handle('git:diff', (_evt, cwd: unknown, relPath: unknown) => {
    if (typeof cwd !== 'string' || typeof relPath !== 'string') {
      return { ok: false, error: 'invalid args' };
    }
    return getDiff(cwd, relPath);
  });
  // ─── v0.3.4: history / compare / checkout (git visualization) ───────────────
  ipcMain.handle('git:logGraph', (_evt, cwd: unknown, n: unknown, skip: unknown) => {
    if (typeof cwd !== 'string') return { error: 'invalid args' };
    const count = Math.min(500, Math.max(1, typeof n === 'number' ? n : 200));
    const off = Math.max(0, typeof skip === 'number' ? skip : 0);
    return getLogGraph(cwd, count, off);
  });
  ipcMain.handle('git:commitFiles', (_evt, cwd: unknown, sha: unknown) => {
    if (typeof cwd !== 'string' || typeof sha !== 'string') return { error: 'invalid args' };
    return getCommitFiles(cwd, sha);
  });
  ipcMain.handle('git:showFile', (_evt, cwd: unknown, rev: unknown, relPath: unknown) => {
    if (typeof cwd !== 'string' || typeof rev !== 'string' || typeof relPath !== 'string') {
      return { ok: false, error: 'invalid args' };
    }
    return getFileAtRev(cwd, rev, relPath);
  });
  ipcMain.handle('git:compareRefs', (_evt, cwd: unknown, base: unknown, head: unknown, mode: unknown) => {
    if (typeof cwd !== 'string' || typeof base !== 'string' || typeof head !== 'string') {
      return { error: 'invalid args' };
    }
    return compareRefs(cwd, base, head, mode === 'two' ? 'two' : 'three');
  });
  ipcMain.handle('git:worktrees', (_evt, cwd: unknown) => {
    if (typeof cwd !== 'string') return { error: 'invalid args' };
    return listWorktrees(cwd);
  });
  ipcMain.handle('git:checkout', async (_evt, cwd: unknown, ref: unknown, detach: unknown) => {
    if (typeof cwd !== 'string' || typeof ref !== 'string') return { ok: false, error: 'invalid args' };
    // Guard: never swap files under an actively-working agent. Objective signal
    // owned by main — any live pty whose cwd sits in this tree and emitted output
    // in the last 10s is treated as mid-run. (Idle-but-open terminals are fine:
    // checkoutRef additionally requires a clean tree, and TUIs redraw on fs
    // changes gracefully.)
    const busy = ptyManager.list().find((p) =>
      (p.cwd === cwd || p.cwd.startsWith(cwd.endsWith('/') ? cwd : `${cwd}/`)) &&
      Date.now() - p.lastOutputAt < 10_000
    );
    if (busy) {
      return { ok: false, error: `an agent is actively working in this repo (${busy.id}) — try again when it goes quiet` };
    }
    return checkoutRef(cwd, ref, detach === true);
  });

  // ─── IPC: roster mirror (shared between dev and a packaged build) ───────────
  // The renderer's store is built synchronously at module load, before any async
  // IPC could resolve, so the read is `ipcMain.on` + `returnValue` — one blocking
  // round trip at boot, in exchange for the roster being correct on first paint
  // instead of flashing an empty floor and then filling in.
  // (`roster` itself is constructed earlier, beside the hook server.)
  // roster:readSync and config:homeSync live in mainLocalIpc (they must answer while the hive host is busy).
  ipcMain.handle('roster:read', () => roster.read());
  ipcMain.handle('feedback:list', () => feedbackForDesktop());
  ipcMain.handle('feedback:send', (_evt, reportId: unknown, agentId: unknown, note: unknown) =>
    typeof reportId === 'string' && typeof agentId === 'string' ? sendFeedback(reportId, agentId, typeof note === 'string' ? note : undefined) : { ok: false, error: 'invalid request' });
  ipcMain.handle('feedback:saveNote', (_evt, reportId: unknown, note: unknown) =>
    typeof reportId === 'string' && typeof note === 'string' ? saveNote(reportId, note) : { ok: false, error: 'invalid request' });
  ipcMain.handle('feedback:dismiss', (_evt, reportId: unknown) =>
    typeof reportId === 'string' ? dismissFeedback(reportId) : { ok: false, error: 'invalid request' });
  ipcMain.handle('hive:agentUsage7d', () => agentUsageLines());
  ipcMain.handle('phone:link', () => (phoneUrl ? `${phoneUrl}#${phoneToken()}` : null));

  ipcMain.handle('roster:write', (evt, snap: unknown) => {
    if (isDesktopSender(evt.sender)) return { ok: true, skipped: 'desktop mirror' };
    const res = roster.write(snap);
    if (res.ok) syncDormancyWithRoster(false);
    return res;
  });

  // ─── IPC: hive (multi-agent coordination) ───────────────────────────────────
  ipcMain.handle('hive:registry', () => hive.registry());
  ipcMain.handle('hive:renameAgent', (_evt, id: unknown, name: unknown, character: unknown) => {
    if (typeof id !== 'string' || typeof name !== 'string' || (character !== undefined && typeof character !== 'string')) {
      return { ok: false, error: 'Invalid rename request' };
    }
    return hive.renameAgent(id, name, character);
  });
  ipcMain.handle('hive:cancelRename', (_evt, id: unknown) => (typeof id === 'string' && id ? hive.cancelRename(id) : { ok: false, error: 'Invalid rename request' }));
  ipcMain.handle('hive:setCodexSandbox', (_evt, id: unknown, level: unknown) => {
    if (typeof id !== 'string' || !id) return { ok: false, error: 'Invalid sandbox request' };
    return hive.setCodexSandbox(id, level);
  });
  ipcMain.handle('hive:getWorkspace', (_evt, id: unknown) => {
    const root = hive.root();
    const ws = typeof id === 'string' && id ? hive.workspaceOf(id) : null;
    return ws && root ? { ...ws, queuedRename: queuedRename(root, id as string) } : ws;
  });
  ipcMain.handle('hive:setWorkspace', (evt, id: unknown, patch: unknown) => {
    if (isDesktopSender(evt.sender)) return { ok: false, error: 'Edit the workspace from the main window' };
    if (typeof id !== 'string' || !id || !patch || typeof patch !== 'object') return { ok: false, error: 'Invalid workspace request' };
    const p = patch as { cwd?: unknown; extraDirs?: unknown; unity?: unknown; mcp?: unknown };
    return hive.setWorkspace(id, { cwd: p.cwd, extraDirs: p.extraDirs, unity: p.unity, mcp: p.mcp });
  });
  ipcMain.handle('hive:getCodexSandbox', (_evt, id: unknown) =>
    typeof id === 'string' && id ? hive.codexSandboxOf(id) : null);
  ipcMain.handle('hive:setAgentHold', (_evt, id: unknown, hold: unknown) => {
    if (typeof id !== 'string' || typeof hold !== 'boolean') {
      return { ok: false, error: 'Invalid hold request' };
    }
    if (hold) todoNudger.cancel(id);
    return hive.setAgentHold(id, hold);
  });
  ipcMain.handle('hive:board', () => hive.board());
  ipcMain.handle('hive:tasks', () => hive.tasks());
  ipcMain.handle('hive:reviewWaits', () => reviewWaitView(tasksOf(hive.tasks()) as never, hive.campSuiteJobs, hive.suiteOrderInputs() as never));
  ipcMain.handle('hive:tasksSince', (_evt, knownVersion: unknown) => hive.tasksSince(knownVersion));
  /** Each live session's card (the model pick's card), for the floor's "working on" strip (card 2273). */
  ipcMain.handle('hive:sessionCards', () => liveSessionCardMap());
  ipcMain.handle('hive:mergeProgress', () => hive.mergeProgress());
  agentJobManager = createAgentJobManager({
    liveRoots: () => {
      const roots = new Map<string, number>();
      for (const p of ptyManager.list()) {
        const agentId = ptyToAgent.get(p.id);
        if (agentId && p.pid) roots.set(agentId, p.pid);
      }
      return roots;
    },
    cardForAgent: (agentId) => liveSessionCard(agentId) ?? null,
    appendLog: (ev) => {
      if (hive.enabled()) hive.appendLog(ev as unknown as Record<string, unknown>);
    },
    // The shared card-note primitive: one synchronous read and write of the current ledger.
    noteCard: (cardId, note) => {
      if (hive.enabled()) hive.appendCardNote(cardId, note);
    },
    onKillNotice: (notice) => {
      liveWebContents()?.send('hive:agentJobKilled', notice);
    }
  });
  agentJobRunawayTimer = setInterval(() => {
    void agentJobManager.sweepRunaways().catch(() => { /* best-effort */ });
  }, 30_000);
  agentJobRunawayTimer.unref?.();
  agentJobAdoptTimer = setTimeout(() => {
    try { agentJobManager.adoptOrphans(); } catch { /* best-effort */ }
  }, AGENT_JOB_ADOPT_DELAY_MS);
  agentJobAdoptTimer.unref?.();

  /** Live & orphaned background jobs per agent (card 2282 + card 2339). Single /proc snapshot per poll. */
  ipcMain.handle('hive:agentJobs', (): Record<string, AgentJob[]> => {
    if (process.platform !== 'linux') return {};
    return agentJobManager.sync();
  });
  /** Each agent's current runaway-guard notice; tiles drop a notice main has dropped (card 2339). */
  ipcMain.handle('hive:agentJobNotices', (): Record<string, AgentJobKillNotice> => agentJobManager.listNotices());
  /** Manually kill all background jobs started by `agentId` (card 2339). */
  ipcMain.handle('hive:clearAgentJobs', async (_evt, agentId: unknown): Promise<AgentJobClearResult> => {
    if (typeof agentId !== 'string' || !agentId) {
      return { ok: false, agentId: '', killed: false, pids: [], command: '', reason: 'invalid agentId', error: 'invalid agentId' };
    }
    return agentJobManager.clearJobs(agentId, { source: 'desktop' });
  });
  // Card 2396: the Boss's FYI lines for the inbox nudge being typed. A peek: the renderer hands back
  // the lines it typed once the nudge is acknowledged, and only those leave the digest.
  ipcMain.handle('hive:bossDigest', () => hive.bossDigest());
  ipcMain.handle('hive:bossDigestDelivered', (_evt, lines: unknown) => {
    if (!Array.isArray(lines) || !lines.every((l) => typeof l === 'string')) return;
    const taken = hive.takeBossDigest(lines);
    if (taken.length) hive.appendLog({ kind: 'boss-digest-taken', lines: taken.length });
  });
  ipcMain.handle('hive:bossNudgeDelivered', (_evt, agentId: unknown, ids: unknown) => {
    if (agentId !== 'god' || !Array.isArray(ids) || !ids.every((id) => typeof id === 'string')) return;
    const messageIds = [...new Set(ids)];
    hive.appendLog({ kind: 'boss-inbox-nudge', agentId, messageCount: messageIds.length, messageIds });
  });
  ipcMain.handle('hive:queueHold', (_evt, agentId: unknown, hold: unknown, detail: unknown) => {
    const entry = queueHoldLogEntry(agentId, hold, detail);
    if (entry) hive.appendLog(entry);
  });
  ipcMain.handle('hive:log', (_evt, n: unknown) => hive.logTail(typeof n === 'number' ? n : 200));
  ipcMain.handle('hive:memory', (_evt, id: unknown) => (typeof id === 'string' ? hive.memory(id) : ''));
  ipcMain.handle('hive:inbox', (_evt, id: unknown) => (typeof id === 'string' ? hive.inbox(id) : []));
  ipcMain.handle('hive:takeWakeRequests', (evt): Array<{ id: string; reason?: string }> => {
    const root = hive.root();
    // Left queued: a worker woken now would only be told to stop. The next poll after closing time takes them.
    // Left queued while a restart is pending, like closing time: they start after it.
    if (!root || isDesktopSender(evt.sender) || closingTime.isActive() || turnsHeld()) return [];
    const dir = join(root, 'wake-requests');
    let files: string[];
    try { files = readdirSync(dir).filter((f) => f.endsWith('.json')); } catch { return []; }
    const reg = hive.registry();
    const out: Array<{ id: string; reason?: string }> = [];
    for (const f of files) {
      const id = f.slice(0, -'.json'.length);
      const file = join(dir, f);
      let body: Record<string, unknown> = {};
      try {
        const parsed = JSON.parse(readFileSync(file, 'utf8'));
        if (parsed && typeof parsed === 'object') body = parsed as Record<string, unknown>;
      } catch { /* an empty or non-JSON file still names the agent */ }
      const a = reg.agents[id];
      // Left in place while the agent waits at a spent limit; the next poll after the reset takes it.
      if (limitWaits.has(id)) continue;
      const error = !a ? 'unknown agent id'
        : a.isGod || a.isAssistant ? 'not a worker'
          : a.archived ? 'agent is archived (its tab was closed), not dormant; the human can reopen it'
            : null;
      try {
        const sub = join(dir, error ? '.failed' : '.done');
        mkdirSync(sub, { recursive: true });
        writeFileSync(join(sub, f), JSON.stringify({ ...body, ...(error ? { error } : {}), handledAt: new Date().toISOString() }, null, 2));
        unlinkSync(file);
      } catch (e) {
        console.error('[wake] could not file request', f, e);
        continue;
      }
      hive.appendLog({ kind: 'wake-request', agentId: id, ...(error ? { error } : {}) });
      if (error || ptyForAgent(id)) continue;
      crashTracker.clear(id);
      jailRefusals.release(id);
      hive.releaseCloneHold(id);
      const reason = typeof body.reason === 'string' ? body.reason.slice(0, 500) : undefined;
      hive.noteWakeReason(id, reason);
      explicitWakeDispatches.set(id, Date.now() + EXPLICIT_WAKE_DISPATCH_MS);
      out.push({ id, ...(reason ? { reason } : {}) });
    }
    return out;
  });
  ipcMain.handle('hive:send', (_evt, partial: Partial<HiveMessage>, from: unknown) => {
    if (!hive.enabled()) return { ok: false, error: 'hive disabled (no harnessHome)' };
    const sender = typeof from === 'string' ? from : 'system';
    const msg = hive.send(partial ?? {}, sender);
    // Count only what a PERSON sent. Every renderer surface that dispatches on a
    // human's behalf passes 'human' (Command Center dispatch, thread replies, ASK
    // ME answers); agent-to-agent traffic passes the agent id and would swamp the
    // number. Counted AFTER the send so a rejected message is never counted.
    if (sender === 'human') analytics.trackMessageSent('hive');
    return { ok: true, message: msg };
  });
  ipcMain.handle('hive:answerAsk', async (_evt, taskId: unknown, q: unknown, text: unknown, askedAt: unknown) => {
    const result = await answerAskFromUi(hive, taskId, q, text, askedAt);
    if (result.ok) analytics.trackMessageSent('hive');
    return result;
  });
  ipcMain.handle('hive:askReplyFailed', (_evt, report: unknown) => {
    const row = askReplyFailureRow(report);
    if (!row || !hive.enabled()) return { ok: false };
    hive.appendLog({ ...row });
    return { ok: true };
  });
  ipcMain.handle('hive:resultReply', (_evt, cardId: unknown, resultAt: unknown, reply: unknown) => {
    if (typeof cardId !== 'string' || typeof resultAt !== 'string' || typeof reply !== 'string' || !reply.trim()) return { ok: false, error: 'invalid reply' };
    if (!hive.enabled()) return { ok: false, error: 'hive disabled (no harnessHome)' };
    const routed = hive.replyToResult(cardId, resultAt, reply);
    if (routed.ok) analytics.trackMessageSent('hive');
    return routed;
  });
  ipcMain.handle('hive:resultFollowUp', (_evt, cardId: unknown, resultAt: unknown, note: unknown) => {
    if (typeof cardId !== 'string' || typeof resultAt !== 'string' || typeof note !== 'string') return { ok: false, error: 'invalid follow-up' };
    if (!hive.enabled()) return { ok: false, error: 'hive disabled (no harnessHome)' };
    return hive.followUpFromResult(cardId, resultAt, note);
  });
  ipcMain.handle('hive:resultReopen', (_evt, cardId: unknown, resultAt: unknown, reason: unknown) => {
    if (typeof cardId !== 'string' || typeof resultAt !== 'string' || (reason !== undefined && typeof reason !== 'string')) return { ok: false, error: 'invalid reopen' };
    if (!hive.enabled()) return { ok: false, error: 'hive disabled (no harnessHome)' };
    return hive.reopenResultCard(cardId, resultAt, reason ?? '');
  });
  ipcMain.handle('hive:opportunities', () => {
    const root = hive.root();
    if (!root) return { ok: false, error: 'hive disabled (no harnessHome)' };
    try {
      return { ok: true, views: opportunityViews(readOpportunities(root), cardList(hive.tasks()), localDay(new Date())) };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  });
  ipcMain.handle('hive:saveOpportunity', (_evt, change: unknown) => {
    const root = hive.root();
    if (!change || typeof change !== 'object' || Array.isArray(change)) return { ok: false, error: 'invalid opportunity' };
    if (!root) return { ok: false, error: 'hive disabled (no harnessHome)' };
    try {
      return changeOpportunityNow(root, change as OpportunityChange, 'human', opportunityDeps);
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  });
  ipcMain.handle('hive:startOpportunityTask', (_evt, request: unknown) => {
    try {
      return startOpportunityTask(hive, request);
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  });
  ipcMain.handle('hive:projects', () => [...getValidProjects(hive.root() ?? undefined)]);
  ipcMain.handle('hive:addBacklogItem', (_evt, input: unknown): BacklogAddResult => {
    if (!hive.enabled()) return { ok: false, code: 'addError' };
    const built = buildBacklogCard(input, {
      validProjects: getValidProjects(hive.root() ?? undefined),
      godId: hive.registry().godId ?? 'god',
    });
    if (!built.ok) return { ok: false, code: built.code };
    if (!hive.addTask(built.card as unknown as HiveTask)) {
      return { ok: false, code: 'addError' };
    }
    return { ok: true, id: built.card.id };
  });
  ipcMain.handle('hive:addTask', (_evt, task: unknown) => {
    if (!task || typeof task !== 'object' || Array.isArray(task)
      || typeof (task as { id?: unknown }).id !== 'string') {
      return { ok: false, error: 'invalid task' };
    }
    const priority = (task as { priority?: unknown }).priority;
    if (priority !== undefined && priority !== null && !isTaskPriority(priority)) {
      return { ok: false, error: `priority must be one of ${TASK_PRIORITIES.join(', ')}` };
    }
    if (!hive.enabled()) return { ok: false, error: 'hive disabled (no harnessHome)' };
    return { ok: hive.addTask(task as HiveTask) };
  });
  ipcMain.handle('hive:patchTask', (_evt, id: unknown, patch: unknown) => patchTaskFromUi(hive, id, patch));
  ipcMain.handle('hive:markResultsSeen', () => {
    if (!hive.enabled()) return { ok: false, error: 'hive disabled (no harnessHome)' };
    return { ok: true, count: hive.markResultsSeen() };
  });
  ipcMain.handle('hive:deleteTask', (_evt, id: unknown) => {
    if (typeof id !== 'string' || !id) return { ok: false, error: 'invalid task id' };
    if (!hive.enabled()) return { ok: false, error: 'hive disabled (no harnessHome)' };
    return { ok: hive.deleteTask(id) };
  });
  ipcMain.handle('hive:setArchived', (_evt, id: unknown, archived: unknown) => {
    if (typeof id !== 'string') return { ok: false, error: 'invalid id' };
    if (!hive.enabled()) return { ok: false, error: 'hive disabled (no harnessHome)' };
    const hold = archived === true ? renameHold(hive.root(), id) : null;
    if (hold) return { ok: false, error: hold };
    // A stale renderer roster must not retire an agent that was unarchived or respawned since (card 5570).
    const verdict = archived === true
      ? ipcRetireVerdict(hive, id, { hasLivePty: [...ptyToAgent.values()].includes(id) })
      : (hive.setArchived(id, false, { caller: 'ipc:hive:unarchive', reason: 'user unarchive' }), { ok: true });
    if (!verdict.ok) return verdict;
    // The renderer's archive handler moves the agent off the live or dormant list, so mail cannot wake it.
    try { liveWebContents()?.send(archived === true ? 'hive:agentArchived' : 'hive:agentUnarchived', { id }); } catch { /* window torn down */ }
    return { ok: true };
  });
  ipcMain.handle('hive:patchAgentRole', (_evt, id: unknown, role: unknown) => {
    if (typeof id !== 'string') return { ok: false, error: 'invalid id' };
    if (typeof role !== 'string') return { ok: false, error: 'invalid role' };
    if (!hive.enabled()) return { ok: false, error: 'hive disabled (no harnessHome)' };
    return hive.patchAgentRole(id, role);
  });

  // ─── IPC: Settings hero payload (remote data, cached) ───────────────────────
  /** Plan copy and sponsor, fetched from the repo so they can change without a
   *  release. Validated in shared/heroPayload before it reaches the renderer. */
  ipcMain.handle('hero:payload', async (_evt, force: unknown) =>
    loadHero(join(app.getPath('userData'), 'hero.json'), { force: force === true }));
}
// ─── F8 feedback board (shared/feedbackBoard.ts) ────────────────────────────
// Reports the puller writes to <harnessHome>/hive/feedback/<game>/<msg-id>/.
export const FEEDBACK_THUMB_WIDTH = 320;
export function feedbackRoot(): string | null {
  const home = readConfig().harnessHome;
  return home ? join(home, 'hive', 'feedback') : null;
}
export function feedbackReports(): FeedbackReport[] {
  const root = feedbackRoot();
  return root ? listFeedbackReports(root) : [];
}
/** Reports for the desktop panel: the screenshot rides along as a small data URL. */
export async function feedbackForDesktop(): Promise<Array<FeedbackReport & { thumb?: string }>> {
  return Promise.all(feedbackReports().map(async (r) => {
    let thumb: string | undefined;
    try {
      if (r.screenshotPath) {
        // The hive host has no nativeImage: main makes the thumbnail.
        thumb = inHiveHost
          ? await (nativeImage as unknown as { thumbDataUrl(p: string, w: number): Promise<string> }).thumbDataUrl(r.screenshotPath, FEEDBACK_THUMB_WIDTH)
          : nativeImage.createFromPath(r.screenshotPath).resize({ width: FEEDBACK_THUMB_WIDTH }).toDataURL();
      }
    } catch { /* no thumbnail; the text still shows */ }
    return { ...r, thumb };
  }));
}
/** 'boss' (or empty) assigns the card to the god; a card exists once addTask lands, and only then is the report marked handled. */
export function sendFeedback(reportId: string, agentId: string, note?: string): { ok: boolean; error?: string } {
  if (!hive.enabled()) return { ok: false, error: 'hive disabled (no harnessHome)' };
  const report = feedbackReports().find((r) => r.id === reportId);
  if (!report?.dir) return { ok: false, error: 'report not found' };
  const reg = hive.registry();
  const assignee = !agentId || agentId === 'boss' ? (reg.godId ?? 'god') : agentId;
  const payload = createFeedbackCardPayload(report, assignee, note ?? report.note);
  const card = {
    id: `feedback-${report.game.toLowerCase()}-${report.id}`,
    title: payload.title,
    description: payload.description,
    assignee: payload.assignee,
    project: payload.project,
    status: payload.status,
    dependsOn: [],
    priority: DEFAULT_PRIORITY,
    createdAt: new Date().toISOString()
  } as unknown as HiveTask;
  if (!hive.addTask(card)) return { ok: false, error: 'could not add the card (it may already exist)' };
  dismissFeedbackReport(report.dir, { cardId: card.id, assignee });
  return { ok: true };
}
export function saveNote(reportId: string, note: string): { ok: boolean; error?: string } {
  const report = feedbackReports().find((r) => r.id === reportId);
  if (!report?.dir) return { ok: false, error: 'report not found' };
  return saveFeedbackNote(report.dir, note) ? { ok: true } : { ok: false, error: 'could not save the note' };
}
export function dismissFeedback(reportId: string): { ok: boolean; error?: string } {
  const report = feedbackReports().find((r) => r.id === reportId);
  if (!report?.dir) return { ok: false, error: 'report not found' };
  return dismissFeedbackReport(report.dir) ? { ok: true } : { ok: false, error: 'could not write the marker' };
}

// ─── Phone view (phone.ts) ──────────────────────────────────────────────────
// Served only on the Tailscale address; retried until one exists, since
// tailscaled can come up after the app.
export const PHONE_TOKEN_KV = 'phone.token';
export let phoneUrl: string | null = null;
export function phoneToken(): string {
  let t = persist.getKv<string>(PHONE_TOKEN_KV);
  if (typeof t !== 'string' || t.length < 32) { t = newPhoneToken(); persist.setKv(PHONE_TOKEN_KV, t); }
  return t;
}
export const USAGE_LINE_TTL_MS = 60_000;
export let usageLines: { at: number; lines: Record<string, string> } = { at: 0, lines: {} };
export let usageLinesPending = false;
/** Per-agent "1.5M agy · 250k codex" lines for the last 7 days; the scan runs off the caller's path and the last result is served meanwhile. */
export function agentUsageLines(): Record<string, string> {
  if (!usageLinesPending && Date.now() - usageLines.at > USAGE_LINE_TTL_MS && hive.enabled()) {
    usageLinesPending = true;
    gatherUsageLedger({ hiveRoot: hive.root() ?? undefined, ...userUsageHomes() })
      .then((rows) => {
        const byAgent = new Map<string, typeof rows>();
        for (const r of rows) byAgent.set(r.agentId, [...(byAgent.get(r.agentId) ?? []), r]);
        const lines: Record<string, string> = {};
        for (const [id, rs] of byAgent) { const l = formatAgentUsage7d(rs); if (l) lines[id] = l; }
        usageLines = { at: Date.now(), lines };
      })
      .catch((e) => console.warn('[usage] 7-day gather failed', e))
      .finally(() => { usageLinesPending = false; usageLines.at ||= Date.now(); });
  }
  return usageLines.lines;
}

export function phoneState(): unknown {
  const st = publishedState() as { agents?: { id: string }[] } | null;
  if (!st?.agents) return st;
  const lines = agentUsageLines();
  return { ...st, agents: st.agents.map((a) => (lines[a.id] ? { ...a, usage7dLine: lines[a.id] } : a)) };
}

/** The pty behind an agent id: a hive worker's mapped pty, else the floor agent's pty-<id>. */
export function phonePty(agentId: string): string {
  return ptyForAgent(agentId) ?? `pty-${agentId}`;
}

export function ensurePhoneServer(): void {
  if (phoneUrl) return;
  const started = startPhoneServer({
    pagePath: () => readConfig().campPhonePagePath,
    token: phoneToken,
    saveBackendKey: (backend, key) => setBackendKey(integrations.setSecret, backend, key),
    state: phoneState,
    activity: (id) => ({ actionSince: actionSince(id), lastOutputAt: ptyManager.lastOutputAt(phonePty(id)) }),
    sessionCard: (id) => liveSessionCard(id),
    mergeProgress: () => hive.mergeProgress(),
    transcript: (id) => ptyManager.scrollback(phonePty(id)),
    sdk: () => sdkStateSnapshot(sdkEnrolledNow(), agentSdkScheduler, Date.now(), SDK_WAKE_STALL_MS),
    transcriptGeometry: (id) => ptyManager.geometry(phonePty(id)),
    sessionTranscript: (id) => {
      const session = liveSessions.get(id);
      if (!session) return null;
      const { provider, cwd } = session;
      const sid = hive.registry().agents[id]?.sessionId;
      if (provider === 'antigravity') {
        const path = sid && agyConversationDb(sid);
        return path ? { provider, path } : null;
      }
      if (provider === 'codex' && !sid) return null;
      const path = agentSessionLog(id, provider, cwd);
      if (!path) return null;
      // A replacement PTY may appear before its first hook updates the session id.
      try { if (statSync(path).mtimeMs < session.atMs) return null; } catch { return null; }
      if (provider === 'codex' || provider === 'claude') return { provider, path };
      return null;
    },
    tasks: () => hive.tasks(),
    suiteQueue: () => hive.campSuiteJobs,
    suiteOrderInputs: () => hive.suiteOrderInputs(),
    patchTask: (id, patch, opts) => hive.enabled() && hive.patchTask(id, patch as Partial<Omit<HiveTask, 'id'>>, opts),
    addTask: (card) => hive.enabled() && hive.addTask(card as unknown as HiveTask),
    projects: () => getValidProjects(hive.root() ?? undefined),
    godId: () => hive.registry().godId ?? 'god',
    markResultsSeen: () => (hive.enabled() ? hive.markResultsSeen() : 0),
    resultReply: (c, a, t) => (hive.enabled() ? hive.replyToResult(c, a, t) : { ok: false, error: 'hive disabled' }),
    resultFollowUp: (c, a, n) => (hive.enabled() ? hive.followUpFromResult(c, a, n) : { ok: false, error: 'hive disabled' }),
    resultReopen: (c, a, r) => (hive.enabled() ? hive.reopenResultCard(c, a, r) : { ok: false, error: 'hive disabled' }),
    sendToGod: (subject, body) => { if (hive.enabled()) hive.send({ to: 'god', act: 'inform', subject, body }, 'human'); },
    routeAnswer: (taskId, q, a) => { if (hive.enabled()) hive.routeHumanAnswer(taskId, q, a); },
    logAskReply: (row) => { if (hive.enabled()) hive.appendLog({ ...row }); },
    enqueue: enqueueToPrimary,
    roots: () => {
      const c = readConfig();
      const home = c.harnessHome;
      const cwds = ((publishedState() as { agents?: { cwd?: string }[] } | null)?.agents ?? [])
        .map((a) => a.cwd).filter((x): x is string => typeof x === 'string' && !!x);
      return [...new Set([...(home ? [`${home}/hive`, home] : []), ...(c.registeredRepos ?? []), ...cwds])];
    },
    limits: () => formatAllLimits({
      claude: readClaudeLimits(),
      codex: readCodexLimits(),
      agy: readLastAgyQuota(),
    }, Date.now(), parseReservations(readConfig().reservations)),
    feedback: () => feedbackReports().map((r) => ({ ...r, dir: undefined, handled: undefined })),
    sendFeedback,
    saveFeedbackNote: saveNote,
    dismissFeedback,
    modelChoices: async (id, refresh) => {
      if (refresh) await runtimeModelCatalog();
      const a = [...limitRosterAgents().live, ...limitRosterAgents().dormant].find((x) => x.id === id);
      if (!a) return null;
      const label = (e: AgentModelEntry) => ({
        provider: e.provider, ...(e.model ? { model: e.model } : {}),
        label: sameEntry(e, LOCAL_ENTRY) ? LOCAL_MODEL_LABEL : entryLabel(e)
      });
      return { current: label(a.current), choices: switchChoices(id).map(label) };
    },
    switchModel: (id, entry, confirmBoss) => modelSwitcher.switchAgentModel(id, entry as AgentModelEntry, 'phone', { confirmBoss }),
    modelSwitching: (id) => modelSwitcher.status(id),
    mergeOnly: () => mergeOnlyOn(),
    setMergeOnly: setMergeOnlyByLime,
    projectFocus: projectFocusNow,
    setProjectFocus: setProjectFocusByLime,
    projectSwitches: projectSwitchesNow,
    setProjectSwitch: setProjectSwitchByLime,
    restartPending: () => restartPending.state(),
    setRestartPending: (on, kind) => on
      ? setRestartPending('lime', kind)
      : (campRestarts.cancel('lime', 'the operator cancelled it') || restartPending.cancel('lime') ? { ok: true } : { ok: false, error: 'No Camp restart or shutdown is pending.' }),
    agentJobs: () => agentJobManager.sync(),
    jobKillNotice: (id) => agentJobManager.getNotice(id),
    clearAgentJobs: (id) => agentJobManager.clearJobs(id, { source: 'phone' }),
    agentTier: (id) => {
      const a = [...limitRosterAgents().live, ...limitRosterAgents().dormant].find((x) => x.id === id);
      if (!a) return null;
      const unused = a.pin ? exclusionFor(id, a.isGod)(a.pin) : null;
      return {
        tier: TIER_LABEL[a.tier],
        ...(a.pin ? { pin: { provider: a.pin.provider, ...(a.pin.model ? { model: a.pin.model } : {}), label: entryLabel(a.pin), ...(unused ? { unused } : {}) } } : {})
      };
    },
    clearPin: (id) => clearAgentPin(id),
  });
  if (started) { phoneUrl = started.url; console.info(`[phone] serving on ${phoneUrl}`); }
}

/** The agent's next open card, the one a fresh start works on. */
export function forCardOf(agentId: string): { id: string; sendBacks?: number; escalation?: Escalation } | undefined {
  const next = sessionCard(agentId) as (NudgeCard & { id?: string; sendBacks?: number; escalation?: unknown }) | undefined;
  if (!next?.id) return undefined;
  const { escalation } = cardWalkFields(next);
  return { id: next.id, sendBacks: next.sendBacks, ...(escalation ? { escalation } : {}) };
}
/** The current step of the card the fresh start prompt will name first owns this
 *  session's difficulty: the step's own, else the card's. */
export function cardDifficulty(agentId: string): Difficulty | undefined {
  return cardWalkFields(sessionCard(agentId)).difficulty;
}
/** The card the fresh start prompt will name first: never one whose done waits in the outbox. */
export function nextOpenCard(agentId: string): NudgeCard | undefined {
  return hive.offerCards(agentId, openCards(agentId, tasksOf(hive.tasks()) as NudgeCard[])).cards[0];
}
/** The claim the window sends with a dormant wake, read from the card poolWakeError will check. */
export function poolClaimOf(agentId: string): string | undefined {
  const next = nextOpenCard(agentId) as HiveTask | undefined;
  return next?.assignment === 'pool' ? next.claimId : undefined;
}
/** The card this session is woken to work: the first one its start prompt names, so the model
 *  pick and the prompt read one card (card 2271). Undefined when only mail woke it. */
export function sessionCard(agentId: string): NudgeCard | undefined {
  return hive.sessionCard(agentId) as NudgeCard | undefined;
}
/** The card a running session was started on: a live terminal's start-prompt card, or a running SDK
 *  wake's card. An ended session has none, so the floor falls back to sessionCards (card 2279). */
export function liveSessionCard(agentId: string): string | undefined {
  if (ptyForAgent(agentId)) return hive.sessionCardOf(agentId);
  return agentSdkScheduler.isRunning(agentId) ? (agentSdkScheduler.progressOf(agentId)?.cardId ?? undefined) : undefined;
}
export function liveSessionCardMap(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const id of new Set([...Object.keys(hive.sessionCardMap()), ...sdkEnrolledNow()])) {
    const card = liveSessionCard(id);
    if (card) out[id] = card;
  }
  return out;
}
/** That card's current step owns this session's work kind; null with no open card. */
export function cardStep(agentId: string): CurrentStep | null {
  const next = sessionCard(agentId);
  return next ? currentStep(next) : null;
}
/** The effort a spawn launches at, the value hive writes into the session's settings and argv;
 *  recorded for the ledger rows written after the spawn. */
export function spawnEffort(id: string, provider: string): EffortLevel | undefined {
  const level = effortFor(sessionCard(id));
  spawnedEffort.set(id, ledgerEffort(provider, level));
  return launchEffort(provider, level);
}
/** agy's effort rides in its slug: moves this launch's --model in place, leaving the saved tiers alone. */
export function agySlugAtEffort(id: string, provider: string, args: string[] | undefined): void {
  const at = provider === 'antigravity' ? args?.indexOf('--model') ?? -1 : -1;
  if (!args || at < 0 || !args[at + 1]) return;
  const level = effortFor(sessionCard(id));
  args[at + 1] = atEffort(provider, args[at + 1], level);
  spawnedEffort.set(id, ledgerEffort(provider, level, args[at + 1]));
}
/** The effort each session last launched at, for the ledger rows written after the spawn. */
export const spawnedEffort = new Map<string, string>();
/** The live session whose run is open on a card, per agent; closed when its PTY is torn down. */
export const ptyRunSessions = new Map<string, string[]>();
/** The model a spawn's argv selects, through the provider's model flag. */
/** Writes the camp-only copy of the launch's MCP file beside it; undefined when it has none. */
export function writeLocalMcpConfig(args: readonly string[]): string | undefined {
  const src = args.find((a) => a.startsWith('--mcp-config='))?.slice('--mcp-config='.length);
  if (!src) return undefined;
  try {
    const out = join(dirname(src), 'mcp.local.json');
    writeFileSync(out, JSON.stringify(localMcpConfig(JSON.parse(readFileSync(src, 'utf8')))));
    return out;
  } catch { return undefined; }
}

export function spawnModelArg(provider: string, args: readonly string[] | undefined): string | undefined {
  const flag = providerPreset(provider as AgentProvider).modelFlag;
  const at = flag && args ? args.indexOf(flag) : -1;
  return at >= 0 ? args?.[at + 1] : undefined;
}
/** Startup delay before adopting jobs a previous Camp process left running, off the boot path. */
export const AGENT_JOB_ADOPT_DELAY_MS = 10_000;
/** Tracks live & surviving orphaned background jobs, manual clear, and runaway guard (card 2282 + card 2339). */
export let agentJobManager!: ReturnType<typeof createAgentJobManager>;
export let agentJobRunawayTimer!: NodeJS.Timeout;
// Jobs that outlived the previous Camp process show on their tiles and are on the guard's clock again.
export let agentJobAdoptTimer!: NodeJS.Timeout;
// The Boss wakes a dormant agent by id: <hive>/wake-requests/<agentId>.json,
// optionally {"reason": "..."}. The primary renderer polls this and spawns what
// it returns through useRestoreTeam, so the restore spawn recipe and worktree
// handling apply. Every claimed file leaves the queue: .done/ when handed over
// or already live, .failed/ (with an `error` field) when it names no worker.
export const EXPLICIT_WAKE_DISPATCH_MS = 60_000;
export const explicitWakeDispatches = new Map<string, number>();

/** Clamp one half of the context trigger. The renderer is not trusted with the
 *  arming maths: a zero/negative/NaN `everyMs` would arm a runaway timer, and an
 *  out-of-range percentage would silently disable (or permanently trip) the
 *  pressure gate. */
export function sanitizeContextRule(patch: Partial<ContextRule> | undefined, current: ContextRule): ContextRule {
  const p = (patch ?? {}) as Partial<ContextRule>;
  const num = (v: unknown, fallback: number, min: number, max: number): number =>
    typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : fallback;
  return {
    enabled: typeof p.enabled === 'boolean' ? p.enabled : current.enabled,
    everyMs: num(p.everyMs, current.everyMs, 60_000, 86_400_000),
    minContextPct: num(p.minContextPct, current.minContextPct, 0, 100),
    minContextPctLargeWindow: num(p.minContextPctLargeWindow, current.minContextPctLargeWindow, 0, 100),
    ...(p.bossMinContextTokens !== undefined || current.bossMinContextTokens !== undefined
      ? { bossMinContextTokens: num(p.bossMinContextTokens, current.bossMinContextTokens ?? 0, 0, 10_000_000) }
      : {}),
    message: typeof p.message === 'string' ? p.message : current.message
  };
}

/** Load-time steps of index.ts, run in their original order (index.ts calls installIpc2). */
export function installIpc2(): void {

  // ─── IPC: Triggers — webhooks (many endpoints, one server, one tunnel) ──────
  ipcMain.handle('webhooks:list', () => readConfig().webhookTriggers ?? []);
  ipcMain.handle('webhooks:save', (_evt, arg: unknown) => {
    const incoming = Array.isArray(arg) ? arg : [];
    const existing = readConfig().webhookTriggers ?? [];
    const list: WebhookTrigger[] = [];
    const seen = new Set<string>();
    for (const raw of incoming) {
      const t = sanitizeWebhookTrigger(raw, existing);
      if (!t || seen.has(t.id)) continue; // an id is a URL path segment — one owner each
      seen.add(t.id);
      list.push(t);
    }
    writeConfig({ webhookTriggers: list });
    reconcileWebhookServer();
    return list;
  });
  ipcMain.handle('webhooks:delete', (_evt, arg: unknown) => {
    const id = typeof arg === 'string' ? arg : '';
    const list = (readConfig().webhookTriggers ?? []).filter((t) => t.id !== id);
    writeConfig({ webhookTriggers: list });
    // Revoking one endpoint must not disturb the others: the live server is
    // re-pointed, not restarted, so every remaining caller's URL keeps working.
    reconcileWebhookServer();
    return list;
  });
  /** Mint a strong (256-bit) secret for the operator to paste into their caller.
   *  Not persisted here — it belongs to whichever endpoint the UI saves it onto. */
  ipcMain.handle('webhooks:generateSecret', () => randomBytes(32).toString('hex'));
  /** Server state + the tunnel root + one public URL per configured endpoint (the
   *  UI offers a copy button per webhook, so the root alone isn't enough). */
  ipcMain.handle('webhooks:status', () => ({
    running: webhookServer != null,
    url: lastWebhookUrl,
    endpoints: webhookEndpointUrls()
  }));

  // ─── IPC: Triggers — organisation (persistence only; no transport yet) ──────
  ipcMain.handle('org:getTrigger', () => readConfig().orgTrigger ?? DEFAULT_ORG_TRIGGER);
  ipcMain.handle('org:setTrigger', (_evt, arg: unknown) => {
    const current = readConfig().orgTrigger ?? DEFAULT_ORG_TRIGGER;
    const p = (arg ?? {}) as Partial<OrgTriggerConfig>;
    // PERSIST ONLY — the peer messaging service does not exist yet, so nothing
    // reads `apiKey` beyond the settings surface that shows it. Deliberately no
    // start/stop, no network, no side effect of any kind.
    const next: OrgTriggerConfig = {
      apiKey: typeof p.apiKey === 'string' ? p.apiKey.trim() : current.apiKey,
      enabled: typeof p.enabled === 'boolean' ? p.enabled : current.enabled,
      mode: isTriggerMode(p.mode) ? p.mode : current.mode
    };
    writeConfig({ orgTrigger: next });
    return next;
  });

  // ─── IPC: Triggers — history ledger + the approval gate ─────────────────────
  ipcMain.handle('triggerHistory:list', () => listTriggerHistory());
  ipcMain.handle('triggerHistory:clear', (_evt, arg: unknown) => {
    const source = arg === 'webhook' || arg === 'org' ? arg : undefined;
    clearTriggerHistory(source);
    pruneHeldTokens();
    notifyTriggerHistoryUpdated();
    return { ok: true };
  });
  /**
   * The operator's verdict on a held message.
   *
   * 'approved' RELEASES it: it takes the identical path an auto-allowed message
   * would have taken (card + god request), then the entry flips. 'rejected' just
   * flips — nothing is ever dispatched.
   *
   * Idempotent by construction: only an entry still sitting at `pending` can be
   * decided, so a double-click (or two windows deciding at once) cannot dispatch
   * the same message twice.
   */
  ipcMain.handle('triggerHistory:decide', (_evt, arg: unknown) => {
    const p = (arg ?? {}) as { id?: unknown; decision?: unknown };
    const id = typeof p.id === 'string' ? p.id : '';
    const decision = p.decision === 'approved' ? 'approved' : p.decision === 'rejected' ? 'rejected' : null;
    if (!id || !decision) return null;
    const entry: TriggerHistoryEntry | undefined = listTriggerHistory().find((e) => e.id === id);
    if (!entry) return null;
    if (entry.decision !== 'pending') return entry; // already decided → no-op, not a re-dispatch

    if (decision === 'rejected') {
      const next = updateTriggerHistory(id, { decision: 'rejected' });
      notifyTriggerHistoryUpdated();
      return next;
    }

    const taskId = `webhook-${randomBytes(8).toString('hex')}`;
    const tokenHash = heldTokenHashFor(id);
    const title = entry.title ?? (entry.body.length > 80 ? `${entry.body.slice(0, 79)}…` : entry.body);
    if (!dispatchWebhookWork({ taskId, title, message: entry.body, tokenHash, origin: entry.source })) {
      // The card is what the caller polls and what god works from. Leave the entry
      // pending so the operator can approve again once the hive is writable.
      return entry;
    }
    // The hash now lives on the card, so the caller's GET resolves through the
    // normal task lookup from here on.
    if (tokenHash) { heldTokens().delete(tokenHash); persistHeldTokens(); }
    const next = updateTriggerHistory(id, { decision: 'approved', taskId });
    pruneHeldTokens();
    notifyTriggerHistoryUpdated();
    return next;
  });

  // ─── IPC: Generic webhook (LEGACY single-endpoint channels) ─────────────────
  // Kept alive for Settings → Webhook, which still speaks the one-secret shape.
  // They are now THIN SHIMS over the multi-endpoint engine: the legacy secret and
  // enabled flag map onto the `legacy` WebhookTrigger the config migration created,
  // so the two surfaces can never disagree about whether the endpoint is live.
  ipcMain.handle('webhook:start', () => startWebhookServer());
  ipcMain.handle('webhook:stop', () => { stopWebhookServer(); return { ok: true }; });
  /** Current state + last public endpoint URL, for the Settings badge/URL field. */
  ipcMain.handle('webhook:status', () => ({ running: webhookServer != null, url: lastWebhookUrl }));
  /** Mint a strong (256-bit) secret, persist it, and return it so Settings can show
   *  it for the user to copy into their client. The previous secret is replaced. */
  ipcMain.handle('webhook:generateSecret', () => {
    const secret = randomBytes(32).toString('hex');
    writeConfig({ webhookSecret: secret });
    upsertLegacyWebhookTrigger({ secret });
    return { ok: true, secret };
  });
  ipcMain.handle('webhook:setConfig', (_evt, patch: unknown) => {
    const p = (patch ?? {}) as { secret?: unknown; port?: unknown; enabled?: unknown };
    const next: Partial<HarnessConfig> = {};
    if (typeof p.secret === 'string') next.webhookSecret = p.secret.trim() || undefined;
    if (typeof p.port === 'number' && Number.isFinite(p.port)) next.webhookPort = p.port;
    if (typeof p.enabled === 'boolean') next.webhookEnabled = p.enabled;
    writeConfig(next);
    upsertLegacyWebhookTrigger({
      secret: typeof p.secret === 'string' ? p.secret.trim() : undefined,
      enabled: typeof p.enabled === 'boolean' ? p.enabled : undefined
    });
    // Disabling (or clearing the secret) stops the public surface immediately; the
    // reconcile also picks up the case where OTHER endpoints are still enabled, in
    // which case the server stays up minus the legacy one.
    reconcileWebhookServer();
    return { ok: true };
  });
  snipHotkey = createSnipHotkey(desktopShortcuts(globalShortcut, desktopSnipKey, (onPress) => { listenForSnips(snipSocket(), onPress, snipLog); }, snipLog), snipLog);
  snipSession = createSnipSession(snipSessionDeps(
    inHiveHost ? hostSnipWindows() : createSnipWindows({ rendererUrl: isDev ? process.env.ELECTRON_RENDERER_URL : undefined, log: snipLog }),
    () => snipContextDeps(campPid, app.getPath('home'), app.getPath('userData'), hive.root()),
    fileSnip,
    snipLog
  ));
  ipcMain.handle('snip:setHotkey', (_evt, accelerator: unknown) => {
    if (typeof accelerator !== 'string') return snipHotkey.status();
    writeConfig({ snipHotkey: accelerator.trim() });
    return snipHotkey.arm(snipHotkeyOf(readConfig()), onSnipHotkey, cinnamonBindings());
  });
  ipcMain.handle('snip:hotkeyStatus', () => snipHotkey.status());

  // ─── IPC: Free Flow (voice dictation → message queue) ────────────────────────
  // Entry point B is hold-Option-to-talk, handled entirely in the renderer
  // (capture-phase key listeners) — no globalShortcut here. macOS doesn't deliver
  // the Fn key to Electron (electron#16714) and a faithful native Fn helper
  // (CGEventTap) is deferred; hold-Option is the human-chosen v1 activation.

  ipcMain.handle('freeflow:setConfig', (_evt, patch: unknown) => {
    const p = (patch ?? {}) as { enabled?: unknown; apiKey?: unknown; model?: unknown };
    const next: Partial<HarnessConfig> = {};
    if (typeof p.enabled === 'boolean') next.freeflowEnabled = p.enabled;
    // Trim string fields; an emptied key clears back to undefined.
    if (typeof p.apiKey === 'string') next.groqApiKey = p.apiKey.trim() || undefined;
    if (typeof p.model === 'string') next.freeflowModel = p.model.trim() || DEFAULT_GROQ_MODEL;
    writeConfig(next);
    return { ok: true };
  });

  /** Transcribe one captured audio clip via Groq. Gated on the flag + a key being
   *  present, so a disabled feature can NEVER reach the network. The Groq key stays
   *  in main — only the audio bytes cross IPC inbound and the transcript outbound. */
  ipcMain.handle('freeflow:transcribe', async (_evt, arg: unknown) => {
    const cfg = readConfig();
    if (!cfg.freeflowEnabled) return { ok: false, error: 'Free Flow is disabled' };
    if (!cfg.groqApiKey) return { ok: false, error: 'no Groq API key set' };
    const a = (arg ?? {}) as { audio?: unknown; mimeType?: unknown; filename?: unknown; language?: unknown };
    if (!(a.audio instanceof ArrayBuffer) && !(a.audio instanceof Uint8Array)) {
      return { ok: false, error: 'no audio' };
    }
    const out = await transcribeWithGroq({
      apiKey: cfg.groqApiKey,
      audio: a.audio,
      mimeType: typeof a.mimeType === 'string' ? a.mimeType : undefined,
      filename: typeof a.filename === 'string' ? a.filename : undefined,
      model: cfg.freeflowModel || DEFAULT_GROQ_MODEL,
      language: typeof a.language === 'string' && a.language ? a.language : undefined
    });
    if (out.ok) analytics.trackFeature('voice_dictation');
    return out;
  });

  // v0.3.4: app self-knowledge for Settings — version + the
  // newest CHANGELOG sections. Read-only; ships CHANGELOG.md with the app.
  ipcMain.handle('app:info', () => {
    let changelog = '';
    for (const p of [join(app.getAppPath(), 'CHANGELOG.md'), join(process.cwd(), 'CHANGELOG.md')]) {
      try { changelog = readFileSync(p, 'utf8'); if (changelog) break; } catch { /* try next */ }
    }
    const top = changelog
      ? changelog.split(/\n## /).slice(1, 3).map((s) => `## ${s}`).join('\n').slice(0, 8000)
      : '';
    return { version: app.getVersion(), changelog: top };
  });

  ipcMain.handle('app:homeDir', () => homedir());
  ipcMain.handle('app:getGamingMode', () => gamingModeMonitor.isActive());

  ipcMain.handle('engineLedger:summary', () => {
    const text = readEngineLedger();
    return { week: summarizeLedger(text, Date.now() - 7 * 86_400_000), all: summarizeLedger(text) };
  });
}

/** Normalise one endpoint coming back from the renderer. Unknown/blank fields
 *  fall back to what is already persisted, so a UI that round-trips a partially
 *  filled row can never blank a live secret or silently widen a mode. */
export function sanitizeWebhookTrigger(raw: unknown, existing: WebhookTrigger[]): WebhookTrigger | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Partial<WebhookTrigger>;
  const id = typeof r.id === 'string' ? r.id.trim() : '';
  // The id is spliced into a public URL path. Restrict it to a boring charset
  // rather than escaping later: no slashes (which would forge a nested route),
  // no encoded traversal, nothing that could make two endpoints alias.
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(id)) return null;
  const prior = existing.find((t) => t.id === id);
  const secret = typeof r.secret === 'string' && r.secret.trim() ? r.secret.trim() : prior?.secret ?? '';
  const mode = isTriggerMode(r.mode) ? r.mode : prior?.mode ?? DEFAULT_TRIGGER_MODE;
  return {
    id,
    name: typeof r.name === 'string' && r.name.trim() ? r.name.trim() : prior?.name ?? id,
    secret,
    // A secretless endpoint can never be enabled — it would be an open door.
    enabled: secret ? (typeof r.enabled === 'boolean' ? r.enabled : prior?.enabled ?? false) : false,
    mode,
    schema: typeof r.schema === 'string' && r.schema.trim() ? r.schema : prior?.schema ?? DEFAULT_WEBHOOK_SCHEMA,
    createdAt: typeof r.createdAt === 'number' && r.createdAt > 0 ? r.createdAt : prior?.createdAt ?? Date.now()
  };
}

export function isTriggerMode(v: unknown): v is TriggerMode {
  return v === 'strict' || v === 'allow-all' || v === 'communication-only';
}

/** Mirror a legacy `webhook:setConfig` / `webhook:generateSecret` edit onto the
 *  `legacy` WebhookTrigger. Creates the row only once a secret exists — an
 *  enabled endpoint without a secret would be an open door, so a bare "enable"
 *  against a never-configured webhook is deliberately a no-op. */
export function upsertLegacyWebhookTrigger(patch: { secret?: string; enabled?: boolean }): void {
  const list = readConfig().webhookTriggers ?? [];
  const prior = list.find((t) => t.id === 'legacy');
  const secret = patch.secret !== undefined ? patch.secret : prior?.secret ?? '';
  if (!secret) return;
  const row: WebhookTrigger = {
    id: 'legacy',
    name: prior?.name ?? 'Default webhook',
    secret,
    enabled: patch.enabled !== undefined ? patch.enabled : prior?.enabled ?? false,
    mode: prior?.mode ?? DEFAULT_TRIGGER_MODE,
    schema: prior?.schema ?? DEFAULT_WEBHOOK_SCHEMA,
    createdAt: prior?.createdAt ?? Date.now()
  };
  writeConfig({
    webhookTriggers: prior ? list.map((t) => (t.id === 'legacy' ? row : t)) : [...list, row]
  });
}

// ─── Snip to card: global hotkey → region → note → a card for the boss ─────
export const snipLog = (line: string): void => {
  console.log(`[snip] ${line}`);
  try { hive.appendLog({ kind: 'snip', line }); } catch { /* no hive yet */ }
};
const fileSnip = (input: SnipInput) =>
  fileSnipCard(hive, input, { to: getMessageRoute('snip', readConfig(), isKnownAgent), artifactProjects: readConfig().snipArtifactProjects });
const snipSocket = (): string => join(process.env.XDG_RUNTIME_DIR ?? app.getPath('temp'), 'pokecamp-snip.sock');
/** Only the installed Camp on Lime's own profile may take the desktop's shortcut; a test or dev Camp must not redirect it. */
function desktopSnipKey(): ReturnType<typeof cinnamonSnipKey> | null {
  if (process.platform !== 'linux' || !app.isPackaged || process.env.CAMP_E2E_OFFSCREEN) return null;
  if (!/cinnamon/i.test(process.env.XDG_CURRENT_DESKTOP ?? '') || campArgv.some((a) => a.startsWith('--user-data-dir'))) return null;
  const repo = campRepo(hive.root());
  const script = repo ? join(repo, 'tools', 'camp-snip') : '';
  return script && existsSync(script) ? cinnamonSnipKey(script, snipSocket()) : null;
}
const SNIP_QUEUE_POLL_MS = 5_000;
let snipQueueTimer: NodeJS.Timeout | null = null;
function startSnipQueue(): void {
  if (snipQueueTimer) return;
  const tick = (): void => { try { fileQueuedSnips(hive.root(), fileSnip, snipLog); } catch (e) { console.error('[snip] queue:', e); } };
  tick();
  snipQueueTimer = setInterval(tick, SNIP_QUEUE_POLL_MS);
  snipQueueTimer.unref();
}
export function notifySnipOutcome(out: SnipOutcome): void {
  if (out.status !== 'filed' && out.status !== 'failed') return;
  try {
    new Notification({ title: brandTitle(), body: out.status === 'filed' ? `Snip filed as ${out.cardId}` : `Snip not filed: ${out.error}` }).show();
  } catch { /* the log already has it */ }
}
/** Hive host: the snip overlay and note windows live in main (mainShell.ts answers these RPCs). */
function hostSnipWindows(): ReturnType<typeof createSnipWindows> {
  return {
    pickRegion: async () => {
      const r = await rpc('snip', 'pickRegion') as { png: Uint8Array } | null;
      return r ? { ...r, png: Buffer.from(r.png) } : null;
    },
    askNote: (png: Buffer, context: unknown) => rpc('snip', 'askNote', [png, context]),
  } as unknown as ReturnType<typeof createSnipWindows>;
}
export let snipHotkey!: ReturnType<typeof createSnipHotkey>;
export let snipSession!: ReturnType<typeof createSnipSession>;
export const onSnipHotkey = () => void snipSession.start().then(notifySnipOutcome);
/** Read fresh on every arm, so an applet rebinding counts without a Camp restart. */
export const cinnamonBindings = () => readCinnamonBindings(join(app.getPath('home'), '.config', 'cinnamon', 'spices'));
export function armSnipHotkey(): void {
  const desktop = cinnamonBindings();
  const migrated = migratedSnipHotkey(readConfig(), desktop);
  if (migrated) {
    snipLog(`snip hotkey: saved ${readConfig().snipHotkey} is an old default, moved to ${migrated}`);
    writeConfig({ snipHotkey: migrated });
  }
  if ((readConfig().snipDefaultsVersion ?? 0) < SNIP_DEFAULTS_VERSION) writeConfig({ snipDefaultsVersion: SNIP_DEFAULTS_VERSION });
  snipHotkey.arm(snipHotkeyOf(readConfig()), onSnipHotkey, desktop);
  startSnipQueue();
}


// ─── god-triggered ephemeral Slack workers ──────────────────────────────────
// god drops a spawn-request JSON into HIVE_ROOT/spawn-requests/; MAIN polls that
// queue (same cadence + atomic-rename archival as the hive router — reliability
// over latency, no fs.watch/dedup needed), spins up a FRESH ISOLATED worker via
// the shared spawnAgentCore, dispatches the objective through the standard inbox
// path, then watches each worker for a terminal `act:"done"` (success → release)
// or excessive idleness (reap). All teardown flows through teardownPty's
// safety-gate, so a worker's worktree is never auto-removed while it holds
// unintegrated work. Every terminal failure informs god WITH the Slack coords so
// god closes the Slack loop; the success path is the worker replying in-thread.

/** A spawn-request god drops into HIVE_ROOT/spawn-requests/<id>.json. god authors
 *  these directly; `objective` and `cwd` are the only required fields. */
export interface SpawnRequest {
  id?: string;
  objective?: string;
  command?: string;                                   // engine CLI; default = config.defaultCommand
  provider?: AgentProvider;                           // optional explicit provider
  model?: string;                                     // optional --model override (Claude)
  cwd?: string;                                        // repo the worker (and its worktree) runs in
  name?: string;                                       // display name
  slack?: { channel: string; thread_ts: string };     // reply target + where failures surface
  isolate?: boolean;                                   // default true (fresh worktree)
  tokenCap?: number;                                   // optional per-worker token cap (advisory P1)
  /** Card(s) this worker exists for (card 2009): archived when the last one closes. */
  cardId?: string;
  cards?: string[];
  // Appearance on the office floor. Both optional and both validated renderer-side
  // against the real cast and accent lists, so a bad value degrades to the default
  // rather than breaking the card.
  //
  // Naming a worker after a cast member ALREADY gets you their avatar: the floor
  // card infers it from the name. These two exist for the case that inference
  // cannot express, an agent called something else that should still look like a
  // particular character, and picking the accent instead of taking the one hashed
  // from the worker id.
  character?: string;
  accent?: string;
  /** Engines this task may run on, cheapest first, e.g. ["agy","codex","claude"]. Used
   *  only when neither `command` nor `provider` is set; see engineChoice.ts. */
  engines?: string[];
  /** easy | normal | hard (shared/difficulty.ts): hard tries `engines` strongest first,
   *  and the level sets the worker's effort. */
  difficulty?: Difficulty;
  /** WORK_KINDS (shared/workKind.ts): a reserved engine is
   *  dropped from `engines` unless this is one of its kinds. */
  kind?: WorkKind;
  /** Overrides the image-making-on-Claude refusal (engineChoice.ts imageMakingSpawnError). */
  kindReason?: string;
}

/** One line per temporary-worker start and end in HIVE_ROOT/engine-ledger.jsonl, so
 *  engine choices can be judged later against how the work went: which engine, why,
 *  what usage looked like, and whether the worker finished or was reaped. */
export function appendEngineLedger(event: Record<string, unknown>): void {
  const root = hive.root();
  if (!root) return;
  try {
    appendFileSync(join(root, 'engine-ledger.jsonl'), JSON.stringify({ ts: Date.now(), ...event }) + '\n', 'utf8');
    writeFileSync(join(root, 'engine-ledger-summary.md'), ledgerSummaryMarkdown(readEngineLedger(), Date.now()), 'utf8');
  } catch (e) { console.warn('[worker] engine ledger write failed:', e); }
}

export function readEngineLedger(): string {
  const root = hive.root();
  const p = root ? join(root, 'engine-ledger.jsonl') : '';
  try { return p && existsSync(p) ? readFileSync(p, 'utf8') : ''; } catch { return ''; }
}

/** Card 2235: the weekly engine ledger ask, written by Camp from the ledger and live readings. */
export function fileEngineLedgerAsk(): void {
  const now = Date.now();
  const cfg = readConfig();
  const table = getEngines(cfg);
  const ladder = KIND_ENGINES.code.map((id) => ({ id, provider: table[id]?.provider, model: table[id]?.model }));
  hive.fileEngineLedgerAsk(readEngineLedger(), now, { readings: engineReadings(now, cfg), ladder });
}

export function recordWorkerEnd(rec: WorkerRec): void {
  appendEngineLedger({
    kind: 'end', workerId: rec.workerId, outcome: rec.outcome ?? 'exited',
    durationMs: Date.now() - rec.spawnedAt, tokens: workerTokensUsed(rec.workerId), difficulty: rec.difficulty, effort: rec.effort
  });
}

/** The /quota panel pool each agy engine draws on (AgyPool.label). */
export const AGY_POOL: Partial<Record<EngineId, string>> = { agy: 'gem', 'agy-claude': 'claude' };

/** Each engine's usage windows with their lengths: Claude's 5h/7d, Codex's 5h/weekly, and
 *  agy's two pools (Gemini for `agy`, Claude and GPT for `agy-claude`). */
export function engineWindows(): Record<EngineId, Array<UsageWindow | undefined>> {
  const claude = readClaudeLimits();
  const codex = readCodexLimits();
  const sec = (b: { percent: number; resetsAt?: number; reset?: boolean } | undefined, lengthMs: number | undefined, sampleAtMs: number | undefined): UsageWindow | undefined =>
    b ? {
      percent: b.percent,
      ...(b.resetsAt !== undefined ? { resetsAtMs: b.resetsAt * 1000 } : {}),
      ...(lengthMs ? { lengthMs } : {}),
      ...(typeof sampleAtMs === 'number' && Number.isFinite(sampleAtMs) && !b.reset ? { sampleAtMs } : {})
    } : undefined;
  const codexLen = (b?: { windowMinutes: number }): number | undefined => (b ? b.windowMinutes * 60_000 : undefined);
  const quota = readAgyQuota();
  const agy = (engine: EngineId): Array<UsageWindow | undefined> => {
    const pool = quota?.pools.find((p) => p.label === AGY_POOL[engine]);
    return pool && quota ? agyPoolWindows(pool, quota.at).map((w) => (w ? { ...w, sampleAtMs: quota.at } : undefined)) : [];
  };
  return {
    // Claude's lengths come from the usage body's own keys, five_hour and seven_day.
    claude: [sec(claude?.fiveHour, FIVE_HOURS_MS, claude?.updatedAt), sec(claude?.sevenDay, SEVEN_DAYS_MS, claude?.updatedAt)],
    codex: [sec(codex?.fiveHour, codexLen(codex?.fiveHour), codex?.updatedAt), sec(codex?.weekly, codexLen(codex?.weekly), codex?.updatedAt)],
    agy: agy('agy'),
    'agy-claude': agy('agy-claude'),
    // Credits-metered (CreditsLedger), no subscription window.
    'agent-sdk': []
  };
}

/** Engines out of quota right now: a refusal in an agent's session log (limitHits) or
 *  a meter at 100% of a window that has not reset. */
export function exhaustedEngines(nowMs = Date.now(), windows = engineWindows()): ExhaustionMap {
  const map: ExhaustionMap = {};
  for (const [id, ex] of limitHits) noteExhaustion(map, id, Math.max(ex.untilMs, nowMs + 1), ex.source, nowMs);
  for (const id of Object.keys(windows) as EngineId[]) {
    const until = spentUntil(windows[id], nowMs);
    if (until !== undefined) noteExhaustion(map, id, until, `${id} meter at 100%`, nowMs);
  }
  for (const [id] of previouslyExhausted) {
    if (!map[id]) noteExhaustion(map, id, nowMs + 1, `${id} awaiting capacity restoration`, nowMs);
  }
  return map;
}
