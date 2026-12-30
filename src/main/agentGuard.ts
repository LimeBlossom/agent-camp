/**
 * Hard denies for agent shell commands, applied by Camp's PreToolUse hook server
 * to every agent it runs (Claude `Bash` and Codex shell tools): no `git push`
 * except of the ~/.claude repo, and no delete aimed outside the agent's own
 * delete roots. The boss may lead a command with HIVE_GUARD_OVERRIDE="<reason>";
 * the caller logs every use.
 *
 * This is a parser, not a sandbox: what it cannot resolve (an unknown variable,
 * a command substitution, an unreadable `cd`) it treats as outside, so the
 * failure mode is a false deny, never a silent pass.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { enclosingRepo } from './gitDirs';
import { disableFsmonitor } from './gitNoFsmonitor';

export interface GuardContext {
  cwd: string | null;
  home: string;
  /** The variables the agent's shell was spawned with; `$NAME` in a command expands from these. */
  env: Record<string, string>;
  deleteRoots: string[];
  /** Exact, individually authorized files that may be deleted outside the normal roots. */
  deleteFiles?: string[];
  /** Exact filed paths that `mv` must never overwrite (e.g. verified vault-inbox `.done/` copies). */
  noOverwriteFiles?: string[];
  pushRepos: string[];
  /** Managed repo roots the Boss (`isBoss`) may push without `HIVE_GUARD_OVERRIDE` when
   *  non-force and every resolved push URL belongs to `bossPushOwners`. */
  bossPushRepos?: string[];
  /** Approved GitHub owner logins for routine Boss pushes (case-insensitive; default `[]`). */
  bossPushOwners?: string[];
  isBoss: boolean;
}

export interface GuardVerdict {
  deny: string | null;
  override: string | null;
  /** The AGENT_GUARDS id that denied; absent on allow. */
  guard?: GuardId | null;
}

export type GuardId = 'push' | 'delete-outside' | 'delete-unresolved' | 'shell-script';

/** Every way this guard denies. `promptLine` is the rule a worker's core carries while the guard
 *  fires often enough (contextPack.ts); `reason` attributes a log entry written before entries named their guard. */
export const AGENT_GUARDS: Record<GuardId, { promptLine: string; reason: RegExp }> = {
  push: {
    promptLine: 'Never git push: commit on your branch and Camp pushes the target after the merge.',
    reason: /git push is denied/
  },
  'delete-outside': {
    promptLine: 'Delete only inside your scratch folder, your agent folder, hive research/ and the temp dir; any other delete is denied.',
    reason: /is outside this agent's scratch/
  },
  'delete-unresolved': {
    promptLine: 'Give rm literal paths: a target built from a variable the guard cannot expand, $(...) or backticks is denied.',
    reason: /cannot resolve delete target/
  },
  'shell-script': {
    promptLine: 'Pass bash -c a literal script, never a variable: a script the guard cannot read is denied.',
    reason: /cannot read the script passed to/
  }
};

export const OVERRIDE_VAR = 'HIVE_GUARD_OVERRIDE';

/** Tool names whose input is a shell command: Claude's, Codex's and Antigravity's run_command. */
export const SHELL_TOOL_NAMES = ['Bash', 'shell', 'local_shell', 'exec_command', 'container.exec', 'unified_exec', 'run_command'];

export interface Word {
  text: string;
  /** Holds an expansion the guard cannot evaluate ($VAR, $(...), backticks). */
  unresolved: boolean;
  /** Why the first unknown `$NAME` in this word could not be expanded. */
  unknown?: string;
  /** Index in text of the first unquoted glob character, or -1. */
  glob: number;
  /** Index in text where quoting or expansion first began (assignment detection). */
  special: number;
  /** First unresolved expansion in the text, excluding the opening quote. */
  unresolvedAt?: number;
  /** Shell expansion may change the number or spelling of argv words beyond this parse. */
  uncertainArgv?: boolean;
}

export interface Parsed {
  segments: Word[][];
  /** Bodies of $(...), `...`, <(...) and >(...): scripts that run too. */
  subs: string[];
}

/** Commands that may share a script with a routine Boss push: none can edit a repo's config or remotes. */
const INERT_COMMANDS = new Set(['cd', 'head', 'tail', 'wc', 'hive-ack']);
const INERT_GIT = new Set(['fetch', 'status', 'log', 'show', 'diff', 'rev-parse', 'rev-list']);
/** Stderr merges and discards, which write no file. */
const HARMLESS_REDIRECTS = /(?:\d?>&\d|\d?>\s*\/dev\/null)(?=\s|$|[;&|)])/g;
/** Any other redirect could overwrite a file such as .git/config. */
const WRITES_FILES = /[<>]/;
/** Long options of the inert git commands that write a file (`diff --output=`) or run a program (`fetch --upload-pack=`),
 *  matched by prefix because git accepts unambiguous abbreviations. */
const GIT_ACTIVE_OPTION = /^--(ou|up|rec|ex)/;
const SEPARATORS = new Set([';', '&', '|', '(', ')']);
export const SHELLS: ReadonlySet<string> = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh']);
export const WRAPPERS: ReadonlySet<string> = new Set(['sudo', 'command', 'nice', 'nohup', 'time', 'exec', 'builtin', 'ionice', 'chrt', 'stdbuf']);
export const KEYWORDS: ReadonlySet<string> = new Set(['if', 'then', 'else', 'elif', 'do', 'while', 'until', '!', '{', '}', 'fi', 'done']);
const DELETERS = new Set(['rm', 'unlink', 'rmdir', 'shred']);
const MV_SHORT_NO_ARG = new Set(['b', 'f', 'i', 'n', 'T', 'u', 'v', 'Z']);
const MV_LONG_NO_ARG = new Set([
  '--backup',
  '--context',
  '--debug',
  '--force',
  '--help',
  '--interactive',
  '--no-clobber',
  '--no-target-directory',
  '--strip-trailing-slashes',
  '--update',
  '--verbose',
  '--version'
]);
const MV_LONG_OPT_EQ = new Set(['--backup', '--update']);
const MV_LONG_REQ_ARG = new Set(['--suffix', '--target-directory']);
// A leading bracket list of literal characters only. Ranges, negation and classes
// are excluded so a match cannot begin with a dash under any locale.
const MV_NON_OPTION_GLOB_PREFIX = /^\[[a-zA-Z0-9_]+\]/;
/** git global options that take a separate argument. */
const GIT_ARG_OPTS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--config-env', '--super-prefix']);
const XARGS_ARG_OPTS = new Set(['-I', '-n', '-P', '-L', '-d', '-s', '-E', '-a', '--max-args', '--max-procs', '--delimiter', '--arg-file']);

interface VarScope {
  home: string;
  trusted: Map<string, string>;
  rebound: Set<string>;
}

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** A command that can rebind any variable without naming it. */
const REBINDS_ANY = /(^|[\s;&|(){}`])(source|eval|\.)(?=[\s;&|)]|$)/;

/**
 * The spawn-env variables a command may be expanded with. Judged once on the
 * whole command, nested scripts included, so `X=/ bash -c '... $X'` is seen.
 * A name that appears anywhere other than as `$NAME` / `${NAME}` (an assignment,
 * export, read, for, printf -v, a `${NAME:-x}` form) may hold another value at
 * run time, so it stays unresolved.
 */
function varScope(command: string, home: string, env: Record<string, string>): VarScope {
  const trusted = new Map<string, string>();
  const rebound = new Set<string>();
  const any = REBINDS_ANY.test(command);
  for (const [name, value] of Object.entries({ ...env, HOME: home })) {
    if (!IDENT.test(name)) continue;
    const rest = command.replace(new RegExp(`\\$\\{${name}\\}|\\$${name}(?![A-Za-z0-9_])`, 'g'), '');
    if (any || new RegExp(`(^|[^A-Za-z0-9_])${name}(?![A-Za-z0-9_])`).test(rest)) rebound.add(name);
    else trusted.set(name, value);
  }
  return { home, trusted, rebound };
}

/** Reads a substitution starting after the opening paren; returns [body, indexAfterClose]. */
function readBalanced(s: string, i: number): [string, number] {
  let depth = 1;
  const start = i;
  while (i < s.length) {
    const c = s[i];
    if (c === '\\') { i += 2; continue; }
    if (c === "'") { const j = s.indexOf("'", i + 1); i = j < 0 ? s.length : j + 1; continue; }
    if (c === '"') {
      i++;
      while (i < s.length && s[i] !== '"') i += s[i] === '\\' ? 2 : 1;
      i++;
      continue;
    }
    if (c === '(') depth++;
    else if (c === ')' && --depth === 0) return [s.slice(start, i), i + 1];
    i++;
  }
  return [s.slice(start), s.length];
}

function parse(script: string, vars: VarScope): Parsed {
  const segments: Word[][] = [];
  const subs: string[] = [];
  let seg: Word[] = [];
  let w: Word | null = null;
  const heredocs: Array<{ delim: string; strip: boolean }> = [];
  let i = 0;
  const begin = (): Word => (w ??= { text: '', unresolved: false, glob: -1, special: Infinity });
  const mark = (x: Word): void => { if (x.special === Infinity) x.special = x.text.length; };
  const endWord = (): void => { if (w) seg.push(w); w = null; };
  const endSeg = (): void => { endWord(); if (seg.length) segments.push(seg); seg = []; };

  const unresolved = (x: Word): void => {
    x.unresolved = true;
    x.unresolvedAt ??= x.text.length;
  };
  const expand = (x: Word, quoted: boolean): void => {
    // At s[i] === '$'.
    mark(x);
    const n = script[i + 1];
    if (!quoted && (n === "'" || n === '"')) x.uncertainArgv = true;
    if (n === '(') {
      const [body, after] = readBalanced(script, i + 2);
      subs.push(body);
      unresolved(x);
      if (!quoted) x.uncertainArgv = true;
      i = after;
      return;
    }
    let name = '';
    let j = i + 1;
    if (n === '{') {
      const close = script.indexOf('}', j);
      name = script.slice(j + 1, close < 0 ? script.length : close);
      j = close < 0 ? script.length : close + 1;
    } else {
      const m = /^([A-Za-z_][A-Za-z0-9_]*|[0-9@*#?$!-])/.exec(script.slice(j));
      if (!m) { x.text += '$'; i++; return; }
      name = m[1];
      j += name.length;
    }
    if (!quoted || !IDENT.test(name)) x.uncertainArgv = true;
    const value = vars.trusted.get(name);
    if (value !== undefined) x.text += value;
    else {
      unresolved(x);
      if (IDENT.test(name)) {
        x.unknown ??= vars.rebound.has(name) ? `$${name} is reassigned by the command` : `$${name} is not set in this agent's environment`;
      }
    }
    i = j;
  };

  while (i < script.length) {
    const c = script[i];
    if (c === '\n') {
      endSeg();
      i++;
      // Heredoc bodies are data, not commands.
      while (heredocs.length) {
        const h = heredocs.shift()!;
        while (i < script.length) {
          const nl = script.indexOf('\n', i);
          const line = script.slice(i, nl < 0 ? script.length : nl);
          i = nl < 0 ? script.length : nl + 1;
          if ((h.strip ? line.replace(/^\t+/, '') : line) === h.delim) break;
        }
      }
      continue;
    }
    if (c === ' ' || c === '\t') { endWord(); i++; continue; }
    if (c === '#' && !w) {
      const nl = script.indexOf('\n', i);
      i = nl < 0 ? script.length : nl;
      continue;
    }
    if (c === '\\') {
      if (script[i + 1] === '\n') { i += 2; continue; }
      const x = begin(); mark(x);
      x.text += script[i + 1] ?? '';
      i += 2;
      continue;
    }
    if (c === "'") {
      const x = begin(); mark(x);
      const j = script.indexOf("'", i + 1);
      x.text += script.slice(i + 1, j < 0 ? script.length : j);
      i = j < 0 ? script.length : j + 1;
      continue;
    }
    if (c === '"') {
      const x = begin(); mark(x);
      i++;
      while (i < script.length && script[i] !== '"') {
        const d = script[i];
        if (d === '\\' && '$`"\\\n'.includes(script[i + 1] ?? '')) { x.text += script[i + 1] === '\n' ? '' : script[i + 1]; i += 2; continue; }
        if (d === '$') { expand(x, true); continue; }
        if (d === '`') {
          const j = script.indexOf('`', i + 1);
          subs.push(script.slice(i + 1, j < 0 ? script.length : j));
          unresolved(x);
          i = j < 0 ? script.length : j + 1;
          continue;
        }
        x.text += d;
        i++;
      }
      i++;
      continue;
    }
    if (c === '$') { expand(begin(), false); continue; }
    if (c === '`') {
      const x = begin(); mark(x);
      const j = script.indexOf('`', i + 1);
      subs.push(script.slice(i + 1, j < 0 ? script.length : j));
      unresolved(x);
      x.uncertainArgv = true;
      i = j < 0 ? script.length : j + 1;
      continue;
    }
    if (c === '<' || c === '>' || (c === '&' && script[i + 1] === '>')) {
      if (c !== '&' && script[i + 1] === '(') {
        const [body, after] = readBalanced(script, i + 2);
        subs.push(body);
        // Process substitution contributes an argv word, unlike redirection.
        const x = begin();
        mark(x);
        unresolved(x);
        x.uncertainArgv = true;
        i = after;
        continue;
      }
      // A redirection: drop a pending fd number, the operator and its target word.
      const fd = w as Word | null;
      if (fd && /^\d+$/.test(fd.text) && fd.special === Infinity) w = null;
      else endWord();
      let op = '';
      while (i < script.length && '<>&|-'.includes(script[i])) { op += script[i]; i++; }
      while (script[i] === ' ' || script[i] === '\t') i++;
      if ((script[i] === '<' || script[i] === '>') && script[i + 1] === '(') {
        const [body, after] = readBalanced(script, i + 2);
        subs.push(body);
        i = after;
      }
      const hereStart = i;
      while (i < script.length && !' \t\n;&|()<>'.includes(script[i])) i++;
      if (op === '<<' || op === '<<-') {
        heredocs.push({ delim: script.slice(hereStart, i).replace(/['"\\]/g, ''), strip: op === '<<-' });
      }
      continue;
    }
    if (SEPARATORS.has(c)) {
      endSeg();
      i++;
      if ((c === '&' || c === '|') && script[i] === c) i++;
      continue;
    }
    const x = begin();
    if (c === '{' || (c === '~' && x.text === '' && x.special === Infinity && /[\w+-]/.test(script[i + 1] ?? ''))) x.uncertainArgv = true;
    if ((c === '*' || c === '?' || c === '[') && x.glob < 0) x.glob = x.text.length;
    if (c === '~' && x.text === '' && x.special === Infinity && (i + 1 >= script.length || '/ \t\n;&|)'.includes(script[i + 1]))) {
      x.text += vars.home;
      i++;
      continue;
    }
    x.text += c;
    i++;
  }
  endSeg();
  return { segments, subs };
}

/** A script's simple commands and substitutions, `$NAME` expanded from the agent's spawn env. */
export function parseShell(script: string, home: string, env: Record<string, string>): Parsed {
  return parse(script, varScope(script, home, env));
}

export function isAssignment(x: Word): boolean {
  const m = /^[A-Za-z_][A-Za-z0-9_]*=/.exec(x.text);
  return !!m && m[0].length - 1 < x.special;
}

/** Real path of `p`, following symlinks in its existing prefix (the leaf too unless keepLeaf). */
function canonical(p: string, keepLeaf = false): string {
  const abs = resolve(p);
  if (keepLeaf) {
    const parent = dirname(abs);
    return parent === abs ? abs : join(canonical(parent), basename(abs));
  }
  let head = abs;
  const tail: string[] = [];
  while (!existsSync(head)) {
    const up = dirname(head);
    if (up === head) break;
    tail.unshift(basename(head));
    head = up;
  }
  let real = head;
  try { real = realpathSync(head); } catch { /* keep the spelling */ }
  return tail.length ? join(real, ...tail) : real;
}

const COMMIT_MSG_TMP = 'COMMIT_MSG_TMP';

/** The commit rule's temp message file: a regular file (not a link) named COMMIT_MSG_TMP directly in a git dir. */
function isCommitMsgTmpInGitDir(p: string): boolean {
  if (basename(p) !== COMMIT_MSG_TMP) return false;
  try {
    if (!lstatSync(p).isFile()) return false;
    const dir = dirname(p);
    const kind = (name: string): 'file' | 'dir' | null => {
      try {
        const st = lstatSync(join(dir, name));
        return st.isFile() ? 'file' : st.isDirectory() ? 'dir' : null;
      } catch { return null; }
    };
    return kind('HEAD') === 'file' && (kind('objects') === 'dir' || kind('commondir') === 'file');
  } catch { return false; }
}

function within(p: string, root: string, allowEqual: boolean): boolean {
  if (p === root) return allowEqual;
  return p.startsWith(root.endsWith(sep) ? root : root + sep);
}

/** GitHub account logins configured in `gh` CLI (`$GH_CONFIG_DIR/hosts.yml` or `~/.config/gh/hosts.yml`). */
export function ghGithubLogins(home: string, env: Record<string, string | undefined> = process.env): string[] {
  const cfgDir = env.GH_CONFIG_DIR?.trim() ? resolve(env.GH_CONFIG_DIR.trim()) : join(home, '.config', 'gh');
  let text: string;
  try { text = readFileSync(join(cfgDir, 'hosts.yml'), 'utf8'); } catch { return []; }
  const out = new Set<string>();
  let inGithub = false;
  let inUsers = false;
  let usersIndent = -1;
  let userEntryIndent = -1;
  for (const raw of text.split(/\r?\n/)) {
    if (!raw.trim() || raw.trimStart().startsWith('#')) continue;
    const leading = /^([ \t]*)/.exec(raw)![1];
    if (leading.includes('\t')) return [];
    const indent = leading.length;
    const line = raw.trim();
    if (indent === 0) {
      if (line.startsWith('-')) return [];
      inGithub = /^github\.com\s*:/.test(line);
      inUsers = false;
      usersIndent = -1;
      userEntryIndent = -1;
      continue;
    }
    if (!inGithub) continue;
    if (inUsers && indent <= usersIndent) {
      inUsers = false;
      usersIndent = -1;
      userEntryIndent = -1;
    }
    if (inUsers) {
      if (line.startsWith('-')) return [];
      if (userEntryIndent === -1) userEntryIndent = indent;
      if (indent < userEntryIndent) return [];
      if (indent > userEntryIndent) continue;
      const m = /^['"]?([A-Za-z0-9-]+)['"]?\s*:/.exec(line);
      if (!m) return [];
      out.add(m[1]);
      continue;
    }
    if (/^users\s*:/.test(line)) {
      if (!/^users\s*:\s*(?:#.*)?$/.test(line)) return [];
      inUsers = true;
      usersIndent = indent;
      userEntryIndent = -1;
      continue;
    }
    const um = /^user\s*:\s*['"]?([A-Za-z0-9-]+)['"]?$/.exec(line);
    if (um) out.add(um[1]);
  }
  return [...out];
}

const SAFE_PUSH_FLAGS = new Set([
  '--all', '--branches', '--tags', '--follow-tags', '--dry-run', '--porcelain',
  '--atomic', '--no-atomic', '--thin', '--no-thin', '--quiet', '--verbose', '--set-upstream',
  '--progress', '--no-progress', '--no-verify', '--verify', '--ipv4', '--ipv6',
  '--signed', '--no-signed', '--no-force', '--no-force-with-lease', '--no-force-if-includes',
  '--no-recurse-submodules'
]);
const SAFE_PUSH_SHORT_FLAGS = new Set(['q', 'v', 'u', 'n', '4', '6']);

/** Runs `git` against a specific repository without inheriting ambient GIT_* overrides. */
function runGit(gitArgs: string[], args: string[]): string | null {
  const env = { ...process.env };
  for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT']) delete env[k];
  disableFsmonitor(env);
  try {
    return execFileSync('git', [...gitArgs, ...args], { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return null;
  }
}

/** True only for a clean GitHub HTTPS or SSH URL whose owner belongs to `owners`. */
function isApprovedGithubUrl(rawUrl: string, owners: Set<string>): boolean {
  if (!rawUrl || rawUrl.trim() !== rawUrl || /[\s?#\\%\x00-\x1f]/.test(rawUrl)) return false;
  if (!rawUrl.includes('://')) {
    const m = /^git@github\.com:([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)$/.exec(rawUrl);
    if (!m) return false;
    return owners.has(m[1].toLowerCase()) && m[2] !== '.' && m[2] !== '..';
  }
  let u: URL;
  try { u = new URL(rawUrl); } catch { return false; }
  if (u.protocol !== 'https:' && u.protocol !== 'ssh:') return false;
  if (u.hostname.toLowerCase() !== 'github.com' || u.port || u.search || u.hash || u.password) return false;
  if (u.protocol === 'ssh:' && u.username && u.username !== 'git') return false;
  if (u.protocol === 'https:' && u.username) return false;
  const m = /^\/([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)$/.exec(u.pathname);
  if (!m) return false;
  return owners.has(m[1].toLowerCase()) && m[2] !== '.' && m[2] !== '..';
}

interface ParsedPushArgs {
  repoOpts: string[];
  pos: string[];
}

/** Parses `git push` flags strictly for routine Boss pushes; returns null on force flags, unresolved expansions, or unknown options. */
function parsePushArgs(args: Word[]): ParsedPushArgs | null {
  const repoOpts: string[] = [];
  const pos: string[] = [];
  let dashdash = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.unresolved) return null;
    const t = a.text;
    if (dashdash || !t.startsWith('-') || t === '-') {
      pos.push(t);
      continue;
    }
    if (t === '--') { dashdash = true; continue; }
    if (t.startsWith('--')) {
      const eq = t.indexOf('=');
      const opt = eq > 0 ? t.slice(0, eq) : t;
      const inline = eq > 0 ? t.slice(eq + 1) : null;
      if (opt === '--repo') {
        const val = inline ?? (i + 1 < args.length && !args[i + 1].unresolved ? args[++i].text : null);
        if (!val) return null;
        repoOpts.push(val);
        continue;
      }
      if (opt === '--push-option') {
        if (inline === null) {
          if (i + 1 >= args.length || args[i + 1].unresolved) return null;
          i++;
        }
        continue;
      }
      if (SAFE_PUSH_FLAGS.has(t)) continue;
      if (opt === '--signed' && inline !== null && /^(true|false|if-asked)$/.test(inline)) continue;
      if (opt === '--recurse-submodules' && inline !== null && /^(check|on-demand|only|no)$/.test(inline)) continue;
      return null;
    }
    for (let k = 1; k < t.length; k++) {
      const ch = t[k];
      if (ch === 'o') {
        if (k + 1 >= t.length) {
          if (i + 1 >= args.length || args[i + 1].unresolved) return null;
          i++;
        }
        break;
      }
      if (!SAFE_PUSH_SHORT_FLAGS.has(ch)) return null;
    }
  }
  return { repoOpts, pos };
}

function looksLikeRemoteTarget(arg: string, repoRoot: string, remotes: Set<string>): boolean {
  if (remotes.has(arg)) return true;
  if (arg.includes('://') || arg.startsWith('/') || arg.startsWith('.') || arg.startsWith('~')) return true;
  if (/^(?:[^/]+@[^/:]+:|(?:localhost|[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+):)/.test(arg)) return true;
  const candidate = resolve(repoRoot, arg);
  return existsSync(join(candidate, 'HEAD')) || existsSync(join(candidate, '.git'));
}

function resolveImplicitRemote(gitArgs: string[]): string {
  const branch = runGit(gitArgs, ['symbolic-ref', '--quiet', '--short', 'HEAD'])?.trim() || '';
  if (branch) {
    const pr = runGit(gitArgs, ['config', '--get', `branch.${branch}.pushRemote`])?.trim();
    if (pr) return pr;
  }
  const pd = runGit(gitArgs, ['config', '--get', 'remote.pushDefault'])?.trim();
  if (pd) return pd;
  if (branch) {
    const r = runGit(gitArgs, ['config', '--get', `branch.${branch}.remote`])?.trim();
    if (r) return r;
  }
  return 'origin';
}

function verifyPushDestination(gitArgs: string[], dest: string | null, remotes: Set<string>, owners: Set<string>): boolean {
  const remoteName = dest === null ? resolveImplicitRemote(gitArgs) : (remotes.has(dest) ? dest : null);
  if (remoteName !== null) {
    if (!remotes.has(remoteName)) return false;
    if (runGit(gitArgs, ['config', '--bool', '--get', `remote.${remoteName}.mirror`])?.trim() === 'true') return false;
    const pushSpecs = runGit(gitArgs, ['config', '--get-all', `remote.${remoteName}.push`]);
    if (pushSpecs && pushSpecs.split('\n').some((l) => l.trim().startsWith('+'))) return false;
    const urlsRaw = runGit(gitArgs, ['remote', 'get-url', '--push', '--all', remoteName]);
    if (!urlsRaw) return false;
    const urls = urlsRaw.split('\n').map((l) => l.trim()).filter(Boolean);
    return urls.length > 0 && urls.every((u) => isApprovedGithubUrl(u, owners));
  }
  if (!dest || !isApprovedGithubUrl(dest, owners)) return false;
  const rewrites = runGit(gitArgs, ['config', '--get-regexp', '^url\\..*\\.(push)?insteadof$']);
  if (rewrites) {
    for (const line of rewrites.split('\n')) {
      const m = /^url\.(.+)\.(?:push)?insteadof\s+(.+)$/.exec(line.trim());
      if (m && dest.startsWith(m[2]) && !isApprovedGithubUrl(m[1] + dest.slice(m[2].length), owners)) return false;
    }
  }
  return true;
}

interface Violation { reason: string; guard: GuardId }

class Analyzer {
  private roots: string[];
  private deleteFiles: string[];
  private noOverwriteFiles: string[];
  private pushRepos: string[];
  private bossPushRepos: string[];
  private bossPushOwners: Set<string>;
  private vars: VarScope;
  constructor(private ctx: GuardContext, command = '') {
    this.vars = varScope(command, ctx.home, ctx.env);
    this.roots = ctx.deleteRoots.map((r) => canonical(r));
    this.deleteFiles = (ctx.deleteFiles ?? []).map((r) => canonical(r));
    this.noOverwriteFiles = (ctx.noOverwriteFiles ?? []).map((r) => canonical(r, true));
    this.pushRepos = ctx.pushRepos.map((r) => canonical(r));
    this.bossPushRepos = (ctx.bossPushRepos ?? []).map((r) => canonical(r));
    this.bossPushOwners = new Set((ctx.bossPushOwners ?? []).map((o) => o.toLowerCase()));
  }

  /** Absolute path for a word, or null when it cannot be known. */
  private pathOf(x: Word, cwd: string | null): string | null {
    if (x.unresolved) return null;
    if (isAbsolute(x.text)) return x.text;
    return cwd ? resolve(cwd, x.text) : null;
  }

  private checkDelete(x: Word, cwd: string | null, contentsOnly: boolean): Violation | null {
    let raw = x;
    let inside = contentsOnly;
    if (x.glob >= 0) {
      const prefix = x.text.slice(0, x.glob);
      const dir = prefix.endsWith('/') ? prefix : dirname(prefix || '.');
      raw = { ...x, text: dir || '/' };
      inside = true;
    }
    const abs = this.pathOf(raw, cwd);
    if (!abs) return { guard: 'delete-unresolved', reason: `cannot resolve delete target "${x.text}"${x.unknown ? ` (${x.unknown})` : ''}` };
    const real = canonical(abs, !inside && !x.text.endsWith('/'));
    if (this.roots.some((r) => within(real, r, inside)) || (!inside && this.deleteFiles.includes(real))) return null;
    if (!inside && x.glob < 0 && isCommitMsgTmpInGitDir(real)) return null;
    return { guard: 'delete-outside', reason: `delete of ${real} is outside this agent's scratch` };
  }

  checkFileDelete(path: string, cwd: string | null): Violation | null {
    return this.checkDelete({ text: path, unresolved: false, glob: -1, special: Infinity }, cwd, false);
  }

  private sliceWord(w: Word, offset: number): Word {
    return {
      text: w.text.slice(offset),
      unresolved: w.unresolved,
      unknown: w.unknown,
      uncertainArgv: w.uncertainArgv,
      glob: w.glob >= offset ? w.glob - offset : -1,
      special: w.special === Infinity ? Infinity : Math.max(0, w.special - offset)
    };
  }

  private checkMoveOverwrite(args: Word[], cwd: string | null, push: (v: Violation | null) => void): void {
    if (this.noOverwriteFiles.length === 0) return;
    const deny = (reason: string): void => push({ guard: 'delete-outside', reason });
    const stableOptionArg = (w: Word): boolean => !w.uncertainArgv && w.glob < 0;
    let dashdash = false;
    let targetDir: Word | null = null;
    let noTargetDir = false;
    let optionsAfterOperand = false;
    const pos: Word[] = [];
    for (let i = 0; i < args.length; i++) {
      const word = args[i];
      const t = word.text;
      const unresolvedAt = word.unresolvedAt ?? Infinity;
      if (!dashdash && word.uncertainArgv) {
        return deny(`ambiguous mv argument "${t}" before "--" when verified vault-inbox .done copies exist; pass a literal argument or quote expansions`);
      }
      if (!dashdash && t === '-' && word.unresolved && unresolvedAt > 0) {
        return deny('unrecognized or ambiguous mv option "-" when verified vault-inbox .done copies exist; use a full supported option name');
      }
      if (!dashdash && pos.length > 0 && t.startsWith('-') && t !== '-') optionsAfterOperand = true;
      if (!dashdash && t === '--' && !word.unresolved && word.glob < 0) { dashdash = true; continue; }
      if (!dashdash && t.startsWith('--')) {
        const eq = t.indexOf('=');
        const optName = eq >= 0 ? t.slice(0, eq) : t;
        const optSpellUncertain = word.glob >= 0 || (word.unresolved && (eq < 0 || unresolvedAt <= eq));
        if (!optSpellUncertain && MV_LONG_REQ_ARG.has(optName)) {
          const argWord = eq >= 0 ? this.sliceWord(word, eq + 1) : (args[++i] ?? null);
          if (!argWord) {
            push({
              guard: 'delete-outside',
              reason: `mv option "${optName}" is missing its argument when verified vault-inbox .done copies exist; use a full supported option name`
            });
            return;
          }
          if (!stableOptionArg(argWord)) return deny(`cannot verify mv argument for "${optName}"; pass a literal argument`);
          if (optName === '--target-directory') targetDir = argWord;
          continue;
        }
        if (!optSpellUncertain && (eq >= 0 ? MV_LONG_OPT_EQ.has(optName) : MV_LONG_NO_ARG.has(optName))) {
          if (optName === '--no-target-directory') noTargetDir = true;
          continue;
        }
        push({
          guard: 'delete-outside',
          reason: `unrecognized or ambiguous mv option "${optName}" when verified vault-inbox .done copies exist; use a full supported option name`
        });
        return;
      }
      if (!dashdash && t.startsWith('-') && t.length > 1) {
        if (word.glob >= 0) return deny(`cannot verify mv option "${t}"; use a literal option`);
        let consumedArg = false;
        for (let c = 1; c < t.length; c++) {
          if (unresolvedAt <= c) {
            push({
              guard: 'delete-outside',
              reason: `unrecognized or ambiguous mv option "${t}" when verified vault-inbox .done copies exist; use a full supported option name`
            });
            return;
          }
          const ch = t[c];
          if (ch === 't' || ch === 'S') {
            if (c + 1 === t.length && word.unresolved) {
              return deny(`cannot tell whether mv option "-${ch}" has an attached argument; pass a literal option or a separate argument`);
            }
            const argWord = c + 1 < t.length
              ? this.sliceWord(word, c + 1)
              : (args[++i] ?? null);
            if (!argWord) {
              push({
                guard: 'delete-outside',
                reason: `mv option "-${ch}" is missing its argument when verified vault-inbox .done copies exist; use a full supported option name`
              });
              return;
            }
            if (!stableOptionArg(argWord)) return deny(`cannot verify mv argument for "-${ch}"; pass a literal argument`);
            if (ch === 't') targetDir = argWord;
            consumedArg = true;
            break;
          }
          if (ch === 'T') noTargetDir = true;
          if (MV_SHORT_NO_ARG.has(ch)) continue;
          push({
            guard: 'delete-outside',
            reason: `unrecognized or ambiguous mv option "-${ch}" when verified vault-inbox .done copies exist; use a full supported option name`
          });
          return;
        }
        if (!consumedArg && word.unresolved) {
          push({
            guard: 'delete-outside',
            reason: `unrecognized or ambiguous mv option "${t}" when verified vault-inbox .done copies exist; use a full supported option name`
          });
          return;
        }
        continue;
      }
      // The first character survives quoted scalar expansion. A leading glob
      // needs an explicit non-dash character list to prove the same property.
      const bracketPrefix = word.glob === 0 ? MV_NON_OPTION_GLOB_PREFIX.exec(t)?.[0] : undefined;
      if (!dashdash && (unresolvedAt === 0 || (word.glob === 0 && (!bracketPrefix || unresolvedAt < bracketPrefix.length)))) {
        push({
          guard: 'delete-outside',
          reason: `ambiguous mv argument "${t}" before "--" when verified vault-inbox .done copies exist; pass a literal path or place "--" before operands`
        });
        return;
      }
      pos.push(word);
    }

    // GNU getopt permutes options by default and stops at the first operand in
    // POSIX mode. A later option or -- can become a source or the destination.
    if (optionsAfterOperand) return deny('cannot verify mv option ordering; place options and "--" before the operands');
    if (targetDir && noTargetDir) return deny('mv combines target-directory and no-target-directory options; use only one');
    let sources: Word[];
    let destWord: Word;
    let destIsDir: boolean;
    if (targetDir !== null) {
      if (pos.length === 0) return;
      sources = pos;
      destWord = targetDir;
      destIsDir = true;
    } else if (pos.length >= 2) {
      sources = pos.slice(0, -1);
      destWord = pos[pos.length - 1];
      // Globs can disappear. Use the destination itself, since a multi-source
      // invocation can become a one-source rename onto a protected file.
      destIsDir = !noTargetDir && destWord.text.endsWith('/');
    } else {
      if (pos.some((w) => w.glob >= 0 || w.uncertainArgv)) {
        return deny('cannot verify mv destination from an expanded operand; pass a literal destination path');
      }
      return;
    }

    if (destWord.glob >= 0 || destWord.uncertainArgv) {
      push({
        guard: 'delete-outside',
        reason: `cannot verify move destination "${destWord.text}" against protected vault-inbox .done copies; pass a literal destination path`
      });
      return;
    }

    let destAbs = destWord.text && !destWord.unresolved
      ? (isAbsolute(destWord.text) ? destWord.text : cwd && `${cwd}${sep}${destWord.text}`)
      : null;
    if (!destAbs) {
      push({
        guard: 'delete-outside',
        reason: `cannot resolve move destination "${destWord.text}"${destWord.unknown ? ` (${destWord.unknown})` : ''} against protected vault-inbox .done copies; pass a literal destination path`
      });
      return;
    }

    // Resolve a traversed parent in filesystem order. Lexically collapsing
    // `..` before following a symlink can point at a different directory.
    if (destAbs.split(sep).includes('..')) {
      try {
        const leaf = basename(destAbs);
        destAbs = leaf === '..'
          ? realpathSync.native(destAbs)
          : join(realpathSync.native(dirname(destAbs)), leaf);
      } catch {
        return deny(`cannot resolve move destination "${destWord.text}"; pass a literal path with a resolvable parent`);
      }
    }
    if (!noTargetDir && !destIsDir) {
      const probed = canonical(destAbs);
      try { destIsDir = existsSync(probed) && lstatSync(probed).isDirectory(); } catch { destIsDir = false; }
    }
    const realDest = canonical(destAbs, !destIsDir);
    if (!destIsDir) {
      if (this.noOverwriteFiles.includes(realDest)) {
        push({
          guard: 'delete-outside',
          reason: `moving onto verified filed copy ${realDest} would overwrite its keeper disposition; remove the verified pending original with rm instead`
        });
      }
      return;
    }

    if (!this.noOverwriteFiles.some((f) => dirname(f) === realDest)) return;

    for (const src of sources) {
      if (src.glob >= 0 || src.uncertainArgv) {
        push({
          guard: 'delete-outside',
          reason: `cannot verify move source "${src.text}" into protected ${realDest}; pass a literal source path`
        });
        continue;
      }
      const srcAbs = this.pathOf(src, cwd);
      if (!srcAbs) {
        push({
          guard: 'delete-outside',
          reason: `cannot resolve move source "${src.text}"${src.unknown ? ` (${src.unknown})` : ''} into protected ${realDest}; pass a literal source path`
        });
        continue;
      }
      const candidate = canonical(join(realDest, basename(srcAbs)), true);
      if (this.noOverwriteFiles.includes(candidate)) {
        push({
          guard: 'delete-outside',
          reason: `moving onto verified filed copy ${candidate} would overwrite its keeper disposition; remove the verified pending original with rm instead`
        });
      }
    }
  }

  private isRoutineBossPush(
    pushRepo: string | null,
    gitDir: string | null,
    literalPush: boolean,
    pushArgs: Word[],
    configs: Word[]
  ): boolean {
    if (!this.ctx.isBoss || !this.bossPushRepos.length || !literalPush) return false;
    if (configs.length > 0) return false;
    const parsed = parsePushArgs(pushArgs);
    if (!parsed) return false;

    let repoRoot: string | null = null;
    let gitArgs: string[];
    if (gitDir !== null) {
      const realGitDir = canonical(gitDir);
      if (!existsSync(realGitDir) || basename(realGitDir) !== '.git') return false;
      repoRoot = dirname(realGitDir);
      if (!this.bossPushRepos.includes(repoRoot)) return false;
      gitArgs = ['--git-dir', realGitDir];
    } else {
      if (!pushRepo || !existsSync(pushRepo)) return false;
      const root = enclosingRepo(canonical(pushRepo));
      if (!root) return false;
      repoRoot = canonical(root);
      if (!this.bossPushRepos.includes(repoRoot)) return false;
      gitArgs = ['-C', repoRoot];
    }

    const remotesRaw = runGit(gitArgs, ['remote']);
    if (remotesRaw === null) return false;
    const remotes = new Set(remotesRaw.split('\n').map((l) => l.trim()).filter(Boolean));

    const { repoOpts, pos } = parsed;
    const dests: Array<string | null> = [];
    let refspecs: string[] = [];
    if (repoOpts.length > 0) {
      for (const r of repoOpts) dests.push(r);
      if (pos.length > 0 && looksLikeRemoteTarget(pos[0], repoRoot, remotes)) {
        dests.push(pos[0]);
        refspecs = pos.slice(1);
      } else {
        refspecs = pos;
      }
    } else if (pos.length > 0) {
      dests.push(pos[0]);
      refspecs = pos.slice(1);
    } else {
      dests.push(null);
    }

    if (pos.length > 0 && (pos[0].startsWith('+') || pos[0].startsWith(':'))) return false;
    if (refspecs.some((r) => r.startsWith('+') || r.startsWith(':'))) return false;
    return dests.every((d) => verifyPushDestination(gitArgs, d, remotes, this.bossPushOwners));
  }

  private checkPush(
    pushRepo: string | null,
    gitDir: string | null,
    literalPush: boolean,
    pushArgs: Word[],
    configs: Word[]
  ): Violation | null {
    const repoTarget = gitDir ? dirname(canonical(gitDir)) : pushRepo;
    if (repoTarget) {
      const real = canonical(repoTarget);
      if (this.pushRepos.some((r) => within(real, r, true))) return null;
    }
    if (this.isRoutineBossPush(pushRepo, gitDir, literalPush, pushArgs, configs)) return null;
    return { guard: 'push', reason: 'git push is denied for agents; the boss pushes after review' };
  }

  /** A segment that cannot change what a later push does: `cd`, a read-only
   *  git command with no config override, or a text trimmer. */
  private isInertSegment(words: Word[]): boolean {
    let k = 0;
    while (k < words.length && isAssignment(words[k])) {
      if (/^GIT_/.test(words[k].text)) return false;
      k++;
    }
    // A standalone assignment persists in the shell (HOME=, XDG_CONFIG_HOME= redirect git config), so it is never inert.
    if (k >= words.length) return false;
    if (words[k].unresolved) return false;
    // Bare names only: a path-qualified command can be an agent-written script (card 2119).
    const name = words[k].text;
    if (name.includes('/')) return false;
    if (name !== 'git') return INERT_COMMANDS.has(name);
    let j = k + 1;
    while (j < words.length && words[j].text === '-C' && words[j + 1]) j += 2;
    const sub = words[j];
    if (!sub || sub.unresolved || !INERT_GIT.has(sub.text)) return false;
    return !words.slice(j + 1).some((word) => word.unresolved || GIT_ACTIVE_OPTION.test(word.text));
  }

  /** Violations of one script, starting in cwd. */
  run(
    script: string,
    cwd: string | null,
    inheritedOverride: string | null,
    out: Array<{ v: Violation; override: string | null }>,
    allowRoutineBossPush = true
  ): void {
    const { segments, subs } = parse(script, this.vars);
    const canRoutine = allowRoutineBossPush && subs.length === 0;
    for (const sub of subs) this.run(sub, cwd, inheritedOverride, out, false);
    // A routine push is the only command in its script that is not inert (card 2119).
    const live = canRoutine && !WRITES_FILES.test(script.replace(HARMLESS_REDIRECTS, ''))
      ? segments.map((_, i) => i).filter((i) => !this.isInertSegment(segments[i]))
      : [];
    for (let i = 0; i < segments.length; i++) {
      const segCanRoutine = live.length === 1 && live[0] === i;
      cwd = this.segment(segments[i], cwd, inheritedOverride, out, segCanRoutine);
    }
  }

  /** Checks one simple command; returns the cwd for the next one. */
  private segment(
    words: Word[],
    cwd: string | null,
    inherited: string | null,
    out: Array<{ v: Violation; override: string | null }>,
    allowRoutineBossPush = true
  ): string | null {
    let k = 0;
    let override = inherited;
    let hasEnvPrefix = false;
    const push = (v: Violation | null): void => { if (v) out.push({ v, override }); };
    for (;;) {
      while (k < words.length && isAssignment(words[k])) {
        hasEnvPrefix = true;
        const t = words[k].text;
        if (t.startsWith(`${OVERRIDE_VAR}=`)) override = words[k].unresolved ? null : t.slice(OVERRIDE_VAR.length + 1).trim() || null;
        k++;
      }
      if (k >= words.length) return cwd;
      const name = basename(words[k].text);
      if (KEYWORDS.has(words[k].text)) { k++; continue; }
      if (WRAPPERS.has(name)) {
        k++;
        while (k < words.length && words[k].text.startsWith('-')) k++;
        continue;
      }
      if (name === 'env') {
        hasEnvPrefix = true;
        k++;
        while (k < words.length && words[k].text.startsWith('-')) k++;
        continue;
      }
      if (name === 'timeout') {
        k++;
        while (k < words.length && words[k].text.startsWith('-')) k++;
        k++;
        continue;
      }
      break;
    }
    const cmd = words[k];
    const name = basename(cmd.text);
    const args = words.slice(k + 1);

    if (name === 'cd') {
      const target = args.find((a) => !a.text.startsWith('-'));
      if (!target) return this.ctx.home;
      return this.pathOf(target, cwd);
    }
    if (SHELLS.has(name)) {
      const ci = args.findIndex((a) => /^-[a-z]*c[a-z]*$/.test(a.text));
      if (ci >= 0 && args[ci + 1]) {
        if (args[ci + 1].unresolved) push({ guard: 'shell-script', reason: `cannot read the script passed to ${name} -c` });
        else this.run(args[ci + 1].text, cwd, override, out, false);
      }
      return cwd;
    }
    if (name === 'mv') { this.checkMoveOverwrite(args, cwd, push); return cwd; }
    if (name === 'git') { this.git(args, cwd, push, allowRoutineBossPush && !hasEnvPrefix); return cwd; }
    if (DELETERS.has(name)) {
      let dashdash = false;
      for (const a of args) {
        if (!dashdash && a.text === '--') { dashdash = true; continue; }
        if (!dashdash && a.text.startsWith('-') && a.text.length > 1) continue;
        push(this.checkDelete(a, cwd, false));
      }
      return cwd;
    }
    if (name === 'find') {
      const paths: Word[] = [];
      let j = 0;
      while (j < args.length && !/^[-(!]/.test(args[j].text)) paths.push(args[j++]);
      const rest = args.slice(j).map((a) => a.text);
      const deletes = rest.includes('-delete') || rest.some((t, n) =>
        (t === '-exec' || t === '-execdir' || t === '-ok' || t === '-okdir') && DELETERS.has(basename(rest[n + 1] ?? '')));
      if (deletes) {
        const starts = paths.length ? paths : [{ text: '.', unresolved: false, glob: -1, special: Infinity }];
        for (const p of starts) push(this.checkDelete(p, cwd, false));
      }
      return cwd;
    }
    if (name === 'xargs') {
      let j = 0;
      while (j < args.length && args[j].text.startsWith('-')) j += XARGS_ARG_OPTS.has(args[j].text) ? 2 : 1;
      if (j < args.length && (DELETERS.has(basename(args[j].text)) || basename(args[j].text) === 'git')) {
        // The targets arrive on stdin; all that is known is where they resolve from.
        push(this.checkDelete({ text: '.', unresolved: false, glob: -1, special: Infinity }, cwd, true));
      }
      return cwd;
    }
    return cwd;
  }

  private git(
    args: Word[],
    cwd: string | null,
    push: (v: Violation | null) => void,
    allowRoutineBossPush = true
  ): void {
    let pushRepo = cwd;
    let workTree = cwd;
    let gitDir: string | null = null;
    const aliases = new Map<string, string>();
    const configs: Word[] = [];
    let hasUnresolvedGlobal = false;
    let j = 0;
    while (j < args.length && args[j].text.startsWith('-')) {
      const a = args[j];
      if (a.unresolved) hasUnresolvedGlobal = true;
      if (a.text.startsWith('-C') && a.text.length > 2) {
        pushRepo = this.pathOf({ ...a, text: a.text.slice(2) }, pushRepo);
        workTree = pushRepo;
        j++;
        continue;
      }
      if (a.text.startsWith('-c') && a.text.length > 2) {
        const val: Word = { ...a, text: a.text.slice(2) };
        configs.push(val);
        const m = /^alias\.([^=]+)=(.*)$/s.exec(val.text);
        if (m) aliases.set(m[1], m[2]);
        j++;
        continue;
      }
      if (a.text === '--bare') hasUnresolvedGlobal = true;
      const eq = a.text.indexOf('=');
      const opt = a.text.startsWith('--') && eq > 0 ? a.text.slice(0, eq) : a.text;
      const inline = a.text.startsWith('--') && eq > 0;
      if (!GIT_ARG_OPTS.has(opt)) { j++; continue; }
      const val: Word | undefined = inline ? { ...a, text: a.text.slice(eq + 1) } : args[j + 1];
      j += inline ? 1 : 2;
      if (!val) { hasUnresolvedGlobal = true; break; }
      if (val.unresolved) hasUnresolvedGlobal = true;
      if (opt === '-C') {
        pushRepo = this.pathOf(val, pushRepo);
        workTree = pushRepo;
      } else if (opt === '--git-dir') {
        gitDir = this.pathOf(val, pushRepo);
      } else if (opt === '--work-tree') {
        workTree = this.pathOf(val, workTree);
      } else if (opt === '-c') {
        configs.push(val);
        const m = /^alias\.([^=]+)=(.*)$/s.exec(val.text);
        if (m) aliases.set(m[1], m[2]);
      } else if (opt === '--config-env') {
        configs.push(val);
      }
    }
    const subWord = args[j];
    const sub = subWord?.text;
    if (!sub) return;
    const alias = aliases.get(sub);
    const pushes = sub === 'push' || sub === 'send-pack' || (alias !== undefined && /\b(push|send-pack)\b/.test(alias));
    if (pushes) {
      const literalPush = allowRoutineBossPush && sub === 'push' && !subWord.unresolved && alias === undefined && !hasUnresolvedGlobal;
      push(this.checkPush(pushRepo, gitDir, literalPush, args.slice(j + 1), configs));
      return;
    }
    if (sub === 'clean') {
      const rest = args.slice(j + 1);
      const dd = rest.findIndex((a) => a.text === '--');
      const specs = (dd >= 0 ? rest.slice(dd + 1) : rest.filter((a) => !a.text.startsWith('-')));
      const base: Word = { text: workTree ?? '', unresolved: workTree === null, glob: -1, special: Infinity };
      if (!specs.length) push(this.checkDelete(base, cwd, true));
      for (const s of specs) push(this.checkDelete(s, workTree, true));
    }
  }
}

export function guardShellCommand(command: string, ctx: GuardContext): GuardVerdict {
  const found: Array<{ v: Violation; override: string | null }> = [];
  new Analyzer(ctx, command).run(command, ctx.cwd, null, found);
  let override: string | null = null;
  for (const f of found) {
    if (ctx.isBoss && f.override) { override ??= f.override; continue; }
    const lift = ctx.isBoss ? ` Lead the command with ${OVERRIDE_VAR}="<reason>" to lift this (the reason is logged).` : '';
    return { deny: `Denied by Camp's agent guard: ${f.v.reason}.${lift}`, override: null, guard: f.v.guard };
  }
  return { deny: null, override };
}

/** Paths an apply_patch body removes: each Delete File, and the source of each Move to. */
function patchRemovals(patch: string): string[] {
  const out: string[] = [];
  let updating: string | null = null;
  for (const line of patch.split('\n')) {
    const m = /^\*\*\* (Add|Update|Delete) File: (.+)$/.exec(line.trimEnd());
    if (m) {
      updating = m[1] === 'Update' ? m[2].trim() : null;
      if (m[1] === 'Delete') out.push(m[2].trim());
    } else if (updating && /^\*\*\* Move to: /.test(line)) {
      out.push(updating);
      updating = null;
    }
  }
  return out;
}

/** The guard for a Codex apply_patch body. No override: the boss deletes with rm, which takes the prefix. */
export function guardPatch(patch: string, ctx: GuardContext): GuardVerdict {
  const analyzer = new Analyzer(ctx);
  for (const path of patchRemovals(patch)) {
    const v = analyzer.checkFileDelete(path, ctx.cwd);
    if (v) {
      const lift = ctx.isBoss ? ` Delete it with rm instead, led by ${OVERRIDE_VAR}="<reason>" (the reason is logged).` : '';
      return { deny: `Denied by Camp's agent guard: ${v.reason}.${lift}`, override: null, guard: v.guard };
    }
  }
  return { deny: null, override: null };
}

/** The directory a shell or patch call runs in, as given by the tool (Codex workdir, Antigravity Cwd). */
export function toolWorkdirOf(input: unknown): string | null {
  const o = input as { workdir?: unknown; Cwd?: unknown } | null | undefined;
  const dir = o?.workdir ?? o?.Cwd;
  return typeof dir === 'string' && dir ? dir : null;
}

/** The body of a Codex apply_patch tool input, or null. */
export function patchTextOf(toolName: string | undefined, input: unknown): string | null {
  if (toolName !== 'apply_patch' || !input || typeof input !== 'object') return null;
  const o = input as { command?: unknown; patch?: unknown; input?: unknown };
  const body = [o.command, o.patch, o.input].find((v) => typeof v === 'string');
  return typeof body === 'string' ? body : null;
}

/** A shell call's declared timeout in ms (Claude Bash `timeout`, Codex `timeout_ms`): the call returns by then. */
export function shellTimeoutMs(toolName: string | undefined, input: unknown): number | undefined {
  if (!toolName || !SHELL_TOOL_NAMES.includes(toolName) || !input || typeof input !== 'object') return undefined;
  const o = input as { timeout?: unknown; timeout_ms?: unknown };
  const ms = o.timeout ?? o.timeout_ms;
  return typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? ms : undefined;
}

/** A shell tool input as one command string, or null when it is not one. */
export function shellCommandOf(toolName: string | undefined, input: unknown): string | null {
  if (!toolName || !SHELL_TOOL_NAMES.includes(toolName) || !input || typeof input !== 'object') return null;
  const o = input as { command?: unknown; cmd?: unknown; CommandLine?: unknown };
  const raw = o.command ?? o.cmd ?? o.CommandLine;
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw)) {
    return raw.map((a) => {
      const s = String(a);
      return /^[A-Za-z0-9_\/.,:=@%+-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
    }).join(' ');
  }
  return null;
}
