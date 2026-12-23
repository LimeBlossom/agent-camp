// HiveManager: hive and agent folder setup, shims and hook installs for Claude, Codex and Gemini.
// Each function is a HiveManager method moved verbatim (card 4500); the class keeps a one-line delegate, so call it as this.name().
import { AGENT_MCP_IDS, type AgentMcp, type AgentMcpId, claudeMcpConfig, cleanAgentMcp, enabledAgentMcp, setCodexMcpServers } from '../shared/agentMcp';
import { CAMP_EFFORT } from '../shared/effort';
import { CARD_NEEDS, type CardNeed, cardNeedsOf, chromeLaunch } from '../shared/cardNeeds';
import { CLAUDE_HOOK_ADAPTER, codexClaudeHookCommands } from './claudeHookAdapter';
import { CODEX_SUBAGENT_CATALOG, catalogFetchedAt, codexNoSubagentArgs, disableCodexSubagents, stripSubagentCatalog } from '../shared/codexSubagents';
import { logRows } from './jsonlFollow';
import { CORE_CAP, EMPTY_LAYER, WORKER_PACK_CAP, type ContextManifest, type KindLayer, agentNames, agentServersFirst, buildCore, buildPack, buildPackParts, guardDenialRates, manifestLint, manifestLintToMail, MANIFEST_LINT_MAILED_FILE, CONTEXT_MANIFEST_FILE, memoryFileNames, skillNames, workerAgentMcp, workerDisallowedTools, workerSkillOverrides } from './contextPack';
import { agyConfigHasCamp } from './campRole';
import { CardContextError, priorAssigneeLine } from './cardClone';
import { type ChildProcess, spawn } from 'node:child_process';
import { type CodexSandboxLevel, isCodexSandboxLevel, mergeHookTrust, normalizeCodexSandbox, setSandboxWorkspaceWrite, setTomlTableKey, setTopLevelTomlKey, trustOwnHooks } from '../shared/codexSandbox';
import { CreditsOnlyRouteError, creditsKeyHelper } from './creditsOnly';
import { type ArchiveCause, archiveRefusal, causeFields, causeProblem } from './archive-cause';
import { HIVE_ACK_CJS, hiveAckSh } from './hiveAck';
import { HIVE_ARCHIVE_CJS } from './hiveArchive';
import { HIVE_CARD_CJS } from './hiveCard';
import { HIVE_SEND_CJS, hiveSendSh } from './hiveSendReceipt';
import { HIVE_SHOT_CJS } from './hiveShot';
import { MEMPALACE_SEARCH_LOG_CJS } from './mempalaceSearchLog';
import { type McpStdioSpec, catalogMcpServers } from '../shared/mcpCatalog';
import { type SpawnedWorkerRecord, retiredOnClose } from '../shared/spawnedWorkers';
import { planDormancy, type StartWork } from '../shared/dormantWake';
import { PICHU_ID, PICHU_NAME, PICHU_ROLE } from '../shared/bossLane';
import { agentGitDirs, enclosingRepo, gitDirsOf } from './gitDirs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { bridgeOf, isClaudeProvider, isHiveAwareProvider, providerPreset } from '../shared/agentProvider';
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { claudeConfigDir } from './claudeConfigFence';
import { cleanExtraDirs, extraDirsOf } from '../shared/workspace';
import { createHash } from 'node:crypto';
import { expandTilde } from './fs';
import { hiveScratchRoot } from './workspacePaths';
import { homedir } from 'node:os';
import { preferredAgentRole } from '../shared/agentRole';
import { BOSS_WEB_TOOLS, CORE_RATES_TTL_MS, PROTOCOL_STAMP_FILES, PROXY_BIND_ATTEMPTS, PROXY_BIND_BACKOFF_MS, ensureMineIgnore, writeIfChangedIn, type AgentMeta, type HiveMessage, type HiveTask, type McpDefaultsMap, type Registry, type SpawnInjection, type WorkerContext } from './hiveTypes';
import { COMMANDS_MD, GEMINI_HOOK_SHIM, HIVE_BLENDER_SH, HOOK_SHIM, PROTOCOL_MD, PROXY_BRIDGE_SHIM, listCodexHooks, protocolBossMarkdown } from './hiveDocs';
import type { HiveManager } from './hive';

/** Write the `node` shim described above. Best-effort: on failure the dir is
 *  simply absent from PATH and behavior is exactly as before. */
export function writeRuntimeShims(this: HiveManager): void {
  const dir = this.runtimeBinDir();
  if (!dir) return;
  try {
    this.store.mkdirp(dir);
    if (process.platform === 'win32') {
      writeIfChangedIn(
        this.store,
        join(dir, 'node.cmd'),
        `@echo off\r\nset ELECTRON_RUN_AS_NODE=1\r\n"${process.execPath}" %*\r\n`
      );
      writeIfChangedIn(this.store, join(dir, '..', 'hive-ack.cjs'), HIVE_ACK_CJS);
      writeIfChangedIn(this.store, join(dir, 'hive-ack.cmd'), `@echo off\r\nset ELECTRON_RUN_AS_NODE=1\r\n"${process.execPath}" "%~dp0..\\hive-ack.cjs" %*\r\n`);
      writeIfChangedIn(this.store, join(dir, '..', 'hive-archive.cjs'), HIVE_ARCHIVE_CJS);
      writeIfChangedIn(this.store, join(dir, 'hive-archive.cmd'), `@echo off\r\nset ELECTRON_RUN_AS_NODE=1\r\n"${process.execPath}" "%~dp0..\\hive-archive.cjs" %*\r\n`);
      writeIfChangedIn(this.store, join(dir, '..', 'hive-card.cjs'), HIVE_CARD_CJS);
      writeIfChangedIn(this.store, join(dir, 'hive-card.cmd'), `@echo off\r\nset ELECTRON_RUN_AS_NODE=1\r\n"${process.execPath}" "%~dp0..\\hive-card.cjs" %*\r\n`);
      writeIfChangedIn(this.store, join(dir, '..', 'hive-send.cjs'), HIVE_SEND_CJS);
      writeIfChangedIn(this.store, join(dir, 'hive-send.cmd'), `@echo off\r\nset ELECTRON_RUN_AS_NODE=1\r\n"${process.execPath}" "%~dp0..\\hive-send.cjs" %*\r\n`);
    } else {
      const p = join(dir, 'node');
      writeIfChangedIn(this.store, p, `#!/bin/sh\nELECTRON_RUN_AS_NODE=1 exec "${process.execPath}" "$@"\n`);
      this.store.chmod(p, 0o755);
      const blender = join(dir, 'hive-blender');
      writeIfChangedIn(this.store, blender, HIVE_BLENDER_SH);
      this.store.chmod(blender, 0o755);
      const ackCjs = join(dir, '..', 'hive-ack.cjs');
      writeIfChangedIn(this.store, ackCjs, HIVE_ACK_CJS);
      const ack = join(dir, 'hive-ack');
      writeIfChangedIn(this.store, ack, hiveAckSh(process.execPath, ackCjs));
      this.store.chmod(ack, 0o755);
      const archiveCjs = join(dir, '..', 'hive-archive.cjs');
      writeIfChangedIn(this.store, archiveCjs, HIVE_ARCHIVE_CJS);
      const archive = join(dir, 'hive-archive');
      writeIfChangedIn(this.store, archive, hiveAckSh(process.execPath, archiveCjs));
      this.store.chmod(archive, 0o755);
      const cardCjs = join(dir, '..', 'hive-card.cjs');
      writeIfChangedIn(this.store, cardCjs, HIVE_CARD_CJS);
      const cardBin = join(dir, 'hive-card');
      writeIfChangedIn(this.store, cardBin, hiveAckSh(process.execPath, cardCjs));
      this.store.chmod(cardBin, 0o755);
      const sendCjs = join(dir, '..', 'hive-send.cjs');
      writeIfChangedIn(this.store, sendCjs, HIVE_SEND_CJS);
      const send = join(dir, 'hive-send');
      writeIfChangedIn(this.store, send, hiveSendSh(process.execPath, sendCjs));
      this.store.chmod(send, 0o755);
      // Card 2493: no wait binary; a long job's result lands on its card. Remove an older Camp's copy.
      for (const stale of [join(dir, 'hive-unity-wait'), join(dir, '..', 'hive-unity-wait.cjs')]) {
        try { this.store.remove(stale); } catch { /* not there */ }
      }
      const shotCjs = join(dir, '..', 'hive-shot.cjs');
      writeIfChangedIn(this.store, shotCjs, HIVE_SHOT_CJS);
      const shot = join(dir, 'hive-shot');
      writeIfChangedIn(this.store, shot, hiveAckSh(process.execPath, shotCjs));
      this.store.chmod(shot, 0o755);
      // `mempalace` search logger. Its own dir, PREPENDED to PATH (pty.withHiveSearchLog): the
      // runtime dir is appended, so a `mempalace` there would lose to the user's own install.
      const logDir = join(dir, '..', 'search-log');
      this.store.mkdirp(logDir);
      const logCjs = join(dir, '..', 'mempalace-search-log.cjs');
      writeIfChangedIn(this.store, logCjs, MEMPALACE_SEARCH_LOG_CJS);
      const logShim = join(logDir, 'mempalace');
      writeIfChangedIn(this.store, logShim, hiveAckSh(process.execPath, logCjs));
      this.store.chmod(logShim, 0o755);
    }
  } catch (e) {
    console.error('[hive] writeRuntimeShims failed:', e);
  }
}


/** Build a hook command string that runs `script` under the guaranteed node,
 *  DOUBLE-QUOTED (safe for paths with spaces). */
export function nodeRun(this: HiveManager, script: string, ...args: string[]): string {
  const launcher = this.nodeLauncher();
  return [launcher ? `"${launcher}"` : 'node', `"${script}"`, ...args].join(' ');
}


/** Same, but UNQUOTED — only for configs or platforms that cannot preserve
 *  embedded quotes. POSIX JSON hook configs must use nodeRun() because the
 *  user-selected hive path may legitimately contain spaces. */
export function nodeRunUnquoted(this: HiveManager, script: string, ...args: string[]): string {
  return [this.nodeLauncher() ?? 'node', script, ...args].join(' ');
}


// — bootstrap —

/** Create the hive skeleton + git repo if missing. Idempotent. */
export function ensureHive(this: HiveManager): void {
  const root = this.root();
  if (!root) return;
  this.store.mkdirp(join(root, 'agents'));

  // Card 3997: spawns call ensureHive often. The protocol files are read, hashed and reconciled only when one of them
  // (or the hash record) changed on disk since the last pass; otherwise a repeat call costs four stats.
  if (this.protocolStamp.get(root) !== this.protocolFilesStamp(root)) {
    this.ensureProtocolFiles(root);
    this.protocolStamp.set(root, this.protocolFilesStamp(root));
  }

  const registry = join(root, 'registry.json');
  if (!this.store.exists(registry)) {
    this.writeJson(registry, { godId: null, agents: {} } as Registry);
  }
  if (this.standingDispatcher) this.ensureDispatcher(root);
  const userCodexHome = join(homedir(), '.codex');
  for (const [id, agent] of Object.entries(this.registry().agents)) {
    const codexHome = join(root, 'agents', id, '.codex');
    if (agent.provider === 'codex' && this.store.exists(codexHome)) {
      this.exposeCodexDataDirs(codexHome, userCodexHome, id);
    }
  }
  const board = join(root, 'board.md');
  if (!this.store.exists(board)) {
    writeIfChangedIn(this.store, board, '# Hive board\n\n_Shared plans live here. The Boss is the scribe._\n');
  }
  const tasks = join(root, 'tasks.json');
  if (!this.store.exists(tasks)) this.writeJson(tasks, { tasks: [] });
  const log = join(root, 'log.jsonl');
  if (!this.store.exists(log)) writeIfChangedIn(this.store, log, '');

  // Keep the churny/ephemeral live files out of the hive git repo.
  const gitignore = join(root, '.gitignore');
  // `crashes/` holds raw PTY output from abnormal agent exits. It is
  // DELIBERATELY ignored: that output is whatever the provider printed, which
  // can include tokens, paths and prompt fragments, and the hive repo is
  // committed on every change — a secret written there would be permanent.
  // log.jsonl gets the structured, non-sensitive fields; the dump stays local.
  const want = ['fleet.json', 'fleet.json.tmp', 'hooks.sock', 'cost-ledger.jsonl', 'crashes/', '.camp-activity/', '.DS_Store',
    // Card 5368: the migration's full tasks.json backup and the archive lock stay local.
    'tasks.json.bak-archive-*', 'tasks-archive.lock', 'speed-summary.md', 'speed-summary.md.tmp', 'unity-run-history.json'];
  let lines: string[] = [];
  if (this.store.exists(gitignore)) { try { lines = this.store.readText(gitignore).split('\n'); } catch { lines = []; } }
  const missing = want.filter((w) => !lines.includes(w));
  if (missing.length) writeIfChangedIn(this.store, gitignore, [...lines.filter(Boolean), ...missing].join('\n') + '\n');

  // The hook shim: a dumb pipe between a `claude` hook and our UDS. Refreshed
  // on every bootstrap so it tracks code changes.
  this.store.mkdirp(join(root, 'bin'));
  writeIfChangedIn(this.store, this.shimPath()!, HOOK_SHIM);
  // The proxy-bridge sidecar for hookless CLIs (qwen). Same refresh policy.
  writeIfChangedIn(this.store, this.proxyShimPath()!, PROXY_BRIDGE_SHIM);
  // Runs the user's Claude hooks for Codex workers (installCodexHooks registers it).
  writeIfChangedIn(this.store, join(root, 'bin', 'claude-hook-adapter.cjs'), CLAUDE_HOOK_ADAPTER);
  // The bundled-node launcher every shim above is invoked through — MUST be
  // written before any hook installer runs (they probe for it).
  this.writeNodeLauncher();
  // …and the PATH-visible `node` fallback for the agent's OWN subprocesses.
  this.writeRuntimeShims();

  if (!this.store.exists(join(root, '.git'))) {
    this.git(['init', '-q'], root);
    this.commit('hive: init');
  }
  this.ensuredHiveRoot = root;
}


/** Pichu, the Boss's dispatcher lane (shared/bossLane.ts): a dormant registry entry with an inbox, so
 *  dispatcher mail lands and the renderer's dormant wake starts it. An existing hive gains it on first boot. */
export function ensureDispatcher(this: HiveManager, root: string): void {
  const reg = this.registry();
  // A hive without a Boss has no lane to split.
  if (!reg.godId) return;
  const prev = reg.agents[PICHU_ID];
  const dir = join(root, 'agents', PICHU_ID);
  this.store.mkdirp(join(dir, 'inbox', '.done'));
  this.store.mkdirp(join(dir, 'outbox', '.sent'));
  if (prev?.isDispatcher && prev.directAssignOnly && prev.role === PICHU_ROLE) return;
  const godCwd = reg.godId ? reg.agents[reg.godId]?.cwd : undefined;
  reg.agents[PICHU_ID] = prev
    ? { ...prev, isDispatcher: true, directAssignOnly: true, role: PICHU_ROLE }
    : { id: PICHU_ID, name: PICHU_NAME, provider: 'claude', role: PICHU_ROLE, capabilities: [], cwd: godCwd ?? root, isDispatcher: true, directAssignOnly: true, status: 'idle', lastSeen: 0, dormant: true };
  this.atomicWriteJson(join(root, 'registry.json'), reg);
  this.appendLog({ kind: 'dispatcher-ensured', agentId: PICHU_ID, created: !prev });
}


/** mtime and size of the protocol files and their hash record; any edit, removal or rewrite changes it. */
export function protocolFilesStamp(this: HiveManager, root: string): string {
  return PROTOCOL_STAMP_FILES.map((name) => {
    const s = this.store.stat(join(root, name));
    return s ? `${s.mtimeMs}:${s.size}` : 'missing';
  }).join('|');
}


/** Writes PROTOCOL.md, PROTOCOL-BOSS.md and COMMANDS.md from the bundle unless the hive copy was edited since the
 *  last bundle (that copy is kept and logged), and records the bundle's hashes. */
export function ensureProtocolFiles(this: HiveManager, root: string): void {
  const hashPath = join(root, '.bundled-protocol-hashes.json');
  let previous: Record<string, string> = {};

  try { previous = JSON.parse(this.store.readText(hashPath)); } catch { /* first upgrade */ }
  const hashes: Record<string, string> = {};
  for (const [name, bundled] of Object.entries({
    'PROTOCOL.md': PROTOCOL_MD, 'PROTOCOL-BOSS.md': protocolBossMarkdown(), 'COMMANDS.md': COMMANDS_MD
  })) {
    const path = join(root, name);
    const hash = (text: string): string => createHash('sha256').update(text).digest('hex');
    hashes[name] = hash(bundled);
    // Before hash tracking, every bootstrap replaced these with the bundle.
    if (!this.store.exists(path) || !previous?.[name] || hash(this.store.readText(path)) === previous[name]) {
      writeIfChangedIn(this.store, path, bundled);
    } else {
      // Once per file content: spawns call ensureHive often and the file stays edited.
      const keptKey = name + ':' + hash(this.store.readText(path));
      if (!this.loggedKeptProtocol.has(keptKey)) {
        this.loggedKeptProtocol.add(keptKey);
        this.appendLog({ kind: 'protocol-file-kept', file: name });
      }
    }
  }
  writeIfChangedIn(this.store, hashPath, JSON.stringify(hashes, null, 2));
}


/** For per-write and per-spawn paths: ensureHive rewrites shims and protocol files, too costly on every ledger
 *  save or spawn. App start runs the full bootstrap; a deleted ledger, protocol or bin dir reruns it. */
export function ensureHiveOnce(this: HiveManager): void {
  const root = this.root();
  if (root && this.ensuredHiveRoot === root
    && ['tasks.json', 'PROTOCOL.md', 'bin'].every((name) => this.store.exists(join(root, name)))) return;
  this.ensureHive();
}


/** Points a registry entry whose cwd is invalid (cwdValid false) at the folder a card start placed. A valid
 *  cwd is the Boss's to set and is left alone. */
export function refreshInvalidCwd(this: HiveManager, root: string, id: string, cwd: string): void {
  const reg = this.registry();
  const entry = reg.agents[id];
  if (!entry || entry.cwdValid !== false) return;
  entry.cwd = cwd;
  entry.cwdValid = true;
  this.atomicWriteJson(join(root, 'registry.json'), reg);
}



/** Validate an agent's cwd the way a spawn does — it must be an ABSOLUTE path
 *  that exists as a directory. Surfaced as `cwdValid` on the registry entry so
 *  the roster reliably exposes whether a worker's working directory is usable.
 *  Best-effort; never throws (a stat error degrades to invalid). */
export function cwdValidity(this: HiveManager, cwd: string | undefined): { valid: boolean; issue: string | null } {
  if (!cwd || typeof cwd !== 'string') return { valid: false, issue: 'missing' };
  // Defense-in-depth: a `~/…` cwd from an older registry entry (written before
  // ingestion-time expansion) would read as 'not-absolute' forever. Expand first
  // so the roster reports the truth about the directory the spawn would use.
  cwd = expandTilde(cwd);
  if (!isAbsolute(cwd)) return { valid: false, issue: 'not-absolute' };
  try {
    return statSync(cwd).isDirectory()
      ? { valid: true, issue: null }
      : { valid: false, issue: 'not-a-directory' };
  } catch {
    return { valid: false, issue: 'missing-dir' };
  }
}



/**
 * Ensure an agent's workspace + registry entry, returning the spawn injection
 * (provider-specific args + env) that makes the process hive-aware.
 */
export async function ensureAgent(this: HiveManager, meta: AgentMeta,
  opts: {
    semanticMemory?: boolean;
    knowledgeGraph?: boolean;
    /** ABSOLUTE path to the Knowledge-Graph CLI (`knowledge.env().KG_CLI`), baked
     *  into the agent's prompt instead of a `$KG_CLI` shell reference — `$VAR` is
     *  POSIX-only and expands to nothing under cmd.exe/PowerShell, so the KG
     *  instructions were unusable on Windows. Optional: undefined degrades to the
     *  old env-var spelling. */
    kgCliPath?: string;
    theme?: 'light' | 'dark';
    /** Consent state for the default-MCP bundle (W3). Threaded from the live
     *  HarnessConfig by the caller; undefined gives a Claude agent no catalog servers. */
    mcpDefaults?: { [id: string]: { enabled: boolean } };
    /** App-resources `skills/` source dir (W3). The bundled read-only skills are
     *  copied into the agent's `.claude/skills/` per spawn; undefined or missing
     *  is a no-op (tolerated until Kevin populates the resource dir). */
    skillsDir?: string;
    /** Extra directories the agent's sandbox may write (e.g. the shared
     *  MemPalace dir, which `mempalace` mutates). Absolute paths; ignored
     *  for providers without a sandbox. */
    extraWritableDirs?: string[];
    jailed?: boolean; // in the agent jail: the worker launch denies JAILED_USELESS_TOOLS
    /** False drops the Claude sandbox block; the Edit/Write dirs stay. */
    sandbox?: boolean;
    /** True sets `disableBundledSkills` for a Claude worker (never the Boss, whose
     *  Chrome work leans on the bundled claude-in-chrome skill). User, project and
     *  plugin skills are unaffected. */
    disableBundledSkills?: boolean;
    /** Custom outside path for the camp MCP server script; unset falls back to bundled script. */
    campMcpServerPath?: string;
    /** Path to Camp's config.json so the MCP process can read live timings without Electron. */
    campConfigPath?: string;
    /** A credits-only run (main/creditsOnly.ts): a proxy that cannot bind refuses the
     *  spawn with CreditsOnlyRouteError instead of routing the CLI direct. */
    creditsOnly?: boolean;
    /** A credits-only Claude run: its settings name the Console key helper
     *  (creditsOnly.creditsKeyHelper), which outranks the subscription login. */
    consoleKeyHelper?: boolean;
    /** A boot resume (bootResume.ts): the session continues its conversation, so this one line replaces
     *  the start prompt. The start prompt is still read, which consumes any stale handoff.md. */
    resumePrompt?: string;
    /** A plain --resume of a session main will not type a kickoff to (main/bootResume resultKickoff). */
    plainResume?: boolean;
  } = {}): Promise<SpawnInjection> {
  const root = this.root();
  if (!root) return { args: [], env: {} };
  this.ensureHiveOnce();

  const dir = this.agentDir(meta.id);
  this.store.mkdirp(join(dir, 'inbox', '.done'));
  this.store.mkdirp(join(dir, 'outbox', '.sent'));
  if (this.capabilitiesOf(meta.id).unity) this.store.mkdirp(join(dir, 'unity-requests'));

  // Resolve role BEFORE writing identity.md. A restart passes the floor
  // roster's `description`, which can be a status caption ("on standby").
  // identity.md and registry.role are the durable job from the hire.
  const reg = this.registry();
  const prev = reg.agents[meta.id];
  if (meta.cwd) meta = { ...meta, cwd: expandTilde(meta.cwd) };
  // Pichu keeps its dispatcher flag and role through a renderer respawn that does not carry them.
  if (prev?.isDispatcher || meta.id === PICHU_ID) meta = { ...meta, isDispatcher: true, directAssignOnly: true, role: PICHU_ROLE };
  const role = preferredAgentRole(meta.role, prev?.role, !!meta.isGod);
  meta = { ...meta, role };

  const identity = join(dir, 'identity.md');
  this.store.writeText(identity, this.identityText(meta)); // refresh on each spawn

  // W3 — bundled read-only skills: refresh the agent's .claude/skills/ from the
  // app-resources skills/ dir on every spawn (same policy as identity.md), so an
  // agent always rides with the shipped safe skill set. Tolerant: a missing or
  // partial source dir is a no-op (Kevin populates the resource dir in lp-manifest).
  const skillsDest = join(dir, '.claude', 'skills');
  if (opts.skillsDir && (meta.isGod || opts.disableBundledSkills !== true)) {
    this.copyBundledSkills(opts.skillsDir, skillsDest);
  } else if (opts.disableBundledSkills === true && !meta.isGod) {
    try { this.store.remove(skillsDest); } catch { /* best effort */ }
  }

  const memory = join(dir, 'memory.md');
  if (!this.store.exists(memory)) {
    this.store.writeText(memory, `# Memory — ${meta.name} (${meta.isGod ? 'boss' : meta.id})\n\n_Append durable facts, decisions, and context below._\n`);
  }
  ensureMineIgnore(dir); // keep settings.json / cursor / messages / Codex homes out of the hive's git
  const cursor = join(dir, 'cursor.json');
  if (!this.store.exists(cursor)) this.writeJson(cursor, { lastProcessed: null });

  // upsert registry — spread the PRIOR entry first so a respawn preserves
  // fields the spawn `meta` doesn't carry, above all `sessionId`. Without this,
  // ensureAgent (which runs before the resume lookup in the pty:spawn handler)
  // would wipe the recorded session id, so `lastSession()` returns undefined and
  // `--resume` is never attached — i.e. every restart starts a fresh thread.
  // Validate the working directory at the source so a bad value is visible on
  // the roster (cwdValid) rather than silently spawning into a nonexistent dir.
  // Store the EXPANDED cwd, never the raw `~/…` the user typed — the registry is
  // read by hooks, the roster and the worker watcher, none of which run a shell.
  const cwd = this.cwdValidity(meta.cwd);
  reg.agents[meta.id] = {
    ...prev,
    ...meta,
    // A session belongs to the CLI that recorded it; after a provider switch it
    // would hand Restart & Continue an id the new CLI cannot resume.
    ...(prev?.provider && meta.provider && prev.provider !== meta.provider ? { sessionId: undefined } : {}),
    capabilities: meta.capabilities ?? prev?.capabilities ?? [],
    role,
    status: 'idle',
    cwdValid: cwd.valid,
    // A (re)spawn always means a live terminal — clear any prior archived flag.
    archived: false,
    // A respawn is a live terminal: the recent-unarchive hold is over.
    unarchivedAt: undefined,
    dormant: false,
    lastSeen: Date.now()
  };
  if (meta.isGod) reg.godId = meta.id;
  this.atomicWriteJson(join(root, 'registry.json'), reg);
  if (!prev && !meta.isGod && !meta.isAssistant && !meta.directAssignOnly) this.poolEnrollSink?.(meta.id, role);
  if (meta.isGod) this.scheduleCampMcpCheck(meta);
  if (meta.isGod && this.standingDispatcher) this.ensureDispatcher(root);
  // Only logs on an invalid cwd (rare) — not a per-spawn line, so no log spam.
  if (!cwd.valid) {
    this.appendLog({ kind: 'cwd_invalid', agentId: meta.id, cwd: meta.cwd, issue: cwd.issue });
  }
  this.commit(`hive: register ${meta.id}`);
  this.refreshTaskViews(true);
  // Read before the spawn: a fresh session's first turn gets exactly this work.
  const fresh = this.startPrompt(meta, dir, root);
  this.appendLog({ kind: 'spawn', agentId: meta.id, name: meta.name, isGod: !!meta.isGod, cardId: meta.isGod ? undefined : fresh.cardId ?? reg.agents[meta.id].spawnedFor?.[0] });
  let start: { text: string; typeIt: boolean; input: StartWork; cardId?: string } = opts.resumePrompt ? { text: opts.resumePrompt, typeIt: true, input: fresh.input } : fresh;
  // A Claude session sees the start text only when it is typed; other engines always get it. A resume prompt names no mail.
  this.nudges.startSession(meta.id, !opts.resumePrompt && (start.typeIt || !isClaudeProvider(meta.provider ?? 'claude')) ? fresh.namedIds : []);
  // The Boss (and its prep assistant) keep the context they always had.
  const packEngine = isClaudeProvider(meta.provider ?? 'claude') || meta.provider === 'codex';
  const work = meta.isGod || meta.isAssistant || meta.isDispatcher ? null : await this.workerContext(meta, root, packEngine);
  const spawnCwd = work?.cwd ?? (meta.cwd ? expandTilde(meta.cwd) : undefined);
  if (work) this.store.writeText(identity, this.identityText({ ...meta, cwd: work.cwd }));
  // A card clone the harness placed is the folder the worker now runs in. A registry cwd that no longer
  // exists is refreshed to it, so the roster and the Unity broker follow the spawn.
  if (work && work.cwd !== join(hiveScratchRoot(), meta.id)) this.refreshInvalidCwd(root, meta.id, work.cwd);
  if (work && start.cardId) start = await this.withExploration(meta, start, work.cwd);
  if (work && start.cardId) start = await this.withStartPacket(meta, start, work.cwd);

  const env: Record<string, string> = {
    AGENT_ID: meta.id,
    AGENT_NAME: meta.name,
    HIVE_ROOT: root,
    AGENT_DIR: dir,
    // Games that honour this flag send no telemetry, so a game an
    // agent launches from its shell never lands in the player data.
    LBS_NO_TELEMETRY: '1'
  };
  // The bundled-node launcher, so an agent can run the hive's .cjs helpers (KG
  // CLI, Slack reply helper) even when `node` is not on its PATH. Invoking the
  // Electron binary directly would open a second app window, so this must stay
  // the wrapper path and never process.execPath.
  //
  // Kept as an env var for agent CONVENIENCE and for anything that reads it
  // programmatically — but agent-facing TEXT no longer references it by name:
  // `$HIVE_NODE` is POSIX-only syntax and expands to nothing under cmd.exe /
  // PowerShell, so every such instruction was dead on a Windows floor. Commands
  // we write for an agent to run bake `nodeCommand()`'s absolute path instead.
  env.HIVE_NODE = this.nodeCommand();
  // Generic light/dark hint for TUIs that paint their own background. The app
  // defaults to light but every agent CLI assumed a dark terminal, so Crush and
  // OpenCode looked pasted into a light window. COLORFGBG is the classic
  // "fg;bg" convention (rxvt/konsole) that lipgloss/termenv fall back to when
  // an OSC 11 query gets no answer. Claude Code gets the same hint through its
  // per-session settings.json (hookSettings); Crush and OpenCode through their
  // per-agent config dirs below. A running TUI does not re-read this: new
  // agents pick up the current theme, running ones keep the one they started with.
  if (opts.theme) env.COLORFGBG = opts.theme === 'dark' ? '15;0' : '0;15';

  const claudeProvider = isClaudeProvider(meta.provider ?? 'claude');
  const packed = !!work && packEngine;
  // The user's SessionStart inject hooks stand down for a worker whose pack carries their lines.
  if (packed) env.HIVE_PACK = '1';
  const placed = work ? { cwd: work.cwd } : {};

  // Non-hive-aware providers (Antigravity's `agy`, OpenAI's `codex`, xAI's
  // `grok`) don't
  // understand Claude Code's flags (no `--append-system-prompt`, no telemetry,
  // no `--settings`). Instead: (1) the hive identity+protocol rides in as the
  // session's INITIAL prompt — the closest thing to `--append-system-prompt`
  // these CLIs offer (after the first turn the session continues normally); and
  // (2) lifecycle hooks are wired via the preset's `hookBridge` below. Together
  // that makes a Gemini/Codex worker a full hive citizen — live status +
  // Stop→inbox-drain — without Claude installed at all.
  //
  // How the prompt rides in differs by CLI:
  //  - agy takes it under a flag (`agy -i "<prompt>"`) → push [flag, prompt].
  //  - codex/grok take it POSITIONALLY (`codex|grok "<prompt>"`) → push the
  //    bare prompt as a trailing arg (node-pty passes argv literally, so it
  //    arrives as one positional argument after codex's own flags).
  if (!isHiveAwareProvider(meta.provider)) {
    const preset = providerPreset(meta.provider ?? 'claude');
    const flag = preset.initialPromptFlag;
    // agy, codex, and grok expose a Claude-style lifecycle-hook surface, so each
    // gets the SAME live status + Stop→inbox-drain Claude does — selected by the
    // preset's `hookBridge`. agy needs a translating shim (its hook stdin/stdout
    // shape differs from Claude's); codex reuses the Claude `cth-hook` shim
    // verbatim (its hook payload + response contract are already Claude-shaped)
    // and is isolated to a per-agent CODEX_HOME so the user's global Codex
    // configuration is never mutated. Both share the HIVE_SOCK wiring below.
    const preArgs: string[] = [];
    let degraded: string | undefined;
    // Dispatch on the structured bridge descriptor (the foundation's `bridgeOf`
    // derives {kind:'hooks'} from the legacy `hookBridge` for agy/codex, and
    // returns the explicit {kind:'proxy'} for qwen). Two ways a hookless CLI
    // becomes a hive citizen:
    //   - 'hooks' → install a config-file hook shim (agy translator / codex verbatim).
    //   - 'proxy' → spawn a loopback reverse-proxy sidecar that observes the CLI's
    //               LLM traffic and SYNTHESIZES the same HIVE_SOCK payloads.
    const desc = bridgeOf(meta.provider);
    const sock = this.sockPath();
    if (desc && sock) {
      env.HIVE_SOCK = sock;
      try {
        if (desc.kind === 'hooks') {
          if (desc.shim === 'agy') this.installAgyHooks();
          else if (desc.shim === 'codex') {
            const extraDirs = extraDirsOf(prev).map(expandTilde);
            const projectDirs = [spawnCwd, meta.cwd, ...extraDirs].filter((d): d is string => !!d).map(expandTilde);
            // workspace-write keeps every .git read-only, even under a writable root, so a
            // worker could not commit; the repos it works in get their git dir as a root.
            const gitDirs = agentGitDirs(spawnCwd, extraDirs,
              this.taskRepos(meta.id, projectDirs), homedir());
            const writable = this.sandboxWritableDirs(meta, dir, root,
              [...(opts.extraWritableDirs ?? []), ...projectDirs, ...gitDirs]);
            const camp = meta.isGod ? this.campMcpEntry(root, opts) : undefined;
            if (camp) camp.env.AGENT_ID = meta.id;
            env.CODEX_HOME = this.installCodexHooks(dir, meta.id, writable, this.capabilitiesOf(meta.id).network, workerAgentMcp(work?.layer, AGENT_MCP_IDS, enabledAgentMcp(prev?.mcp)), spawnCwd, work ? work.layer : undefined, camp);
            preArgs.push('-c', `model_reasoning_effort=${JSON.stringify(CAMP_EFFORT)}`);
            if (meta.isGod) preArgs.push('-c', 'web_search="disabled"');
            const catalog = join(env.CODEX_HOME, CODEX_SUBAGENT_CATALOG);
            preArgs.push(...codexNoSubagentArgs(existsSync(catalog) ? catalog : null));
            await this.trustOwnCodexHooks(env.CODEX_HOME);
            // Codex refuses to run hooks from a config dir without persisted
            // "hook trust" (normally an interactive gate). Our hooks.json is
            // hive-authored inside an isolated CODEX_HOME, so we bypass that gate
            // for this automated spawn — the flag's documented use ("automation
            // that already vets hook sources"). Without it the hooks silently
            // never fire. Must precede the positional prompt.
            preArgs.push('--dangerously-bypass-hook-trust');
            // Auto mode keeps codex's OS sandbox (`-a never -s workspace-write`,
            // agentProvider.ts). workspace-write only covers cwd, so the agent
            // folder (inbox/.done, memory.md, outbox) and the shared hive root
            // (research deliverables, the board for god) are added as extra
            // writable roots. Harmless outside auto mode.
            for (const d of writable) preArgs.push('--add-dir', d);
            // workspace-write also makes the session cwd writable, so it must be the
            // agent's folder, never $HOME. --no-daemon keeps the TUI off any shared
            // app-server in this CODEX_HOME, where one TUI's model change reached all.
            if (spawnCwd) preArgs.push('-C', spawnCwd);
            preArgs.push('--no-daemon');
          }
          else if (desc.shim === 'pi') {
            // Pi (earendil-works) has a rich pi.on(event) lifecycle. We drop a
            // bundled extension into a PER-AGENT PI_CODING_AGENT_DIR (so the user's
            // global ~/.pi is never touched) that posts cth-hook-shaped payloads to
            // HIVE_SOCK on tool_call/agent_end and auto-approves tools when the floor
            // is in auto mode. HIVE_AUTO_APPROVE (set in spawnAgentCore from
            // config.autoMode) gates the auto-allow — Pam guardrail #5.
            // LIVE-UNVERIFIED: the exact extension API surface needs BYOK keys to
            // prove; the renderer idle inbox-wake nudge is the guaranteed drain.
            env.PI_CODING_AGENT_DIR = this.installPiHooks(dir);
          }
          else if (desc.shim === 'opencode') {
            // OpenCode (anomalyco/opencode) has no Claude-shaped Stop hook, but its
            // plugin API exposes a real session.idle event (god Decision 1). We drop
            // a bundled plugin into a PER-AGENT OPENCODE config dir that posts
            // HIVE_SOCK payloads on tool.execute.before/after + session.idle — the
            // same Stop→drain semantics, provider-agnostic, no traffic interception.
            // LIVE-UNVERIFIED (plugin auto-load + session.idle firing); the renderer
            // idle inbox-wake nudge is the guaranteed drain fallback.
            env.OPENCODE_CONFIG_DIR = this.installOpenCodePlugin(dir, opts.theme);
          }
          else if (desc.shim === 'gemini') {
            // Point only this worker at a per-agent system settings file so
            // the bridge is trusted and ~/.gemini/settings.json stays untouched.
            env.GEMINI_CLI_SYSTEM_SETTINGS_PATH = this.installGeminiHooks(dir);
          }
          else if (desc.shim === 'grok') this.installGrokHooks();
        } else if (desc.kind === 'proxy') {
          // Stable per-spawn session id, stamped on every synthesized payload so
          // recordSession (registry resume key) and the cost ledger persist.
          const spawnTs = String(Date.now());
          const sessionId = `proxy-${meta.id}-${createHash('sha1').update(root + meta.id + spawnTs).digest('hex').slice(0, 12)}`;
          env.HIVE_PROXY_SESSION = sessionId;
          // The CLI normally reads its upstream base URL from `baseUrlEnv`; capture
          // the user's configured value as the sidecar's UPSTREAM, then point the
          // CLI at the loopback proxy instead. Fall back to the cloud default if
          // the user hasn't set one.
          const upstream = process.env[desc.baseUrlEnv]
            || (desc.api === 'anthropic' ? 'https://api.anthropic.com' : 'https://api.openai.com/v1');
          // A loopback bind on port 0 fails only transiently (a busy moment, a
          // slow sidecar start past the 4s ceiling), so try a few times before
          // giving up: without this ONE bad moment at spawn cost the agent its
          // hive events for the whole session.
          const port = await this.startProxyBridgeWithRetry(meta.id, { sock, sessionId, api: desc.api, upstream });
          // Only redirect the CLI through the proxy if the sidecar actually bound a
          // port. On failure leave routing untouched → the CLI talks to its real
          // upstream directly (degraded: no synthesized hive events, but it still
          // runs). Deliberate degradation is fine; SILENT degradation is not, so
          // the failure goes to log.jsonl, the renderer and the spawn result.
          if (port > 0) {
            const loopback = `http://127.0.0.1:${port}`;
            if (meta.provider === 'crush') {
              // Crush has NO base-URL env override, so the generic env-rewrite is a
              // no-op for it. Route it instead via a per-agent CRUSH_GLOBAL_CONFIG
              // whose chosen provider's base_url points at the loopback proxy
              // (installCrushConfig — sibling of installCodexHooks). `upstream`
              // (captured above from the inert sentinel env or cloud default) is the
              // proxy's real target. Per-agent CRUSH_GLOBAL_DATA isolates session
              // state from the user's global ~/.config/crush.
              const crush = this.installCrushConfig(dir, loopback, desc.api, opts.theme);
              env.CRUSH_GLOBAL_CONFIG = dir;
              env.CRUSH_GLOBAL_DATA = crush.data;
            } else {
              env[desc.baseUrlEnv] = loopback;
            }
          }
          else {
            if (opts.creditsOnly) {
              const error = `${meta.name} is credits-only and its proxy bridge did not bind after ${PROXY_BIND_ATTEMPTS} attempts; refusing to route it direct.`;
              this.appendLog({ kind: 'credits-only-refused', agentId: meta.id, name: meta.name, provider: meta.provider, attempts: PROXY_BIND_ATTEMPTS });
              throw new CreditsOnlyRouteError(error);
            }
            // Direct to the upstream the operator configured: ptyEnv strips inherited
            // provider endpoints, so the CLI only sees one set here on purpose.
            if (meta.provider !== 'crush' && process.env[desc.baseUrlEnv]) env[desc.baseUrlEnv] = upstream;
            degraded = `${meta.name} is running without hive events: its proxy bridge did not bind after ${PROXY_BIND_ATTEMPTS} attempts. Live status, cost and inbox wake will not work for this session. Respawn the agent to try again.`;
            console.error(`[hive] proxy bridge for ${meta.id} did not bind — spawning without hive events`);
            this.appendLog({ kind: 'proxy-degraded', agentId: meta.id, name: meta.name, provider: meta.provider, attempts: PROXY_BIND_ATTEMPTS });
            this.emit?.('hive:degraded', { agentId: meta.id, name: meta.name, reason: 'proxy-bind', message: degraded });
          }
        }
      } catch (e) {
        if (e instanceof CreditsOnlyRouteError) throw e;
        if (opts.creditsOnly && desc.kind === 'proxy') {
          this.appendLog({ kind: 'credits-only-refused', agentId: meta.id, name: meta.name, provider: meta.provider, error: String(e) });
          throw new CreditsOnlyRouteError(`${meta.name} is credits-only and its proxy bridge failed to install (${e instanceof Error ? e.message : String(e)}); refusing to route it direct.`);
        }
        console.error(`[hive] install ${desc.kind} bridge failed:`, e);
      }
    }
    // These CLIs run a turn on the initial prompt, so it carries the work too. Built after
    // the bridge install because the tools line reads the CODEX_HOME config it wrote.
    if (meta.isGod && meta.provider === 'antigravity') this.installAgyCampMcp(meta.id, root, opts);
    // agy has no per-session MCP flag: a worker's card tools come from the shared mcp_config.json (card 651).
    if (work && meta.provider === 'antigravity' && this.userConfigHome) {
      const cfg = join(this.userConfigHome, '.gemini', 'config', 'mcp_config.json');
      if (!agyConfigHasCamp(this.store.exists(cfg) ? this.store.readText(cfg) : null)) {
        this.appendLog({ kind: 'card-tools-missing', agentId: meta.id, provider: 'antigravity', path: cfg });
        throw new CardContextError(`Cannot start ${meta.name} on agy: the camp server is not registered in ${cfg}, so it would have no card tools.`);
      }
    }
    const tools = await this.toolsLineFor(meta, env.CODEX_HOME);
    // A Codex worker's rules last the session in AGENTS.md; its first message is only the work.
    const codexPack = packed && env.CODEX_HOME ? env.CODEX_HOME : null;
    const codexWorker = codexPack && work ? this.workerPack(meta, dir, root, opts, tools, work, true) : null;
    if (codexPack && codexWorker && !this.writeCodexAgentsMd(codexPack, [codexWorker.pack, codexWorker.seat].filter(Boolean).join('\n\n'))) {
      throw new CardContextError(`Cannot start ${meta.name}: writing its protocol pack to ${join(codexPack, 'AGENTS.md')} failed.`);
    }
    const prompt = opts.resumePrompt || codexPack ? start.text : `${this.injectedPrompt(meta, dir, root, opts.semanticMemory ?? false, opts.knowledgeGraph ?? false, opts.kgCliPath, tools)}\n\n${start.text}`;
    // Inject the protocol text whichever way the CLI accepts it.
    // type-into-tui (Crush): the bare TUI reads a positional as a Cobra subcommand
    // → `Unknown command`. So DROP the positional and hand the protocol back as
    // seedPrompt; the renderer types it into the TUI after boot (ondev-b).
    const why = degraded ?? '';
    const deg = { ...placed, ...(why ? { degraded: why } : {}) };
    if (!prompt.trim()) return { args: preArgs, env, ...deg };
    if (preset.seedDelivery === 'type-into-tui') return { args: [...preArgs], env, seedPrompt: prompt, startDelivered: true, ...deg };
    // If a provider somehow exposes neither a flag nor a positional prompt, spawn bare.
    if (flag) return { args: [...preArgs, flag, prompt], env, startDelivered: true, ...deg };
    if (preset.positionalInitialPrompt) return { args: [...preArgs, prompt], env, startDelivered: true, ...deg };
    return { args: preArgs, env, ...deg };
  }

  // Stage 7A — first-party Claude Code telemetry → the embedded loopback OTLP
  // collector (telemetry.ts). Pure env, no --settings change. Only injected
  // for Claude Code once the collector is up (otelEndpoint set), so telemetry-
  // off installs and non-Claude providers spawn exactly as before.
  if (claudeProvider && this._otelEndpoint) {
    env.CLAUDE_CODE_ENABLE_TELEMETRY = '1';
    env.OTEL_METRICS_EXPORTER = 'otlp';
    env.OTEL_LOGS_EXPORTER = 'otlp';
    env.OTEL_EXPORTER_OTLP_PROTOCOL = 'http/json';
    env.OTEL_EXPORTER_OTLP_ENDPOINT = this._otelEndpoint;
    env.OTEL_METRIC_EXPORT_INTERVAL = '5000'; // 5s — near-live without spamming
    env.OTEL_LOGS_EXPORT_INTERVAL = '2000';
    env.OTEL_RESOURCE_ATTRIBUTES = `agent.id=${meta.id},agent.name=${meta.name}`;
  }
  const args: string[] = [];
  if (!claudeProvider) return { args, env, ...placed };
  // Claude in Chrome does not exist in a Code Mode session, and ~/.claude/settings.json turns Code Mode on for every
  // session that loads it. The Boss (standing rule: it opens pages in Chrome) and an agent holding an open card
  // tagged needs:["chrome"] launch with Code Mode off and --chrome; everyone else, and Lime's own sessions, keep it.
  const chrome = chromeLaunch(meta.isGod === true, this.capabilitiesOf(meta.id).chrome);
  Object.assign(env, chrome.env);

  // Claude Code ignores `mcpServers` in a --settings file (probed on 2.1.287: a server
  // listed there never launched, the same one under --mcp-config did), so the per-agent
  // switches and the default catalog servers ride in their own file. The `=` form keeps
  // the variadic flag from taking the next argument as a second config.
  const mcpPath = join(dir, 'mcp.json');
  const catalog = await this.startableCatalogMcp(meta, spawnCwd ?? meta.cwd, opts.mcpDefaults);
  // The Boss gets the camp tools (ask_lime, create_card, dispatch); they write into its outbox.
  if (meta.isGod) {
    const camp = this.campMcpEntry(root, opts);
    catalog.camp = { ...camp, env: { ...camp.env, AGENT_ID: meta.id } };
  }
  // Every worker's bulk reading goes to a cheap-model helper (card 2479); the Boss's tools are unchanged.
  // Pichu gets the dispatcher's subset of the camp tools (campMcpServer.ts refuses the Decider's).
  if (meta.isDispatcher) {
    const camp = this.campMcpEntry(root, opts);
    catalog.camp = { ...camp, env: { ...camp.env, AGENT_ID: meta.id, CAMP_ROLE: 'dispatcher' } };
  }
  if (!meta.isGod && !meta.isAssistant && !meta.isDispatcher) catalog.camp_helper = this.helperMcpEntry(meta.id);
  // Card 2480: a Claude worker finishes and patches its card through typed tools, not hand-written outbox JSON.
  if (!meta.isGod && !meta.isAssistant && !meta.isDispatcher) {
    const camp = this.campMcpEntry(root, opts);
    catalog.camp = { ...camp, env: { ...camp.env, AGENT_ID: meta.id, CAMP_ROLE: 'worker' } };
  }
  const agentMcp = workerAgentMcp(meta.isGod ? undefined : work?.layer, AGENT_MCP_IDS, enabledAgentMcp(prev?.mcp)), mcpCfg = claudeMcpConfig(agentMcp, catalog); // card 2472
  if (mcpCfg) {
    this.writeJson(mcpPath, mcpCfg);
    args.push(`--mcp-config=${mcpPath}`);
  } else {
    try { unlinkSync(mcpPath); } catch { /* none was written */ }
  }
  // The Boss reloads its whole context every turn, and the user's own MCP servers
  // and claude.ai connectors (~4k tokens) are tools it never calls. Strict mode
  // keeps only the file above, and drops Chrome too unless `--chrome` is passed;
  // the Boss does drive Chrome.
  if (meta.isGod) {
    // AskUserQuestion is blocked: Lime cannot answer it from his phone. Every question
    // to him goes through ask_lime (the ASK ME board).
    args.push('--strict-mcp-config', '--chrome', '--disallowed-tools', ['AskUserQuestion', ...BOSS_WEB_TOOLS].join(','));
  } else if (meta.isDispatcher) {
    // Lime is the Decider's to ask: Pichu escalates to Pikachu instead.
    args.push('--strict-mcp-config', '--disallowed-tools', ['Artifact', 'SendFeedback', 'AskUserQuestion', 'ScheduleWakeup', ...BOSS_WEB_TOOLS].join(','));
  } else {
    // Headless workers: strict MCP config drops user global MCPs (blender,
    // claude-in-chrome, claude.ai connectors) while keeping explicitly configured
    // agent MCPs; disallow Artifact and unused interactive tools.
    if (!args.includes('--strict-mcp-config')) args.push('--strict-mcp-config');
    if (chrome.flag && !args.includes('--chrome')) args.push('--chrome');
    if (!args.includes('--disallowed-tools') && !args.includes('--disallowedTools')) {
      args.push('--disallowed-tools', workerDisallowedTools({ layer: work?.layer ?? EMPTY_LAYER, userAgents: work?.agents ?? [], jailed: opts.jailed === true, network: this.capabilitiesOf(meta.id).network }).join(','));
    }
  }
  const claudeTools = await this.toolsLineFor(meta, undefined, Object.keys(catalog), meta.isGod ? undefined : agentServersFirst(agentMcp, Object.keys(mcpCfg?.mcpServers ?? {})));
  // A worker's seat (name, id, workspace, per-card lines) rides at the top of the first typed message.
  // Nothing typed means no seat: that launch gets the full per-agent pack so the worker is never without
  // its identity. Mail alone types nothing (the inbox nudge delivers it), and main drops the kickoff of a plain resume.
  const seatTyped = start.typeIt && !opts.plainResume;
  const workerPack = work ? this.workerPack(meta, dir, root, opts, claudeTools, work, seatTyped) : null;
  args.push('--append-system-prompt', workerPack
    ? workerPack.pack
    : this.injectedPrompt(meta, dir, root, opts.semanticMemory ?? false, opts.knowledgeGraph ?? false, opts.kgCliPath, claudeTools));
  // Claude sits idle until typed to. Mail alone needs no kickoff (the inbox nudge
  // delivers it); cards, a Boss wake, the archive step and the Boss's boot do.
  const kickoff = start.typeIt ? [workerPack?.seat, start.text].filter(Boolean).join('\n\n') : undefined;

  // Phase 1 — autonomy: attach lifecycle hooks via --settings (no edits to the
  // user's repo) so the agent reports activity and drains its inbox on Stop.
  const sock = this.sockPath();
  const shim = this.shimPath();
  if (opts.consoleKeyHelper && !(sock && shim)) {
    const error = `${meta.name} is credits-only and has no settings file to carry its Console key helper; refusing to start it on the subscription.`;
    this.appendLog({ kind: 'credits-only-refused', agentId: meta.id, reason: error });
    throw new CreditsOnlyRouteError(error);
  }
  if (sock && shim) {
    env.HIVE_SOCK = sock;
    const settingsPath = join(dir, 'settings.json');
    const ownScratch = work ? join(hiveScratchRoot(), meta.id) : undefined;
    const realOf = (p: string | undefined): string[] => {
      if (!p) return [];
      try {
        const r = realpathSync(p);
        return r && r !== p ? [r] : [];
      } catch {
        return [];
      }
    };
    const writable = this.sandboxWritableDirs(meta, dir, root, [
      ...(spawnCwd ? [spawnCwd] : []),
      ...(opts.extraWritableDirs ?? []),
      ...extraDirsOf(prev).map(expandTilde),
      ...(ownScratch ? [ownScratch] : []),
      ...realOf(spawnCwd),
      ...realOf(ownScratch),
      ...(spawnCwd ? gitDirsOf(spawnCwd) : [])
    ]);
    const settings = this.hookSettings(shim, opts.theme, writable, opts.sandbox !== false, opts.disableBundledSkills === true && !meta.isGod) as Record<string, unknown>;
    if (opts.consoleKeyHelper) settings.apiKeyHelper = creditsKeyHelper(process.platform);
    // Lime's rule: no Claude co-author trailer on commits or PR text, in any repo.
    settings.attribution = { commit: '', pr: '' };
    // The user's settings env sets Code Mode; this file is a flag layer above it, so it wins there too.
    if (chrome.flag) settings.env = { ...((settings.env as Record<string, string> | undefined) ?? {}), ...chrome.env };
    const ws = work ? this.workerClaudeSettings(work) : undefined;
    // the worker's deny rules join the sandbox's permissions (additionalDirectories) rather than replace them
    const perms = ws?.permissions ? { permissions: { ...(settings.permissions as object | undefined), ...(ws.permissions as object) } } : {};
    this.writeJson(settingsPath, ws ? { ...settings, ...ws, ...perms } : settings);
    args.push('--settings', settingsPath);
  }
  return { args, env, ...placed, ...(kickoff ? { kickoff } : {}) };
}



/** Update the durable job string (hire role) without respawning. Refreshes
 *  registry.json + identity.md so the floor editor and the hive stay aligned. */
export function patchAgentRole(this: HiveManager, id: string, role: string): { ok: boolean; error?: string } {
  const root = this.root();
  if (!root) return { ok: false, error: 'hive disabled' };
  const next = role.trim();
  if (!next) return { ok: false, error: 'empty role' };
  try {
    const reg = this.registry();
    const agent = reg.agents[id];
    if (!agent) return { ok: false, error: 'unknown agent' };
    if (agent.role === next) return { ok: true };
    agent.role = next;
    agent.lastSeen = Date.now();
    this.writeJson(join(root, 'registry.json'), reg);
    writeFileSync(join(this.agentDir(id), 'identity.md'), this.identityText(agent), 'utf8');
    this.appendLog({ kind: 'role', agentId: id, role: next });
    this.commit(`hive: role ${id}`);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}



/** Records the cards a spawned worker exists for (card 2009). No-op for an unknown agent or no cards. */
export function recordSpawnedFor(this: HiveManager, id: string, cards: string[]): void {
  const root = this.root();
  if (!root || cards.length === 0) return;
  try {
    const reg = this.registry();
    const agent = reg.agents[id];
    if (!agent) return;
    agent.spawnedFor = cards;
    agent.lastSeen = Date.now();
    this.atomicWriteJson(join(root, 'registry.json'), reg);
    this.commit(`hive: ${id} spawned for ${cards.join(', ')}`);
  } catch { /* best-effort: a spawn never fails on bookkeeping */ }
}



/** The registry's agents as the single-card worker rules read them (card 2009). */
export function spawnedWorkersList(this: HiveManager): SpawnedWorkerRecord[] {
  try { return Object.values(this.registry().agents); } catch { return []; }
}



/** Archives the single-card spawned workers whose last card this close finished (card 2009). */
export function archiveSpawnedOnClose(this: HiveManager, closedId: string, cards: HiveTask[]): void {
  for (const workerId of retiredOnClose(closedId, this.spawnedWorkersList(), cards)) this.setArchived(workerId, true, { caller: 'card-close', reason: `card ${closedId} closed; worker retired` });
}



/**
 * Which registry agents to mark dormant or archive for this roster. Agents the Boss unarchived
 * (registry `unarchiveHold`) stay dormant while the roster lacks them, across syncs and restarts;
 * once the roster lists one its hold drops, so a later dismissal archives it.
 */
export function dormancyPlan(this: HiveManager, opts: { rosterIds: ReadonlySet<string>; restorableIds: ReadonlySet<string>; liveIds: ReadonlySet<string>; boot: boolean }): { dormant: string[]; archived: string[] } {
  const reg = this.registry();
  const held = new Set<string>();
  const released: string[] = [];
  for (const [id, a] of Object.entries(reg.agents)) {
    if (!a?.unarchiveHold) continue;
    if (opts.rosterIds.has(id)) released.push(id); else held.add(id);
  }
  if (released.length) this.clearUnarchiveHold(released);
  return planDormancy(reg.agents, { godId: reg.godId ?? null, ...opts, heldIds: held });
}



export function holdUnarchived(this: HiveManager, id: string): void {
  const root = this.root();
  if (!root) return;
  try {
    const reg = this.registry();
    if (!reg.agents[id]) return;
    reg.agents[id].unarchiveHold = true;
    this.atomicWriteJson(join(root, 'registry.json'), reg);
    this.commit(`hive: hold unarchived ${id}`);
  } catch { /* best-effort */ }
}



export function clearUnarchiveHold(this: HiveManager, ids: string[]): void {
  const root = this.root();
  if (!root) return;
  try {
    const reg = this.registry();
    let changed = false;
    for (const id of ids) if (reg.agents[id]?.unarchiveHold) { delete reg.agents[id].unarchiveHold; changed = true; }
    if (changed) {
      this.atomicWriteJson(join(root, 'registry.json'), reg);
      this.commit(`hive: release unarchive hold ${ids.join(', ')}`);
    }
  } catch { /* best-effort */ }
}



/**
 * Flip an agent's archived flag and persist the registry. Closing a terminal
 * tab archives the agent (retained + flagged, NOT deleted); a (re)spawn clears
 * it. Every write carries a cause (caller + reason) and logs it; a write without
 * one, or an archive inside the recent-unarchive window, is refused and logged.
 * Returns true only when the registry changed. Best-effort - never throws.
 */
export function setArchived(this: HiveManager, id: string, archived: boolean, cause?: ArchiveCause): boolean {
  const root = this.root();
  if (!root) return false;
  try {
    const reg = this.registry();
    const agent = reg.agents[id];
    if (!agent) return false;
    if (agent.archived === archived && !(archived && agent.dormant)) {
      if (archived) { this.forgetSession(id); this.clearUnarchiveHold([id]); }
      return false;
    }
    const kind = archived ? 'archive' : 'unarchive';
    const problem = causeProblem(cause, kind);
    const why = problem ?? (archived ? archiveRefusal(agent, cause as ArchiveCause, Date.now(), this.hasLivePty(id)) : null);
    if (why) {
      this.appendLog({ kind: `${kind}-refused`, agentId: id, ...causeFields(cause), why });
      return false;
    }
    if (archived) { this.forgetSession(id); this.clearUnarchiveHold([id]); }
    agent.archived = archived;
    if (archived) { agent.dormant = false; delete agent.unarchivedAt; } else agent.unarchivedAt = Date.now();
    agent.lastSeen = Date.now();
    this.atomicWriteJson(join(root, 'registry.json'), reg);
    this.appendLog(archived ? { kind: 'archive', agentId: id, archived, ...causeFields(cause) } : { kind: 'unarchive', agentId: id, ...causeFields(cause) });
    this.commit(`hive: ${kind} ${id}`);
    if (archived) this.requeueReviewCards();
    return true;
  } catch { return false; /* best-effort: never crash a lifecycle handler */ }
}



/**
 * A PTY that exited on its own archives its agent, unless the harness already put the
 * agent dormant (limit hold, closed for a new card): that stays dormant so its cards
 * and pool slot survive. Explicit retires go through setArchived instead.
 */
export function archiveOnExit(this: HiveManager, id: string, cause?: ArchiveCause): boolean {
  try { if (this.registry().agents[id]?.dormant === true) return false; } catch { /* unreadable registry: fall through */ }
  return this.setArchived(id, true, cause);
}



/**
 * Set PTY-less agents dormant or archived in ONE registry write and commit (a
 * hive commit is synchronous git on the main thread). Unknown ids and ones
 * already in the asked state are skipped. Putting an ARCHIVED agent dormant is an
 * unarchive: it needs a cause, writes an unarchive row and stamps unarchivedAt.
 * Returns the ids that actually changed. Best-effort, never throws.
 */
export function setDormancy(this: HiveManager, changes: { dormant: string[]; archived: string[] }, cause?: ArchiveCause): string[] {
  for (const id of [...changes.dormant, ...changes.archived]) this.forgetSession(id);
  const root = this.root();
  if (!root) return [];
  try {
    const reg = this.registry();
    const changed: string[] = [];
    for (const id of changes.dormant) {
      this.expireAgentShutdownOrders(id);
      const agent = reg.agents[id];
      if (!agent || (agent.dormant && !agent.archived)) continue;
      if (cause?.supersededBy) { this.appendLog({ kind: 'dormant-refused', agentId: id, ...causeFields(cause), why: 'superseded-pty' }); continue; }
      if (agent.archived) {
        const problem = causeProblem(cause, 'any');
        if (problem) { this.appendLog({ kind: 'unarchive-refused', agentId: id, ...causeFields(cause), why: problem }); continue; }
        agent.unarchivedAt = Date.now();
        this.appendLog({ kind: 'unarchive', agentId: id, ...causeFields(cause) });
      } else {
        this.appendLog({ kind: 'dormant', agentId: id });
      }
      agent.dormant = true;
      agent.archived = false;
      changed.push(id);
    }
    for (const id of changes.archived) {
      const agent = reg.agents[id];
      if (!agent || (agent.archived && !agent.dormant)) continue;
      const why = causeProblem(cause, 'archive') ?? archiveRefusal(agent, cause as ArchiveCause, Date.now(), this.hasLivePty(id));
      if (why) { this.appendLog({ kind: 'archive-refused', agentId: id, ...causeFields(cause), why }); continue; }
      agent.archived = true;
      agent.dormant = false;
      delete agent.unarchivedAt;
      agent.lastSeen = Date.now();
      changed.push(id);
      this.appendLog({ kind: 'archive', agentId: id, archived: true, ...causeFields(cause) });
    }
    if (!changed.length) return changed;
    this.atomicWriteJson(join(root, 'registry.json'), reg);
    this.commit(`hive: dormancy ${changed.join(', ')}`);
    if (changes.archived.length) this.requeueReviewCards();
    for (const id of changes.dormant) if (changed.includes(id)) this.releaseHeldAnswer(id);
    return changed;
  } catch { return []; /* best-effort */ }
}



/**
 * Change an agent's display name without changing its durable identity.
 * The registry key, agent directory, session id, and every mailbox path remain
 * keyed by `id`; only the human-facing name is updated.
 *
 * `fleet.json` is patched in the same operation so god's next prompt receives
 * the new name immediately rather than waiting for the periodic fleet refresh.
 */
/**
 * Put an agent on hold, or take it off, and tell Michael immediately.
 *
 * `fleet.json` is patched in the same operation for the same reason
 * `renameAgent` does it: god's roster is injected from that file on its next
 * prompt, and waiting up to 8s for the periodic refresh means one more
 * dispatch can still land on someone the human has just claimed.
 */
export function setAgentHold(this: HiveManager, id: string, hold: boolean): { ok: boolean; onHold?: boolean; error?: string } {
  const root = this.root();
  if (!root) return { ok: false, error: 'hive disabled (no harnessHome)' };
  try {
    const reg = this.registry();
    const agent = reg.agents[id];
    if (!agent) return { ok: false, error: 'Agent not found' };
    if (!!agent.onHold === hold) return { ok: true, onHold: hold };

    agent.onHold = hold;
    this.writeJson(join(root, 'registry.json'), reg);

    const fleetPath = join(root, 'fleet.json');
    if (this.snapshots.latest(fleetPath) !== undefined || existsSync(fleetPath)) {
      try {
        const fleet = this.readFleet<{ agents?: Array<{ id?: string; onHold?: boolean }> }>(root);
        if (Array.isArray(fleet.agents)) {
          const row = fleet.agents.find((candidate) => candidate.id === id);
          if (row) { row.onHold = hold; this.writeFleetSnapshot(fleet); }
        }
      } catch { /* fleet is a cache — the registry above is the record */ }
    }
    this.appendLog({ kind: 'agent-hold', id, onHold: hold });
    if (hold) this.reclaimUnavailablePoolCards();
    return { ok: true, onHold: hold };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}



/** The agent's Codex sandbox level and its extra folders, from the registry entry.
 *  `stored` is false when no level was ever set (the level is then the default). */
export function codexSandboxOf(this: HiveManager, id: string): { level: CodexSandboxLevel; extraDirs: string[]; stored: boolean } {
  const agent = this.root() ? this.registry().agents[id] : undefined;
  return { level: normalizeCodexSandbox(agent?.codexSandbox), extraDirs: extraDirsOf(agent), stored: agent?.codexSandbox !== undefined };
}



/** Stores the Codex sandbox level on the registry entry. Applies on the next spawn or resume. */
export function setCodexSandbox(this: HiveManager, id: string, level: unknown): { ok: boolean; error?: string } {
  const root = this.root();
  if (!root) return { ok: false, error: 'hive disabled (no harnessHome)' };
  if (!isCodexSandboxLevel(level)) return { ok: false, error: 'Unknown sandbox level' };
  try {
    const reg = this.registry();
    const agent = reg.agents[id];
    if (!agent) return { ok: false, error: 'Agent not found' };
    agent.codexSandbox = level;
    this.atomicWriteJson(join(root, 'registry.json'), reg);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}



/** The agent's main folder, extra folders and Unity flag, from the registry entry. */
export function workspaceOf(this: HiveManager, id: string): { cwd: string; extraDirs: string[]; unity: boolean; network: boolean; mcp: AgentMcp } | null {
  const agent = this.root() ? this.registry().agents[id] : undefined;
  if (!agent) return null;
  return { cwd: agent.cwd, extraDirs: extraDirsOf(agent), unity: agent.unity === true, network: this.capabilitiesOf(id).network, mcp: cleanAgentMcp(agent.mcp) };
}



/** What the agent may use this session: its registry override flag, or the needs of any
 *  of its cards that is not done. `from` says which granted each. */
export function capabilitiesOf(this: HiveManager, id: string): Record<CardNeed, boolean> & { from: Record<CardNeed, string[]> } {
  const agent = this.root() ? this.registry().agents[id] : undefined;
  const ledger = this.root() ? this.readLedger() ?? [] : [];
  const cards = cardNeedsOf(ledger, id).cards;
  const out = { from: {} } as Record<CardNeed, boolean> & { from: Record<CardNeed, string[]> };
  for (const n of CARD_NEEDS) {
    // Network comes from open cards only: the per-agent flag is gone from Edit Agent, so a stale one grants nothing.
    const override = n === 'unity' && agent?.[n] === true;
    const from = [...(override ? ['agent override'] : []), ...cards[n].map((c) => `card ${c}`)];
    out[n] = from.length > 0;
    out.from[n] = from;
  }
  return out;
}



/** The broker's view of an agent: its workspace with Unity as granted by capabilitiesOf. */
export function brokerAgent(this: HiveManager, id: string): { cwd: string; extraDirs: string[]; unity: boolean } | null {
  const ws = this.workspaceOf(id);
  return ws ? { cwd: ws.cwd, extraDirs: ws.extraDirs, unity: this.capabilitiesOf(id).unity } : null;
}



/** Stores a workspace edit on the registry entry: a new main folder (when `cwd` is given;
 *  it must exist), the extra folders and the Unity flag. Applies on the next spawn. The
 *  renderer roster holds the cwd a spawn actually uses, so the caller updates it too. */
export function setWorkspace(this: HiveManager, id: string, patch: { cwd?: unknown; extraDirs?: unknown; unity?: unknown; mcp?: unknown }): { ok: boolean; cwd?: string; error?: string } {
  const root = this.root();
  if (!root) return { ok: false, error: 'hive disabled (no harnessHome)' };
  let cwd: string | undefined;
  if (patch.cwd !== undefined) {
    if (typeof patch.cwd !== 'string' || !patch.cwd.trim()) return { ok: false, error: 'Folder is required' };
    cwd = expandTilde(patch.cwd.trim());
    const v = this.cwdValidity(cwd);
    if (!v.valid) return { ok: false, error: `Folder ${v.issue === 'not-absolute' ? 'must be an absolute path' : 'does not exist'}: ${cwd}` };
  }
  try {
    const reg = this.registry();
    const agent = reg.agents[id];
    if (!agent) return { ok: false, error: 'Agent not found' };
    if (cwd !== undefined) { agent.cwd = cwd; agent.cwdValid = true; }
    if (patch.extraDirs !== undefined) {
      agent.extraDirs = cleanExtraDirs(patch.extraDirs).map(expandTilde);
      delete agent.codexExtraDirs;
    }
    if (typeof patch.unity === 'boolean') {
      agent.unity = patch.unity;
      if (patch.unity) mkdirSync(join(this.agentDir(id), 'unity-requests'), { recursive: true });
    }
    if (patch.mcp !== undefined) agent.mcp = { ...cleanAgentMcp(agent.mcp), ...cleanAgentMcp(patch.mcp) };
    this.atomicWriteJson(join(root, 'registry.json'), reg);
    this.appendLog({ kind: 'workspace', agentId: id, cwd: agent.cwd, extraDirs: agent.extraDirs ?? [], unity: agent.unity === true, mcp: enabledAgentMcp(agent.mcp) });
    this.commit(`hive: workspace ${id}`);
    return { ok: true, cwd: agent.cwd };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}



export function renameAgent(this: HiveManager, id: string, name: string): { ok: boolean; name?: string; error?: string } {
  const root = this.root();
  if (!root) return { ok: false, error: 'hive disabled (no harnessHome)' };

  const nextName = name.trim();
  if (!nextName) return { ok: false, error: 'Name is required' };

  try {
    const reg = this.registry();
    const agent = reg.agents[id];
    if (!agent) return { ok: false, error: 'Agent not found' };
    if (agent.name === nextName) return { ok: true, name: nextName };

    const previousName = agent.name;
    agent.name = nextName;
    this.writeJson(join(root, 'registry.json'), reg);

    // fleet.json is ephemeral and may not exist yet. When it does, keep its
    // display name in lockstep with the registry so rosterContext() is fresh.
    const fleetPath = join(root, 'fleet.json');
    if (this.snapshots.latest(fleetPath) !== undefined || existsSync(fleetPath)) {
      try {
        const fleet = this.readFleet<{ agents?: Array<{ id?: string; name?: string }> }>(root);
        if (Array.isArray(fleet.agents)) {
          const row = fleet.agents.find((candidate) => candidate.id === id);
          if (row) {
            row.name = nextName;
            this.writeFleetSnapshot(fleet);
          }
        }
      } catch { /* periodic snapshot will repair a malformed/stale fleet file */ }
    }

    this.appendLog({ kind: 'rename', agentId: id, previousName, name: nextName });
    this.commit(`hive: rename ${id}`);
    return { ok: true, name: nextName };
  } catch {
    return { ok: false, error: 'Could not rename agent' };
  }
}



/**
 * Persist the agent's Claude Code session_id (Lane A #6.6a). Captured from hook
 * payloads; written only when it actually changes (a new session), so this is a
 * no-op on the vast majority of hook events. The id is the `--resume` key for
 * idempotent resume after a crash/restart AND the accounting/dedup key for cost
 * samples. Best-effort — never throws into a hook handler.
 */
export function recordSession(this: HiveManager, agentId: string, sessionId: string): void {
  const root = this.root();
  if (!root || !sessionId) return;
  try {
    const reg = this.registry();
    const agent = reg.agents[agentId];
    if (!agent || agent.sessionId === sessionId) return; // unknown agent or unchanged → no write
    agent.sessionId = sessionId;
    agent.lastSeen = Date.now();
    this.atomicWriteJson(join(root, 'registry.json'), reg);
    this.appendLog({ kind: 'session', agentId, sessionId });
    this.commit(`hive: session ${agentId}`);
  } catch { /* best-effort — never crash a hook handler */ }
}



/** The last known session_id for an agent, or undefined. Used to build a
 *  `claude --resume <id>` spawn so a restarted agent resumes its thread. */
export function lastSession(this: HiveManager, agentId: string): string | undefined {
  return this.registry().agents[agentId]?.sessionId;
}



/** Claude Code settings that route every relevant hook through the shim, plus
 *  (W3) the default MCP bundle merged into this PER-SESSION settings file. cwd
 *  scopes the filesystem/git servers; cfg (the consent map) gates which servers
 *  are written. Claude-only — this is invoked solely on the Claude spawn path. */
/**
 * Directories a sandboxed agent may write BESIDES its cwd: its own agent
 * folder (hive housekeeping), the hive root (research deliverables; the
 * board and tasks.json for god; outbox delivery is done by main, not the agent)
 * and its home folder, which a worker started in a card clone still writes.
 * This is what lets auto mode keep the OS sandbox on — the old full-bypass
 * posture existed only because these paths sit outside the project cwd.
 */
export function sandboxWritableDirs(this: HiveManager, meta: AgentMeta, dir: string, root: string, extra?: string[]): string[] {
  const out = [dir, root, meta.cwd ? expandTilde(meta.cwd) : '', ...(extra ?? [])].filter((d) => typeof d === 'string' && d.length > 0);
  return Array.from(new Set(out));
}



export function hookSettings(this: HiveManager, shim: string, theme?: 'light' | 'dark', writableDirs: string[] = [], sandbox = true, disableBundledSkills = false): unknown {
  // Bundled node, NOT bare `node` — see nodeLauncherPath(). Claude runs each of
  // these through `sh -c` with a stripped PATH, where `node` is often absent.
  const cmd = this.nodeRun(shim);
  const entry = (matcher?: string) => ({
    ...(matcher ? { matcher } : {}),
    hooks: [{ type: 'command', command: cmd }]
  });
  return {
    // Match the TUI's truecolor palette to the harness terminal theme —
    // PER SESSION, so the user's global Claude theme (their own terminals
    // outside the app) is never touched.
    //
    // 'auto', not the literal light/dark. Pinning the value matched the theme at
    // SPAWN and then ignored every change: Claude Code supports DEC 2031 theme
    // notifications, but a pinned theme has nothing to reconsider, so flipping
    // the app left a running agent painting its message blocks in the old
    // palette (black highlight on a cream terminal). 'auto' is the value that
    // listens. The terminal reports the current theme the moment the CLI enables
    // 2031, so startup still matches without pinning anything.
    ...(theme ? { theme: 'auto' } : {}),
    // Every Camp agent runs at CAMP_EFFORT, so the user's global effortLevel never applies.
    effortLevel: CAMP_EFFORT,
    ...(disableBundledSkills ? { disableBundledSkills: true } : {}),
    // lot-map opens a side pane in any session 144+ columns wide and cannot be
    // closed. Lime wants it in his own terminals, not in Camp. --settings merges
    // over user settings per plugin key (checked on the CLI's init event), so
    // only this one plugin goes off.
    enabledPlugins: { 'lot-map@lot-map': false },
    // The status line gets the session status JSON after every response —
    // including context_window.{total_input_tokens,context_window_size},
    // the only clean programmatic source for the session's REAL context
    // window. The shim prints a compact in-terminal gauge and forwards the
    // payload to the harness (agent-card context gauge, exact limit).
    statusLine: { type: 'command', command: `${cmd} --status`, padding: 0 },
    // Native OS sandbox for Bash subprocesses (macOS Seatbelt / Linux bubblewrap).
    // Auto mode spawns with `--permission-mode bypassPermissions`, which only
    // silences PROMPTS; the sandbox is a separate, opt-in layer that was never
    // switched on. Verified live (claude 2.1.239): with this block, bypass mode
    // still writes cwd and the listed dirs but `touch $HOME/x` fails with
    // "Operation not permitted". Two layers are needed: `sandbox.filesystem`
    // governs Bash children, `permissions.additionalDirectories` governs the
    // Edit/Write tools; with only one the agent deadlocks on its own inbox.
    // failIfUnavailable stays false: a platform without a sandbox (Windows)
    // runs as before rather than refusing to spawn.
    ...(writableDirs.length
      ? {
          ...(sandbox ? { sandbox: { enabled: true, filesystem: { allowWrite: writableDirs } } } : {}),
          permissions: { additionalDirectories: writableDirs }
        }
      : {}),
    hooks: {
      Stop: [entry()],
      SubagentStop: [entry()],
      PreToolUse: [entry('*')],
      PostToolUse: [entry('*')],
      UserPromptSubmit: [entry()],
      Notification: [entry()],
      SessionStart: [entry()],
      // #5C: surface mid-`/compact` so an agent boxing up its context reads as
      // 'compacting' on the floor instead of looking frozen.
      PreCompact: [entry()],
      PostCompact: [entry()]
    }
  };
}



/** The enabled catalog servers that answer a stdio handshake, for this agent's cwd.
 *  One that is unconfigured or cannot start is left out and logged (`mcp-drop`), so a
 *  broken server never holds the agent's startup. */
export async function startableCatalogMcp(this: HiveManager, meta: AgentMeta, cwd: string, consent: McpDefaultsMap): Promise<Record<string, McpStdioSpec>> {
  const { servers, dropped } = catalogMcpServers(cwd, consent, process.env);
  const checked = await Promise.all(Object.entries(servers).map(async ([name, spec]) => [name, spec, await this.mcpProbes.check(spec)] as const));
  const out: Record<string, McpStdioSpec> = {};
  for (const [name, spec, r] of checked) {
    if (r.ok) out[name] = spec;
    else dropped.push({ id: name.replace(/^munder-/, ''), reason: r.reason ?? 'did not start' });
  }
  for (const d of dropped) {
    console.warn(`[hive] MCP ${d.id} left out for ${meta.id}: ${d.reason}`);
    this.appendLog({ kind: 'mcp-drop', agentId: meta.id, server: d.id, reason: d.reason });
  }
  return out;
}



/**
 * W3 — refresh an agent's bundled skills from the app-resources `skills/` dir.
 * Mirrors `identity.md`: overwritten every spawn so the shipped safe set tracks
 * the app. Best-effort and fully tolerant — a missing/empty source dir is a no-op
 * (Kevin populates the resource dir in lp-manifest), and any IO error is swallowed
 * so skill provisioning can never block a spawn.
 */
export function copyBundledSkills(this: HiveManager, srcDir: string, destDir: string): void {
  try {
    if (!existsSync(srcDir)) return;
    const copyTree = (from: string, to: string): void => {
      const entries = readdirSync(from, { withFileTypes: true });
      if (!entries.length) return;
      mkdirSync(to, { recursive: true });
      for (const ent of entries) {
        const s = join(from, ent.name);
        const d = join(to, ent.name);
        if (ent.isDirectory()) copyTree(s, d);
        else if (ent.isFile()) copyFileSync(s, d);
      }
    };
    copyTree(srcDir, destDir);
  } catch (e) { console.error('[hive] copyBundledSkills failed:', e); }
}



/**
 * W1 — start a proxy-bridge sidecar for a hookless proxy-tier agent (qwen).
 * Spawns `<root>/bin/hive-proxy.cjs` under Node, which binds a loopback port and
 * reports it back as a one-line `{"port":N}` on stdout. Resolves the bound port
 * (or 0 on failure, so the caller degrades gracefully without redirecting the
 * CLI). Idempotent: any prior sidecar for the agent is killed first, so a respawn
 * never leaks a listener. Tracked in `proxyChildren` for teardown.
 */
/** startProxyBridge with a short retry ladder. Every attempt kills the previous
 *  sidecar first (startProxyBridge is idempotent), so a retry never leaks a
 *  listener. Resolves the bound port, or 0 once every attempt has failed. */
export async function startProxyBridgeWithRetry(this: HiveManager, agentId: string,
  cfg: { sock: string; sessionId: string; api: 'openai' | 'anthropic'; upstream: string }): Promise<number> {
  for (let attempt = 1; attempt <= PROXY_BIND_ATTEMPTS; attempt++) {
    const port = await this.startProxyBridge(agentId, cfg);
    if (port > 0) return port;
    if (attempt < PROXY_BIND_ATTEMPTS) {
      console.warn(`[hive] proxy bridge for ${agentId} did not bind (attempt ${attempt}/${PROXY_BIND_ATTEMPTS}), retrying`);
      await new Promise((r) => setTimeout(r, PROXY_BIND_BACKOFF_MS[attempt - 1] ?? 1000));
    }
  }
  return 0;
}



export function startProxyBridge(this: HiveManager, agentId: string,
  cfg: { sock: string; sessionId: string; api: 'openai' | 'anthropic'; upstream: string }): Promise<number> {
  this.stopProxyBridge(agentId);
  const script = this.proxyShimPath();
  if (!script) return Promise.resolve(0);
  return new Promise<number>((resolve) => {
    let settled = false;
    const settle = (port: number): void => { if (!settled) { settled = true; resolve(port); } };
    let child: ChildProcess;
    try {
      child = spawn(process.execPath, [script], {
        env: {
          ...process.env,
          // Run the .cjs under Electron's bundled Node, not as a second app window.
          ELECTRON_RUN_AS_NODE: '1',
          HIVE_SOCK: cfg.sock,
          AGENT_ID: agentId,
          UPSTREAM_BASE_URL: cfg.upstream,
          HIVE_PROXY_SESSION: cfg.sessionId,
          HIVE_PROXY_API: cfg.api
        },
        // Read the port line from stdout; never inherit stdio (the sidecar must
        // never write into the agent's terminal or leak request bodies to a log).
        stdio: ['ignore', 'pipe', 'ignore']
      });
    } catch (e) {
      console.error(`[hive] startProxyBridge spawn failed for ${agentId}:`, e);
      return settle(0);
    }
    this.proxyChildren.set(agentId, child);
    let buf = '';
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (d: string) => {
      if (settled) return;
      buf += d;
      const nl = buf.indexOf('\n');
      if (nl === -1) return;
      try {
        const msg = JSON.parse(buf.slice(0, nl));
        if (typeof msg.port === 'number' && msg.port > 0) settle(msg.port);
        else settle(0);
      } catch { settle(0); }
    });
    child.on('error', () => settle(0));
    child.on('exit', () => {
      if (this.proxyChildren.get(agentId) === child) this.proxyChildren.delete(agentId);
      settle(0); // never hang the spawn if the sidecar dies before reporting
    });
    // Hard ceiling: if the sidecar never reports a port, degrade rather than hang.
    setTimeout(() => settle(0), 4000).unref?.();
  });
}



/** Official Google Gemini CLI lifecycle bridge. Gemini's hook payload is
 *  already snake_case; the shim maps event names into HookServer's common
 *  vocabulary and translates deny/steering replies back to Gemini.
 *
 *  The system settings path is per agent. Gemini merges object and array
 *  settings across layers, so auth and user settings remain in their normal
 *  GEMINI_CLI_HOME while this trusted bridge stays isolated. */
export function installGeminiHooks(this: HiveManager, dir: string): string {
  const home = join(dir, '.gemini-hive');
  const settingsPath = join(home, 'system-settings.json');
  try {
    mkdirSync(home, { recursive: true });
    const shim = join(home, 'gemini-hook.cjs');
    writeFileSync(shim, GEMINI_HOOK_SHIM, 'utf8');
    const hook = (name: string, matcher?: string) => ({
      ...(matcher ? { matcher } : {}),
      sequential: true,
      hooks: [{
        name: `munder-hive-${name}`,
        type: 'command',
        command: process.platform === 'win32'
          ? this.nodeRunUnquoted(shim)
          : this.nodeRun(shim),
        timeout: 30000
      }]
    });
    const settings = {
      hooksConfig: { enabled: true, notifications: false },
      hooks: {
        SessionStart: [hook('session-start')],
        BeforeAgent: [hook('before-agent')],
        BeforeTool: [hook('before-tool', '.*')],
        AfterTool: [hook('after-tool', '.*')],
        AfterAgent: [hook('after-agent')]
      }
    };
    writeFileSync(settingsPath, JSON.stringify(settings, null, 2), 'utf8');
  } catch (e) { console.error('[hive] installGeminiHooks failed:', e); }
  return settingsPath;
}


/** Checks, once per launch, every skill or memory file the manifest does not account for. Each problem is
 *  logged every launch and mailed to the Boss once, the first launch it appears. */
export function lintManifestOnce(this: HiveManager, manifest: ContextManifest): void {
  if (this.manifestLinted) return;
  this.manifestLinted = true;
  const skills = [...new Set([...skillNames(join(claudeConfigDir(), 'skills')), ...skillNames(join(homedir(), '.codex', 'skills'))])];
  const problems = manifestLint(manifest, { skills, memory: memoryFileNames(join(claudeConfigDir(), 'memory')), agents: agentNames(join(claudeConfigDir(), 'agents')) });
  const root = this.root();
  const mailedFile = root ? join(root, MANIFEST_LINT_MAILED_FILE) : null;
  let before: string[] = [];
  if (mailedFile) try {
    const j: unknown = JSON.parse(readFileSync(mailedFile, 'utf8'));
    if (Array.isArray(j)) before = j.filter((p): p is string => typeof p === 'string');
  } catch { /* nothing mailed yet */ }
  const { fresh, mailed } = manifestLintToMail(problems, before);
  if (mailedFile) try { writeFileSync(mailedFile, JSON.stringify(mailed, null, 2), 'utf8'); } catch (e) { console.error('[hive] writing the manifest lint record failed:', e); }
  if (!problems.length) return;
  console.error(`[hive] context-manifest.json lint:\n${problems.join('\n')}`);
  this.appendLog({ kind: 'context-manifest-lint', problems });
  if (!fresh.length || !mailedFile) return;
  this.send({
    to: this.registry().godId ?? 'god', act: 'inform', requires_reply: false,
    subject: `${CONTEXT_MANIFEST_FILE}: ${fresh.length} name(s) no worker kind accounts for`,
    body: `Until each is tagged to a kind or listed under omit in the hive's ${CONTEXT_MANIFEST_FILE}, workers never get it. Ask Lime which kinds need the new ones; drop names that no longer exist.\n${fresh.join('\n')}`
  } as Partial<HiveMessage>, 'manifest-lint');
}


export function coreRates(this: HiveManager, root: string): Partial<Record<string, number>> {
  const now = Date.now();
  if (!this.coreRatesCache || now - this.coreRatesCache.at > CORE_RATES_TTL_MS) {
    this.coreRatesCache = { at: now, rates: guardDenialRates(logRows(root).rows('guard-deny'), now) };
  }
  return this.coreRatesCache.rates;
}



/** A worker's starting context in two parts. `pack` is core (protocol, firing guards, visual tiers), then the
 *  volatile lines last so the cached prefix holds; with `seatTyped` it holds nothing per agent or per card, so
 *  it must stay BYTE-IDENTICAL for every worker of a provider on one build and hive. `seat` is what is left:
 *  identity, workspace, Unity and tools lines, the kind layer's memory pointers and the prior assignee.
 *  Without `seatTyped` (no first message will carry the seat) `pack` is the full per-agent pack and `seat` is empty. */
export function workerPack(this: HiveManager, meta: AgentMeta, dir: string, root: string,
  opts: { semanticMemory?: boolean; knowledgeGraph?: boolean; kgCliPath?: string },
  toolsLine: string, work: WorkerContext, seatTyped: boolean): { pack: string; seat: string } {
  const parts = this.injectedPromptParts(meta, dir, root, opts.semanticMemory ?? false, opts.knowledgeGraph ?? false, opts.kgCliPath, toolsLine);
  // A prompt template is the user's whole prompt; the pack adds nothing to it.
  if (parts.custom) return { pack: parts.all, seat: '' };
  const core = buildCore({ rates: this.coreRates(root), protocol: seatTyped ? parts.shared.stable : parts.stable });
  if (core.length > CORE_CAP) {
    console.error(`[hive] ${meta.id} core is ${core.length} chars, over CORE_CAP ${CORE_CAP}`);
    this.appendLog({ kind: 'core-over-cap', agentId: meta.id, chars: core.length, cap: CORE_CAP });
  }
  const memoryDir = join(claudeConfigDir(), 'memory');
  let memoryIndex = '';
  try { memoryIndex = readFileSync(join(memoryDir, 'MEMORY.md'), 'utf8'); } catch { /* no global memory */ }
  const prior = priorAssigneeLine(work.prior);
  const packOpts = {
    core, layer: work.layer ?? EMPTY_LAYER, memoryIndex, memoryDir,
    volatile: seatTyped ? parts.shared.volatile : [parts.volatile, prior].filter(Boolean).join('\n'),
    onOverCap: (chars: number) => this.appendLog({ kind: 'pack-over-cap', agentId: meta.id, chars, cap: WORKER_PACK_CAP })
  };
  if (!seatTyped) return { pack: buildPack(packOpts), seat: '' };
  const { shared, pointers } = buildPackParts(packOpts);
  return { pack: shared, seat: [parts.seat, pointers, prior].filter(Boolean).join('\n\n') };
}



/** Bare names of the claude.ai-synced skills, which sit at <syncedDir>/<id>/<name>/SKILL.md; none when the folder is missing. */
function syncedSkillNames(syncedDir: string): string[] {
  try {
    return [...new Set(readdirSync(syncedDir).flatMap((id) => skillNames(join(syncedDir, id))))].sort();
  } catch { return []; }
}

/** Per-session settings that keep the global CLAUDE.md, rules and auto-memory out of a worker
 *  (claudeMdExcludes reaches the user-level files: camp-card-keyed-context step 1) and turn off
 *  the skills its kind layer does not tag. User-level ~/.claude/agents are denied by name, which drops
 *  them from the Agent listing (~11k chars a session); built-in types stay. */
export function workerClaudeSettings(this: HiveManager, work: WorkerContext): Record<string, unknown> {
  const claudeDir = claudeConfigDir();
  const overrides = work.layer ? workerSkillOverrides(work.layer, work.skills, syncedSkillNames(join(claudeDir, 'skills', 'synced'))) : {};
  const deny = agentNames(join(claudeDir, 'agents')).filter((a) => !(work.layer?.agents ?? []).includes(a)).map((a) => `Agent(${a})`);
  return {
    claudeMdExcludes: [join(claudeDir, 'CLAUDE.md'), join(claudeDir, 'rules', '**')],
    autoMemoryEnabled: false,
    ...(deny.length ? { permissions: { deny } } : {}),
    ...(Object.keys(overrides).length ? { skillOverrides: overrides } : {})
  };
}



/** The pack as a plain $CODEX_HOME/AGENTS.md, replacing any link to the user's file. False when
 *  the write failed: the worker would start with no protocol, so the spawn is refused. */
export function writeCodexAgentsMd(this: HiveManager, codexHome: string, pack: string): boolean {
  const p = join(codexHome, 'AGENTS.md');
  try {
    try { if (lstatSync(p).isSymbolicLink()) unlinkSync(p); } catch { /* none yet */ }
    writeFileSync(p, `${pack}\n`, 'utf8');
    return true;
  } catch (e) { console.error('[hive] writing the Codex pack failed:', e); return false; }
}



/** Codex lifecycle-hook bridge → full hive parity for a `codex` worker (live
 *  status + Stop→inbox-drain), the codex counterpart of installAgyHooks().
 *
 *  Codex's hook contract is already Claude-shaped: snake_case stdin
 *  (hook_event_name/tool_name/tool_input/session_id/cwd) and a matching response
 *  contract, where `Stop` honoring {decision:'block',reason} means "continue,
 *  using reason as the next prompt" — exactly what drainForStop() returns. So we
 *  reuse the Claude `cth-hook` shim VERBATIM (no translator, unlike agy) and let
 *  HookServer handle everything unchanged.
 *
 *  ISOLATION: rather than mutate the user's global Codex configuration (which
 *  also holds their login), we point this worker at a PER-AGENT CODEX_HOME
 *  (`<dir>/.codex`, alongside Claude's settings.json) holding our own config.toml
 *  with `[hooks]` tables — so the hooks fire ONLY for hive workers and a personal
 *  `codex` run is untouched. Rollout directories are linked into that isolated
 *  home from namespaced paths under the standard global scan roots. The user's
 *  ~/.codex/auth.json is linked in and their config.toml is copied + extended
 *  (login + model/provider/trust settings still apply).
 *  Returns the CODEX_HOME path for the caller to put in the worker's env.
 *  `layer` is set for a worker whose AGENTS.md is its pack (null when the manifest is
 *  unreadable): it links only the layer's skills and drops the SessionStart inject hooks. */
export function installCodexHooks(this: HiveManager, dir: string, agentId: string, writableRoots: string[] = [], network = false, mcp: AgentMcpId[] = [], cwd?: string, layer?: KindLayer | null, camp?: ReturnType<HiveManager['campMcpEntry']>): string {
  const home = join(dir, '.codex');
  try {
    mkdirSync(home, { recursive: true });
    const userHome = join(homedir(), '.codex');
    // Symlink the user's login so the isolated home authenticates as them.
    // (config.toml is NOT symlinked — we write our own below, seeded from theirs,
    // because it must carry our [hooks] tables.) Fall back to copy where symlinks
    // need privilege (Windows). Idempotent — skip if already linked.
    const authSrc = join(userHome, 'auth.json');
    const authDest = join(home, 'auth.json');
    if (existsSync(authSrc) && !existsSync(authDest)) {
      try { symlinkSync(authSrc, authDest); }
      catch { try { copyFileSync(authSrc, authDest); } catch { /* best-effort */ } }
    }
    // Codex reads global instructions from $CODEX_HOME/AGENTS.md, so without this
    // link a worker never sees the user's own ~/.codex/AGENTS.md.
    const agentsSrc = join(userHome, 'AGENTS.md');
    const agentsDest = join(home, 'AGENTS.md');
    if (layer === undefined && existsSync(agentsSrc) && !existsSync(agentsDest)) {
      try { symlinkSync(agentsSrc, agentsDest); }
      catch { try { copyFileSync(agentsSrc, agentsDest); } catch { /* best-effort */ } }
    }
    // Wire lifecycle hooks via config.toml `[hooks]` tables — the user-layer
    // discovery surface Codex actually scans. (A bare $CODEX_HOME/hooks.json is
    // plugin-scoped — referenced FROM a plugin manifest — and is NOT discovered
    // for a plain config dir; verified empirically that it never fires.) We seed
    // this config.toml from the user's (their model/provider/trust settings carry
    // over) and append a `[[hooks.<Event>]]` group per event, each pointing at the
    // SAME cth-hook shim — reused verbatim (Codex's hook payload + response are
    // already Claude-shaped, so HookServer/drainForStop run unchanged). Regenerated
    // each spawn (idempotent). Serialize the generated command as a TOML basic
    // string; JSON string escaping is compatible here and, on POSIX, preserves
    // the embedded quotes required when a user-selected hive path has spaces.
    // NOTE: hooks fire in INTERACTIVE codex sessions (how hive workers run),
    // not in headless `codex exec`.
    //
    // `timeout` IS SECONDS HERE — do NOT copy Claude's `timeout: 0` sentinel into
    // this file. Codex parses the key as `timeout_sec` and normalizes it with
    // `timeout_sec.unwrap_or(600).max(1)`, so 0 does not mean "no timeout": it is
    // floored to ONE SECOND, the shortest budget there is. That shipped through
    // v0.3.7 and made every codex worker log `SessionStart hook (failed) — hook
    // timed out after 1s` (same for UserPromptSubmit), because each hook cold-starts
    // the Electron binary via hive-node and then waits on hooks.sock — measured
    // 0.08-0.16s idle but 0.6-0.7s under 8 concurrent spawns, which is exactly what
    // session start and prompt dispatch look like. 30s clears that by two orders of
    // magnitude while still capping a wedged shim well before its own 5s internal
    // cap stops mattering; bare omission (600s) would leave a hang looking like a
    // freeze. Verify any change with codex's own resolver, no model spend:
    // `codex app-server` → initialize → `hooks/list` reports the normalized
    // timeoutSec per event.
    const shim = this.shimPath();
    let config = existsSync(join(userHome, 'config.toml'))
      ? readFileSync(join(userHome, 'config.toml'), 'utf8') : '';
    if (shim) {
      const events = ['PreToolUse', 'PostToolUse', 'Stop', 'SubagentStop',
        'SessionStart', 'UserPromptSubmit', 'PreCompact', 'PostCompact'];
      // Preserve the existing Windows .cmd shape: nested command quotes pass
      // through a different shell stack there (#350). The reported Codex bug
      // is POSIX, where ordinary shell quoting is both necessary and verified.
      const command = process.platform === 'win32'
        ? this.nodeRunUnquoted(shim)
        : this.nodeRun(shim);
      config += '\n# --- munder-hive lifecycle hooks (auto-generated; do not edit) ---\n';
      for (const ev of events) {
        config += `\n[[hooks.${ev}]]\n[[hooks.${ev}.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(command)}\ntimeout = 30\n`;
      }
    }
    // The user's Claude setup, read from ~/.claude at spawn and never written: the
    // context SessionStart hooks through the adapter (PreToolUse studio guards now
    // run centrally through HookServer so Codex does not double-fire them).
    if (process.platform !== 'win32') {
      for (const h of this.claudeHooksForCodex().filter((c) => c.event !== 'PreToolUse' && (layer === undefined || c.event !== 'SessionStart'))) {
        config += `\n[[hooks.${h.event}]]\n[[hooks.${h.event}.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(h.command)}\ntimeout = 60\n`;
      }
      this.linkSkillsForCodex(join(home, 'skills'), userHome, layer ? new Set(layer.skills) : undefined);
    }
    // A worker starts in its card's clone, whose CLAUDE.md is the project's instructions.
    if (layer !== undefined) config = setTopLevelTomlKey(config, 'project_doc_fallback_filenames', ['CLAUDE.md']);
    // A wake-up Enter on Codex's update screen would run "Update now" (a global npm
    // install), so workers never show it.
    config = setTopLevelTomlKey(config, 'check_for_update_on_startup', false);
    // Likewise its "switch to a cheaper model?" prompt after a usage limit: the Enter of
    // the next typed message picks "Switch", moving the worker off its allowed models.
    config = setTomlTableKey(config, 'notice', 'hide_rate_limit_model_nudge', true);
    config = setTopLevelTomlKey(config, 'model_reasoning_effort', CAMP_EFFORT);
    // The agent's network switch must override a network_access inherited from the
    // user's config.toml; the roots repeat the `--add-dir` flags.
    config = setSandboxWorkspaceWrite(config, writableRoots, network);
    config = setCodexMcpServers(config, mcp, camp ? { camp } : undefined);
    config = disableCodexSubagents(config, this.writeSubagentCatalog(home, userHome));
    config = this.withClaudeHelperServer(config, agentId, cwd ?? dir);
    if (!camp) config = this.withCampWorkerServer(config, agentId, cwd ?? dir);
    // Codex can resolve a linked checkout to the main repo when checking trust.
    // Set both paths before launch, while the hive can still write this file.
    if (cwd) {
      const checkout = enclosingRepo(cwd);
      const commonGitDir = checkout ? gitDirsOf(checkout).at(-1) : undefined;
      const mainRepo = commonGitDir && basename(commonGitDir) === '.git' ? dirname(commonGitDir) : null;
      const paths = new Set<string>();
      for (const path of [cwd, checkout, mainRepo]) {
        if (!path) continue;
        try { paths.add(realpathSync(path)); } catch { paths.add(resolve(path)); }
      }
      for (const path of paths) {
        config = setTomlTableKey(config, `projects.${JSON.stringify(path)}`, 'trust_level', 'trusted');
      }
    }
    const configPath = join(home, 'config.toml');
    config = mergeHookTrust(this.codexHookTrustSources(dirname(dir)), join(realpathSync(home), 'config.toml'), config);
    writeFileSync(configPath, config, 'utf8');

    // Keep each worker's CODEX_HOME isolated while putting its rollout data
    // below Codex's standard scan roots. External usage tools can then discover
    // the sessions without understanding the hive's private directory layout.
    this.exposeCodexDataDirs(home, userHome, agentId);
  } catch (e) { console.error('[hive] installCodexHooks failed:', e); }
  return home;
}



/** Writes the freshest models cache (the user's or the agent's own) with no multi-agent
 *  model into the agent's CODEX_HOME; returns its path, or null with no cache to copy. */
export function writeSubagentCatalog(this: HiveManager, home: string, userHome: string): string | null {
  const caches = [join(userHome, 'models_cache.json'), join(home, 'models_cache.json')]
    .map((p) => { try { return readFileSync(p, 'utf8'); } catch { return null; } })
    .filter((t): t is string => t !== null)
    .sort((a, b) => catalogFetchedAt(b) - catalogFetchedAt(a));
  for (const text of caches) {
    const stripped = stripSubagentCatalog(text);
    if (!stripped) continue;
    const p = join(home, CODEX_SUBAGENT_CATALOG);
    writeFileSync(p, stripped, 'utf8');
    return p;
  }
  return null;
}



/** The camp_helper stdio server entry a Claude worker's mcp.json carries. */
export function helperMcpEntry(this: HiveManager, agentId: string): { command: string; args: string[]; env: Record<string, string> } {
  const root = this.root();
  const env: Record<string, string> = { ELECTRON_RUN_AS_NODE: '1', AGENT_ID: agentId, ...(root ? { AGENT_DIR: join(root, 'agents', agentId) } : {}) };
  const sock = this.sockPath();
  if (sock) env.CAMP_HOOK_SOCK = sock;
  return { command: process.execPath, args: [join(__dirname, 'claudeHelperMcpServer.js')], env };
}



/** The `[mcp_servers.camp_helper]` table: the Codex agent's Camp helper,
 *  in place of Codex's own subagents. A helper run lasts minutes, past Codex's 60 s default. */
export function withClaudeHelperServer(this: HiveManager, config: string, agentId: string, cwd: string): string {
  const kept = config.split('\n');
  const out: string[] = [];
  let dropping = false;
  for (const line of kept) {
    const h = /^\s*\[\[?\s*([^\]]+?)\s*\]\]?\s*(#.*)?$/.exec(line);
    if (h) dropping = /^mcp_servers\.("camp_helper"|camp_helper)(\.|$)/.test(h[1]);
    if (!dropping) out.push(line);
  }
  const env: Record<string, string> = { ELECTRON_RUN_AS_NODE: '1', AGENT_ID: agentId };
  const sock = this.sockPath();
  if (sock) env.CAMP_HOOK_SOCK = sock;
  env.CODEX_HOME = join(this.agentDir(agentId), '.codex');
  // request_job files under the agent folder (card 2493), as the Claude worker's helper entry already gets it.
  env.AGENT_DIR = this.agentDir(agentId);
  const script = join(__dirname, 'claudeHelperMcpServer.js');
  const body = out.join('\n');
  return `${body}${body.endsWith('\n') || body === '' ? '' : '\n'}\n[mcp_servers.camp_helper]\ncommand = ${JSON.stringify(process.execPath)}\nargs = ${JSON.stringify([script])}\ncwd = ${JSON.stringify(cwd)}\nstartup_timeout_sec = 20\ntool_timeout_sec = 1800\n\n[mcp_servers.camp_helper.env]\n${Object.entries(env).map(([k, v]) => `${k} = ${JSON.stringify(v)}`).join('\n')}\n`;
}



/** The `[mcp_servers.camp]` table: a Codex worker's finish_card, patch_my_card and inform (card 2480), the same server a Claude worker's mcp.json carries. */
export function withCampWorkerServer(this: HiveManager, config: string, agentId: string, cwd: string): string {
  const out: string[] = [];
  let dropping = false;
  for (const line of config.split('\n')) {
    const h = /^\s*\[\[?\s*([^\]]+?)\s*\]\]?\s*(#.*)?$/.exec(line);
    if (h) dropping = /^mcp_servers\.("camp"|camp)(\.|$)/.test(h[1]);
    if (!dropping) out.push(line);
  }
  const entry = this.campMcpEntry(this.root() ?? '', {});
  const env: Record<string, string> = { ...entry.env, AGENT_ID: agentId, CAMP_ROLE: 'worker' };
  const body = out.join('\n');
  return `${body}${body.endsWith('\n') || body === '' ? '' : '\n'}\n[mcp_servers.camp]\ncommand = ${JSON.stringify(process.execPath)}\nargs = ${JSON.stringify(entry.args)}\ncwd = ${JSON.stringify(cwd)}\nstartup_timeout_sec = 20\ntool_timeout_sec = 120\n\n[mcp_servers.camp.env]\n${Object.entries(env).map(([k, v]) => `${k} = ${JSON.stringify(v)}`).join('\n')}\n`;
}



/** Marks the hooks this hive wrote into a worker's config.toml as trusted, so Codex never
 *  stops a worker at its hook-review prompt for them. Codex fingerprints a hook from its
 *  definition and reports the fingerprint in `hooks/list`, so we ask it rather than
 *  computing one. Only commands under the hive's bin folder count as ours. Best-effort: a
 *  failed listing leaves the worker to Codex's normal prompt. */
export async function trustOwnCodexHooks(this: HiveManager, home: string): Promise<void> {
  const root = this.root();
  if (!root || process.platform === 'win32') return;
  const bin = join(root, 'bin');
  try {
    const hooks = await listCodexHooks(home);
    if (!hooks.length) return;
    const configPath = join(home, 'config.toml');
    const cfg = readFileSync(configPath, 'utf8');
    const next = trustOwnHooks(cfg, hooks, (command) => command.includes(bin));
    if (next !== cfg) writeFileSync(configPath, next, 'utf8');
  } catch (e) { console.error('[hive] trusting codex hooks failed:', e); }
}



/** Every Codex agent's config.toml in the hive, as hook-trust sources for mergeHookTrust. */
export function codexHookTrustSources(this: HiveManager, agentsDir: string): Array<{ text: string; mtimeMs: number }> {
  const out: Array<{ text: string; mtimeMs: number }> = [];
  let names: string[] = [];
  try { names = readdirSync(agentsDir); } catch { return out; }
  for (const n of names) {
    const p = join(agentsDir, n, '.codex', 'config.toml');
    try { out.push({ text: readFileSync(p, 'utf8'), mtimeMs: statSync(p).mtimeMs }); } catch { /* not a codex agent */ }
  }
  return out;
}



/** Codex hook entries for the user's Claude hooks, from ~/.claude/settings.json. */
export function claudeHooksForCodex(this: HiveManager): Array<{ event: string; command: string }> {
  const root = this.root();
  const adapter = root ? join(root, 'bin', 'claude-hook-adapter.cjs') : null;
  if (!adapter || !existsSync(adapter)) return [];
  let settings: unknown;
  try {
    settings = JSON.parse(readFileSync(join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'settings.json'), 'utf8'));
  } catch { return []; }
  return codexClaudeHookCommands(settings, this.nodeRun(adapter));
}
