// Agent spawn: jail wiring, spawnAgentCore, spawnAgentProcess (split out of index.ts by card 4500)
import { ipcMain, BrowserWindow, clipboard, dialog } from './electronBridge';
import { admitSpawn } from './spawnGate';
import type { Difficulty } from '../shared/difficulty';
import { codexSandboxLevelFor, applyCodexNetwork, applyCodexSandbox } from '../shared/codexSandbox';
import { hiveScratchRoot, mergeRepos, workerCwdRefusal } from './workspacePaths';
import { SDK_AGENT_SPAWN_REFUSAL, bossSpawnHoldFor, routeSdkAgentSpawn, sdkAgentSpawnDeps } from './agentSdkScheduler';
import { resultKickoff } from './bootResume';
import { type JailProfile, jailPlan, jailAvailable, installJailNet, jailLoopbackPorts, JAIL_PROXY_PORT, PROVIDER_NET_HOSTS, reportJailDeny, JAIL_NET_SOCK, isJailed, jailSupports, jailProviderEnv } from './agentJail';
import { bossLoopbackPorts, bossProxyHooks, bossJailOn, gitRemoteUrls, bossNetHosts, bossJailRefusal } from './bossJail';
import { JailRefusals, jailRefusalNotice } from './jailRefusals';
import { JailProxyRegistry, type JailProxyOptions, type JailProxyHandle, type JailProxyConfig, type JailProxyConnectFailInfo } from './jailProxy';
import { JailProxyHost } from './jailProxyHost';
import { spawn } from 'node:child_process';
import { readdirSync, existsSync, readFileSync, mkdirSync } from 'node:fs';
import { join, dirname, resolve, sep } from 'node:path';
import { homedir } from 'node:os';
import type { SpawnOptions } from './pty';
import { POOL_LAUNCH_ENV } from './poolStartupLifecycle';
import { residentCompactionDecision, isResidentAgent, shouldTriggerResidentCompaction, isLocalOnlyAgent, LOCAL_ENTRY, localOnlyRecipe, retiredLocalWorkerRefusal, localOnlyLaunchDecision, isLocalModel, localSpawnArgs, localProfileForAgent, localSpawnEnv } from './localEngine';
import { type AgentModelEntry, entryLabel } from '../shared/modelBalance';
import { readConfig, ensureAgyWorkspaceTrust, configPath, modelForRole, ensureClaudePermissionsAccepted } from './config';
import { expandTilde } from './fs';
import { isRepo, getBranch, addWorktree } from './git';
import { linkWorktreeDeps } from './worktreeDeps';
import { worktreeRoot } from './worktreeRoot';
import { projectBases } from './projects';
import type { AgentMeta } from './hive';
import { CardContextError } from './cardClone';
import { renameHold } from './agentRenameFiles';
import { providerKeyRef, backendKeyEnvFor, setBackendKey, BACKEND_KEY_ENV } from './backendKeys';
import { CreditsOnlyNotices, type EngineEntry, isCreditsOnly, sameEngine, creditsOnlySpawnCheck, CreditsOnlyRouteError, creditsOnlyClaudeEnv } from './creditsOnly';
import { bossPushScope } from './hooks';
import { liveTimings } from './timings';
import { seedSessionTranscript, resolveSessionCwd } from './transcript';
import { analytics, isRendererMessageSurface, type SpawnFailReason } from './analytics';
import * as integrations from './integrations';
import { INTEGRATION_TEMPLATES, secretRefFor, validateBaseUrl, resolveUpstreamUrl, buildAuthHeaders } from '../shared/integrations';
import { contextLaunch, launchOffSonnet, withSettingsEnv } from './workerLaunch';
import { openCards, type NudgeCard, isTerminalUserInput } from './todoNudge';
import { mailWakesAgent, tasksOf, putPickedFirst } from '../shared/dormantWake';
import { compactAtFor, PICHU_ID, PICHU_MODEL, PIKACHU_COMPACT_FLOOR_TOKENS, shouldCompactAfterDecision } from '../shared/bossLane';
import { claudeSessionCacheEnv } from '../shared/claudeCacheEnv';
import { reportSpawnOutcome, restoreDormancyAfterRefusedSpawn } from './spawnWiring';
import { type AgentProvider, inferAgentProvider, isClaudeProvider, providerPreset, installInfoForProvider, argsWithAutoModeFlag, nonInteractiveEnvForProvider } from '../shared/agentProvider';
import { chooseInstallRung, buildMissingCliScript } from './cliInstall';
import { beginInstall, installSettled } from './installWait';
import { nodeIsUsable, detectNodeVersion, resolveNodeInstaller } from './nodeInstall';
import { spawnRefusalReason, refusedGateResult } from './spawnGateResult';
import { settlePooledSpawn } from './poolWakeRetry';
import { armPoolStartupTimer, clearPoolStartupTimer, control, heldStarts, hive, hookServer, logPoolStartup, pendingInstallRelaunch, POOL_STARTUP_OBSERVATION_MS, poolStartupLifecycle, ptyManager, ptyToAgent, lastPtyOfAgent, restartPending, roster, sessionWork, spawns, spawnStallWatch, todoNudger, workerWake, launchPacer } from './mainBoot';
import { knowledge, memory, persist, syncKeepAwake, teardownPty, worktreeOrigins, worktreePaths, externalRestartQuitting } from './mainPty';
import { breakerToast, contextRule, emitContextTrigger, ptyForAgent, skillsResourceDir, syncDormancyWithRoster } from './mainBeats';
import { agentJobManager, explicitWakeDispatches, forCardOf, nextOpenCard, agySlugAtEffort, spawnEffort, spawnModelArg } from './mainIpc';
import { bootResume, checkRestartPending, doingCardIds, poolWakeError, poolWakeRetry } from './mainPool';
import { agentLiveModel, checkpointRestarts, confirmedModels, hardLaunchError, limitWaits, liveSessions, noSonnetFor, pendingSwitches } from './mainEngine';
import { parseModelTiers } from '../shared/modelTiers';
import { liveModelOf } from './mainLimits';
import { agentSdkScheduler, agentSdkWorker, creditsCardRunner, creditsLedger, sdkSpawnRefusalLogged } from './mainBrokers';
import { runAgentSdkBeat } from './mainServices';
import { bossCodexDraftPtys } from './mainNudges';
import { agentLabel, withAgentSessionName, withBossRemoteControl } from './agentSessionName';

// ─── IPC: pty lifecycle ─────────────────────────────────────────────────────
/** Codex stores its rollout transcripts under a PER-AGENT CODEX_HOME
 *  (<hive>/agents/<id>/.codex/sessions/<Y>/<M>/<D>/rollout-*-<sessionId>.jsonl).
 *  A NEWLY added agent gets an empty CODEX_HOME, so `codex resume <sid>` finds
 *  nothing and silently opens a BLANK session — which is exactly what the Add
 *  Agent "resume session" field looked like it was doing. Find the agent whose
 *  CODEX_HOME owns this rollout and RETURN that home so the resumed agent can be
 *  pointed at it (the rollout AND its state_5.sqlite index live there together). */
export function findCodexHomeForSession(sessionId: string, siblingsRoot: string): string | null {
  try {
    if (!sessionId || !/^[0-9a-fA-F][0-9a-fA-F-]{15,}$/.test(sessionId)) return null;
    let fallbackHome: string | null = null;
    // Walk each sibling agent's CODEX_HOME (<agent>/.codex) looking for the
    // rollout that owns this session. We RETURN that home rather than copy the
    // rollout out of it: Codex indexes sessions in its state_5.sqlite, so a lone
    // rollout file in a fresh home is invisible to `codex resume`. Pointing the
    // resumed agent at the OWNING home gives it the rollout AND the index.
    let agents: Array<{ name: string; isDirectory(): boolean }>;
    try {
      agents = readdirSync(siblingsRoot, { withFileTypes: true }) as unknown as Array<{ name: string; isDirectory(): boolean }>;
    } catch { return null; }
    for (const a of agents) {
      if (!a.isDirectory()) continue;
      const home = join(siblingsRoot, a.name, '.codex');
      const sessions = join(home, 'sessions');
      if (!existsSync(sessions)) continue;
      const stack = [sessions];
      let hasRollout = false;
      while (stack.length && !hasRollout) {
        const d = stack.pop() as string;
        let ents: Array<{ name: string; isDirectory(): boolean; isFile(): boolean }>;
        try {
          ents = readdirSync(d, { withFileTypes: true }) as unknown as Array<{ name: string; isDirectory(): boolean; isFile(): boolean }>;
        } catch { continue; }
        for (const e of ents) {
          const pth = join(d, e.name);
          if (e.isDirectory()) stack.push(pth);
          else if (e.isFile() && e.name.endsWith('.jsonl') && e.name.includes(sessionId)) { hasRollout = true; break; }
        }
      }
      if (!hasRollout) continue;
      // Prefer the home whose Codex state DB actually INDEXES this session — a
      // fresh/seeded home may carry only a stray rollout copy (no index), which
      // `codex resume` can't open. Match the id as raw bytes in state_5.sqlite
      // (+ its WAL). Homes with the rollout but no index are a last-resort fallback.
      const idBuf = Buffer.from(sessionId);
      let indexed = false;
      for (const db of ['state_5.sqlite', 'state_5.sqlite-wal']) {
        try { if (readFileSync(join(home, db)).includes(idBuf)) { indexed = true; break; } } catch { /* no db */ }
      }
      if (indexed) return home;
      if (!fallbackHome) fallbackHome = home;
    }
    return fallbackHome;
  } catch (e) {
    console.error('[resume] findCodexHomeForSession failed:', e);
    return null;
  }
}

/** Spawn options shared by the `pty:spawn` IPC handler and the god-triggered
 *  ephemeral-worker watcher. */
export type AgentSpawnOptions = SpawnOptions & { userStart?: boolean; hive?: AgentMeta; isolate?: boolean; difficulty?: Difficulty; resume?: boolean; requireResume?: boolean; resumeSessionId?: string; provider?: AgentProvider; noAutoInstall?: boolean; poolClaimId?: string };

/** Map a `ptyManager.spawn` failure string to the closed `agent_spawn_failed.reason`
 *  enum (analytics.ts). The two known strings come from PtyManager.spawn; anything
 *  else is a generic `spawn_error`. The raw message never leaves the machine — only
 *  the enum value does, per TELEMETRY.md. */
export function spawnFailReason(error?: string): SpawnFailReason {
  if (error?.startsWith('cwd does not exist')) return 'cwd_missing';
  if (error?.includes('already exists')) return 'already_running';
  return 'spawn_error';
}

let endAgentSessionImpl: (agentId: string) => void = () => {};
/** Stop an agent's pty process and close its tab (archive_agent endSession). */
export function endAgentSession(agentId: string): void { endAgentSessionImpl(agentId); }

/** Load-time steps of index.ts, run in their original order (index.ts calls installSpawn). */
export function installSpawn(): void {

  ipcMain.handle('pty:spawn', async (evt, opts: AgentSpawnOptions) => {
    if (!opts || typeof opts.id !== 'string' || typeof opts.cwd !== 'string' || typeof opts.command !== 'string') {
      return { ok: false, error: 'invalid SpawnOptions' };
    }
    // Record the spawning window as the PTY's owner so its output routes ONLY back
    // to that floor, then run the shared spawn core.
    const owner = BrowserWindow.fromWebContents(evt.sender)?.webContents ?? null;
    return spawnAgentCore(opts, owner);
  });
  jailRefusals = new JailRefusals();
  jailProxies = new JailProxyRegistry();
  jailProxyHost = new JailProxyHost({
    script: join(__dirname, 'jailProxyChild.js'),
    log: (row) => hive.appendLog({ ...row }),
    // A child that died young took its proxies with it; start them again so a jailed session never keeps a dead proxy.sock.
    onLost: (socks) => {
      void jailProxies.restartBySocks(socks, openAgentJailProxy).then((ids) => {
        for (const agentId of ids) hive.appendLog({ kind: 'jail-proxy-restart', agentId, reason: 'proxy child died' });
      }).catch(() => { /* best-effort: a failed restart leaves the entry for the stall ladder */ });
    }
  });
  creditsNotices = new CreditsOnlyNotices();
  ipcMain.handle('pty:installSettled', (_evt, id: string) => installSettled(String(id)));
  ipcMain.handle('pty:write', (_evt, id: string, data: string, byCamp?: boolean) => {
    if (typeof id !== 'string' || typeof data !== 'string') return { ok: false, error: 'invalid args' };
    const agentId = ptyToAgent.get(id);
    todoNudger.noteInput(agentId, data);
    const result = byCamp ? ptyManager.write(id, data) : ptyManager.writeKeys(id, data);
    if (result.ok && agentId && liveSessions.get(agentId)?.provider === 'codex'
        && hive.isGod(agentId) && data && isTerminalUserInput(data)) {
      // A Stop or renderer reload can arrive while someone is still typing.
      // Keep only the fact that input is pending, and never edit the draft.
      if (data === '\r' || data === '\n' || data === '\x15') bossCodexDraftPtys.delete(id);
      else bossCodexDraftPtys.add(id);
    }
    return result;
  });
  ipcMain.handle('pty:resize', (_evt, id: string, cols: number, rows: number) => {
    if (typeof id !== 'string' || typeof cols !== 'number' || typeof rows !== 'number') return { ok: false, error: 'invalid args' };
    return ptyManager.resize(id, cols, rows);
  });
  ipcMain.handle('pty:redraw', (_evt, id: string) => {
    if (typeof id !== 'string') return { ok: false, error: 'invalid id' };
    return ptyManager.redraw(id);
  });
  ipcMain.handle('pty:kill', (_evt, id: string) => {
    if (typeof id !== 'string') return { ok: false, error: 'invalid id' };
    // A launch still waiting its turn has no process yet.
    return launchPacer.cancel(id) ? { ok: true } : killPtySession(id);
  });
  ipcMain.handle('pty:list', () => ptyManager.list());
  /** Stop a pty's process and tear down its tab; shared by pty:kill and archive_agent endSession. */
  function killPtySession(id: string): { ok: boolean; error?: string } {
    const agentId = ptyToAgent.get(id);
    if (agentId) {
      try { agentJobManager.markSessionEnded(agentId); } catch { /* best-effort */ }
    }
    // Kill the process, then run the shared lifecycle teardown (archive the agent,
    // remove its isolated worktree, drop the maps). teardownPty is idempotent, so
    // node-pty firing onExit once the child actually dies is a harmless no-op.
    const res = ptyManager.kill(id, { caller: 'spawn:replace', reason: 'respawn replaces the previous pty' });
    teardownPty(id, { caller: 'pty:kill', reason: 'pty:kill requested' });
    return res;
  }
  endAgentSessionImpl = (agentId) => { for (const [ptyId, a] of [...ptyToAgent]) if (a === agentId) killPtySession(ptyId); };

  // ─── IPC: analytics (the ONE renderer-facing seam) ──────────────────────────
  /** Count one human-sent message (TELEMETRY.md → `message_sent`). A COUNT, and
   *  nothing else: this channel takes no text, no length and no id, so there is
   *  no shape in which message content could cross it.
   *
   *  This is the only analytics event the renderer can cause. It exists because
   *  two of the four send surfaces — a line typed into the agent's terminal, and
   *  the queue composer — are submits main cannot observe: the `pty:write` handler
   *  above fires on EVERY KEYSTROKE, so counting there would produce a keystroke
   *  meter, not a message count. `steer` and `hive` are counted at their own IPC
   *  handlers in this file and are rejected here (isRendererMessageSurface) so
   *  they can never be counted twice. The event name is fixed here, not passed
   *  in: the renderer chooses a surface, never an event. */
  ipcMain.on('perf:lag', (_evt, r: unknown) => {
    if (!r || typeof r !== 'object') return;
    const { kind, what, waitMs, handleMs, ms } = r as Record<string, unknown>;
    if (kind !== 'input-lag' && kind !== 'renderer-longtask') return;
    const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : undefined);
    hive.appendLog({ kind, what: typeof what === 'string' ? what.slice(0, 40) : undefined, waitMs: num(waitMs), handleMs: num(handleMs), ms: num(ms) });
  });

  ipcMain.handle('analytics:messageSent', (_evt, surface: unknown) => {
    if (!isRendererMessageSurface(surface)) return { ok: false };
    analytics.trackMessageSent(surface);
    return { ok: true };
  });

  // Resolve a pasted Claude session id to the cwd it originally ran in, so the Add
  // Agent dialog can auto-fill the folder for a resume (#2 zero-step resume). Reads
  // the cwd from a transcript record; null when the id is invalid/unknown.
  ipcMain.handle('session:resolveCwd', (_evt, sessionId: unknown) =>
    (typeof sessionId === 'string' ? resolveSessionCwd(sessionId) : null));

  // ─── IPC: clipboard ─────────────────────────────────────────────────────────
  ipcMain.handle('app:copyToClipboard', (_evt, text: unknown) => {
    if (typeof text !== 'string') return { ok: false, error: 'invalid text' };
    try { clipboard.writeText(text); return { ok: true }; }
    catch (e) { return { ok: false, error: e instanceof Error ? e.message : String(e) }; }
  });
  ipcMain.handle('app:readClipboard', () => {
    try { return clipboard.readText(); } catch { return ''; }
  });
  // Same read, SYNCHRONOUS, for the terminal's paste shortcut.
  //
  // Dictation tools (muesli.works, Wispr Flow, …) type by stashing the user's
  // clipboard, writing the transcript, sending the paste key, then restoring the
  // old clipboard immediately. An `invoke` read returns a tick or two later — by
  // which point the restore has already landed and we paste the PREVIOUS text.
  // A `sendSync` read completes inside the keydown handler, before the tool gets
  // a chance to put the old contents back.
  // app:readClipboardSync lives in mainLocalIpc (sync IPC stays in Electron main).
  // NOTE: the terminal theme is mirrored into each agent's per-session Claude
  // settings at spawn (hive.ensureAgent theme option) — deliberately NOT via
  // `claude config set -g theme`, which would also restyle the user's own
  // Claude sessions outside the app.

  // ─── IPC: folder picker ─────────────────────────────────────────────────────
  ipcMain.handle('dialog:chooseFolder', async (evt) => {
    const win = BrowserWindow.fromWebContents(evt.sender);
    if (!win) return { ok: false as const, error: 'no window' };
    const res = await dialog.showOpenDialog(win, {
      properties: ['openDirectory', 'createDirectory'],
      title: 'Pick a folder'
    });
    if (res.canceled || res.filePaths.length === 0) return { ok: false as const, error: 'cancelled' };
    return { ok: true as const, path: res.filePaths[0] };
  });

  // ─── IPC: Terminal.app at a folder ──────────────────────────────────────────
  ipcMain.handle('terminal:openAtFolder', async (_evt, cwd: unknown) => {
    if (typeof cwd !== 'string' || cwd.length === 0) return { ok: false, error: 'invalid cwd' };
    return new Promise<{ ok: boolean; error?: string }>((resolve) => {
      const p = spawn('open', ['-a', 'Terminal', cwd]);
      let err = '';
      p.stderr.on('data', (d) => { err += d.toString(); });
      p.on('error', (e) => resolve({ ok: false, error: e.message }));
      p.on('close', (code) => {
        if (code === 0) resolve({ ok: true });
        else resolve({ ok: false, error: err.trim() || `open exited ${code}` });
      });
    });
  });

  // ─── IPC: integrations (Phase 2 registry — backend for Ryan's Settings UI) ────
  // Records are metadata only (config-backed); secrets are encrypted at rest and NEVER
  // returned over IPC. `list` redacts secretRef to a `hasSecret` boolean.
  ipcMain.handle('integrations:list', () => integrations.listRecordsRedacted());
  ipcMain.handle('integrations:templates', () => INTEGRATION_TEMPLATES);
  ipcMain.handle('integrations:upsert', (_evt, record: unknown) => integrations.upsertRecord(record));
  ipcMain.handle('integrations:setSecret', (_evt, payload: unknown) => {
    const p = (payload ?? {}) as { id?: unknown; secret?: unknown };
    if (typeof p.id !== 'string' || !p.id) return { ok: false, error: 'id required' };
    if (typeof p.secret !== 'string' || !p.secret) return { ok: false, error: 'secret required' };
    return integrations.setSecret(secretRefFor(p.id), p.secret);
  });
  ipcMain.handle('integrations:remove', (_evt, payload: unknown) => {
    const p = (payload ?? {}) as { id?: unknown };
    if (typeof p.id !== 'string' || !p.id) return { ok: false, error: 'id required' };
    return integrations.removeRecord(p.id);
  });
  // ─── IPC: per-CLI-provider BYOK keys (write-only) ────────────────────────────
  // API keys for the backend model-providers the non-Claude CLIs use are stored
  // WRITE-ONLY under `apikey:<backend>` in the same encrypted broker. The renderer
  // can SET a key and ASK whether one is set (boolean) — it can never read the
  // plaintext back. Keys are materialized MAIN-ONLY at spawn (spawnAgentCore). Base
  // URLs are non-secret and ride HarnessConfig.providerBaseUrls (normal config save).
  ipcMain.handle('credits:line', () => creditsLedger.line());
  ipcMain.handle('credits:setAnchor', (_evt, p: { balanceUsd?: unknown; expiresOn?: unknown }) =>
    creditsLedger.setAnchor(Number(p?.balanceUsd), typeof p?.expiresOn === 'string' ? p.expiresOn : undefined));
  ipcMain.handle('creditsCard:run', (_evt, req: unknown) => creditsCardRunner.run(req));
  ipcMain.handle('creditsCard:status', (_evt, cardId?: unknown) =>
    typeof cardId === 'string' && cardId.trim() ? creditsCardRunner.status(cardId.trim()) : creditsCardRunner.allStatuses());
  ipcMain.handle('providerKey:set', (_evt, payload: unknown) => {
    const p = (payload ?? {}) as { backend?: unknown; key?: unknown };
    if (typeof p.backend !== 'string') return { ok: false, error: 'unknown backend' };
    if (typeof p.key !== 'string') return { ok: false, error: 'key required' };
    return setBackendKey(integrations.setSecret, p.backend, p.key);
  });
  ipcMain.handle('providerKey:has', (_evt, backend: unknown) =>
    typeof backend === 'string' ? integrations.hasSecret(providerKeyRef(backend)) : false);
  ipcMain.handle('providerKey:clear', (_evt, backend: unknown) => {
    if (typeof backend !== 'string' || !(backend in BACKEND_KEY_ENV)) return { ok: false, error: 'unknown backend' };
    try { integrations.deleteSecret(providerKeyRef(backend)); return { ok: true }; }
    catch (e) { return { ok: false, error: e instanceof Error ? e.message : String(e) }; }
  });
  // Probe an integration's reachability through the broker's own auth path (admin-only;
  // runs in main, so the secret is used but never returned — only the upstream status).
  ipcMain.handle('integrations:test', async (_evt, payload: unknown) => {
    const p = (payload ?? {}) as { id?: unknown; path?: unknown };
    if (typeof p.id !== 'string' || !p.id) return { ok: false, error: 'id required' };
    const rec = integrations.getRecord(p.id);
    if (!rec) return { ok: false, error: 'unknown integration' };
    const probe = validateBaseUrl(rec.baseUrl);
    if (!probe.ok) return { ok: false, error: probe.error };
    // Confine the probe path through the SAME gate as the worker forward() path, so an
    // absolute URL / backslash-host / traversal in p.path can't override the origin and
    // exfiltrate the secret to an attacker host. Resolve (and reject) BEFORE the secret
    // is ever materialized, so a bad path never even decrypts it.
    const target = resolveUpstreamUrl(rec.baseUrl, typeof p.path === 'string' ? p.path : '');
    if (!target) return { ok: false, error: 'path escapes the integration baseUrl', code: 'bad_request' };
    const secret = integrations.getSecret(rec.secretRef);
    const headers = buildAuthHeaders(rec.authType, rec.authHeader, secret);
    try {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 15_000);
      const r = await fetch(target, { method: 'GET', headers, redirect: 'manual', signal: ac.signal });
      clearTimeout(timer);
      return { ok: r.ok, status: r.status };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  });
}

/** Core agent-spawn logic — provider inference, the missing-CLI installer
 *  short-circuit, git-worktree isolation, hive provisioning, model/resume flags,
 *  and the final PTY spawn. Extracted VERBATIM from the `pty:spawn` IPC handler so
 *  it can ALSO be invoked by the god-triggered ephemeral-worker watcher (which has
 *  no renderer `evt`). `owner` is the window that should receive this PTY's output
 *  (null → the primary window). Behavior-identical to the prior inline handler. */
/** The bubblewrap jail for a sandboxed agent (main/agentJail.ts); the Boss takes profile 'boss' (card 2449),
 *  the merge reviewer profile 'reviewer' with no registry extra folder (card 2932). */
export function agentJail(id: string, provider: string, cwd: string, localOnly: boolean, profile: JailProfile = 'worker', extra: string[] = []): ReturnType<typeof jailPlan> {
  const root = hive.root();
  if (!root) return { ok: false, error: 'the hive is off' };
  if (!jailAvailable()) return { ok: false, error: 'bubblewrap (/usr/bin/bwrap) is not available' };
  const scratchRoot = hiveScratchRoot();
  try { mkdirSync(join(scratchRoot, id), { recursive: true }); } catch { /* jailPlan reports it */ }
  const extraWritable = [
    ...(profile === 'reviewer' ? [] : (hive.workspaceOf(id)?.extraDirs ?? []).map(expandTilde)),
    ...[memory.env().MEMPALACE_PALACE_PATH].filter((p): p is string => !!p),
    ...extra
  ];
  // Outside the agent's own (writable) scratch folder, so the jail cannot swap the socket.
  const netDir = join(scratchRoot, '.jail-net', id);
  try { mkdirSync(netDir, { recursive: true }); installJailNet(netDir); } catch (e) { return { ok: false, error: `could not prepare the jail network: ${String(e)}` }; }
  const boss = profile === 'boss';
  const cfg = readConfig();
  // The Boss reaches Camp's OTLP collector only; config jailLoopbackPorts is for workers.
  const loopbackPorts = boss ? (localOnly ? [] : bossLoopbackPorts(hive.otelEndpoint()))
    : jailLoopbackPorts(cfg.jailLoopbackPorts, provider, hive.otelEndpoint(), localOnly);
  const net = {
    dir: netDir,
    node: join(root, 'bin', 'hive-node'),
    proxyPort: JAIL_PROXY_PORT,
    loopbackPorts,
    privateRelay: true,
    localInference: localOnly
  };
  const merge = Object.values(mergeRepos(root));
  return jailPlan({
    provider, agentId: id, home: homedir(), agentDir: join(root, 'agents', id), hiveRoot: root, scratchRoot, cwd, extraWritable,
    runtimeDirs: [dirname(process.execPath)], net,
    mainTrees: boss ? [...new Set([...merge, ...bossPushScope(root, cfg).repos.map(expandTilde)])] : merge,
    runtimeDir: userRuntimeDir(),
    role: hive.registry().agents[id]?.role,
    unityEditorRoot: cfg.unityEditorRoot,
    // Card 3986: a worker cannot move a project's base branch; only the merge tool, outside the jail, does.
    ...(profile === 'worker' ? { baseRefs: projectBases(root) } : {}),
    ...(profile !== 'worker' ? { profile } : {})
  });
}

/** The user's runtime dir (/run/user/<uid>), whose cc-usage folder every jail keeps. */
export function userRuntimeDir(): string | undefined {
  return process.env.XDG_RUNTIME_DIR || (process.getuid ? `/run/user/${process.getuid()}` : undefined);
}

/** Jail refusals by agent id, shown on the fleet row (fleet.json `jailRefused`). */
export let jailRefusals!: JailRefusals;

/** A provider the jail cannot run will fail every retry: block the agent's next card and
 *  tell the Boss once, and wakeModeFor holds automatic wakes until something changes. */
export function refuseUnjailableProvider(agentId: string, name: string | undefined, provider: string): { ok: false; error: string } {
  const error = `the agent sandbox does not support provider "${provider}" yet`;
  console.error(`[agentJail] refusing to spawn ${agentId}: ${error}`);
  hive.appendLog({ kind: 'agent-jail-refused', agentId, error, permanent: true });
  const card = forCardOf(agentId)?.id;
  const at = Date.now();
  if (jailRefusals.refused(agentId, error, at, { permanent: true, card }).notify) {
    if (card) {
      try {
        hive.patchTask(card, { status: 'blocked' });
        hive.appendCardNote(card, `harness: ${error}, and no engine on this card's ladder can run in the sandbox; blocked, Boss mailed`);
      } catch (e) { console.error('[agentJail] could not block card', card, e); }
    }
    const notice = jailRefusalNotice(name ?? agentId, agentId, error, card);
    try { hive.send({ to: 'boss', act: 'inform', subject: notice.subject, body: notice.body, requires_reply: false }, 'harness'); } catch (e) { console.error('[agentJail] notify failed:', e); }
  }
  return { ok: false, error: `Agent sandbox: ${error}` };
}

/** Host proxies for jailed agents' network namespaces, by agent id. */
export let jailProxies!: JailProxyRegistry;

export function agentInferenceInFlight(agentId: string): boolean {
  return jailProxies.inFlight(agentId) > 0;
}

export function canCompactAgent(agentId: string): boolean {
  return residentCompactionDecision({
    resident: isResidentAgent(readConfig(), agentId),
    canCompact: todoNudger.canCompact(agentId),
    inferenceInFlight: agentInferenceInFlight(agentId),
    switching: pendingSwitches.has(agentId) || checkpointRestarts.has(agentId)
  });
}

export function maybeTriggerResidentCompaction(agentId: string): void {
  const cfg = readConfig();
  if (!isResidentAgent(cfg, agentId)) return;
  const rule = contextRule('compact');
  const ctx = hookServer.contextFor(agentId);
  if (shouldTriggerResidentCompaction({
    resident: true,
    canCompact: todoNudger.canCompact(agentId),
    inferenceInFlight: agentInferenceInFlight(agentId),
    switching: pendingSwitches.has(agentId) || checkpointRestarts.has(agentId),
    contextTokens: ctx?.tokens,
    contextLimit: ctx?.limit,
    model: agentLiveModel(agentId) ?? liveModelOf(agentId),
    localOnly: isLocalOnlyAgent(cfg, agentId),
    rule
  })) {
    emitContextTrigger('compact', rule, agentId);
  }
}

/** Pikachu compacts once its turn has settled a decision and nothing is waiting, so a finished
 *  decision's context is summarised instead of carried into the next one. */
export function maybeCompactBossAfterDecision(agentId: string): void {
  if (!hive.isGod(agentId) || !isClaudeProvider(liveSessions.get(agentId)?.provider ?? 'claude')) return;
  const due = shouldCompactAfterDecision({
    decisionsSinceCompact: hive.bossDecisionsSinceCompact,
    inboxPending: hive.inboxBacklog(agentId),
    contextTokens: hookServer.contextFor(agentId)?.tokens,
    canCompact: todoNudger.canCompact(agentId) && !agentInferenceInFlight(agentId) && !pendingSwitches.has(agentId) && !checkpointRestarts.has(agentId)
  });
  if (!due) return;
  hive.bossDecisionsSinceCompact = 0;
  emitContextTrigger('compact', { ...contextRule('compact'), enabled: true, bossMinContextTokens: PIKACHU_COMPACT_FLOOR_TOKENS }, agentId);
}

/** The jail proxies run in their own process, so a main-thread stall cannot cut a jailed agent's stream. */
export let jailProxyHost!: JailProxyHost;
export const startJailProxy = (o: JailProxyOptions): Promise<JailProxyHandle> => jailProxyHost.startJail(o);
export const startLocalInferenceProxy = (sock: string): Promise<JailProxyHandle> => jailProxyHost.startLocal(sock);

export function openAgentJailProxy(id: string, cfg: JailProxyConfig): Promise<JailProxyHandle> {
  if (cfg.localOnly) return startLocalInferenceProxy(cfg.sock);
  const onConnectFail = (info: JailProxyConnectFailInfo): void => {
    hive.appendLog({
      kind: 'jail-proxy-connect-fail',
      agentId: id,
      host: info.host,
      port: info.port,
      reason: info.reason,
      durationMs: info.durationMs,
      line: info.line
    });
  };
  // The Boss's own list only: no card grant, no netAllowDefault (card 2449).
  if (id === hive.registry().godId) {
    return startJailProxy({
      sock: cfg.sock,
      loopbackPorts: cfg.loopbackPorts,
      ...bossProxyHooks({
        agentId: id,
        provider: cfg.provider,
        hosts: () => bossAllowList(cfg.provider),
        command: () => hookServer.inFlightCommand(id),
        log: (e) => hive.appendLog({ ...e })
      }),
      onConnectFail
    });
  }
  return startJailProxy({
    sock: cfg.sock,
    allow: () => [...(PROVIDER_NET_HOSTS[cfg.provider] ?? []), ...hookServer.jailAllow(id).allow],
    loopbackPorts: cfg.loopbackPorts,
    onDeny: (host, details) => {
      const { taskId } = hookServer.jailAllow(id);
      reportJailDeny(cfg.provider, host, {
        log: (e) => hive.appendLog({ kind: 'net-deny', agentId: id, tool: 'jail-proxy', ...e, taskId })
      }, details);
    },
    onConnectFail
  });
}

export async function startAgentJailProxy(id: string, ptyId: string, provider: string, netDir: string, loopbackPorts: number[], localOnly = false): Promise<string | null> {
  const sock = join(netDir, JAIL_NET_SOCK);
  return jailProxies.start(id, { ptyId, sock, provider, netDir, loopbackPorts, localOnly }, (cfg) => openAgentJailProxy(id, cfg));
}

export async function restartAgentJailProxy(id: string, expectedPtyId?: string): Promise<string | null> {
  return jailProxies.restart(id, (cfg) => openAgentJailProxy(id, cfg), expectedPtyId);
}

/** Whether an agent spawns in the jail: a listed worker, the reviewer (card 2932), or the Boss while its jail is on (card 2449). */
export function spawnsJailed(cfg: ReturnType<typeof readConfig>, agentId: string): boolean {
  return isJailed(cfg, agentId, hive.isReviewerAgent?.(agentId) ? agentId : hive.reviewerId()) || (agentId === hive.registry().godId && bossJailOn(cfg));
}

/** Push remotes are re-read at most this often; a Lime bossNetAllow edit applies on the next request. */
export const BOSS_PUSH_REMOTES_TTL_MS = 60_000;
export let bossPushRemotes: { at: number; remotes: string[]; owners: string[] } | null = null;

/** The Boss jail allowlist (bossJail.ts), read per proxy request. */
export function bossAllowList(provider: string): string[] {
  const cfg = readConfig();
  const now = Date.now();
  if (!bossPushRemotes || now - bossPushRemotes.at >= BOSS_PUSH_REMOTES_TTL_MS) {
    const root = hive.root();
    const scope = root ? bossPushScope(root, cfg) : { repos: [], owners: [] };
    bossPushRemotes = { at: now, remotes: scope.repos.map(expandTilde).flatMap(gitRemoteUrls), owners: scope.owners };
  }
  return bossNetHosts({ provider, remotes: bossPushRemotes.remotes, owners: bossPushRemotes.owners, extra: cfg.bossNetAllow });
}

/** Jail one agent's spawn, or refuse it. A listed worker or a local-only agent gets the worker
 *  jail; the Boss always gets its own profile (card 2449) unless Lime set bossJailEmergencyOff,
 *  and is refused, never started unjailed, when that jail cannot be built. Null: go on. */
export async function applyAgentJail(opts: AgentSpawnOptions, provider: string, localOnly: boolean): Promise<{ ok: false; error: string } | null> {
  opts.jail = undefined;
  if (!opts.hive) return null;
  const agentId = opts.hive.id;
  if (opts.hive.isGod) {
    if (!bossJailOn(readConfig())) {
      console.error('[agentJail] the Boss starts unjailed: bossJailEmergencyOff is true in config.json');
      hive.appendLog({ kind: 'boss-jail-off', agentId });
      return null;
    }
    const refuse = (why: string): { ok: false; error: string } => {
      const error = bossJailRefusal(why);
      console.error(`[agentJail] refusing to spawn the Boss: ${error}`);
      hive.appendLog({ kind: 'boss-jail-refused', agentId, error: why });
      jailRefusals.refused(agentId, why, Date.now());
      return { ok: false, error };
    };
    if (!jailSupports(provider)) return refuse(`the sandbox does not support provider "${provider}" yet`);
    const jail = agentJail(agentId, provider, opts.cwd, localOnly, 'boss');
    if (!jail.ok) return refuse(jail.error);
    if (!jail.plan.net) return refuse('the Boss plan has no network namespace');
    const err = await startAgentJailProxy(agentId, opts.id, provider, jail.plan.net.dir, jail.plan.net.loopbackPorts, localOnly);
    if (err) return refuse(err);
    opts.jail = jail.plan;
    const live = liveSessions.get(agentId);
    if (live) live.jail = jail.plan;
    return null;
  }
  // The merge reviewer is always jailed read-only, listed in sandboxedAgents or not (card 2932).
  const reviewer = hive.isReviewerAgent?.(agentId) === true || agentId === hive.reviewerId();
  if (!localOnly && !reviewer && !isJailed(readConfig(), agentId)) return null;
  if (!jailSupports(provider)) return refuseUnjailableProvider(agentId, opts.hive.name, provider);
  const jail = agentJail(agentId, provider, opts.cwd, localOnly, reviewer ? 'reviewer' : 'worker');
  if (!jail.ok) {
    console.error(`[agentJail] refusing to spawn ${agentId}: ${jail.error}`);
    hive.appendLog({ kind: 'agent-jail-refused', agentId, error: jail.error });
    jailRefusals.refused(agentId, jail.error, Date.now());
    return { ok: false, error: `Agent sandbox: ${jail.error}` };
  }
  if (jail.plan.net) {
    const err = await startAgentJailProxy(agentId, opts.id, provider, jail.plan.net.dir, jail.plan.net.loopbackPorts, localOnly);
    if (err) {
      console.error(`[agentJail] refusing to spawn ${agentId}: ${err}`);
      hive.appendLog({ kind: 'agent-jail-refused', agentId, error: err });
      jailRefusals.refused(agentId, err, Date.now());
      return { ok: false, error: `Agent sandbox: ${err}` };
    }
  }
  opts.jail = jail.plan;
  const liveSession = liveSessions.get(agentId);
  if (liveSession) liveSession.jail = jail.plan;
  return null;
}

/** Only the PTY that started the proxy stops it, so a late exit of a replaced PTY
 *  never cuts off its successor's network. */
export function stopAgentJailProxy(id: string, ptyId: string): void {
  jailProxies.stop(id, ptyId);
}

export type AgentSpawnResult = { ok: boolean; held?: boolean; error?: string; refusalCode?: string; cwd?: string; worktreePath?: string; resumeNotFound?: boolean; resumed?: boolean; seedPrompt?: string; kickoff?: string; startDelivered?: boolean; engine?: AgentModelEntry };

/** The hold lifted: re-issue every start it refused, unless the agent is up by now. */
export function replayHeldStarts(): void {
  for (const h of heldStarts.take((w) => !w.isDestroyed())) {
    const id = h.opts.hive?.id;
    if (id && ptyForAgent(id)) continue;
    void spawnAgentCore(h.opts, h.owner).catch((e) => console.error('[restart-hold] replay failed:', e));
  }
}

/** The one spawn-refused log site: a refusal repeated for the same agent and reason logs once (card 1887). */
export function logSpawnRefusal(agentId: string, reason: string): void {
  // The SDK-agent refusal already wrote its own row in routeSdkAgentSpawn.
  spawnStallWatch.refusedSpawn(agentId, reason, { audited: reason === SDK_AGENT_SPAWN_REFUSAL });
}

/** The single door every agent spawn comes through; counted in flight for the restart checks. */
export async function spawnAgentCore(opts: AgentSpawnOptions, owner: Electron.WebContents | null): Promise<AgentSpawnResult> {
  // Every refused pooled spawn, whatever the path, releases its claim; a started one clears its hold (card 1898).
  // In flight from entry (before a PTY exists) so restart_agent can tell a slow spawn from none (card 803).
  const flightId = opts.hive?.id;
  const endFlight = flightId ? spawnStallWatch.spawnBegan(flightId) : () => {};
  let res: AgentSpawnResult;
  try { res = await settlePooledSpawn(poolWakeRetry, opts, () => spawnAgentCoreRaw(opts, owner)); }
  finally { endFlight(); }
  // A refusal the inner sites already logged is suppressed here by the same once-per-reason limit: one row per refusal.
  const refusedId = opts.hive?.id ?? opts.id;
  if (!res.ok) { const why = spawnRefusalReason(res); if (refusedId && why) logSpawnRefusal(refusedId, why); return res; }
  const id = opts.hive?.id;
  if (id) {
    // The refusal is logged above; this reports only an accepted spawn (lime/local's PTY and SessionStart gates).
    reportSpawnOutcome(spawnStallWatch, {
      id, ok: true, hasPty: !!ptyForAgent(id), provider: hive.agentProvider?.(id) ?? opts.provider ?? 'claude', agentSpawnId: opts.id,
      cardId: () => (nextOpenCard(id) as { id?: string } | undefined)?.id ?? '', spawnStallMs: () => liveTimings().spawnStallMs ?? 3 * 60_000
    });
  }
  return res;
}

/** The counted door: every spawn that reaches the process, and every refusal before it, passes here. */
export async function spawnAgentCoreRaw(opts: AgentSpawnOptions, owner: Electron.WebContents | null): Promise<AgentSpawnResult> {
  if (externalRestartQuitting) return { ok: false, error: 'Camp is restarting.' };
  if (opts.hive) explicitWakeDispatches.delete(opts.hive.id);
  const staleWake = poolWakeError(opts);
  if (staleWake) return { ok: false, error: staleWake.reason, refusalCode: staleWake.code };
  // Two Boss sessions must not share the inbox: a PTY Boss waits while its headless SDK wake runs.
  const bossId = hive.registry().godId;
  const gate = admitSpawn(opts, owner, {
    state: () => restartPending.state(),
    hasMail: (id) => hive.inbox(id).some(mailWakesAgent),
    cards: (id) => openCards(id, tasksOf(hive.tasks()) as NudgeCard[]),
    begin: (key) => spawns.begin(key),
    held: heldStarts,
    bossHold: bossSpawnHoldFor(bossId, (id) => agentSdkWorker.isActive(id))
  });
  if (!gate.release) return refusedGateResult(gate, opts.hive?.id, bossId, (row) => hive.appendLog(row));
  const release = gate.release;
  let sdkRouted = false;
  try {
    // Claude and Codex sessions start a camp server, whose tool list frees the next launch.
    const provider = hive.agentProvider?.(opts.hive?.id ?? '') ?? opts.provider ?? 'claude';
    const pacedId = opts.hive && hive.enabled?.() && (isClaudeProvider(provider as AgentProvider) || provider === 'codex') ? opts.hive.id : undefined;
    let late: AgentSpawnResult | undefined;
    const result = !pacedId ? await spawnAgentProcess(opts, owner) : await launchPacer.run(pacedId, opts.id, async () => {
      // The wait can take minutes, so a pooled wake is checked again before it starts.
      const stale = externalRestartQuitting ? { reason: 'Camp is restarting.' } : poolWakeError(opts);
      if (stale) return (late = { ok: false, error: stale.reason, ...('code' in stale ? { refusalCode: stale.code } : {}) });
      return spawnAgentProcess(opts, owner);
    });
    if (!result) return { ok: false, error: 'The launch was cancelled while it waited its turn.' };
    if (result === late) return result;
    sdkRouted = !result.ok && result.error === SDK_AGENT_SPAWN_REFUSAL;
    // A boot resume whose spawn never came up falls back like an engine exit.
    if (!result.ok && opts.hive) void bootResume.noteExit(opts.hive.id);
    // The session is up and its fresh start names the agent's first open card: that card is doing now.
    if (result.ok && opts.hive) {
      control.sessionStarted(opts.hive.id, sessionWork(opts.hive.id));
      hive.startedSessionOn(opts.hive.id);
    }
    return result;
  }
  finally {
    release();
    // Any refused launch, pooled or not: a worker left dormant:false with no PTY is seen by neither the pool nor
    // the wake loop. An SDK worker has no PTY by design, and another launch still in flight owns the outcome.
    const id = opts.hive?.id;
    if (id && !sdkRouted && !externalRestartQuitting && !ptyForAgent(id) && spawnStallWatch.spawnsInFlight(id) <= 1) {
      restoreDormancyAfterRefusedSpawn({ id, hasPty: false, agent: hive.registry().agents[id], restorable: roster.read()?.restorable, setDormancy: (r) => hive.setDormancy(r, { caller: 'spawn-refused:restore', reason: 'spawn refused; restoring dormant state' }) });
      syncDormancyWithRoster(false);
    }
    checkRestartPending();
  }
}

export const CREDITS_ONLY_ANCHORS_KV = 'creditsOnly.anchors';
/** Credits-only refusals already mailed to the Boss (one per agent and reason). */
export let creditsNotices!: CreditsOnlyNotices;

/** Each credits-only agent's engine, set by its first spawn. */
export function creditsOnlyAnchors(): Record<string, EngineEntry> {
  try { return persist.getKv<Record<string, EngineEntry>>(CREDITS_ONLY_ANCHORS_KV) ?? {}; } catch { return {}; }
}

export function setCreditsOnlyAnchor(id: string, entry: EngineEntry): void {
  const map = creditsOnlyAnchors();
  const prev = map[id];
  if (prev && prev.provider === entry.provider && prev.model === entry.model) return;
  try { persist.setKv(CREDITS_ONLY_ANCHORS_KV, { ...map, [id]: entry }); } catch { /* DB best-effort */ }
}

/** The one engine a credits-only agent runs on (its anchor, else its roster engine); null for everyone else. */
export function creditsOnlyEntry(id: string): AgentModelEntry | null {
  const cfg = readConfig();
  if (!isCreditsOnly(cfg, id)) return null;
  const anchor = creditsOnlyAnchors()[id];
  if (anchor) return { provider: anchor.provider, ...(anchor.model ? { model: anchor.model } : {}) };
  const snap = roster.read();
  const rows = [...(Array.isArray(snap?.agents) ? snap.agents : []), ...(Array.isArray(snap?.restorable) ? snap.restorable : [])] as Array<{ id?: unknown; provider?: unknown; command?: unknown; model?: unknown; isGod?: unknown }>;
  const row = rows.find((r) => r && r.id === id);
  if (!row) return null;
  if (row.isGod === true) return { provider: cfg.godProvider ?? 'claude', ...(cfg.godModel ? { model: cfg.godModel } : {}) };
  const provider = inferAgentProvider(typeof row.command === 'string' ? row.command : undefined, typeof row.provider === 'string' ? row.provider as AgentProvider : undefined);
  return { provider, ...(typeof row.model === 'string' && row.model ? { model: row.model } : {}) };
}

/** Why a pin to `entry` is refused for a credits-only agent, or null. */
export function creditsOnlyPinRefusal(id: string, entry: AgentModelEntry): string | null {
  const fixed = creditsOnlyEntry(id);
  if (!fixed || sameEngine(fixed, entry)) return null;
  return `${hive.registry().agents[id]?.name ?? id} is credits-only: it stays on ${entryLabel(fixed)}, so a pin to ${entryLabel(entry)} is refused`;
}

/** agy stops at "Do you trust the contents of this project?" in a folder it has not seen, and an
 *  agent's PTY may have no one to answer it. Every antigravity launch, hive or not, lists its launch
 *  folder (and a hive agent's own scratch folder) as trusted before agy starts. */
export function preTrustAgyLaunch(provider: string, opts: { cwd: string; hive?: { id: string } }): void {
  if (provider === 'antigravity') ensureAgyWorkspaceTrust([opts.cwd, ...(opts.hive ? [join(hiveScratchRoot(), opts.hive.id)] : [])]);
}

/** Whether the spawn's engine branch can attach a boot-resume session: the same checks it makes, run before ensureAgent. */
export function bootAttachable(provider: AgentProvider, sessionId: string, cwd: string): boolean {
  if (isClaudeProvider(provider)) return seedSessionTranscript(cwd, sessionId);
  const preset = providerPreset(provider);
  if (preset.resumeFlag) return true;
  const root = hive.root();
  return !!preset.resumeSubcommand && !!root && findCodexHomeForSession(sessionId, join(root, 'agents')) !== null;
}

export async function spawnAgentProcess(opts: AgentSpawnOptions, owner: Electron.WebContents | null): Promise<AgentSpawnResult> {
  // A start under either id of a half-done rename, or under an old id, would make an empty agent folder.
  const hold = opts.hive ? renameHold(hive.root(), opts.hive.id) : null;
  if (hold) return { ok: false, error: `${opts.hive?.id} may not start: ${hold}` };
  // ── cwd INGESTION — expand `~` exactly once, here ───────────────────────────
  // This is the single door every agent spawn comes through (`pty:spawn` IPC and
  // the god-triggered ephemeral-worker watcher), so it is where a user-typed
  // `~/dev/foo` becomes an absolute path. Only a shell expands `~`; Node treats it
  // as a literal dir, so without this every downstream existsSync/statSync fails
  // with `cwd does not exist`. Expanding BEFORE hive provisioning is what makes the
  // registry store an ABSOLUTE cwd (and `cwdValid: true`). The resolved value is
  // returned to the caller so the renderer records the same absolute path.
  opts.cwd = expandTilde(opts.cwd);
  if (opts.hive) opts.hive = { ...opts.hive, cwd: expandTilde(opts.hive.cwd) };
  // Which CLI is this? Explicit wins; else inferred from the binary
  // (claude/codex/grok/agy). Non-Claude providers skip every Claude-only spawn step
  // below. Persist the resolved provider onto opts (+ hive meta) so the registry
  // record and downstream provider-aware steps agree on one value.
  const cfgLaunch = readConfig();
  const agentId = opts.hive?.id ?? opts.id;
  if (cfgLaunch.godModelSelectionRequired && (opts.hive?.isGod === true
    || hive.registry().agents[agentId]?.isGod === true || agentId === hive.registry().godId)) {
    const error = 'The saved Boss model was retired and no hosted replacement was configured. Choose a supported model in AI Engines settings before starting the Boss.';
    logSpawnRefusal(agentId, error);
    return { ok: false, error };
  }
  const localOnly = isLocalOnlyAgent(cfgLaunch, agentId);
  const requestedProvider = inferAgentProvider(opts.command, opts.provider ?? opts.hive?.provider);
  const provider = localOnly ? LOCAL_ENTRY.provider : requestedProvider;
  if (localOnly) {
    if (!opts.hive || !hive.enabled()) return { ok: false, error: 'Local-only launch requires an active hive agent' };
    const recipe = localOnlyRecipe({ ...opts, provider: requestedProvider }, hive.registry().agents[agentId]?.provider);
    if (!recipe) {
      const error = retiredLocalWorkerRefusal();
      logSpawnRefusal(agentId, error);
      return { ok: false, error };
    }
    Object.assign(opts, recipe, { shellScript: undefined });
    const jailed = isJailed(cfgLaunch, agentId, hive.isReviewerAgent?.(agentId) ? agentId : hive.reviewerId()) && jailAvailable();
    const decision = localOnlyLaunchDecision({
      agentId, optedIn: true, jailed, provider, model: spawnModelArg(provider, opts.args),
      ollamaHealthy: false
    });
    if (!decision.ok) {
      logSpawnRefusal(agentId, decision.reason);
      return { ok: false, error: `Local-only launch refused: ${decision.reason}` };
    }
    if (!ptyManager.isCommandAvailable(opts.command)) return { ok: false, error: 'Local-only launch requires a preinstalled Claude Code CLI' };
  }
  // An agent enrolled in the agent-sdk engine is woken headless by the scheduler on the Console key;
  // a PTY here would run the CLI on the subscription, so it is refused and routed to the scheduler.
  if ((cfgLaunch.agentSdkAgents ?? []).includes(agentId)) {
    return routeSdkAgentSpawn(agentId, sdkAgentSpawnDeps(agentSdkScheduler, runAgentSdkBeat, (e) => hive.appendLog(e as never), sdkSpawnRefusalLogged));
  }
  const hardError = hardLaunchError(opts, provider);
  if (hardError) return { ok: false, error: hardError };
  const claudeProvider = isClaudeProvider(provider);
  opts.provider = provider;
  if (opts.hive) opts.hive = { ...opts.hive, provider };
  // Credits-only door: every spawn (pickers, phone pins, limit walks, dormant wakes,
  // ephemeral requests) arrives here, so one check keeps the agent on its engine.
  const creditsAgentId = opts.hive?.id ?? opts.id;
  const creditsOnlyRun = isCreditsOnly(readConfig(), creditsAgentId);
  // A credits-only Claude run bills the stored Console key; the local model bills nothing.
  const needsConsoleKey = creditsOnlyRun && claudeProvider && !isLocalModel(spawnModelArg('claude', opts.args));
  const creditsVerdict = creditsOnlySpawnCheck({
    creditsOnly: creditsOnlyRun,
    hiveEnabled: hive.enabled() && !!opts.hive,
    anchor: creditsOnlyAnchors()[creditsAgentId] ?? null,
    spawning: { provider, model: spawnModelArg(provider, opts.args) },
    consoleKeyNeeded: needsConsoleKey,
    consoleKeyStored: !!integrations.getSecret(providerKeyRef('anthropic'))
  });
  if (!creditsVerdict.ok) {
    const reason = creditsVerdict.reason;
    hive.appendLog({ kind: 'credits-only-refused', agentId: creditsAgentId, reason });
    if (creditsNotices.first(creditsAgentId, reason)) {
      hive.send({ to: 'god', act: 'inform', subject: `${hive.registry().agents[creditsAgentId]?.name ?? creditsAgentId}: credits-only spawn refused`, body: reason, requires_reply: false }, 'harness');
    }
    return { ok: false, error: reason };
  }
  if (creditsOnlyRun && creditsVerdict.anchor) setCreditsOnlyAnchor(creditsAgentId, creditsVerdict.anchor);
  creditsNotices.clear(creditsAgentId);
  // Activation-funnel entry (v0.4.6): every spawn REQUEST, so (attempted − spawned)
  // measures the fallout the whole rebuild exists to see. Gated on !noAutoInstall so
  // the missing-CLI relaunch (the only re-entry, index.ts install-exit handler) does
  // NOT double-count a single user attempt — it is the SAME attempt continuing.
  if (!opts.noAutoInstall) analytics.track('agent_spawn_attempted', { provider });
  // ── Missing engine CLI → run its installer visibly (pre-spawn) ───────────────
  // If the agent's engine binary (claude/codex/…) isn't installed, spawning it
  // just dies with "— process exited (code 1) —" and the user has no idea why.
  // Detect the absent binary BEFORE spawning and, in this SAME terminal, print a
  // banner + RUN the provider's install command so the user can watch it (and
  // complete any interactive sign-in). On a CLEAN install exit the PTY-exit handler
  // auto restart-and-continues — it re-runs THIS spawn (with noAutoInstall) so the
  // freshly-installed CLI launches in the SAME pty/window, no user click. STRICTLY
  // pre-spawn: a non-zero exit from a CLI that DID start never reaches here, so there
  // is no install loop; and the relaunch's noAutoInstall guarantees the installer
  // can't fire twice. Providers with no known installer get a manual hint only (and
  // are NOT armed for relaunch) — nothing arbitrary is ever auto-run. We short-circuit
  // BEFORE worktree/hive/Claude-flag setup: ptyToAgent + worktreePaths stay unset for
  // this id, so when the install PTY exits teardownPty is a harmless no-op (the agent
  // isn't archived and no worktree is torn down) before the relaunch takes over.
  {
    const bin = opts.command.trim().split(/\s+/)[0] || opts.command;
    if (bin && !localOnly && !opts.noAutoInstall && !ptyManager.isCommandAvailable(bin)) {
      // The installer commands are `npm install -g …`. Probe for npm the same way
      // we probe for the engine CLI, so a no-Node machine gets the node-free rung
      // (or an honest manual hint) instead of watching `npm: not found` scroll by.
      // An npm whose Node is BELOW the floor counts as unavailable: founder rule
      // (2026-08-07) is "their Node newer than ours → leave it alone; absent or
      // older → install the latest stable for them".
      const npmAvailable =
        ptyManager.isCommandAvailable('npm') &&
        nodeIsUsable(detectNodeVersion(ptyManager.commandPath('node')));
      // Only reach the network when we actually need to (npm missing/too old);
      // resolveNodeInstaller is timeout-bounded and returns null offline, which
      // simply drops the ladder to the native/manual rung.
      const nodeInstaller = npmAvailable ? null : await resolveNodeInstaller();
      const rung = chooseInstallRung(installInfoForProvider(provider), npmAvailable, nodeInstaller);
      const res = ptyManager.spawn(
        {
          id: opts.id,
          cwd: opts.cwd,
          command: bin,
          cols: opts.cols,
          rows: opts.rows,
          shellScript: buildMissingCliScript(bin, provider, npmAvailable, process.platform, nodeInstaller)
        },
        owner
      );
      // Arm auto restart-and-continue: when this installer PTY exits cleanly, the
      // exit handler re-runs the spawn so the just-installed CLI launches in place
      // (no user click). Only when an installer actually RAN (a provider with no
      // bundled installer just prints a manual hint and exits 0 — relaunching there
      // would spawn the still-missing binary and die) and the PTY actually started.
      // …keyed on the RUNG, not on `installCommand`: the manual rung prints a hint
      // and exits 0, and relaunching there would just respawn the still-missing
      // binary and die with the bare "process exited (code 1)" this whole path exists
      // to replace.
      if (res.ok && rung.command) {
        pendingInstallRelaunch.set(opts.id, { opts, owner, bin, rung: rung.kind });
        beginInstall(opts.id);
        // The auto-installer PTY is running; agent_install_finished on its exit says
        // whether it actually produced an agent (rung is non-manual here by construction).
        analytics.track('agent_install_started', { provider, rung: rung.kind });
      } else if (res.ok) {
        // Manual rung: the PTY only printed a hint (no installer to run, no relaunch
        // armed), so no agent will start. This is the Mode 2 case that used to send
        // NOTHING — an absent engine with no unattended install path.
        analytics.track('agent_spawn_failed', { provider, reason: 'cli_missing' });
      } else {
        // The install PTY itself failed to spawn (cwd gone, id clash, throw).
        analytics.track('agent_spawn_failed', { provider, reason: spawnFailReason(res.error) });
      }
      syncKeepAwake();
      return res;
    }
  }
  // Git isolation: when requested and the cwd is a real repo, give this agent
  // its own worktree on an `agent/<id>` branch so it can't clobber other agents'
  // (or the user's) working tree. Best-effort — a failure falls back to the
  // shared cwd rather than blocking the spawn.
  // NOTE (tracked, not yet hardened): the restore flow passes isolate:false and
  // re-enters the existing worktree by cwd, so it never reaches here. But a stale
  // `isolate:true` recipe spawned against an already-existing worktree path would
  // make addWorktree below conflict (path/branch exists) and fall back to the base
  // cwd — reuse-existing-worktree handling here is the follow-up.
  if (opts.isolate === true && await isRepo(opts.cwd)) {
    try {
      const origCwd = opts.cwd;
      const wtRoot = worktreeRoot(readConfig().harnessHome, origCwd, hiveScratchRoot());
      // The id is renderer-supplied (validated only as a string). Slugify it so a
      // crafted id can't inject path separators, then assert the resolved path
      // stays under the worktrees root (defends against bare '..' that slugify
      // leaves intact). If it would escape, bail isolation → fall back to cwd.
      const seg = (opts.hive?.id ?? opts.id).replace(/[^A-Za-z0-9._-]/g, '-');
      const wtPath = join(wtRoot, seg);
      if (!resolve(wtPath).startsWith(resolve(wtRoot) + sep)) {
        console.error('[worktree] refusing unsafe worktree path for id:', opts.hive?.id ?? opts.id);
      } else {
        const br = await getBranch(origCwd);
        const baseBranch = 'current' in br && br.current ? br.current : 'main';
        const wt = await addWorktree(origCwd, wtPath, baseBranch);
        if (wt.ok) {
          opts.cwd = wtPath;
          worktreePaths.set(opts.id, wtPath);
          worktreeOrigins.set(opts.id, origCwd);
          const deps = await linkWorktreeDeps(origCwd, wtPath);
          if (!deps.ok) console.error('[worktree] dependency link failed:', deps.error);
        } else {
          console.error('[worktree] addWorktree failed:', wt.error);
        }
      }
    } catch (e) {
      console.error('[worktree] isolation failed:', e);
    }
  }
  if (opts.hive) {
    const own = join(hiveScratchRoot(), opts.hive.id);
    if (resolve(opts.cwd) === own) { try { mkdirSync(own, { recursive: true }); } catch { /* the pty reports a missing cwd */ } }
    const refusal = workerCwdRefusal(opts.hive, opts.cwd, Object.values(mergeRepos(hive.root())));
    if (refusal) {
      console.error(`[worker-cwd] ${refusal}`);
      hive.appendLog({ kind: 'worker-cwd-refused', agentId: opts.hive.id, cwd: opts.cwd });
      return { ok: false, error: refusal };
    }
  }
  // Proxy-tier CLIs (qwen/crush) route their LLM traffic through a loopback sidecar
  // whose UPSTREAM is read from the preset's bridge.baseUrlEnv inside hive.ensureAgent.
  // For the local-LLM path, feed the user's configured base URL as that upstream so the
  // proxy forwards to their endpoint (Ollama/LM Studio/vLLM). Set on process.env BEFORE
  // ensureAgent reads it. (Crush's baseUrlEnv is an inert sentinel used ONLY as this
  // upstream source; its real routing is the per-agent CRUSH_GLOBAL_CONFIG base_url.)
  if (opts.hive && (provider === 'crush' || provider === 'qwen')) {
    const bridge = providerPreset(provider).bridge;
    const baseUrl = readConfig().providerBaseUrls?.[provider];
    if (bridge && bridge.kind === 'proxy' && baseUrl) process.env[bridge.baseUrlEnv] = baseUrl;
  }
  // If the agent carries hive metadata, provision its workspace and add
  // provider-specific spawn injection. Non-Claude providers get shared AGENT_*
  // env only; Claude Code also gets prompt/settings hook args.
  // Protocol seed that must be TYPED into a bare TUI after boot (Crush —
  // seedDelivery:'type-into-tui') rather than passed on argv. Surfaced in the spawn
  // result so the renderer types it through the per-pty write-chain. (ondev-b)
  let seedPrompt: string | undefined;
  let kickoff: string | undefined;
  let startDelivered = false;
  // Restart stage 1b: the first spawn after a Camp restart continues the recorded conversation
  // when it still matches, decided before ensureAgent reads the start prompt (card 2418).
  const bootTake = opts.hive && hive.enabled() ? await bootResume.take(opts.hive.id, { provider, doingCards: doingCardIds(opts.hive.id), attachable: (sid, cwd) => bootAttachable(provider, sid, cwd ?? opts.cwd) }) : null;
  const bootSid = bootTake?.resume ? bootTake.sessionId : undefined;
  if (opts.hive && hive.enabled()) {
    try {
      spawnEffort(opts.hive.id, provider);
      agySlugAtEffort(opts.hive.id, provider, opts.args);
      const inj = await hive.ensureAgent(
        { ...opts.hive, cwd: opts.cwd, provider },
        {
          campMcpServerPath: readConfig().campMcpServerPath,
          campConfigPath: configPath(),
          semanticMemory: memory.active(),
          knowledgeGraph: knowledge.active(),
          // Bake the ABSOLUTE KG CLI path into the agent's prompt. The prompt used
          // to spell it `$KG_CLI`, which is POSIX-only: under cmd.exe/PowerShell it
          // expands to nothing, so every knowledge-graph instruction was dead on a
          // Windows floor. Empty when the KG is off (the line isn't emitted then).
          kgCliPath: knowledge.env().KG_CLI,
          theme: readConfig().terminalTheme ?? 'light',
          // W3 — default-MCP consent state + the bundled skills source dir.
          mcpDefaults: readConfig().mcpDefaults,
          skillsDir: skillsResourceDir(),
          // The shared palace is mutated by the agent's own `mempalace` calls, so
          // the OS sandbox must let it through (empty when memory is off).
          extraWritableDirs: [memory.env().MEMPALACE_PALACE_PATH].filter((p): p is string => !!p),
          jailed: isJailed(cfgLaunch, agentId, hive.isReviewerAgent?.(agentId) ? agentId : hive.reviewerId()) && jailAvailable(),
          sandbox: readConfig().agentSandbox === true,
          disableBundledSkills: readConfig().workerDisableBundledSkills === true,
          creditsOnly: isCreditsOnly(readConfig(), opts.hive.id),
          consoleKeyHelper: needsConsoleKey,
          ...(bootTake?.resume ? { resumePrompt: bootTake.prompt } : {}),
          ...(!bootSid && (opts.resume === true || (typeof opts.resumeSessionId === 'string' && opts.resumeSessionId.trim())) ? { plainResume: true } : {})
        }
      );
      opts.args = [...(opts.args ?? []), ...inj.args];
      // A worker starts in its card's clone or scratch folder, never its home folder's project.
      if (inj.cwd) opts.cwd = inj.cwd;
      // Per-agent sandbox level (registry entry).
      if (provider === 'codex') {
        const cfg = readConfig();
        const level = codexSandboxLevelFor({ jailed: spawnsJailed(cfg, opts.hive.id), agentSandbox: cfg.agentSandbox === true, stored: hive.codexSandboxOf(opts.hive.id).level });
        opts.args = applyCodexNetwork(applyCodexSandbox(opts.args, level), level, hive.capabilitiesOf(opts.hive.id).network);
      }
      seedPrompt = inj.seedPrompt;
      kickoff = inj.kickoff;
      startDelivered = inj.startDelivered === true;
      // A degraded spawn (proxy bridge never bound) is told to the user the same
      // way breaker escalations are: a native toast, gated on the notifications
      // setting. The hive already logged it and pushed hive:degraded to the floor.
      if (inj.degraded) breakerToast('Agent running degraded', inj.degraded);
      // Point the agent's mempalace CLI at the shared palace + the `kg` CLI at the
      // enterprise knowledge store (both no-ops / empty when their flags are off).
      opts.env = { ...(opts.env ?? {}), ...inj.env, ...memory.env(), ...knowledge.env() };
    } catch (e) {
      // A card with no projects.json entry has nowhere right to start: refuse it loudly.
      if (e instanceof CardContextError) {
        console.error(`[hive] ${e.message}`);
        logSpawnRefusal(opts.hive.id, e.message);
        return { ok: false, error: e.message };
      }
      // A credits-only run that cannot be routed as required never spawns bare.
      if (localOnly || e instanceof CreditsOnlyRouteError || isCreditsOnly(readConfig(), opts.hive.id)) {
        const error = e instanceof Error ? e.message : String(e);
        console.error(`[hive] ${localOnly ? 'local-only' : 'credits-only'} spawn refused: ${error}`);
        return { ok: false, error };
      }
      // Other hive provisioning is best-effort; never block a spawn on it.
      console.error('[hive] ensureAgent failed:', e);
    }
  }
  // Long-run guardrails + tiering (Lane A #6.4/#6.6). All additive to the args
  // already assembled (incl. the hive injection); an explicit choice always wins.
  // Set when an explicit Add Agent "resume session" id couldn't be located and we
  // silently fell back to a fresh session — returned so the dialog can surface it.
  let resumeNotFound = false;
  // Set when `--resume` was actually attached (explicit id or restore-on-restart),
  // so the renderer can skip re-orienting a god/assistant that resumed its thread.
  let didResume = false;
  // Claude-only — these are Claude Code flags; other CLIs carry their own flags
  // in the command string the renderer already built.
  if (opts.hive && claudeProvider) {
    const cfg = readConfig();
    // Permission posture (D9): only a GUI hire (Add Agent) builds its command
    // through buildSpawnCommand, which bakes autoMode's bypass flag into the
    // command STRING before this function ever sees it. A main-only spawn (the
    // ephemeral-worker watcher, a voice hire) skips that step entirely, so it
    // previously reached here with neither the flag nor any equivalent — every
    // other Claude spawn path got the user's autoMode posture and this one
    // didn't. argsWithAutoModeFlag is idempotent (a GUI spawn's args already has
    // the flag, so this is a no-op for it) and is the SAME check spawnAgentCore
    // already applies for opencode/crush et al a few lines below via
    // HIVE_AUTO_APPROVE — one global toggle, one posture, every spawn path.
    // Confirmed live: a worker spawned without this flag deadlocked — a
    // cross-session message to it came back "held for the recipient user's
    // approval" with no surface for anyone to ever grant that approval.
    const args = argsWithAutoModeFlag(opts.args ?? [], cfg.autoMode, provider);
    // Model precedence: an explicit per-agent --model (from the renderer) wins;
    // else the user's global defaultModel; else the role-based default tier. The
    // GOD is special-cased: it has its own engine config (godProvider/godModel), so
    // modelForRole resolves it and that wins over the worker-oriented defaultModel.
    const pinnedAt = opts.hive.id === PICHU_ID ? args.indexOf('--model') : -1;
    if (pinnedAt >= 0) args.splice(pinnedAt, 2);
    if (opts.hive.id === PICHU_ID) args.push('--model', PICHU_MODEL);
    if (!args.includes('--model')) {
      const m = opts.hive.isGod
        ? modelForRole(opts.hive, cfg)
        : cfg.defaultModel ?? modelForRole(opts.hive, cfg);
      if (m) args.push('--model', m);
    }
    // Name the Remote Control session after the agent (Michael, Jim, Dev1…) so it
    // is identifiable in claude.ai / the mobile app. Otherwise Claude defaults the
    // prefix to the machine hostname (e.g. "vyapaks-macbook-pro-…"), which is
    // opaque when several agents run at once — especially with remoteControlAtStartup
    // on, where RC auto-enables for every session. Slugify the friendly name into a
    // single safe token; Claude still appends its own random suffix for uniqueness.
    if (!args.includes('--remote-control-session-name-prefix')) {
      const label = agentLabel(opts.hive);
      if (label) args.push('--remote-control-session-name-prefix', label);
    }
    // The Boss gets Remote Control from its launch flag, not a typed /remote-control.
    args.splice(0, args.length, ...withAgentSessionName(withBossRemoteControl(args, opts.hive), opts.hive));
    // Coarse runaway cap.
    if (typeof cfg.maxTurns === 'number' && cfg.maxTurns > 0 && !args.includes('--max-turns')) {
      args.push('--max-turns', String(cfg.maxTurns));
    }
    // Resume: an explicit session id (Add Agent "resume session" field, #2) wins,
    // else this agent's last recorded session (#1 restore-on-restart / #6.6a).
    // Seed the transcript into the target cwd's Claude project dir first — Claude
    // keys sessions by cwd, so a session started elsewhere is invisible until its
    // `.jsonl` is copied across. Only attach `--resume` if the transcript is
    // actually present (already or after the copy); otherwise fall back to a fresh
    // session rather than launching a `--resume` against a missing id.
    const explicitSid = typeof opts.resumeSessionId === 'string' ? opts.resumeSessionId.trim() : '';
    const sid = explicitSid || bootSid || (opts.resume === true ? hive.lastSession(opts.hive.id) : undefined);
    if (sid && !args.includes('--resume')) {
      if (seedSessionTranscript(opts.cwd, sid)) {
        args.push('--resume', sid);
        didResume = true;
      } else if (explicitSid) {
        // The user typed a session id in the Add Agent dialog but it isn't in any
        // Claude project dir — we fall back to a FRESH session rather than a broken
        // `--resume`. Make that non-silent: warn on the floor and flag it back to
        // the renderer so the dialog can tell the user 'started fresh'.
        console.warn(`[resume] session "${explicitSid}" not found in any Claude project dir — starting a fresh session`);
        resumeNotFound = true;
      }
    }
    opts.args = args;
  }
  // Idempotent session resume on respawn (#6.6a) — provider-aware: Claude
  // `--resume <sid>`, Grok `--resume <sid>`, Antigravity `--conversation <id>`.
  // The recorded session id comes from hook payloads, so
  // a restored worker continues its prior CLI session. Only when requested AND a
  // prior id exists for this agent.
  // Claude resume — incl. transcript seeding + only-attach-when-present — is
  // handled in the Claude-only block above; this generic flag path covers the
  // other CLIs (it must not blindly attach `--resume` when the seed failed).
  if (opts.hive && !claudeProvider) {
    const preset = providerPreset(provider);
    const rf = preset.resumeFlag;
    const rsub = preset.resumeSubcommand;
    // An id typed into Add Agent's "resume session" field wins; otherwise fall
    // back to this agent's own recorded session (restart-in-place). Previously
    // resumeSessionId was read ONLY in the Claude branch, so a Codex agent
    // silently ignored it and started a brand-new empty session.
    const typedSid = typeof opts.resumeSessionId === 'string' ? opts.resumeSessionId.trim() : '';
    const sid = typedSid || bootSid || (opts.resume === true ? hive.lastSession(opts.hive.id) : undefined);
    if (sid && rf) {
      const args = opts.args ?? [];
      if (!args.includes(rf)) { args.push(rf, sid); opts.args = args; didResume = true; }
    } else if (sid && rsub) {
      // Subcommand form (Codex): `codex resume [OPTIONS] [SESSION_ID]` — the
      // subcommand MUST be argv[0], the id trails the flags. Codex indexes
      // sessions in state_5.sqlite, so a fresh agent's empty CODEX_HOME can't
      // resume by id. If this agent's own home already has the session, resume in
      // place; otherwise point CODEX_HOME at the agent home that OWNS it (that
      // home has both the rollout and the sqlite index).
      const myHome = (opts.env ?? {}).CODEX_HOME;
      const agentsRoot = myHome ? dirname(dirname(myHome)) : '';
      const ownerHome = agentsRoot ? findCodexHomeForSession(sid, agentsRoot) : null;
      if (!ownerHome) {
        console.warn(`[resume] codex session "${sid}" not found in any agent CODEX_HOME - starting fresh`);
        if (typedSid) resumeNotFound = true;
      } else {
        if (ownerHome !== myHome) opts.env = { ...(opts.env ?? {}), CODEX_HOME: ownerHome };
        const args = opts.args ?? [];
        // Positional order matters: `codex resume [OPTIONS] [SESSION_ID] [PROMPT]`.
        // The hive identity prompt rides in `args` as a POSITIONAL (codex has no
        // prompt flag), so the id must come BEFORE it — appending the id last made
        // codex read the prompt as SESSION_ID ("No saved session found with ID
        // You are \"Dev2\"…") and the id as the prompt.
        if (args[0] !== rsub) { opts.args = [rsub, sid, ...args]; didResume = true; }
        console.log('[resume] codex resume', sid, 'in', ownerHome);
      }
    }
  }
  // The transcript check passed at take() but the engine branch could not attach it: the line went to a fresh session.
  if (bootSid && !didResume && opts.hive) hive.appendLog({ kind: 'restart-resume-attach-miss', level: 'error', agentId: opts.hive.id, provider, sessionId: bootSid });
  if (opts.requireResume === true && !didResume) {
    return {
      ok: false,
      error: 'Existing session could not be resumed; no replacement process was started.',
      ...(resumeNotFound ? { resumeNotFound: true } : {})
    };
  }
  // Game design and writing never start on Sonnet, whatever chose the model above (shared/noSonnet.ts).
  const sonnetBan = opts.hive && !opts.hive.isGod ? noSonnetFor(agentId) : undefined;
  if (sonnetBan) {
    const up = launchOffSonnet({ command: opts.command, args: opts.args ?? [] }, provider, parseModelTiers(readConfig().modelTiers), sonnetBan);
    if ('error' in up) {
      logSpawnRefusal(agentId, up.error);
      return { ok: false, error: up.error };
    }
    opts.command = up.command;
    opts.args = up.args;
    if (up.lifted) hive.appendLog({ kind: 'sonnet-lifted', agentId, work: sonnetBan, ...up.lifted });
  }
  // Remember which agent owns this PTY so closing the tab can archive it. A
  // live terminal means active — ensureAgent above already cleared `archived`.
  if (opts.hive?.id) {
    ptyToAgent.set(opts.id, opts.hive.id);
    lastPtyOfAgent.set(opts.hive.id, opts.id);
    try { agentJobManager.markSessionStarted(opts.hive.id); } catch { /* best-effort */ }
    const spawnedProvider = opts.provider ?? 'claude';
    liveSessions.set(opts.hive.id, {
      atMs: Date.now(), provider: spawnedProvider, cwd: opts.cwd, codexHome: opts.env?.CODEX_HOME,
      spawned: { provider: spawnedProvider, model: spawnModelArg(spawnedProvider, opts.args) },
    });
    confirmedModels.delete(opts.hive.id);
    // Worker inbox-wake watchdog (#151): boot grace starts at spawn so the
    // initial orientation prompt is never mistaken for an idle agent.
    workerWake.noteSpawn(opts.id);
    try {
      // The session's one card is the one its start prompt names (card 2478), so the gate and the prompt agree.
      const cards = putPickedFirst(hive.offerCards(opts.hive.id, openCards(opts.hive.id, tasksOf(hive.tasks()) as NudgeCard[])).cards, hive.sessionCardOf(opts.hive.id));
      todoNudger.begin(opts.hive.id, cards.map((c) => String(c.id)), cards.filter((c) => c.status === 'doing').map((c) => String(c.id)));
    }
    catch { todoNudger.forget(opts.hive.id); }
  }
  // Pre-accept Claude Code's bypass-mode warning + folder-trust dialog so the
  // agent (spawned with --permission-mode bypassPermissions) doesn't stall on an
  // interactive prompt it can't answer and exit code 1. Best-effort, never blocks.
  // Claude-only — other CLIs handle their own permission UX.
  if (claudeProvider) {
    // A folder claude does not trust stops on its trust prompt and exits 1, and the revive starts the same
    // session again (card 4837): refuse with the reason instead.
    let trust: { trusted: boolean; reason?: string };
    try { trust = ensureClaudePermissionsAccepted(opts.cwd); } catch (e) { trust = { trusted: false, reason: e instanceof Error ? e.message : String(e) }; }
    if (!trust.trusted) {
      const error = `Could not trust ${opts.cwd} for Claude Code: ${trust.reason ?? 'unknown'}`;
      console.error(`[spawn] refusing: ${error}`);
      hive.appendLog({ kind: 'claude-trust-refused', agentId: opts.hive?.id ?? opts.id, cwd: opts.cwd, reason: trust.reason });
      return { ok: false, error };
    }
  }
  // Suppress first-run interactive prompts for providers that need it (e.g. Codex
  // directory-trust gate via CODEX_NON_INTERACTIVE). Merges into any env already
  // set on opts.
  const nonInteractiveEnv = nonInteractiveEnvForProvider(provider);
  if (Object.keys(nonInteractiveEnv).length > 0) {
    opts.env = { ...(opts.env ?? {}), ...nonInteractiveEnv };
  }
  if (opts.hive && claudeProvider) opts.env = { ...opts.env, DISABLE_AUTOUPDATER: '1', ...claudeSessionCacheEnv(opts.hive.id, hive) };
  if (opts.hive && provider === 'antigravity') opts.env = { ...opts.env, ...jailProviderEnv('antigravity'), AGY_CLI_DISABLE_AUTO_UPDATE: 'true' };
  // ── BYOK keys + per-provider config for the non-Claude CLI engines (v0.3.1) ──
  // OpenCode / Crush / pi / qwen read BYOK API keys from standard env vars and, for
  // the local-LLM path, a per-provider base URL. Keys are write-only in the broker
  // (read MAIN-ONLY here, never logged); base URLs ride HarnessConfig. Claude/codex
  // use their own login, so they skip this. Pam guardrails #3/#4/#5.
  if (opts.hive && (provider === 'opencode' || provider === 'crush' || provider === 'pi' || provider === 'qwen')) {
    const cfg = readConfig();
    const extra: Record<string, string> = {};
    // 1) BYOK keys, least privilege: only the key the spawned model's provider prefix
    //    names; a model with no readable prefix gets none (backendKeys.ts).
    const modelIdx = (opts.args ?? []).indexOf('--model');
    const modelSlug = modelIdx >= 0 ? (opts.args?.[modelIdx + 1] ?? '') : '';
    const prefix = modelSlug.includes('/') ? modelSlug.split('/')[0].toLowerCase() : '';
    Object.assign(extra, backendKeyEnvFor(modelSlug, integrations.getSecret));
    // 2) Floor auto-state for pi's bundled extension auto-allow (guardrail #5): it
    //    only auto-approves tool calls when this is '1' (i.e. floor auto mode on).
    extra.HIVE_AUTO_APPROVE = cfg.autoMode ? '1' : '0';
    // 3) OpenCode's auto-approve + local provider live in its single config-injection
    //    env var, built dynamically so permission:allow is GATED on autoMode (#2).
    if (provider === 'opencode') {
      const oc: Record<string, unknown> = { autoupdate: false };
      if (cfg.autoMode) oc.permission = { edit: 'allow', bash: 'allow', webfetch: 'allow' };
      const baseUrl = cfg.providerBaseUrls?.opencode;
      if (baseUrl) {
        // Register the model id the user actually selects (the part after 'local/')
        // so `--model local/<id>` resolves; default to 'local'. Without this the
        // dropdown's `local/llama3` failed against a config that only declared model
        // 'local' (Jim verify-opencode MUST-FIX #2).
        const localModel = (prefix === 'local' && modelSlug.slice(6)) || 'local';
        oc.provider = {
          local: { npm: '@ai-sdk/openai-compatible', name: 'Local (self-hosted)', options: { baseURL: baseUrl }, models: { [localModel]: { name: localModel } } }
        };
      }
      extra.OPENCODE_CONFIG_CONTENT = JSON.stringify(oc);
    }
    opts.env = { ...(opts.env ?? {}), ...extra };
  }
  // After model selection and hive injection, so every launch path gets its cap; withSettingsEnv below makes it win over the user's settings.
  const { agentAutoCompactAt, contextLimits } = readConfig();
  Object.assign(opts, contextLaunch(opts, provider, contextRule('compact'), compactAtFor(agentId, agentAutoCompactAt?.[agentId], contextLimits), contextLimits?.workers));
  // Its subagents follow the session's own model rather than the Sonnet worker default.
  if (sonnetBan && opts.env) delete opts.env.CLAUDE_CODE_SUBAGENT_MODEL;
  if (localOnly !== isLocalOnlyAgent(readConfig(), agentId)) {
    return { ok: false, error: 'Local-only policy changed during launch. Retry the launch.' };
  }
  if (localOnly) {
    opts.args = localSpawnArgs(opts.args ?? [], undefined, localProfileForAgent({ isGod: opts.hive?.isGod, localOnly: true }));
    opts.env = { ...(opts.env ?? {}), ...localSpawnEnv(true) };
  }
  // A jailed agent that cannot be jailed is refused rather than spawned with full access.
  const jailRefusal = await applyAgentJail(opts, provider, localOnly);
  if (jailRefusal) return jailRefusal;
  const retiredLocalLaunch = claudeProvider && isLocalModel(spawnModelArg('claude', opts.args));
  if (retiredLocalLaunch) {
    const error = 'The triage-local trial has ended; choose a supported engine.';
    if (opts.hive) logSpawnRefusal(opts.hive.id, error);
    return { ok: false, error };
  }
  // Last env layer: the Console key from the main-process broker, under the name the
  // agent's apiKeyHelper prints, and no other credential. Never logged or mailed.
  if (needsConsoleKey) {
    opts.env = creditsOnlyClaudeEnv(opts.env, integrations.getSecret(providerKeyRef('anthropic')) ?? '');
  }
  // Provisioning can yield while the board, reservation or provider reading changes.
  const finalHardError = hardLaunchError(opts, provider);
  const poolRefusal = finalHardError ? undefined : poolWakeError(opts);
  const launchError = finalHardError ?? poolRefusal?.reason;
  if (launchError) {
    if (opts.jail?.net && opts.hive) stopAgentJailProxy(opts.hive.id, opts.id);
    return { ok: false, error: launchError, refusalCode: poolRefusal?.code };
  }
  // Register before the child can emit its first hook, so a fast SessionStart
  // cannot outrun the lifecycle observer.
  clearPoolStartupTimer(opts.id);
  const poolSpawnRecord = opts.poolClaimId && opts.hive
    ? poolStartupLifecycle.spawned({ agentId: opts.hive.id, claimId: opts.poolClaimId, ptyId: opts.id, spawnedAt: Date.now() })
    : undefined;
  if (poolSpawnRecord) opts.env = { ...opts.env, [POOL_LAUNCH_ENV]: poolSpawnRecord.launchId };
  if (claudeProvider) opts.args = withSettingsEnv(opts.args ?? [], opts.env, hive.root(), (p, v) => hive.writeJson(p, v));
  preTrustAgyLaunch(provider, opts);
  const res = ptyManager.spawn({ ...opts, creditsOnly: creditsOnlyRun, localOnly }, owner);
  if (poolSpawnRecord) {
    if (res.ok) {
      logPoolStartup(poolSpawnRecord);
      if (poolStartupLifecycle.hasPending(poolSpawnRecord)) armPoolStartupTimer(poolSpawnRecord, POOL_STARTUP_OBSERVATION_MS);
    } else {
      const { agentId, claimId, ptyId } = poolSpawnRecord;
      poolStartupLifecycle.discard(agentId, ptyId);
      logPoolStartup(poolStartupLifecycle.spawnError({ agentId, claimId, reason: 'spawn_error', at: Date.now() }));
    }
  }
  if (!res.ok && opts.jail?.net && opts.hive) stopAgentJailProxy(opts.hive.id, opts.id);
  if (res.ok && opts.hive) {
    jailRefusals.spawned(opts.hive.id);
    if (limitWaits.get(opts.hive.id)?.reason) limitWaits.delete(opts.hive.id);
  }
  if (res.ok && opts.hive && bootSid) bootResume.launched(opts.hive.id);
  if (res.ok) analytics.track('agent_spawned', { provider });
  else analytics.track('agent_spawn_failed', { provider, reason: spawnFailReason(res.error) });
  syncKeepAwake(); // arm the power-save blocker while ≥1 agent PTY is alive (#18)
  // Hand the resolved worktree path back to the renderer so it can persist it on
  // the agent (only set when isolation actually provisioned a worktree above).
  // The restore flow re-enters this exact worktree (cwd = worktreePath) so a
  // restored isolated agent resumes in the CORRECT checkout, not the base repo.
  const worktreePath = worktreePaths.get(opts.id);
  // `cwd` echoes back the TILDE-EXPANDED absolute path so the renderer's agent
  // record matches what the registry and the PTY actually used.
  return { ...res, cwd: opts.cwd, ...(localOnly ? { engine: LOCAL_ENTRY } : {}), ...(worktreePath ? { worktreePath } : {}), ...(resumeNotFound ? { resumeNotFound: true } : {}), ...(didResume ? { resumed: true } : {}), ...(seedPrompt ? { seedPrompt } : {}), ...(resultKickoff({ kickoff, didResume, bootResumed: !!bootSid && didResume }) ? { kickoff } : {}), ...(startDelivered ? { startDelivered } : {}) };
}
