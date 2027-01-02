/**
 * Per-agent bubblewrap jail around the agent's whole CLI process (hive-sandbox-2).
 *
 * The whole filesystem is read-only; the agent may write its own hive folder, the hive's
 * research/ and vault-inbox/, its own scratch folder (worktrees live there) and the CLI's
 * own state folder, plus agy-ask's usage-log folder. The hive root (tasks.json, board.md,
 * other agents) stays read-only, as do projects and home; ~/.ssh is an empty tmpfs. The app runtime is bound back over
 * the private /tmp, since the hook launcher execs it and exits 0 (allow) when it is gone.
 * With a net plan the jail has its own network namespace: jail-net.cjs forwards a
 * loopback proxy port (and listed loopback ports) to main's jailProxy.ts over a unix
 * socket. The Unity broker runs in main and reads requests from the agent folder; the
 * editors themselves are covered inside the jail (jailUnity.ts).
 *
 * Agents named in config.sandboxedAgents are jailed, and the Boss always is, with profile
 * 'boss' and its own allowlist (bossJail.ts). A provider with no entry in PROVIDER_STATE is
 * refused, so a jailed agent is never silently spawned unjailed.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from './childProcess';
import { basename, dirname, join, relative, isAbsolute, sep } from 'node:path';
import { liveClaudeGitDirs } from './claudeConfigFence';
import { gitDirsOf } from './gitDirs';
import { projectJailedEnv } from './projects';
import { fenceHost, presentCovers } from './hostFence';
import { installUnityRefusal, unityMasks, type JailMask } from './jailUnity';
import { LOCAL_LOOPBACK_PORT } from './localEngine';
import { VAULT_KEEPER_ROLE } from '../shared/vaultKeeperRole';

export const JAIL_BWRAP = '/usr/bin/bwrap';

/** Home-relative folders a CLI writes while it runs, and its files that must stay read-only. */
const CLAUDE_WRITABLE = ['projects', 'todos', 'shell-snapshots', 'statsig', 'session-env', 'sessions', 'file-history', 'plans', 'debug', 'paste-cache']
  .map((d) => `.claude/${d}`);

const PROVIDER_STATE: Record<string, {
  writable: string[];
  readOnly: string[];
  env?: Record<string, string>;
  /** Agent-folder links into the CLI's home-state folder: each target is bound writable,
   *  but only when it resolves inside `linkRoot` (home-relative). */
  agentLinks?: string[];
  linkRoot?: string;
  /** Agent-folder files laid read-only over the writable agent folder. */
  agentReadOnly?: string[];
}> = {
  // ~/.claude itself, its config, hooks, plugins and ~/.claude.json stay read-only; a save
  // of ~/.claude.json fails its lock and is skipped, and main pre-writes project trust.
  claude: {
    writable: CLAUDE_WRITABLE,
    readOnly: [],
    // The updater's host is not reachable from the jail, so each spawn would ask the Boss.
    env: { DISABLE_AUTOUPDATER: '1' }
  },
  antigravity: {
    writable: ['.gemini/antigravity-cli'],
    // agy loads hooks from here; a writable copy would let the agent drop its own hooks.
    readOnly: ['.gemini/antigravity-cli/hooks.json'],
    // agy keeps its login in the desktop keyring, reached over the session bus that hideRun hides; without this every
    // jailed agy starts signed out and never answers. The file store needs one `agy` sign-in run with this env set.
    // Every other agy launch must set it too: a keyring run that renews its login empties the file store.
    env: { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1' }
  },
  // CODEX_HOME is <agentDir>/.codex (hive.installCodexHooks), already writable. Its session
  // folders and auth.json link into ~/.codex; the login must save a token refresh, or the
  // rotated refresh token is lost for every Codex session. config.toml holds the hooks and
  // the user's PreToolUse guards, and main rewrites it each spawn.
  // Its Claude helper (camp_helper MCP) writes Claude's session state.
  codex: {
    writable: CLAUDE_WRITABLE,
    readOnly: [],
    agentLinks: ['.codex/sessions', '.codex/archived_sessions', '.codex/auth.json'],
    linkRoot: '.codex',
    agentReadOnly: ['.codex/config.toml']
  }
};

/** Hosts the CLI itself must reach through the jail proxy, beyond any card's netAllow. */
export const PROVIDER_NET_HOSTS: Record<string, string[]> = {
  antigravity: ['googleapis.com', 'google.com', 'gstatic.com', 'googleusercontent.com'],
  // Measured 2026-11-22: api. and mcp-proxy.anthropic.com; Datadog intake is left denied.
  claude: ['anthropic.com'],
  // chatgpt.com/backend-api (ChatGPT login), auth.openai.com (token refresh), api.openai.com.
  // anthropic.com for its Claude helper.
  codex: ['chatgpt.com', 'openai.com', 'anthropic.com']
};

/** Hosts a CLI dials on every spawn that stay denied and logged as quiet. */
export const PROVIDER_QUIET_DENY: Record<string, string[]> = {
  // Log intakes and the auto-updater (the jail's ~/.claude is read-only, so it cannot update).
  claude: ['datadoghq.com', 'browser-intake-us5-datadoghq.com', 'registry.npmjs.org', 'downloads.claude.ai', 'play.googleapis.com'],
  // Image output hosts Codex dials on spawn; image generation routes to the image worker.
  codex: ['oaiusercontent.com', 'play.googleapis.com']
};

/** Background telemetry any CLI emits, whatever the provider. Still denied (403) and logged as quiet.
 *  Exact host or subdomain match, so add the narrowest host that is purely telemetry;
 *  never a domain that also serves an API (chatgpt.com, nuget.org). */
export const QUIET_DENY_TELEMETRY: string[] = ['ab.chatgpt.com', 'mobile.events.data.microsoft.com', 'cdp.cloud.unity3d.com', 'config.uca.cloud.unity3d.com', 'public-cdn.cloud.unity3d.com'];

/** Telemetry hosts are denied even under an allowed parent domain (ab.chatgpt.com). */
export function telemetryHost(host: string): boolean {
  const h = host.toLowerCase().replace(/\.$/, '');
  return QUIET_DENY_TELEMETRY.some((e) => h === e || h.endsWith(`.${e}`));
}

/** Hosts denied without a log line for workers, and logged as quiet for the Boss. */
export function quietDenied(provider: string, host: string): boolean {
  const h = host.toLowerCase().replace(/\.$/, '');
  return telemetryHost(h) || (PROVIDER_QUIET_DENY[provider] ?? []).some((e) => h === e || h.endsWith(`.${e}`));
}

export interface JailProxyDenyDetails {
  method: string;
  connectTarget?: string;
  port: number;
}

/** Routine known background traffic stays denied but does not fill the hive log.
 *  Unexpected denied hosts are logged for investigation; none mail the Boss. */
export function reportJailDeny(
  provider: string,
  host: string,
  deps: {
    log: (entry: { hosts: string[] } & Partial<JailProxyDenyDetails>) => void;
    ask?: (host: string) => void;
  },
  details?: JailProxyDenyDetails
): void {
  if (!quietDenied(provider, host)) deps.log({ hosts: [host], ...details });
}

/** Auto-memory folders Claude sessions outside the jail load; writable projects/ must not
 *  let a jailed agent plant text in them. */
function claudeMemoryDirs(home: string): string[] {
  const projects = join(home, '.claude', 'projects');
  try {
    return readdirSync(projects).map((n) => join(projects, n, 'memory')).filter((d) => existsSync(d));
  } catch { return []; }
}

/** Loopback ports the jail forwards: the configured ones, plus Camp's telemetry collector
 *  for Claude, whose OTLP export dials 127.0.0.1 directly (NO_PROXY) and would otherwise
 *  hit the jail's empty network namespace. */
export function jailLoopbackPorts(configured: unknown, provider: string, otelEndpoint: string | null, localOnly = false): number[] {
  if (localOnly) return [];
  const ports = Array.isArray(configured) ? configured.filter((n): n is number => Number.isInteger(n) && n > 0 && n < 65536) : [];
  if (provider === 'claude' && otelEndpoint) {
    try {
      const u = new URL(otelEndpoint);
      const port = Number(u.port);
      if ((u.hostname === '127.0.0.1' || u.hostname === 'localhost') && port > 0 && !ports.includes(port)) ports.push(port);
    } catch { /* not a URL: nothing to forward */ }
  }
  return ports;
}

/** Hive-root folders a jailed agent may write besides its own folder. */
const HIVE_WRITABLE = ['research', 'vault-inbox'];

/** Home-relative folders any jailed agent's tools write (agy-ask's usage.log); created when
 *  missing, since a bind needs the folder and the tool's own mkdir fails in a read-only home. */
const HOME_TOOL_STATE = ['.local/share/agy-ask'];

/** Home-relative paths covered by an empty tmpfs. */
const HIDDEN_HOME = ['.ssh'];

/** A worker (the default), the Boss (card 2449) or the merge reviewer (card 2932). */
export type JailProfile = 'worker' | 'boss' | 'reviewer';

/** Hardening of both profiles (cards 2449 and 2505): the jail reaches no host socket or file that runs code outside it. */
export interface JailHardening {
  /** An empty /run: the D-Bus session and system buses, the systemd user manager and resolved
   *  start or resolve things outside the jail. The runtime dir's RUNTIME_KEEP folders come back. */
  hideRun: boolean;
  /** Every git dir's hooks and config read-only, since unjailed git runs them. */
  readOnlyGitMeta: boolean;
  /** A private ~/.claude/shell-snapshots, since each unjailed Claude session sources its snapshot. */
  privateShellSnapshots: boolean;
}

const PROFILE_HARDENING: Record<JailProfile, JailHardening> = {
  worker: { hideRun: true, readOnlyGitMeta: true, privateShellSnapshots: true },
  boss: { hideRun: true, readOnlyGitMeta: true, privateShellSnapshots: true },
  reviewer: { hideRun: true, readOnlyGitMeta: true, privateShellSnapshots: true }
};

/** With the git config read-only, git's implicit upstream tracking (worktree add -b, checkout -b, branch from a remote ref) would fail
 *  writing branch.<name>.merge; the jail's own git is told not to track. Explicit -t, --set-upstream-to and push -u still need the config. */
const NO_AUTO_TRACK_ENV: Record<string, string> = {
  GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'branch.autoSetupMerge', GIT_CONFIG_VALUE_0: 'false'
};

/** Runtime-dir folders bound back writable over a hidden /run: cc-usage is the JSON Camp's limits reader parses. */
const RUNTIME_KEEP = ['cc-usage'];

export interface JailNet {
  /** Holds proxy.sock and jail-net.cjs; bound read-only into the jail. */
  dir: string;
  /** Node runtime that runs jail-net.cjs inside the jail. */
  node: string;
  proxyPort: number;
  /** Host loopback ports reachable from inside (e.g. Blender MCP). */
  loopbackPorts: number[];
  /** Hide sibling agents' relay sockets before exposing this agent's own directory. */
  privateRelay?: boolean;
  /** Connect the jail's Ollama port to the scoped HTTP server instead of a TCP proxy. */
  localInference?: boolean;
}

export interface JailPlan {
  writable: string[];
  /** Laid read-only over a writable folder, after the writable binds. */
  readOnly: string[];
  /** Git dirs of read-only main trees, bound writable again after readOnly so worktrees commit. */
  gitOver: string[];
  /** Laid read-only after gitOver: git hooks and config (JailHardening.readOnlyGitMeta). */
  gitMetaReadOnly?: string[];
  /** Card 3986, worker profile: the refs folders above each base ref, bound in place so none can be renamed away. */
  baseRefPins?: string[];
  /** Card 3986, worker profile: each project's base branch ref, laid read-only last, so only the merge tool outside moves it. */
  baseRefsReadOnly?: string[];
  /** Writable folders inside a read-only base ref folder: the worker's own branch folder. */
  baseRefOwn?: string[];
  hidden: string[];
  /** Bound writable again after the hidden tmpfs mounts (RUNTIME_KEEP under a hidden /run). */
  reveal?: string[];
  /** Files laid over the installed Unity editors, after every other bind. */
  unityMasks?: JailMask[];
  cwd: string;
  env: Record<string, string>;
  net?: JailNet;
}

/** Providers the jail can run today; any other is refused at spawn. */
export const JAIL_PROVIDERS: readonly string[] = Object.keys(PROVIDER_STATE);

export function jailSupports(provider: string): boolean { return Object.hasOwn(PROVIDER_STATE, provider); }

/** The env a jailed session of this provider runs with; an unjailed probe uses it to test the same login. */
export function jailProviderEnv(provider: string): Record<string, string> {
  return { ...((Object.hasOwn(PROVIDER_STATE, provider) && PROVIDER_STATE[provider].env) || {}) };
}

/** Listed in sandboxedAgents, or the merge reviewer, which is always jailed (card 2932). */
export function isJailed(cfg: { sandboxedAgents?: string[] }, agentId: string, reviewerId?: string): boolean {
  if (reviewerId && agentId === reviewerId) return true;
  return Array.isArray(cfg.sandboxedAgents) && cfg.sandboxedAgents.includes(agentId);
}

function real(p: string): string | null {
  try { return realpathSync(p); } catch { return null; }
}

/** The home folders no agent-written code may read, as real paths; one that does not exist is left out. The jail and
 *  the sandboxes of broker runs all cover these. */
export function hiddenHomeDirs(home: string): string[] {
  return HIDDEN_HOME.map((p) => real(join(home, p))).filter((p): p is string => !!p);
}

function inside(child: string, parent: string): boolean {
  const r = relative(parent, child);
  return r === '' || (!r.startsWith('..') && !isAbsolute(r));
}

/** A path the Boss can name itself (projects.json, its registry extra folders) must never open
 *  home or an ancestor of it, a home dot-folder (~/.claude is a repo, ~/.config holds systemd
 *  units) or hive/bin, since unjailed code runs from each. */
function opensHomeOrBin(p: string, home: string, hiveBin: string | null): boolean {
  const h = real(home) ?? home;
  if (inside(h, p)) return true;
  if (inside(p, h) && relative(h, p).split(sep)[0].startsWith('.')) return true;
  return !!hiveBin && inside(p, hiveBin);
}

/** Every git dir under `g`'s modules/ folder (submodules, nested ones too, names with slashes), found by
 *  walking for a HEAD file rather than by a fixed depth. */
function moduleGitDirs(g: string, seen: Set<string>): string[] {
  const out: string[] = [];
  const walk = (d: string): void => {
    let entries: import('node:fs').Dirent[];
    try { entries = readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const p = real(join(d, e.name));
      if (!p || seen.has(p)) continue;
      if (existsSync(join(p, 'HEAD'))) {
        seen.add(p);
        out.push(p);
        out.push(...moduleGitDirs(p, seen));
      } else walk(p);
    }
  };
  walk(join(g, 'modules'));
  return out;
}

/** Test seam: runs after the worktree git dirs are listed and before they are bound, so a test can remove one. */
export const jailRaceHooks: { afterWorktreeListing?: (gitDirs: string[]) => void } = {};

/** Hooks and config of each git dir behind `trees`, its submodule git dirs and its linked worktrees' git
 *  dirs (with their submodules); a missing hooks folder is created so it can be bound. A git dir whose
 *  hooks or config cannot be bound is an error: the jail then refuses to spawn. */
function gitMetaOf(trees: string[]): { paths: string[]; error?: string } {
  const out: string[] = [];
  const seen = new Set<string>();
  const roots = new Set(trees.flatMap((t) => gitDirsOf(t)).map(real).filter((g): g is string => !!g));
  const all: string[] = [];
  for (const g of roots) {
    seen.add(g);
    all.push(g, ...moduleGitDirs(g, seen));
    let wts: string[] = [];
    try { wts = readdirSync(join(g, 'worktrees')); } catch { /* no linked worktrees */ }
    for (const w of wts) {
      const wg = real(join(g, 'worktrees', w));
      if (wg && !seen.has(wg)) { seen.add(wg); all.push(wg, ...moduleGitDirs(wg, seen)); }
    }
  }
  jailRaceHooks.afterWorktreeListing?.(all);
  for (const g of all) {
    if (!existsSync(g)) continue; // a short-lived worktree removed since the listing has nothing left to bind
    // A linked worktree's own git dir: its common dir, listed too, holds hooks and config.
    if (existsSync(join(g, 'commondir'))) continue;
    // Not recursive: a git dir removed since the exists check must stay gone, and mkdir then fails ENOENT.
    try { mkdirSync(join(g, 'hooks')); } catch { /* exists already, or gone: judged below */ }
    // Both binds are collected first: a git dir removed meanwhile contributes neither, not a stale hooks bind.
    const bound: string[] = [];
    let failed = '';
    for (const name of ['hooks', 'config']) {
      let r: string | null = null;
      try { r = real(join(g, name)); if (r && name === 'hooks' && !statSync(r).isDirectory()) r = null; } catch { r = null; }
      if (!r) { failed = name; break; }
      bound.push(r);
    }
    if (!failed) out.push(...bound);
    else if (existsSync(g)) return { paths: [], error: `the git ${failed} of ${g} cannot be made read-only in the agent sandbox` };
  }
  return { paths: out };
}

/** Card 3986: the base branch refs a jailed worker may not move. The folder that holds a base ref is bound read-only in
 *  place, not the ref file: git (and the merge tool outside the jail) replaces a ref by rename, which detaches a bind
 *  on the file in every namespace, whereas a folder mount survives renames inside it. The folders above it stay writable
 *  (a mount point cannot be renamed or removed, so the worker cannot move the pinned folder aside). When the base sits
 *  directly in refs/heads, that whole folder is read-only and only the worker's own branch folder (`own`, the agent
 *  name) is bound writable inside it. Known limit: that grant is the whole `refs/heads/<name>` folder, so the worker can also create or move sibling branches under its own name (and the whole prefix of any branch checked out in the worker's scratch, e.g. tepig/ for a card it inherited; never the base, never a prefix not checked out there). A per-branch bind cannot work: git renames `<branch>.lock` over the ref inside the folder. A base held only in packed-refs is written loose first (same sha), since a
 *  loose ref outranks packed-refs. A repo with no such branch is skipped. */
/** Name of the file that keeps a bound ref folder non-empty (see keptRefDir). */
export const JAIL_PIN_SENTINEL = '.jail-pin';

/** A ref folder the jail binds, pinned or granted: made if missing and given a dot-file sentinel (git skips dot entries
 *  when it reads loose refs). Git outside removes a ref folder once it is empty (pack-refs --prune, gc, branch -D), which
 *  detaches the mounts on it in every namespace. Returns the real path, or null when there is no such folder. */
function keptRefDir(dir: string): string | null {
  // 'wx': a worker can write its own branch folder, so a symlink left in the sentinel's place is never written through.
  try { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, JAIL_PIN_SENTINEL), '', { flag: 'wx' }); } catch { /* sentinel already there, or no folder: judged by real() */ }
  return real(dir);
}

/** First ref folder of each branch checked out in a linked worktree of gitDir that sits inside the scratch.
 *  A card keeps its branch when it changes hands, so the holder may be on another agent's prefix (card 1465). */
function scratchBranchDirs(gitDir: string, scratch: string | undefined): string[] {
  if (!scratch) return [];
  const out: string[] = [];
  let names: string[] = [];
  try { names = readdirSync(join(gitDir, 'worktrees')); } catch { return []; }
  for (const n of names) {
    try {
      const wt = real(dirname(readFileSync(join(gitDir, 'worktrees', n, 'gitdir'), 'utf8').trim()));
      if (!wt || !inside(wt, scratch)) continue;
      const m = /^ref: refs\/heads\/([^/\s]+)\/\S/.exec(readFileSync(join(gitDir, 'worktrees', n, 'HEAD'), 'utf8'));
      if (m && m[1] !== '.' && m[1] !== '..' && !out.includes(m[1])) out.push(m[1]);
    } catch { /* a pruned or half-made worktree grants nothing */ }
  }
  return out;
}

/** A held ref lock (the merge tool mid-update) is retried this many times, this many ms apart, before the plan is refused. */
const PIN_LOCK_TRIES = 20;
const PIN_LOCK_WAIT_MS = 50;

function baseRefPinsOf(bases: Array<{ repo: string; base: string }>, ownDir: string, scratch?: string): { pins: string[]; refs: string[]; own: string[]; error?: string } {
  const pins: string[] = [];
  const refs: string[] = [];
  const own: string[] = [];
  for (const { repo, base } of bases) {
    if (!repo || !base || base.split('/').some((s) => !s || s === '.' || s === '..')) continue;
    const common = spawnSync('git', ['-C', repo, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8' });
    const gitDir = common.status === 0 ? real(common.stdout.trim()) : null;
    if (!gitDir) continue;
    const ref = join(gitDir, 'refs', 'heads', ...base.split('/'));
    if (!existsSync(ref)) {
      const readSha = (): string => spawnSync('git', ['-C', repo, 'rev-parse', '--verify', '-q', `refs/heads/${base}^{commit}`], { encoding: 'utf8' }).stdout.trim();
      const sha = readSha();
      if (!/^[0-9a-f]{40,64}$/.test(sha)) continue;
      // Git's own protocol: hold <ref>.lock (git refuses to move the ref meanwhile), re-read the base under it, and write
      // only if it is still `sha`. A base the merge tool advanced since the read above skips this launch, not rolls back.
      // (git update-ref old new with old == new leaves a packed ref packed, so it cannot write the loose file.)
      const lock = `${ref}.lock`;
      let held = false;
      try {
        mkdirSync(dirname(ref), { recursive: true });
        for (let i = 0; ; i++) {
          try { writeFileSync(lock, '', { flag: 'wx' }); break; } catch (e) {
            // An outside git mid-update holds the lock: wait it out (~1s), then refuse the launch rather than skip the pin.
            if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
            if (i >= PIN_LOCK_TRIES) return { pins: [], refs: [], own: [], error: `base branch ${base} is locked by another git process (${lock}); retry the launch` };
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, PIN_LOCK_WAIT_MS);
          }
        }
        held = true;
        // Re-read under the lock, so the loose file never holds a value older than the packed one.
        if (readSha() !== sha || existsSync(ref)) throw new Error('moved');
        writeFileSync(lock, `${sha}\n`);
        renameSync(lock, ref);
        held = false;
      } catch {
        if (held) { try { unlinkSync(lock); } catch { /* already renamed or gone */ } }
        // A loose base written meanwhile (by git outside) is still pinned; otherwise this launch skips it.
        if (!existsSync(ref)) continue;
      }
    }
    const holder = keptRefDir(dirname(ref));
    if (!holder) continue;
    const heads = join(gitDir, 'refs', 'heads');
    for (let d = join(gitDir, 'refs'), parts = ['heads', ...base.split('/').slice(0, -1)]; parts.length; d = join(d, parts.shift() as string)) {
      if (!pins.includes(d)) pins.push(d);
    }
    // pins now holds the folders above the holder (refs ... holder's parent): the holder itself is the read-only one.
    const above = pins.filter((d) => d !== holder);
    pins.length = 0;
    pins.push(...above);
    if (!refs.includes(holder)) refs.push(holder);
    if (holder === heads) {
      const dirs = [ownDir, ...scratchBranchDirs(gitDir, scratch)].filter((d) => d && !/[\/]/.test(d) && d !== '.' && d !== '..');
      for (const d of dirs) {
        const r = keptRefDir(join(heads, d));
        if (r && !own.includes(r)) own.push(r);
      }
    }
  }
  // Parents first, as the writable binds: a later bind of a parent would cover a pin made inside it.
  return { pins: pins.sort((a, b) => a.length - b.length), refs, own };
}

/** What the jail binds for one agent. Paths are resolved to their real location, since
 *  bwrap mounts on the real path; missing read-only and hidden paths are dropped. */
export function jailPlan(o: {
  provider: string;
  agentId: string;
  home: string;
  agentDir: string;
  hiveRoot: string;
  scratchRoot: string;
  cwd: string;
  /** Folders granted on top (the registry entry's extra folders, the memory palace). */
  extraWritable: string[];
  /** Folders the hook launcher needs (the app runtime); refused when one is missing. */
  runtimeDirs: string[];
  /** Main working trees the harness merges into (mergeRepos, from projects.json). Workers edit them only
   *  through a worktree, so each is read-only even inside a writable extra folder. */
  mainTrees: string[];
  net?: JailNet;
  /** 'boss': the hive root, the whole scratch root and each main tree writable (card 2449).
   *  'reviewer': only its agent folder, scratch and CLI state; no hive research, no git dir (card 2932). */
  profile?: JailProfile;
  /** Over the profile's hardening. */
  hardening?: Partial<JailHardening>;
  /** The user runtime dir (/run/user/<uid>), whose RUNTIME_KEEP folders survive hideRun. */
  runtimeDir?: string;
  /** Each project's repo and base branch (projects.json "base"); the worker profile cannot move them (card 3986). */
  baseRefs?: Array<{ repo: string; base: string }>;
  /** The agent's registry role: the Vault Keeper alone may write the per-project auto-memory folders under ~/.claude/projects. */
  role?: string;
  /** config.unityEditorRoot; editors there are covered as well as the ones in Unity Hub's default folder. */
  unityEditorRoot?: string;
}): { ok: true; plan: JailPlan } | { ok: false; error: string } {
  const state = PROVIDER_STATE[o.provider];
  if (!state) return { ok: false, error: `the agent sandbox does not support provider "${o.provider}" yet` };
  const boss = o.profile === 'boss';
  const reviewer = o.profile === 'reviewer';
  const harden: JailHardening = { ...PROFILE_HARDENING[o.profile ?? 'worker'], ...(o.hardening ?? {}) };
  if (boss && !o.net) return { ok: false, error: 'the Boss sandbox needs its own network namespace, and no jail network was planned' };
  const scratch = real(join(o.scratchRoot, o.agentId));
  if (!scratch) return { ok: false, error: `the agent's scratch folder ${join(o.scratchRoot, o.agentId)} does not exist` };
  const agentDir = real(o.agentDir);
  if (!agentDir) return { ok: false, error: `${o.agentDir} does not exist` };
  const hiveRoot = real(o.hiveRoot);
  if (!hiveRoot) return { ok: false, error: `${o.hiveRoot} does not exist` };
  const hiveBin = real(join(o.hiveRoot, 'bin'));
  const runtime: string[] = [];
  for (const d of o.runtimeDirs) {
    const r = real(d);
    if (!r) return { ok: false, error: `the app runtime ${d} does not exist, so the agent's hooks could not run` };
    runtime.push(r);
  }
  const writable: string[] = [agentDir, scratch];
  if (boss) {
    const scratchRoot = real(o.scratchRoot);
    if (scratchRoot) writable.push(scratchRoot);
    writable.push(hiveRoot);
  }
  if (!reviewer) for (const d of HIVE_WRITABLE) { const r = real(join(o.hiveRoot, d)); if (r) writable.push(r); }
  const cwd = real(o.cwd) ?? o.cwd;
  // A worktree in the scratch folder commits through the main repo's git dir. The reviewer
  // tests a branch in a shared clone inside its scratch instead.
  // The live ~/.claude is never one of them: workers edit a copy (claudeCopy.ts), whose .git they could point there.
  const claudeHome = real(join(o.home, '.claude'));
  const cwdGitDirs = gitDirsOf(cwd).map(real).filter((g): g is string => !!g);
  const cwdOnClaude = !!claudeHome && cwdGitDirs.some((g) => inside(g, claudeHome));
  if (inside(cwd, scratch) && !reviewer && !cwdOnClaude) writable.push(...cwdGitDirs);
  for (const p of [...state.writable, ...HOME_TOOL_STATE]) { try { mkdirSync(join(o.home, p), { recursive: true }); } catch { /* dropped below */ } }
  for (const d of [...state.writable, ...HOME_TOOL_STATE].map((p) => join(o.home, p))) {
    const r = real(d);
    if (r) writable.push(r);
  }
  const treesReal = o.mainTrees.filter((t) => t).map(real).filter((t): t is string => !!t);
  for (const d of o.extraWritable) {
    const r = real(d);
    if (!r || (boss && opensHomeOrBin(r, o.home, hiveBin))) continue;
    // The reviewer never gets a folder that holds or sits in a repo.
    if (reviewer && treesReal.some((t) => inside(t, r) || inside(r, t))) continue;
    writable.push(r);
  }
  const linkRoot = state.linkRoot ? real(join(o.home, state.linkRoot)) : null;
  if (linkRoot) {
    for (const l of state.agentLinks ?? []) {
      const r = real(join(agentDir, l));
      if (r && r !== linkRoot && inside(r, linkRoot)) writable.push(r);
    }
  }
  const providerRo = [
    ...(o.provider === 'claude' && o.role !== VAULT_KEEPER_ROLE ? claudeMemoryDirs(o.home) : []),
    ...(state.agentReadOnly ?? []).map((p) => join(agentDir, p))
  ];
  const trees = treesReal;
  // A worker reads main trees and commits through their git dirs; the Boss merges into them.
  const mainTrees = boss ? [] : trees.filter((t) => !inside(agentDir, t) && !inside(scratch, t));
  const bossTrees = boss ? trees.filter((t) => !opensHomeOrBin(t, o.home, hiveBin)) : [];
  for (const t of bossTrees) {
    writable.push(t);
    for (const g of gitDirsOf(t)) { const r = real(g); if (r) writable.push(r); }
  }
  // Whatever named a folder (cwd, an extra folder, a project repo), only the Boss writes the live ~/.claude/.git.
  const liveClaude = boss ? [] : liveClaudeGitDirs(o.home);
  const offLive = (p: string): boolean => !liveClaude.some((g) => inside(p, g));
  const gitOver = reviewer ? [] : mainTrees.flatMap((t) => gitDirsOf(t)).map(real).filter((p): p is string => !!p && offLive(p));
  const gitMeta = harden.readOnlyGitMeta
    ? gitMetaOf([hiveRoot, ...mainTrees, ...bossTrees, ...(inside(cwd, scratch) && !cwdOnClaude ? [cwd] : [])])
    : { paths: [] as string[] };
  if (gitMeta.error) return { ok: false, error: gitMeta.error };
  // A writable folder that holds the live .git keeps it read-only underneath.
  const gitMetaReadOnly = [...new Set([...gitMeta.paths, ...liveClaude.filter((g) => [...writable, ...gitOver].some((w) => inside(g, w) && w !== g))])];
  const readOnly = [...[join(o.hiveRoot, 'bin'), ...state.readOnly.map((p) => join(o.home, p)), ...providerRo]
    .map(real).filter((p): p is string => !!p), ...runtime, ...mainTrees];
  const hidden = hiddenHomeDirs(o.home);
  if (harden.privateShellSnapshots) { const r = real(join(o.home, '.claude', 'shell-snapshots')); if (r) hidden.push(r); }
  const reveal: string[] = [];
  if (harden.hideRun) {
    const run = real('/run');
    if (run) hidden.push(run);
    for (const k of o.runtimeDir ? RUNTIME_KEEP : []) {
      const p = join(o.runtimeDir as string, k);
      try { mkdirSync(p, { recursive: true }); } catch { /* dropped below */ }
      const r = real(p);
      if (r) reveal.push(r);
    }
  }
  let net: JailNet | undefined;
  if (o.net) {
    const dir = real(o.net.dir);
    if (!dir) return { ok: false, error: `the jail network folder ${o.net.dir} does not exist` };
    net = { ...o.net, dir };
  }
  const pins = !boss && !reviewer ? baseRefPinsOf((o.baseRefs ?? []).filter((b) => { const r = b.repo ? real(b.repo) : null; return !!r && !liveClaude.some((g) => inside(g, r)) && treesReal.some((t) => inside(t, r)); }), o.agentId.replace(/-[a-z0-9]{6,10}$/, ''), scratch) : { pins: [], refs: [], own: [] } as ReturnType<typeof baseRefPinsOf>;
  if (pins.error) return { ok: false, error: pins.error };
  const masks = unityMasks(o.home, o.unityEditorRoot, net?.dir);
  // Parents first: a later bind of a parent would cover a bind made inside it.
  const ordered = [...new Set(writable)].filter(offLive).sort((a, b) => a.length - b.length);
  return {
    ok: true,
    plan: {
      writable: ordered, readOnly, gitOver, hidden, cwd: o.cwd, env: { ...(state.env ?? {}), ...(gitMetaReadOnly.length ? NO_AUTO_TRACK_ENV : {}), ...Object.fromEntries(projectJailedEnv(o.hiveRoot).map((k) => [k, '1'])) },
      ...(gitMetaReadOnly.length ? { gitMetaReadOnly } : {}),
      ...(pins.refs.length ? { baseRefPins: pins.pins, baseRefsReadOnly: pins.refs, ...(pins.own.length ? { baseRefOwn: pins.own } : {}) } : {}),
      ...(reveal.length ? { reveal } : {}),
      ...(masks.length ? { unityMasks: masks } : {}),
      ...(net ? { net } : {})
    }
  };
}

/** Whether a live jail plan already mounts every git dir required by `cwd` writable
 *  (and not shadowed read-only). Used before handing a resident worker a card in
 *  another repo so it restarts cleanly instead of working with a read-only `.git`. */
export function jailAllowsWorktreeGit(
  plan: Pick<JailPlan, 'writable' | 'readOnly' | 'gitOver' | 'baseRefsReadOnly' | 'baseRefOwn'> | undefined,
  cwd: string
): boolean {
  if (!plan) return true;
  const dirs = gitDirsOf(cwd).map((d) => real(d) ?? d);
  if (!dirs.length) return true;
  if (!branchRefWritable(plan, cwd)) return false;
  const writable = plan.writable.map((d) => real(d) ?? d);
  const readOnly = plan.readOnly.map((d) => real(d) ?? d);
  const gitOver = (plan.gitOver ?? []).map((d) => real(d) ?? d);
  return dirs.every((g) => {
    if (gitOver.some((d) => inside(g, d))) return true;
    return writable.some((d) => inside(g, d)) && !readOnly.some((r) => inside(g, r));
  });
}

/** False when cwd's branch ref folder sits in a base-pinned read-only folder the plan does not grant back (card 1465). */
function branchRefWritable(plan: Pick<JailPlan, 'baseRefsReadOnly' | 'baseRefOwn'>, cwd: string): boolean {
  const ro = (plan.baseRefsReadOnly ?? []).map((d) => real(d) ?? d);
  if (!ro.length) return true;
  const head = spawnSync('git', ['-C', cwd, 'symbolic-ref', '-q', 'HEAD'], { encoding: 'utf8' });
  const common = spawnSync('git', ['-C', cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8' });
  const ref = head.status === 0 ? head.stdout.trim() : '';
  const gitDir = common.status === 0 ? real(common.stdout.trim()) : null;
  if (!ref.startsWith('refs/heads/') || !gitDir) return true;
  const folder = dirname(join(gitDir, ...ref.split('/')));
  const own = (plan.baseRefOwn ?? []).map((d) => real(d) ?? d);
  return !ro.some((r) => inside(folder, r)) || own.some((d) => inside(folder, d));
}

/** The proxy port inside the jail's own network namespace, so it never collides. */
export const JAIL_PROXY_PORT = 18080;
/** The proxy variables the jail relay sets. A CLI that hands a child a trimmed environment must forward these. */
export const JAIL_PROXY_ENV_VARS = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy'];
export const JAIL_NET_SCRIPT = 'jail-net.cjs';
export const JAIL_NET_SOCK = 'proxy.sock';

/** Google Chrome's install dir, and where the jail moves it. Ubuntu's AppArmor profile "chrome"
 *  attaches to /opt/google/chrome/chrome and, stacked under bwrap's profile, denies every
 *  socket() with EACCES (card 613: net::ERR_ACCESS_DENIED on loopback). AppArmor matches the
 *  resolved path, so the jail binds the install at another path and leaves a symlink at the old one. */
export const CHROME_DIR = '/opt/google/chrome';
export const CHROME_JAIL_DIR = '/opt/google/chrome-jail';

/** bwrap args that hide the Chrome install behind CHROME_JAIL_DIR; empty when Chrome is not installed. */
export function chromeRelocation(dir = CHROME_DIR, moved = CHROME_JAIL_DIR): string[] {
  if (!existsSync(dir)) return [];
  const parent = dirname(dir);
  return ['--tmpfs', parent, '--ro-bind', dir, moved, '--symlink', basename(moved), dir];
}

declare const BWRAP_ARGS: unique symbol;
/** bwrap's arguments without the bwrap program. Opaque, so app code cannot spawn it as a full command: use withJail. */
export interface BwrapArgs { readonly [BWRAP_ARGS]: true }

/** Exported for tests, which pass it to JAIL_BWRAP themselves; app code calls withJail. */
export function jailArgv(plan: JailPlan, command: string[]): BwrapArgs {
  return bwrapArgs(plan, command) as unknown as BwrapArgs;
}

function bwrapArgs(plan: JailPlan, command: string[]): string[] {
  const net = plan.net;
  const cmd = net
    ? [net.node, join(net.dir, JAIL_NET_SCRIPT), join(net.dir, JAIL_NET_SOCK), String(net.proxyPort),
      net.localInference ? 'inference' : net.loopbackPorts.join(','), '--', ...command]
    : command;
  return [
    '--ro-bind', '/', '/',
    '--dev', '/dev',
    '--tmpfs', '/dev/shm',
    '--proc', '/proc',
    '--tmpfs', '/tmp',
    '--setenv', 'TMPDIR', '/tmp',
    ...chromeRelocation(),
    ...plan.writable.flatMap((d) => ['--bind', d, d]),
    ...plan.readOnly.flatMap((d) => ['--ro-bind', d, d]),
    ...(plan.gitOver ?? []).flatMap((d) => ['--bind', d, d]),
    ...(plan.gitMetaReadOnly ?? []).flatMap((d) => ['--ro-bind', d, d]),
    ...(plan.baseRefPins ?? []).flatMap((d) => ['--bind', d, d]),
    ...(plan.baseRefsReadOnly ?? []).flatMap((d) => ['--ro-bind', d, d]),
    ...(plan.baseRefOwn ?? []).flatMap((d) => ['--bind', d, d]),
    ...plan.hidden.flatMap((d) => ['--tmpfs', d]),
    // /run is hidden above; the folders of control sockets kept elsewhere (incus, lxd) are covered too.
    ...presentCovers(undefined, []).filter((c) => c.dir !== '/run').flatMap((c) => ['--tmpfs', c.dir]),
    ...(plan.reveal ?? []).flatMap((d) => ['--bind', d, d]),
    ...(net?.privateRelay ? ['--tmpfs', dirname(net.dir)] : []),
    ...(net ? ['--ro-bind', net.dir, net.dir, '--unshare-net'] : []),
    ...(plan.unityMasks ?? []).flatMap((m) => ['--ro-bind', m.src, m.dst]),
    // card lozkn6: the jailed Boss has no GH_TOKEN (pushes go through Camp main's push broker); buildPtyEnv inherits process.env, so strip it here
    '--unsetenv', 'GH_TOKEN', '--unsetenv', 'GITHUB_TOKEN',
    // /tmp and /run hide the X and Wayland sockets, and headless Chrome has no WebGL when DISPLAY names a server it cannot reach.
    '--unsetenv', 'DISPLAY', '--unsetenv', 'WAYLAND_DISPLAY',
    '--setenv', 'HIVE_JAIL', '1',
    ...Object.entries(plan.env ?? {}).flatMap(([k, v]) => ['--setenv', k, v]),
    '--unshare-pid',
    '--die-with-parent',
    '--chdir', plan.cwd,
    '--',
    ...cmd
  ];
}

/** Rewrite (file, args) to run inside the jail; without a plan, behind the host fence (hostFence.ts).
 *  Every agent spawn goes through here, so none reaches a host control socket. */
export function withJail(file: string, args: string[], plan: JailPlan | undefined, bwrap = JAIL_BWRAP): { file: string; args: string[] } {
  if (!plan) return fenceHost(file, args);
  return { file: bwrap, args: bwrapArgs(plan, [file, ...args]) };
}

/** False when bwrap is missing, so the caller can refuse the spawn. */
export function jailAvailable(bwrap = JAIL_BWRAP): boolean {
  return process.platform === 'linux' && existsSync(bwrap);
}

/** Write the in-jail forwarder and the Unity refusal into a net dir. */
export function installJailNet(dir: string): string {
  installUnityRefusal(dir);
  const p = join(dir, JAIL_NET_SCRIPT);
  writeFileSync(p, JAIL_NET_FORWARDER, { mode: 0o644 });
  return p;
}

/** Runs inside the jail's network namespace: argv sock proxyPort ports -- command.
 *  Fails closed: if a listener cannot start, the command never runs. */
const JAIL_NET_FORWARDER = `'use strict';
const net = require('net');
const { spawn } = require('child_process');
const [sock, portArg, portsArg, sep, ...cmd] = process.argv.slice(2);
if (sep !== '--' || !cmd.length) { console.error('jail-net: bad argv'); process.exit(1); }
const proxyPort = Number(portArg);
const ports = portsArg ? portsArg.split(',').map(Number).filter((n) => n > 0) : [];
const connectTimeoutMs = Math.max(0, Number(process.env.JAIL_NET_CONNECT_TIMEOUT_MS) || 18000);
function parseTarget(buf) {
  const s = buf.toString('latin1', 0, Math.min(buf.length, 512));
  const m = /^CONNECT\\s+([^\\s]+)|^[A-Z]+\\s+https?:\\/\\/([^/\\s]+)/.exec(s);
  return m ? (m[1] || m[2]) : '';
}
function pipeTo(c, preface, raw) {
  const startedAt = Date.now();
  let target = preface ? parseTarget(Buffer.from(preface, 'latin1')) : '';
  let settled = false;
  let clientClosed = false;
  let clientEnded = false;
  let logged = false;
  let pending = [];
  const up = net.createConnection(sock);
  const clearTimer = () => { if (timer) { clearTimeout(timer); timer = null; } };
  const failConnect = (reason) => {
    if (logged) return;
    logged = true;
    settled = true;
    clearTimer();
    const ms = Math.max(0, Date.now() - startedAt);
    console.error('jail-net: connect failed ' + (target || sock) + ' (' + reason + ') after ' + ms + 'ms');
    if (!c.destroyed) c.destroy();
    if (!up.destroyed) up.destroy();
  };
  // On timeout, defer the log one turn so client bytes already received are read (and name the target) first.
  const onTimeout = () => setImmediate(() => { if (!settled && !clientClosed) failConnect('timeout'); });
  let timer = connectTimeoutMs > 0 ? setTimeout(onTimeout, connectTimeoutMs) : null;
  if (timer && timer.unref) timer.unref();
  const onEarlyData = (d) => {
    if (!target) target = parseTarget(d);
    pending.push(d);
  };
  const onEarlyEnd = () => { clientEnded = true; };
  if (!preface) {
    c.on('data', onEarlyData);
    c.once('end', onEarlyEnd);
  }
  up.on('error', (e) => {
    if (!settled && !clientClosed) failConnect((e && (e.code || e.message)) || 'error');
    else if (!c.destroyed) c.destroy();
  });
  up.on('close', () => {
    if (!settled && !clientClosed) failConnect('closed before response');
    else { clearTimer(); if (!c.destroyed) c.destroy(); }
  });
  c.on('error', () => { clientClosed = true; clearTimer(); up.destroy(); });
  c.on('close', () => { clientClosed = true; clearTimer(); up.destroy(); });
  up.once('connect', () => {
    if (logged || c.destroyed) { clearTimer(); up.destroy(); return; }
    if (!preface) {
      c.removeListener('data', onEarlyData);
      c.removeListener('end', onEarlyEnd);
      // In raw inference mode, Ollama's first token can exceed connectTimeoutMs; in HTTP proxy mode,
      // keep the timer armed until the proxy sends its first response byte so an accept-but-hung proxy times out and logs.
      if (raw) { settled = true; clearTimer(); }
      else up.once('data', () => { settled = true; clearTimer(); });
      // The upstream can connect before the client's request arrives; name the target from it then too.
      if (!target) c.once('data', (d) => { if (!target) target = parseTarget(d); });
      for (const chunk of pending) up.write(chunk);
      pending = [];
      if (clientEnded || c.readableEnded) up.end();
      else c.pipe(up);
      up.pipe(c);
      return;
    }
    up.write(preface);
    let head = Buffer.alloc(0);
    const onData = (d) => {
      head = Buffer.concat([head, d]);
      const end = head.indexOf('\\r\\n\\r\\n');
      if (end < 0) return;
      up.removeListener('data', onData);
      const statusLine = head.subarray(0, head.indexOf('\\r\\n')).toString('latin1').trim();
      if (!/^HTTP\\/1\\.[01] 200\\b/.test(statusLine)) {
        failConnect(statusLine || 'bad response');
        return;
      }
      settled = true;
      clearTimer();
      const rest = head.subarray(end + 4);
      if (rest.length) c.write(rest);
      c.pipe(up); up.pipe(c);
    };
    up.on('data', onData);
  });
}
function listen(port, onConn) {
  return new Promise((ok, fail) => {
    const s = net.createServer({ allowHalfOpen: true }, onConn);
    const onStartErr = (e) => fail(e);
    s.once('error', onStartErr);
    s.listen(port, '127.0.0.1', () => {
      s.removeListener('error', onStartErr);
      s.on('error', (e) => console.error('jail-net: server error ' + ((e && e.message) || e)));
      ok(s);
    });
  });
}
(async () => {
  try {
    if (portsArg === 'inference') {
      await listen(${LOCAL_LOOPBACK_PORT}, (c) => pipeTo(c, '', true));
    } else {
      await listen(proxyPort, (c) => pipeTo(c));
      for (const p of ports) await listen(p, (c) => pipeTo(c, 'CONNECT 127.0.0.1:' + p + ' HTTP/1.1\\r\\nHost: 127.0.0.1:' + p + '\\r\\n\\r\\n'));
    }
  } catch (e) { console.error('jail-net: ' + e.message); process.exit(1); }
  const proxy = 'http://127.0.0.1:' + proxyPort;
  const env = { ...process.env, HTTP_PROXY: proxy, HTTPS_PROXY: proxy, http_proxy: proxy, https_proxy: proxy,
    ALL_PROXY: proxy, all_proxy: proxy, NO_PROXY: 'localhost,127.0.0.1,::1', no_proxy: 'localhost,127.0.0.1,::1' };
  const child = spawn(cmd[0], cmd.slice(1), { stdio: 'inherit', env });
  process.on('SIGINT', () => {});
  for (const sig of ['SIGTERM', 'SIGHUP']) process.on(sig, () => child.kill(sig));
  child.on('error', (e) => { console.error('jail-net: ' + e.message); process.exit(127); });
  child.on('exit', (code, sig) => process.exit(code ?? (sig ? 128 + (require('os').constants.signals[sig] || 0) : 1)));
})();
`;
