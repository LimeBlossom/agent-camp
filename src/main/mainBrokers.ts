// Brokers: Unity, credits and the agent SDK scheduler (split out of index.ts by card 4500)
import { BrowserWindow, app } from './electronBridge';
import { rosterHasAgent } from './rosterHasAgent';
import { pressEnterUntilSubmitted, SUBMIT_CONFIRM_MS } from '../shared/promptSubmit';
import { hiveScratchRoot } from './workspacePaths';
import { CreditsJobBroker } from './creditsJob';
import { LibvirtBroker, runVirsh } from './libvirtBroker';
import { CreditsLedger, type CreditsLedgerState } from './creditsLedger';
import { AgentSdkWorkerEngine } from './agentSdkWorker';
import { sdkWakeRequestFor } from './bossWakeRequest';
import { agentSdkReceiptStore } from './agentSdkReceiptStore';
import { sdkWakeModelFor, AgentSdkScheduler } from './agentSdkScheduler';
import { logRows } from './jsonlFollow';
import { creditsSpendFromLog, SessionCostMeter } from './sdkSessionCost';
import { appendCappedLog } from './paneLog';
import { CreditsCardRunner, type CreditsCardRecord } from './creditsCardRunner';
import { projectRepos, projectEntry } from './projects';
import { vendorAssetsForProject } from './vendorDirs';
import { UnityBroker, assetsForProject, earlyoomJournalArgs } from './unityBroker';
import { createGamingModeMonitor } from './gamingMode';
import { type JailPlan, isJailed } from './agentJail';
import { DropFolderWatcher, getDropFolders } from './dropFolders';
import { applyAskAnswers, rejectionMail } from './askRelay';
import { applyRulingCloses, closeRejectionMail } from './rulingClose';
import { applyOutsideDone, outsideDoneRejectionMail, outsideDoneReviewMail } from './outsideDone';
import { opportunityTick, type OpportunityDeps } from './opportunityStore';
import { execFile } from './childProcess';
import { readFileSync, writeFileSync, mkdirSync, renameSync, rmSync, existsSync, statSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { type SdkWakeRecord, sdkWakeEntry } from './fleetEngine';
import { isLocalOnlyAgent } from './localEngine';
import type { AgentModelEntry } from '../shared/modelBalance';
import { readConfig, configPath } from './config';
import { compactAtFor } from '../shared/bossLane';
import { type ProcRow, parseProcStat, createAgentInterrupter, FREEZE_ACTOR } from './agentInterrupt';
import { isAlive } from './procKill';
import type { HiveTask } from './hive';
import { providerKeyRef, WIN11_PASSWORD_BACKEND } from './backendKeys';
import { SdkCostTotals } from './sdkCostTotals';
import * as integrations from './integrations';
import type { NudgeCard } from './todoNudge';
import { campToolEngine } from '../shared/campToolCall';
import { tasksOf, startPromptText, startTaskOf, ownedStartCards, type WakeTask } from '../shared/dormantWake';
import { unityBrokerConfigDeps } from './unityBrokerConfig';
import type { GitignoredAssets } from './unityAssetMounts';
import { setGtEditModeRunner, brokerEditModeRunner, fileBrokerQueue, gtGateRoot } from './gtMergeSuite';
import { setGateCpuWeightSource } from './gtGateLane';
import { agentSwitchedOff } from '../shared/agentOff';
import { control, hive, promptSubmits, ptyManager, roster, sessionWork, turnsHeld } from './mainBoot';
import { allWindows } from './mainPty';
import { contextRule, liveWebContents, ptyForAgent } from './mainBeats';
import { agentJail, jailRefusals, startAgentJailProxy, stopAgentJailProxy } from './mainSpawn';
import { sessionCard } from './mainIpc';
import { agentAtRest, closingTime } from './mainStall';
import { mergeOnlyHoldsAgent, poolWakeRetry } from './mainPool';
import { agentPicker, limitHeld, limitRosterAgents, noSonnetFor, sdkCardEngineWait } from './mainEngine';
import { liftOffSonnet, parseModelTiers } from '../shared/modelTiers';
import type { PickCard } from './agentPick';
import { effortFor } from './effortSetting';
import { bossSdkGate, MERGE_REVIEW_DEFAULT_SDK_DIR } from './mainServices';

// ─── Drop folders ───────────────────────────────────────────────────────────
// Folders under <hive> whose pending files become mail (vault-inbox → keeper,
// card-proposals → Boss, plus any lane added to config.dropFolders). Mail is what
// starts a dormant agent and nudges a live idle one (main/dropFolders.ts).
export let dropFolderWatcher!: DropFolderWatcher;

/** Load-time steps of index.ts, run in their original order (index.ts calls installBrokers). */
export function installBrokers(): void {
  dropFolderWatcher = new DropFolderWatcher(
    () => hive.root(),
    () => getDropFolders(readConfig()),
    (msg, source) => { hive.send(msg, source); },
    () => closingTime.isActive(),
    (id) => id === 'boss' || id === 'broadcast' || !!hive.registry().agents[id]
  );
  // The broker mounts these into a run; the WWR gate copies them into its own tree first (card 575).
  const assetDeps = {
    gitignoredAssets: (project: string): GitignoredAssets | null => assetsForProject(readConfig().unityGitignoredAssets, project) ?? (hive.root() ? vendorAssetsForProject(hive.root() as string, project) : null)
  };
  // The same live config the broker below reads, so an agent's prompt states the limits the broker applies.
  hive.setUnityLimits(unityBrokerConfigDeps(readConfig));
  unityBroker = new UnityBroker({
    hiveRoot: () => hive.root(),
    agent: (id) => hive.brokerAgent(id),
    bossId: () => hive.registry().godId ?? null,
    notify: (id, subject, body, opts) => {
      hive.send({ to: id, act: 'inform', subject, body, requires_reply: false, ...(opts?.progress ? { progress: true } : {}), ...(opts?.cardId ? { cardId: opts.cardId } : {}) }, 'unity-broker');
    },
    log: (event) => hive.appendLog(event),
    card: (id) => hive.cardRecord(id),
    ledger: () => hive.readLedger(),
    jobStarted: (agentId, cardId, reqId) => hive.markJobWaiting(cardId, agentId, `Unity request ${reqId} queued; the result lands on this card`),
    jobResult: (agentId, cardId, entry, move) => hive.recordJobResult({ agentId, cardId, entry, move }),
    recordUnityWait: (id) => hive.recordUnityWait(id),
    activeCardsOf: (id) => hive.activeCardsOf(id),
    ...unityBrokerConfigDeps(readConfig),
    ...assetDeps,
    resultsRoot: () => hiveScratchRoot(),
    // The gate's tree stands in while the user's editor holds the main checkout open.
    sharedLibrarySources: (repo) => [repo, join(gtGateRoot(hiveScratchRoot(), repo), 'tree')],
    gamingMode: () => gamingModeMonitor.isActive(),
    earlyoomJournal: (sinceMs) => new Promise<string>((resolve, reject) => {
      execFile('journalctl', earlyoomJournalArgs(sinceMs),
        { maxBuffer: 4 * 1024 * 1024, timeout: 10_000 }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
    })
  });
  // Card 3987: the WWR merge gate's EditMode lane runs through the broker's system queue, under its slot limit.
  setGtEditModeRunner(brokerEditModeRunner(() => { const root = hive.root(); return root ? fileBrokerQueue(root) : null; }, { cancel: (reqId) => unityBroker.cancelPreflight(reqId) }), hiveScratchRoot(), assetDeps.gitignoredAssets, (repo) => unityBroker.holdGateLibrary(repo));
  setGateCpuWeightSource(() => readConfig().gateCpuWeight);
  gamingModeMonitor = createGamingModeMonitor({
    onChange: (active) => {
      void unityBroker.setGamingMode(active);
      for (const w of BrowserWindow.getAllWindows()) {
        try { if (!w.isDestroyed() && !w.webContents.isDestroyed()) w.webContents.send('app:gamingMode', active); } catch { /* window gone */ }
      }
    }
  });
  creditsLedger = new CreditsLedger({
    load: () => { try { return JSON.parse(readFileSync(creditsLedgerPath(), 'utf8')) as CreditsLedgerState; } catch { return null; } },
    save: (s) => { try { writeFileSync(creditsLedgerPath(), JSON.stringify(s)); } catch { /* retried at the next change */ } },
    usageRows: loggedCreditsUsage,
    now: () => Date.now(),
    notifyBoss: (subject, body, opts) => { hive.send({ to: 'god', act: 'inform', subject, body, requires_reply: false, ...(opts?.digest ? { digest: true } : {}) }, 'credits-ledger'); },
    reservedFor: () => readConfig().creditsReservedFor
  });
  libvirtBroker = new LibvirtBroker({
    hiveRoot: () => hive.root() ?? '',
    allowed: (id) => hive.capabilitiesOf(id).libvirt,
    isBoss: (id) => hive.isBossActor(id),
    run: runVirsh,
    password: () => integrations.getSecret(providerKeyRef(WIN11_PASSWORD_BACKEND)) ?? undefined,
    signInState: () => join(app.getPath('userData'), 'libvirt-signin.json'),
    wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    log: (event) => hive.appendLog(event)
  });
  creditsJobBroker = new CreditsJobBroker({
    hiveRoot: () => hive.root() ?? '',
    agent: (id) => { const w = hive.workspaceOf(id); return w ? { cwd: w.cwd, extraDirs: w.extraDirs } : null; },
    allowed: (id) => Array.isArray(readConfig().creditsJobAgents) && readConfig().creditsJobAgents!.includes(id),
    getKey: () => integrations.getSecret(providerKeyRef('anthropic')),
    notify: (id, subject, body) => { hive.send({ to: id, act: 'inform', subject, body, requires_reply: false }, 'credits-job'); },
    log: (event) => hive.appendLog(event),
    resultsRoot: () => hiveScratchRoot(),
    ledger: () => creditsLedger
  });
  creditsCardRunner = new CreditsCardRunner({
    getCard: (cardId) => {
      const list = (hive.tasks() as { tasks?: CreditsCardRecord[] }).tasks ?? [];
      return list.find((t) => t?.id === cardId) ?? null;
    },
    patchCard: (cardId, patch) => hive.patchTask(cardId, patch as never),
    hasKey: () => integrations.hasSecret(providerKeyRef('anthropic')),
    ledgerRefusal: () => creditsLedger.refusalFor('credits-card'),
    allowedRoots: () => {
      const root = hive.root() ?? '';
      const reg = hive.registry();
      const agentDirs = Object.values(reg.agents ?? {}).flatMap((a) => [a.cwd, ...(a.extraDirs ?? [])]);
      return [hiveScratchRoot(), ...(root ? projectRepos(root) : []), ...agentDirs].filter(Boolean);
    },
    mergeTargets: () => {
      const root = hive.root() ?? '';
      return root ? projectRepos(root) : [];
    },
    resolveDefaultCwd: (card, mode) => {
      if (card.assignee) {
        const ws = hive.workspaceOf(card.assignee);
        if (ws?.cwd) return ws.cwd;
      }
      const root = hive.root() ?? '';
      if (mode === 'readonly' && root && card.project) {
        const entry = projectEntry(root, card.project);
        if (entry.ok && entry.entry.repo) return entry.entry.repo;
      }
      return null;
    },
    runnerScript: () => app.isPackaged
      ? join(process.resourcesPath, 'credits-card-runner.mjs')
      : join(app.getAppPath(), 'resources', 'credits-card-runner.mjs'),
    sdkDir: () => readConfig().mergeReviewSdkDir || MERGE_REVIEW_DEFAULT_SDK_DIR,
    scratchRoot: () => hiveScratchRoot(),
    runCamp: (script, args, timeoutSec, jobId) =>
      creditsJobBroker.runCamp(script, args, timeoutSec, jobId),
    notifyBoss: (subject, body) => { hive.send({ to: 'god', act: 'inform', subject, body, requires_reply: false }, 'credits-card-runner'); },
    log: (event) => hive.appendLog(event),
    onStatusChange: (status) => {
      for (const w of allWindows) {
        if (w.isDestroyed() || w.webContents.isDestroyed()) continue;
        w.webContents.send('creditsCard:status', status);
      }
    }
  });
  hive.setCreditsCardHook((_sender, req, onStarted) => creditsCardRunner.run(req, onStarted));
  sdkCostTotals = new SdkCostTotals({
    load: () => { try { return JSON.parse(readFileSync(sdkCostTotalsPath(), 'utf8')) as Record<string, number>; } catch { return {}; } },
    save: (t) => {
      const tmp = `${sdkCostTotalsPath()}.${process.pid}.tmp`;
      mkdirSync(dirname(sdkCostTotalsPath()), { recursive: true });
      writeFileSync(tmp, JSON.stringify(t), { mode: 0o600 });
      renameSync(tmp, sdkCostTotalsPath());
    }
  });
  sdkCostMeter = new SessionCostMeter({
    load: () => { try { return JSON.parse(readFileSync(sdkCostBaselinePath(), 'utf8')) as Record<string, number>; } catch { return {}; } },
    save: (b) => {
      // Write a sibling temp file and rename it over the target, so a crash never leaves a half-written baseline file.
      const tmp = `${sdkCostBaselinePath()}.${process.pid}.tmp`;
      mkdirSync(dirname(sdkCostBaselinePath()), { recursive: true });
      writeFileSync(tmp, JSON.stringify(b), { mode: 0o600 });
      renameSync(tmp, sdkCostBaselinePath());
    }
  });
  agentSdkWorker = new AgentSdkWorkerEngine({
    hasKey: () => integrations.hasSecret(providerKeyRef('anthropic')),
    runnerScript: () => app.isPackaged
      ? join(process.resourcesPath, 'agent-sdk-worker-runner.mjs')
      : join(app.getAppPath(), 'resources', 'agent-sdk-worker-runner.mjs'),
    sdkDir: () => readConfig().mergeReviewSdkDir || MERGE_REVIEW_DEFAULT_SDK_DIR,
    agentHome: sdkAgentHome,
    jail: sdkWakeJail,
    scratchRoot: () => hiveScratchRoot(),
    runCamp: (script, args, timeoutSec, jobId, opts) => { seedSdkCostMeter(); return creditsJobBroker.runCamp(script, args, timeoutSec, jobId, { ...opts, kind: 'sdk-wake', cumulativeSessions: sdkCostMeter }); },
    reserveRefusal: () => creditsLedger.reserveRefusal('sdk-wake'),
    writePayload: (file, json) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, json, { mode: 0o600 }); },
    removePayload: (file) => rmSync(file, { force: true }),
    getSession: (id) => hive.lastSession(id),
    recordSession: (id, sid) => hive.recordSession(id, sid),
    event: (id, ev) => agentSdkScheduler.noteEvent(id, ev),
    pane: (id, text) => {
      agentSdkScheduler.noteStream(id);
      sendAgentSdkPane(id, text);
      const dir = join(hiveScratchRoot(), 'agent-sdk-panes');
      try { mkdirSync(dir, { recursive: true }); appendCappedLog(join(dir, `${id.replace(/[^A-Za-z0-9._-]/g, '_')}.log`), text); } catch { /* pane is best-effort */ }
    },
    log: (event) => hive.appendLog(event),
    onRun: (r) => hive.recordCardModelRun(r),
    hasMoreWork: (id) => hive.ownWorkReason(id, tasksOf(hive.tasks()), hive.inbox(id)) !== null,
    started: (id, cardId) => {
      control.sessionStarted(id, sessionWork(id, cardId));
      hive.startedSessionOn(id, cardId);
    },
    setDormant: (id) => hive.setDormancy({ dormant: [id], archived: [] }, { caller: 'sdk-worker:dormant', reason: 'SDK worker has no more work' }),
    sessionEnded: (id) => hive.forgetSession(id),
    defaults: () => {
      const c = readConfig();
      return { maxBudgetUsd: c.agentSdkMaxBudgetUsd, maxTurns: c.agentSdkMaxTurns };
    }
  });
  agentSdkScheduler = new AgentSdkScheduler({
    enrolled: () => (readConfig().agentSdkAgents ?? []).filter((id) => hive.registry().agents[id] && !hive.registry().agents[id].archived),
    modelOf: (id, card) => sdkWakeModelOf(id, card),
    effortOf: (id, card) => effortFor(card ?? sessionCard(id)),
    engineWait: (id, card) => sdkCardEngineWait(id, card),
    held: (id) => turnsHeld() || closingTime.isActive() || mergeOnlyHoldsAgent(id) || limitHeld(id) || control.snapshot(id).paused || control.snapshot(id).halted,
    doneHeld: (id, cardId) => hive.doneHeld(id, cardId),
    heldOff: (cardId) => hive.heldOffId(cardId),
    costs: sdkCostTotals,
    reserveRefusal: () => creditsLedger.reserveRefusal('sdk-wake'),
    cwdOf: (id) => {
      const cwd = hive.registry().agents[id]?.cwd;
      return cwd && existsSync(cwd) ? cwd : undefined;
    },
    tasks: () => tasksOf(hive.tasks()),
    inbox: (id) => hive.wakingInbox(id) as never,
    stateVersion: (boss) => {
      const root = hive.root();
      if (!root) return '';
      const mtime = (p: string): number => { try { return statSync(p).mtimeMs; } catch { return 0; } };
      const cfg = readConfig();
      const enrolled = (cfg.agentSdkAgents ?? []).filter((id) => hive.registry().agents[id] && !hive.registry().agents[id].archived);
      if (boss) enrolled.push(boss.id);
      const parts = [
        String(mtime(join(root, 'tasks.json'))),
        boss ? `${boss.id}:${boss.exhausted}:${boss.ptyLive}` : '',
        // The outbox too: a held done that is withdrawn makes its card startable again.
        ...enrolled.map((id) => `${id}:${mtime(join(root, 'agents', id, 'inbox'))}:${mtime(join(root, 'agents', id, 'outbox'))}`)
      ];
      return parts.join('|');
    },
    workScope: () => hive.root() ?? '',
    ...agentSdkReceiptStore(join(app.getPath('userData'), 'agent-sdk-receipts')),
    prompt: (id, pick, { tasks, messages, retry }) => {
      const root = hive.root() ?? '';
      const dir = join(root, 'agents', id);
      const retryNote = retry.length ? `\n\n[RETRY] Your last wake ended without sending done; finish the card ${retry.join(', ')} (send its done once it is finished, or park it with waitingOn restart, card or date once it waits on something outside you).` : '';
      return startPromptText({
        isGod: pick.boss === true, engine: campToolEngine(hive.agentProvider(id)), memoryPath: join(dir, 'memory.md'), archivePath: join(dir, 'memory-archive.md'), memoryChars: 0,
        myTasksPath: join(dir, 'my-tasks.md'), tasksPath: join(root, 'tasks.json'), inboxDir: join(dir, 'inbox'),
        tasks: tasks.map((t) => startTaskOf(t)),
        messages: messages.map((m) => ({ ...m, id: String(m.id ?? '?') })),
        hiveRoot: root,
        owned: hive.offerCards(id, ownedStartCards(id, tasksOf(hive.tasks()) as Array<NudgeCard & WakeTask>)).cards
      }) + `\n\n[WAKE] This is a ${pick.kind} wake on the headless agent-sdk engine. Report steps and outbox mail through the hive CLI as usual, then stop when the work is done.` + retryNote;
    },
    wake: (req) => agentSdkWorker.wake(sdkWakeRequestFor(req, {
      systemPrompt: (id) => hive.bossSystemPrompt(id),
      mcpServers: (id) => hive.bossMcpServers(id, { campMcpServerPath: readConfig().campMcpServerPath, campConfigPath: configPath() }),
      compactRule: () => contextRule('compact'),
      compactAt: (id) => compactAtFor(id, readConfig().agentAutoCompactAt?.[id], readConfig().contextLimits),
      workerCompactAt: () => readConfig().contextLimits?.workers
    })),
    bossSdk: () => bossSdkGate(),
    giveUp: ({ agentId, cardId, attempts, lastError }) => {
      const errText = lastError ? `last wake error: ${lastError}` : 'no wake error';
      const note = `${new Date().toISOString()} harness: given up after ${attempts} unfinished headless wakes; ${errText}`;
      if (!hive.blockCardWithNote(cardId, note, { assignee: agentId, statuses: ['todo', 'doing'] })) return;
      if (agentId === hive.registry().godId) {
        hive.appendLog({ kind: 'agent-sdk-boss-giveup', agentId, cardId, attempts, lastError: lastError || 'no wake error' });
        return;
      }
      hive.send({ to: 'boss', act: 'inform', subject: `SDK worker gave up on ${cardId}`,
        body: `${agentId} ended ${attempts} headless wakes without finishing card ${cardId}; Camp set it blocked and stopped waking it. ${lastError ? `Last wake error: ${lastError}.` : 'No wake error.'} Re-scope, raise the per-wake budget, or reassign it.`,
        requires_reply: false } as never, 'harness');
    },
    pane: sendAgentSdkPane,
    log: (event) => hive.appendLog(event),
    onRefused: (agentId) => { poolWakeRetry.sdkRefused(agentId); }
  });
  agentInterrupter = createAgentInterrupter({
    now: () => Date.now(),
    bossId: () => hive.registry().godId ?? null,
    agent: (id) => {
      const reg = hive.registry();
      const a = reg.agents[id];
      return a && !a.archived ? { id, isGod: a.isGod === true || id === reg.godId, provider: a.provider } : null;
    },
    session: (id) => {
      const ptyId = ptyForAgent(id);
      const pid = ptyId ? ptyManager.list().find((p) => p.id === ptyId)?.pid : undefined;
      if (!ptyId || !pid || !isAlive(pid)) return null;
      return { ptyId, pid, midTurn: !agentAtRest(id) };
    },
    sdk: { isRunning: (id) => agentSdkScheduler.isRunning(id), stop: (id) => agentSdkScheduler.stop(id) },
    writePty: (ptyId, data) => ptyManager.write(ptyId, data).ok,
    submitPrompt: typeInterruptPrompt,
    procs: readProcTable,
    kill: (pid, signal) => { process.kill(pid, signal); },
    isAlive,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    holdDelivery: (id, on) => control.holdForInterrupt(id, on),
    deliverMail: (id, subject, body) => { hive.send({ to: id, act: 'inform', subject, body, requires_reply: false }, 'harness'); },
    appendLog: (e) => hive.appendLog(e),
    notify: (agentId, info) => {
      const reg = hive.registry();
      const byName = info.by === reg.godId ? 'Boss' : info.by === FREEZE_ACTOR ? 'Camp' : (reg.agents[info.by]?.name ?? info.by);
      try { liveWebContents()?.send('hive:agentInterrupted', { agentId, ...info, byName }); } catch { /* window gone */ }
    }
  });
  hive.setInterruptAgentHook((sender, body) => agentInterrupter.interrupt(sender, body));
  hive.setFreezeInterruptHook((order) => {
    void agentInterrupter.freeze(order).then((r) => { if (!r.ok) console.warn(`[freeze] ${order.agentId} not interrupted: ${r.error}`); });
  });
}
export function startDropFolderWatcher(): void {
  if (!hive.enabled()) return;
  dropFolderWatcher.start();
}

// ─── Relayed ASK ME answers ─────────────────────────────────────────────────
// answer_ask on the camp-propose or camp MCP queues into <hive>/ask-answers/; this applies
// each one through the same patchTask + routeHumanAnswer path as hive:answerAsk.
export const ASK_RELAY_POLL_MS = 5_000;
export function askRelayTick(): void {
  const root = hive.root();
  if (!hive.enabled() || !root) return;
  try {
    applyAskAnswers(root, {
      tasks: () => hive.tasks(),
      patchTask: (id, patch) => hive.patchTask(id, patch as Partial<Omit<HiveTask, 'id'>>),
      routeAnswer: (id, q, a) => { hive.routeHumanAnswer(id, q, a); },
      reject: (relay, reason) => {
        hive.send({ to: 'boss', act: 'inform', ...rejectionMail(relay, reason) }, 'harness');
      }
    });
    applyRulingCloses(root, {
      tasks: () => hive.tasks(),
      patchTask: (id, patch) => hive.patchTask(id, patch as Partial<Omit<HiveTask, 'id'>>),
      closeTask: (id, patch) => hive.closeTask(id, patch as Partial<Omit<HiveTask, 'id'>>),
      log: (entry) => hive.appendLog(entry),
      reject: (close, reason) => {
        hive.send({ to: 'boss', act: 'inform', ...closeRejectionMail(close, reason) }, 'harness');
      }
    });
    applyOutsideDone(root, {
      tasks: () => hive.tasks(),
      patchTask: (id, patch) => hive.patchTask(id, patch as Partial<Omit<HiveTask, 'id'>>),
      closeTask: (id, patch) => hive.closeTask(id, patch as Partial<Omit<HiveTask, 'id'>>),
      log: (entry) => hive.appendLog(entry),
      isBoss: (agentId) => hive.isBossActor(agentId),
      review: (report, why) => {
        hive.send({ to: 'boss', act: 'inform', ...outsideDoneReviewMail(report, why) }, 'harness');
      },
      reject: (report, reason) => {
        hive.send({ to: 'boss', act: 'inform', ...outsideDoneRejectionMail(report, reason) }, 'harness');
      }
    });
  } catch (e) {
    console.error('[ask-relay]', e);
  }
  // Its own try: a bad opportunities file must not stop answers and closes, nor they it.
  try {
    opportunityTick(root, opportunityDeps);
  } catch (e) {
    console.error('[opportunities]', e);
  }
}

export const opportunityDeps: OpportunityDeps = {
  tasks: () => hive.tasks(),
  log: (entry) => hive.appendLog(entry),
  mailBoss: (mail) => { hive.send({ to: 'boss', ...mail }, 'harness'); }
};

// ─── Unity broker ───────────────────────────────────────────────────────────
// Agents with the unity flag drop requests into agents/<id>/unity-requests/; main
// runs Unity in batch mode inside a GPU-passing bwrap (main/unityBroker.ts).
export let unityBroker!: UnityBroker;

export let gamingModeMonitor!: ReturnType<typeof createGamingModeMonitor>;
export const creditsLedgerPath = (): string => join(app.getPath('userData'), 'credits-ledger.json');
/** Every credits-usage row in log.jsonl as the spend it adds, read once to seed the ledger. */
export function loggedCreditsUsage(): Array<{ ts: number; costUsd: number }> {
  return creditsSpendFromLog(logRows(hive.root() ?? '').rows('credits-usage'));
}
export let creditsLedger!: CreditsLedger;
export let creditsJobBroker!: CreditsJobBroker;
export let libvirtBroker!: LibvirtBroker;
export let creditsCardRunner!: CreditsCardRunner;
// Resumed SDK sessions report cumulative cost per result row; this meter turns rows into deltas, with its
// baselines persisted across restarts and seeded (read-only) from earlier credits-usage log rows.
// Settled spend per headless worker, summed over its finished wakes and kept across restarts (the PTY total's counterpart).
export const sdkCostTotalsPath = (): string => join(hiveScratchRoot(), 'agent-sdk-cost-totals.json');
export let sdkCostTotals!: SdkCostTotals;
export const sdkCostBaselinePath = (): string => join(hiveScratchRoot(), 'agent-sdk-cost-baselines.json');
export let sdkCostMeter!: SessionCostMeter;
export let sdkCostSeeded = false;
export function seedSdkCostMeter(): void {
  if (sdkCostSeeded || !hive.enabled()) return;
  sdkCostSeeded = true;
  try { sdkCostMeter.seedFromLog(hive.logTail(20000) as Array<Record<string, unknown>>); } catch { /* baselines then start at zero */ }
}
// The agent-sdk worker engine (main/agentSdkWorker.ts): a wake runs headless on the Console key only.
// Opt-in: nothing calls wake() unless an agent's `engines` list names "agent-sdk".
/** An agent-sdk worker's persistent HOME (its session store); holds no login. */
export function sdkAgentHome(id: string): string {
  return join(hiveScratchRoot(), 'agent-sdk-homes', id.replace(/[^A-Za-z0-9._-]/g, '_'));
}

/** The worker jail for one agent-sdk wake (card 3122): the PTY worker's plan plus the SDK home,
 *  and its proxy for the wake. An agent outside sandboxedAgents gets no plan; a jail that cannot
 *  be built refuses the wake, as it refuses a PTY spawn. */
export async function sdkWakeJail(id: string, cwd: string): Promise<{ ok: true; plan?: JailPlan; release: () => void } | { ok: false; error: string }> {
  const reviewer = hive.isReviewerAgent(id);
  if (!reviewer && !isJailed(readConfig(), id)) return { ok: true, release: () => {} };
  const refuse = (error: string): { ok: false; error: string } => {
    console.error(`[agentJail] refusing the agent-sdk wake of ${id}: ${error}`);
    hive.appendLog({ kind: 'agent-jail-refused', agentId: id, engine: 'agent-sdk', error });
    jailRefusals.refused(id, error, Date.now());
    return { ok: false, error };
  };
  const home = sdkAgentHome(id);
  try { mkdirSync(home, { recursive: true }); } catch (e) { return refuse(`could not create the agent-sdk home ${home}: ${String(e)}`); }
  const jail = agentJail(id, SDK_JAIL_PROVIDER, cwd, false, reviewer ? 'reviewer' : 'worker', [home]);
  if (!jail.ok) return refuse(jail.error);
  const owner = `agent-sdk-${id}-${Date.now()}`;
  if (jail.plan.net) {
    const err = await startAgentJailProxy(id, owner, SDK_JAIL_PROVIDER, jail.plan.net.dir, jail.plan.net.loopbackPorts);
    if (err) return refuse(err);
  }
  return { ok: true, plan: jail.plan, release: () => stopAgentJailProxy(id, owner) };
}

/** The agent-sdk engine runs Claude Code, so its jail takes the claude provider's state and hosts. */
export const SDK_JAIL_PROVIDER = 'claude';

export let agentSdkWorker!: AgentSdkWorkerEngine;
/** Whether nothing can launch this agent now: archived or unregistered, an SDK worker whose wake the credits refuse, or a PTY agent with no session (card 2113). */
export function agentOffNow(id: string): boolean {
  const agent = hive.registry().agents[id];
  const sdk = isAgentSdkAgent(id);
  return agentSwitchedOff({
    registered: !!agent, archived: !!agent?.archived, sdkEnrolled: sdk,
    sdkWakeRefused: sdk && creditsLedger.refusalFor('sdk-wake') !== null,
    hasSession: !sdk && rosterHasAgent(roster.read(), id)
  });
}
/** Agents enrolled in the headless agent-sdk engine: only those named in config, never inferred. */
export function isAgentSdkAgent(id: string): boolean {
  return (readConfig().agentSdkAgents ?? []).includes(id);
}
/** Stream pane text to the agent's xterm over its pty:data channel (no PTY exists; the renderer pane just listens). */
export function sendAgentSdkPane(id: string, text: string): void {
  const wc = liveWebContents();
  if (!wc) return;
  try { wc.send(`pty:data:${id}`, text.replace(/\r?\n/g, '\r\n')); } catch { /* window torn down */ }
}
export const sdkModelPickErrorsLogged = new Set<string>();
/** Agents whose refused PTY spawn has its one audit row this app run. */
export const sdkSpawnRefusalLogged = new Set<string>();
/** The last headless wake each agent ran (its entry and the roster at its start), read by the fleet row (fleetEngine.ts). */
export const sdkWakeEntries = new Map<string, SdkWakeRecord>();
/** The roster's entry for an agent, as the fleet row reads it: the PTY session it was last spawned or switched onto. */
export function rosterEntryOf(agentId: string): AgentModelEntry {
  const r = limitRosterAgents();
  const view = [...r.live, ...r.dormant].find((v) => v.id === agentId);
  return view?.current ?? { provider: hive.registry().agents[agentId]?.provider ?? 'claude' };
}
/** The headless wake's model (main/agentSdkScheduler.ts sdkWakeModelFor), wired to the live roster and picker. */
export function sdkWakeModelOf(agentId: string, card?: PickCard): string | undefined {
  const cfg = readConfig();
  const rosterAtStart = rosterEntryOf(agentId);
  const model = sdkWakeModelFor(agentId, {
    configured: (id) => cfg.agentSdkModels?.[id],
    localOnly: (id) => isLocalOnlyAgent(cfg, id),
    roster: () => { const r = limitRosterAgents(); return [...r.live, ...r.dormant]; },
    choose: (req) => agentPicker.choose(req),
    cardlessPick: (id) => {
      const next = sdkCardEngineWait(id) ? sessionCard(id) : undefined;
      return next && { ...next, engine: undefined };
    },
    lift: (id, m) => {
      // No model means the SDK worker's own default, which is Sonnet. Judged on the wake's lead card.
      if (!noSonnetFor(id, card)) return m;
      return liftOffSonnet(parseModelTiers(cfg.modelTiers), { provider: 'claude', ...(m ? { model: m } : {}) })?.model ?? m;
    },
    onError: (id, e) => {
      if (sdkModelPickErrorsLogged.has(id)) return;
      sdkModelPickErrorsLogged.add(id);
      hive.appendLog({ kind: 'agent-sdk-pick-error', agentId: id, error: e instanceof Error ? e.message : String(e) });
    }
  }, card);
  sdkWakeEntries.set(agentId, { entry: sdkWakeEntry(model), rosterAtStart });
  return model;
}
export let agentSdkScheduler!: AgentSdkScheduler;

/** Host process table for commandPids: pid, ppid and process group from /proc. Empty off Linux. */
export function readProcTable(): ProcRow[] {
  const rows: ProcRow[] = [];
  let pids: string[];
  try { pids = readdirSync('/proc').filter((d) => /^\d+$/.test(d)); } catch { return rows; }
  for (const d of pids) {
    try {
      const row = parseProcStat(Number(d), readFileSync(`/proc/${d}/stat`, 'utf8'));
      if (row) rows.push(row);
    } catch { /* exited between readdir and read */ }
  }
  return rows;
}

/** Text to Enter, as nudgeWorker types it. */
export const INTERRUPT_TYPE_TO_ENTER_MS = 140;
/** Fewer Enter retries than a fresh-session nudge: the TUI is already up, and the Boss's tool waits on the answer. */
export const INTERRUPT_EXTRA_PRESSES = 2;
export const INTERRUPT_MAX_WAIT_MS = 8_000;

/** Type an interrupt prompt into an agent's PTY; true once its engine confirms the submit (or, for one with no submit hook, once Enter went in). */
export async function typeInterruptPrompt(agentId: string, ptyId: string, text: string): Promise<boolean> {
  const provider = hive.registry().agents[agentId]?.provider;
  const wrote = ptyManager.write(ptyId, provider === 'codex' ? `\x1b[200~${text}\x1b[201~` : text);
  if (!wrote.ok) return false;
  await new Promise((r) => setTimeout(r, INTERRUPT_TYPE_TO_ENTER_MS));
  const pressEnter = async (): Promise<void> => {
    const submitted = ptyManager.write(ptyId, '\r');
    if (!submitted.ok) throw new Error(submitted.error ?? `pty write failed: ${ptyId}`);
  };
  const acknowledges = provider === undefined || provider === 'claude' || provider === 'codex' || provider === 'gemini' || provider === 'antigravity';
  if (!acknowledges) { await pressEnter(); return true; }
  return pressEnterUntilSubmitted(pressEnter, () => promptSubmits.arm(agentId), SUBMIT_CONFIRM_MS, INTERRUPT_EXTRA_PRESSES, INTERRUPT_MAX_WAIT_MS);
}

/** Boss interrupt and freeze orders (card task-20261207-boss-interrupt): Esc, optional kill of the agent's own commands, the message as its next prompt. */
export let agentInterrupter!: ReturnType<typeof createAgentInterrupter>;
