/**
 * Provider-agnostic studio hook dispatcher for HookServer.
 *
 * Non-Claude providers (Antigravity, Codex, Grok, etc.) do not read
 * ~/.claude/settings.json natively. This module normalizes provider-specific
 * tool payloads into canonical Claude Code shapes and executes allowlisted
 * studio safety/discipline hooks from $CLAUDE_CONFIG_DIR/settings.json
 * (fallback ~/.claude/settings.json) with bounded timeouts and fail-safe
 * semantics.
 *
 * Claude Code sessions already execute ~/.claude/settings.json natively, so
 * HookServer skips this dispatcher when provider === 'claude'.
 */
import { execFile } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { STUDIO_HOOK_LIMITS_DEFAULT } from './studioHookLimits';

export type StudioHookEvent = 'PreToolUse' | 'PostToolUse' | 'Stop';

export interface StudioHookInput {
  hook_event_name?: string;
  /** The calling agent's provider. Engine-aware hooks (test-scope-check.sh) read it. */
  engine?: string;
  cwd?: string;
  session_id?: string;
  transcript_path?: string;
  last_assistant_message?: string;
  stop_hook_active?: boolean;
  tool_name?: string;
  tool_input?: unknown;
}

export interface CanonicalHookPayload {
  hook_event_name: StudioHookEvent;
  engine?: string;
  cwd?: string;
  session_id?: string;
  transcript_path?: string;
  last_assistant_message?: string;
  stop_hook_active?: boolean;
  tool_name?: string;
  tool_input?: Record<string, unknown>;
}

export interface StudioHookResult {
  decision: 'deny' | 'block' | 'context';
  script?: string;
  reason?: string;
  additionalContext?: string;
  response: Record<string, unknown>;
}

/**
 * Studio safety & discipline hooks allowed to run through HookServer for
 * non-Claude providers. A PreToolUse hook that is not here belongs in
 * STUDIO_HOOKS_LEFT_OUT; one in neither list is reported in log.jsonl.
 */
export const STUDIO_HOOK_ALLOWLIST: Record<StudioHookEvent, readonly string[]> = {
  PreToolUse: [
    'private-path-guard.py',
    'credential-dump-guard.py',
    'vault-write-reminder.sh',
    'no-em-dashes.sh',
    'safe-data-ops-check.sh',
    'test-scope-check.sh',
    'capture-check.sh',
    'pgrep-self-match-guard.py',
    'git-guard.sh',
    'agy-guard.sh',
    'imago-guard.sh',
    'read-guard.py',
    'stringified-path-guard.py',
    'git-dir-write-guard.sh',
    'heredoc-backslash-guard.py'
  ],
  PostToolUse: [
    'memory-checklist.sh'
  ],
  Stop: []
};

/** PreToolUse hooks of settings.json that do not run for non-Claude providers, and why. */
export const STUDIO_HOOKS_LEFT_OUT: Readonly<Record<string, string>> = {
  'lifecycle-design-reminder.py': 'a reminder for sessions outside the hive; it skips hive agents',
  'skill-edit-reminder.py': 'a reminder to load a Claude Code skill; it never refuses',
  'usage-hard-stop.sh': 'reads the usage of a Claude session; these engines have their own limits',
  'chrome-focus-hold.sh': 'for the claude-in-chrome tools, which only Claude Code has; it never refuses',
  'backlog-owner-guard.py': 'for the camp-propose tool of sessions outside the hive; it answers "ask", which only Claude Code can show',
  'agent-model-guard.py': 'for the Agent tool, which only Claude Code has'
};

export type StudioHookKind = 'guard' | 'advice';

/**
 * A guard can refuse a tool call, so a guard that gives no answer refuses it. Advice only
 * adds context and may be skipped. A script with no mark here counts as a guard.
 */
export const STUDIO_HOOK_KINDS: Readonly<Record<string, StudioHookKind>> = {
  'private-path-guard.py': 'guard',
  'credential-dump-guard.py': 'guard',
  'no-em-dashes.sh': 'guard',
  'safe-data-ops-check.sh': 'guard',
  'test-scope-check.sh': 'guard',
  'capture-check.sh': 'guard',
  'pgrep-self-match-guard.py': 'guard',
  'git-guard.sh': 'guard',
  'agy-guard.sh': 'guard',
  'imago-guard.sh': 'guard',
  'read-guard.py': 'guard',
  'stringified-path-guard.py': 'guard',
  'git-dir-write-guard.sh': 'guard',
  'heredoc-backslash-guard.py': 'guard',
  'vault-write-reminder.sh': 'advice',
  'memory-checklist.sh': 'advice'
};

export function studioHookKind(script: string): StudioHookKind {
  return Object.prototype.hasOwnProperty.call(STUDIO_HOOK_KINDS, script) ? STUDIO_HOOK_KINDS[script] : 'guard';
}

const SHELL_TOOL_NAMES = new Set([
  'Bash',
  'bash',
  'shell',
  'local_shell',
  'exec_command',
  'container.exec',
  'unified_exec',
  'run_command',
  'execute_command'
]);

const WRITE_TOOL_NAMES = new Set([
  'write_file',
  'write_to_file',
  'create_file'
]);

const EDIT_TOOL_NAMES = new Set([
  'edit_file',
  'replace_file_content',
  'multi_replace_file_content'
]);

const READ_TOOL_NAMES = new Set([
  'read_file',
  'view_file'
]);

const GREP_TOOL_NAMES = new Set([
  'grep_search'
]);

const GLOB_TOOL_NAMES = new Set([
  'find_by_name',
  'list_dir'
]);

const SETTINGS_FILE = 'settings.json';
/** Advice with this little of its budget left is not started. */
const MIN_ADVICE_RUN_MS = 50;
/** A shell reports a child killed by a signal, or a failed fork, with an exit code above this. */
const SHELL_SIGNAL_EXIT_BASE = 128;

interface RegisteredHook {
  matcher: string;
  command: string;
  script: string;
}

interface HookList {
  hooksByEvent: Record<StudioHookEvent, RegisteredHook[]>;
  /** PreToolUse hooks in neither STUDIO_HOOK_ALLOWLIST nor STUDIO_HOOKS_LEFT_OUT. */
  unlisted: UnlistedHook[];
}

/** key tells hooks apart and can hold a secret, so only label is ever logged. */
interface UnlistedHook {
  key: string;
  label: string;
}

interface SettingsCacheEntry {
  path: string;
  mtimeMs: number;
  size: number;
  list: HookList;
}

interface SettingsRead {
  path: string;
  list: HookList;
  /** Why settings.json could not be read this time; list is then the last good one, or empty. */
  problem?: string;
  /** The file is there but no hook list could ever be read from it. */
  unknown?: boolean;
}

/** The last good read, which also stands in while the file is broken or gone. */
let settingsCache: SettingsCacheEntry | null = null;
/** The settings.json problem already reported; cleared by a good read. */
let reportedProblem: string | null = null;
/** Unlisted hooks already reported, as "<settings path>\n<key>". */
const reportedUnlisted = new Set<string>();

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function firstString(...values: unknown[]): string | undefined {
  for (const v of values) {
    if (typeof v === 'string' && v.length > 0) return v;
  }
  return undefined;
}

function commandString(cmd: unknown): string {
  if (typeof cmd === 'string') return cmd;
  if (Array.isArray(cmd)) {
    // ["bash", "-lc", "<script>"] is how Codex spells most shell calls.
    if (cmd.length >= 3 && /(^|\/)(ba|z)?sh$/.test(String(cmd[0])) && /^-l?c$/.test(String(cmd[1]))) {
      return String(cmd[2]);
    }
    return cmd.map(String).join(' ');
  }
  return '';
}

interface PatchFileEntry {
  op: 'add' | 'update' | 'delete';
  path: string;
  moveTo?: string;
  added: string[];
  removed: string[];
}

function parseApplyPatch(text: string): PatchFileEntry[] {
  const files: PatchFileEntry[] = [];
  let cur: PatchFileEntry | null = null;
  for (const rawLine of String(text || '').split('\n')) {
    const line = rawLine.replace(/\r$/, '');
    const m = /^\*\*\* (Add|Update|Delete) File: (.+)$/.exec(line);
    if (m) {
      cur = {
        op: m[1].toLowerCase() as 'add' | 'update' | 'delete',
        path: m[2].trim(),
        added: [],
        removed: []
      };
      files.push(cur);
      continue;
    }
    const mv = /^\*\*\* Move to: (.+)$/.exec(line);
    if (mv && cur) {
      cur.moveTo = mv[1].trim();
      continue;
    }
    if (!cur || line.startsWith('***') || line.startsWith('@@')) continue;
    if (line.startsWith('+')) cur.added.push(line.slice(1));
    else if (line.startsWith('-')) cur.removed.push(line.slice(1));
  }
  return files;
}

function resolveMaybeRelative(filePath: string, cwd?: string): string {
  if (!filePath || isAbsolute(filePath) || !cwd) return filePath;
  return resolve(cwd, filePath);
}

/**
 * Normalize a provider-specific hook payload into one or more canonical
 * Claude Code-shaped payloads ready for studio hook scripts.
 */
export function normalizeToolCalls(
  event: StudioHookEvent,
  payload: StudioHookInput
): CanonicalHookPayload[] {
  const base: Omit<CanonicalHookPayload, 'tool_name' | 'tool_input'> = {
    hook_event_name: event,
    ...(payload.engine ? { engine: payload.engine } : {}),
    ...(payload.cwd ? { cwd: payload.cwd } : {}),
    ...(payload.session_id ? { session_id: payload.session_id } : {}),
    ...(payload.transcript_path ? { transcript_path: payload.transcript_path } : {}),
    ...(payload.last_assistant_message ? { last_assistant_message: payload.last_assistant_message } : {}),
    ...(payload.stop_hook_active !== undefined ? { stop_hook_active: payload.stop_hook_active } : {})
  };

  if (event === 'Stop') return [base];

  const toolName = typeof payload.tool_name === 'string' ? payload.tool_name : '';
  const raw = asRecord(payload.tool_input);

  if (toolName === 'apply_patch') {
    const patchText = typeof payload.tool_input === 'string'
      ? payload.tool_input
      : (firstString(raw.command, raw.patch, raw.input) ?? '');
    const entries = parseApplyPatch(patchText);
    if (entries.length === 0) {
      return [{
        ...base,
        tool_name: 'Edit',
        tool_input: {
          file_path: '',
          old_string: '',
          new_string: patchText
        }
      }];
    }
    const out: CanonicalHookPayload[] = [];
    for (const entry of entries) {
      const filePath = resolveMaybeRelative(entry.path, payload.cwd);
      if (entry.moveTo) {
        const destPath = resolveMaybeRelative(entry.moveTo, payload.cwd);
        out.push({
          ...base,
          tool_name: 'Edit',
          tool_input: {
            file_path: filePath,
            old_string: entry.removed.join('\n'),
            new_string: ''
          }
        });
        out.push({
          ...base,
          tool_name: 'Edit',
          tool_input: {
            file_path: destPath,
            old_string: '',
            new_string: entry.added.join('\n')
          }
        });
        continue;
      }
      if (entry.op === 'add') {
        out.push({
          ...base,
          tool_name: 'Write',
          tool_input: { file_path: filePath, content: entry.added.join('\n') }
        });
      } else {
        out.push({
          ...base,
          tool_name: 'Edit',
          tool_input: {
            file_path: filePath,
            old_string: entry.removed.join('\n'),
            new_string: entry.op === 'delete' ? '' : entry.added.join('\n')
          }
        });
      }
    }
    return out;
  }

  if (SHELL_TOOL_NAMES.has(toolName)) {
    const cmd = commandString(raw.CommandLine ?? raw.command ?? raw.cmd);
    return [{
      ...base,
      tool_name: 'Bash',
      tool_input: { ...raw, command: cmd }
    }];
  }

  if (WRITE_TOOL_NAMES.has(toolName)) {
    const filePath = firstString(raw.file_path, raw.Path, raw.TargetFile, raw.path) ?? '';
    const content = typeof raw.content === 'string' ? raw.content
      : typeof raw.Content === 'string' ? raw.Content
      : typeof raw.CodeContent === 'string' ? raw.CodeContent
      : '';
    return [{
      ...base,
      tool_name: 'Write',
      tool_input: { ...raw, file_path: filePath, content }
    }];
  }

  if (EDIT_TOOL_NAMES.has(toolName)) {
    const filePath = firstString(raw.file_path, raw.Path, raw.TargetFile, raw.path) ?? '';
    if (Array.isArray(raw.ReplacementChunks) && raw.ReplacementChunks.length > 0) {
      return raw.ReplacementChunks.map((chunk) => {
        const c = asRecord(chunk);
        return {
          ...base,
          tool_name: 'Edit',
          tool_input: {
            ...raw,
            file_path: filePath,
            old_string: typeof c.TargetContent === 'string' ? c.TargetContent : '',
            new_string: typeof c.ReplacementContent === 'string' ? c.ReplacementContent : ''
          }
        };
      });
    }
    const oldString = typeof raw.old_string === 'string' ? raw.old_string
      : typeof raw.Target === 'string' ? raw.Target
      : typeof raw.TargetContent === 'string' ? raw.TargetContent
      : '';
    const newString = typeof raw.new_string === 'string' ? raw.new_string
      : typeof raw.Replacement === 'string' ? raw.Replacement
      : typeof raw.ReplacementContent === 'string' ? raw.ReplacementContent
      : '';
    return [{
      ...base,
      tool_name: 'Edit',
      tool_input: { ...raw, file_path: filePath, old_string: oldString, new_string: newString }
    }];
  }

  if (READ_TOOL_NAMES.has(toolName)) {
    const filePath = firstString(raw.file_path, raw.Path, raw.AbsolutePath, raw.path) ?? '';
    const startLine = typeof raw.StartLine === 'number' ? raw.StartLine : undefined;
    const endLine = typeof raw.EndLine === 'number' ? raw.EndLine : undefined;
    const offset = typeof raw.offset === 'number' ? raw.offset : startLine;
    const limit = typeof raw.limit === 'number'
      ? raw.limit
      : (startLine !== undefined && endLine !== undefined
        ? Math.max(1, endLine - startLine + 1)
        : endLine);
    return [{
      ...base,
      tool_name: 'Read',
      tool_input: {
        ...raw,
        file_path: filePath,
        ...(offset !== undefined ? { offset } : {}),
        ...(limit !== undefined ? { limit } : {})
      }
    }];
  }

  if (GREP_TOOL_NAMES.has(toolName)) {
    const searchPath = firstString(raw.path, raw.SearchPath);
    const pattern = firstString(raw.pattern, raw.Query);
    return [{
      ...base,
      tool_name: 'Grep',
      tool_input: {
        ...raw,
        ...(searchPath !== undefined ? { path: searchPath } : {}),
        ...(pattern !== undefined ? { pattern } : {})
      }
    }];
  }

  if (GLOB_TOOL_NAMES.has(toolName)) {
    const searchPath = firstString(raw.path, raw.SearchDirectory, raw.DirectoryPath);
    const pattern = firstString(raw.pattern, raw.Pattern);
    return [{
      ...base,
      tool_name: 'Glob',
      tool_input: {
        ...raw,
        ...(searchPath !== undefined ? { path: searchPath } : {}),
        ...(pattern !== undefined ? { pattern } : {})
      }
    }];
  }

  return [{
    ...base,
    tool_name: toolName,
    tool_input: raw
  }];
}

export function studioHookScriptName(command: string): string | null {
  const m = /([A-Za-z0-9_.-]+\.(?:sh|py))\b/.exec(command);
  return m ? m[1] : null;
}

const matcherPattern = (matcher: string): RegExp => new RegExp(!matcher || matcher === '*' ? '' : `^(?:${matcher})$`);

function isMatcher(matcher: string): boolean {
  try {
    matcherPattern(matcher);
    return true;
  } catch {
    return false;
  }
}

/** parseHookList let only valid matchers through. */
function matcherMatches(matcher: string, toolName: string | undefined): boolean {
  if (!matcher || matcher === '*') return true;
  return !!toolName && matcherPattern(matcher).test(toolName);
}

function claudeSettingsPath(): string {
  const dir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
  return join(dir, SETTINGS_FILE);
}

const isObject = (v: unknown): boolean => v !== null && typeof v === 'object' && !Array.isArray(v);

/** One unquoted, double-quoted or single-quoted piece of a shell word that runs nothing itself. */
const PLAIN_PIECE = String.raw`(?:[^\s"'\\$\`();&|<>]|\\.|"(?:[^"\\$\`]|\\.)*"|'[^']*')`;
/** Leading NAME=value words, then the program and its first argument. */
const COMMAND_START = new RegExp(String.raw`^\s*(?:[A-Za-z_]\w*\+?=${PLAIN_PIECE}*\s+)*("[^"]*"|'[^']*'|[^\s"'=]+)(?:\s+("[^"]*"|'[^']*'|[^\s"']+))?(?=\s|$)`);
const SCRIPT_FILE = /^[\w.-]+\.(?:sh|py|[cm]?[jt]s|rb|pl|php)$/;

/**
 * What log.jsonl may call an unlisted command: its script, or its program. Any other part of the
 * command line can hold a key, so a line that does not parse plainly gets no name, only its place.
 */
function commandLabel(command: string): string {
  const m = COMMAND_START.exec(command);
  const [program, arg] = [m?.[1], m?.[2]].map((w) => (w ?? '').replace(/["']/g, '').split('/').pop() ?? '');
  if (!/^[\w.-]+$/.test(program)) return 'unnamed command';
  if (!SCRIPT_FILE.test(arg)) return program;
  return /\.(?:sh|py)$/.test(arg) ? arg : `${program} ${arg}`;
}

/** Throws, without quoting the file (it can hold keys), when the text is not a hook configuration. */
function parseHookList(text: string): HookList {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('it is not valid JSON');
  }
  if (!isObject(parsed)) throw new Error('it is not a JSON object');
  const hooks = (parsed as { hooks?: unknown }).hooks;
  if (hooks !== undefined && !isObject(hooks)) throw new Error('"hooks" is not an object');
  const hooksRoot = asRecord(hooks);

  const list: HookList = { hooksByEvent: { PreToolUse: [], PostToolUse: [], Stop: [] }, unlisted: [] };
  for (const event of ['PreToolUse', 'PostToolUse', 'Stop'] as StudioHookEvent[]) {
    const groups = hooksRoot[event];
    if (groups === undefined) continue;
    if (!Array.isArray(groups)) throw new Error(`"hooks.${event}" is not a list`);
    const allow = new Set(STUDIO_HOOK_ALLOWLIST[event]);
    // An entry of the wrong shape is a guard that would silently not run, so the whole read fails.
    groups.forEach((g: unknown, gi) => {
      const at = `${event}[${gi}]`;
      if (!isObject(g)) throw new Error(`"hooks.${at}" is not an object`);
      const { matcher = '', hooks: entries } = g as { matcher?: unknown; hooks?: unknown };
      if (typeof matcher !== 'string' || !isMatcher(matcher)) throw new Error(`"hooks.${at}.matcher" is not a valid pattern`);
      if (!Array.isArray(entries)) throw new Error(`"hooks.${at}.hooks" is not a list`);
      entries.forEach((h: unknown, hi) => {
        const place = `${at}.hooks[${hi}]`;
        if (!isObject(h)) throw new Error(`"hooks.${place}" is not an object`);
        const { type, command } = h as { type?: unknown; command?: unknown };
        if (typeof type !== 'string') throw new Error(`"hooks.${place}.type" is not text`);
        if (type !== 'command') {
          if (event === 'PreToolUse') list.unlisted.push({ key: JSON.stringify(h), label: `not a command (${place})` });
          return;
        }
        if (typeof command !== 'string') throw new Error(`"hooks.${place}.command" is not text`);
        const script = studioHookScriptName(command);
        if (script && allow.has(script)) {
          list.hooksByEvent[event].push({ matcher, command, script });
        } else if (event === 'PreToolUse' && !(script && Object.prototype.hasOwnProperty.call(STUDIO_HOOKS_LEFT_OUT, script))) {
          list.unlisted.push({ key: command, label: `${commandLabel(command)} (${place})` });
        }
      });
    });
  }
  return list;
}

function loadStudioHooks(): SettingsRead {
  const path = claudeSettingsPath();
  const lastGood = settingsCache?.path === path ? settingsCache : null;
  try {
    const st = statSync(path);
    if (!lastGood || lastGood.mtimeMs !== st.mtimeMs || lastGood.size !== st.size) {
      settingsCache = { path, mtimeMs: st.mtimeMs, size: st.size, list: parseHookList(readFileSync(path, 'utf8')) };
    }
    return { path, list: settingsCache!.list };
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    const problem = code ? `it could not be read (${code})` : (e as Error).message;
    if (lastGood) return { path, list: lastGood.list, problem };
    // No file at all is a machine with no hooks set up, not a check that failed.
    return { path, list: { hooksByEvent: { PreToolUse: [], PostToolUse: [], Stop: [] }, unlisted: [] }, problem, unknown: code !== 'ENOENT' };
  }
}

function parseHookStdout(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    // Some scripts may print a diagnostic line before the final JSON line.
    const lines = trimmed.split('\n').map((l) => l.trim()).filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const parsed = JSON.parse(lines[i]);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>;
        }
      } catch { /* keep scanning */ }
    }
    return null;
  }
}

export interface StudioHookWarnInfo {
  event: StudioHookEvent;
  script: string;
  kind: StudioHookKind;
  /** 'settings': settings.json could not be read, so the last good hook list ran, or none. */
  reason: 'timeout' | 'error' | 'budget' | 'settings';
  /** How long the hook ran; 0 when it was never started. */
  ms: number;
  /** The limit it was held to. */
  limitMs: number;
  /** True when the tool call was refused because of this. */
  refused: boolean;
  detail?: string;
}

export interface StudioHookOptions {
  /** Limit for one advice hook; 0 = none. */
  perHookTimeoutMs?: number;
  /** Limit for all advice hooks of the event together. */
  totalBudgetMs?: number;
  /** Limit for all guards of the event together; Infinity = none. */
  guardBudgetMs?: number;
  onWarn?: (info: StudioHookWarnInfo) => void;
  /** Called once per PreToolUse hook that is neither run nor left out by name. */
  onUnlisted?: (hook: string) => void;
}

function defaultWarn(info: StudioHookWarnInfo): void {
  console.warn(`[studioHooks] ${info.event} ${info.script} ${info.reason}${info.detail ? `: ${info.detail}` : ''}`);
}

interface HookRun {
  stdout: string;
  ms: number;
  timedOut?: boolean;
  /** It never got to answer: timed out, killed, or not started. A plain nonzero exit is not this. */
  noAnswer?: boolean;
  error?: string;
}

function execHookAsync(
  command: string,
  stdinText: string,
  timeoutMs: number,
  cwd?: string
): Promise<HookRun> {
  const startedAt = Date.now();
  return new Promise((resolvePromise) => {
    try {
      const child = execFile(
        'bash',
        ['-c', command],
        {
          encoding: 'utf8',
          timeout: Number.isFinite(timeoutMs) ? timeoutMs : 0,
          maxBuffer: 1024 * 1024,
          ...(cwd ? { cwd } : {}),
          env: process.env
        },
        (err, stdout) => {
          const ms = Date.now() - startedAt;
          if (err) {
            const { code, killed, signal } = err as { code?: unknown; killed?: boolean; signal?: string | null };
            const timedOut = Boolean(killed) && typeof code !== 'string';
            const noAnswer = timedOut || Boolean(signal) || typeof code === 'string' || (typeof code === 'number' && code > SHELL_SIGNAL_EXIT_BASE);
            resolvePromise({ stdout: '', ms, timedOut, noAnswer, error: err.message });
            return;
          }
          resolvePromise({ stdout: typeof stdout === 'string' ? stdout : String(stdout ?? ''), ms });
        }
      );
      child.stdin?.on('error', () => { /* ignore EPIPE if hook exits before reading all stdin */ });
      child.stdin?.end(stdinText);
    } catch (e) {
      // spawn throws some errors (ENOMEM) instead of reporting them.
      resolvePromise({ stdout: '', ms: Date.now() - startedAt, noAnswer: true, error: e instanceof Error ? e.message : String(e) });
    }
  });
}

function denyResult(event: StudioHookEvent, script: string, reason: string): StudioHookResult {
  return {
    decision: 'deny',
    script,
    reason,
    response: {
      hookSpecificOutput: {
        hookEventName: event,
        permissionDecision: 'deny',
        permissionDecisionReason: reason
      }
    }
  };
}

function notCheckedReason(cause: string): string {
  return `Denied by Camp: ${cause}, so this call was not checked and did not run. `
    + 'This is not a refusal of the call itself: try it once more, and if it is refused again, stop and report this message.';
}

/** The answer to a tool call whose safety check failed inside Camp. */
export function checkFailedDeny(detail: string): StudioHookResult['response'] {
  return denyResult('PreToolUse', 'camp', notCheckedReason(`Camp's safety check failed with an error (${detail})`)).response;
}

function noAnswerReason(script: string, timedOut: boolean, manyParts: boolean): string {
  return `Denied by Camp: the safety check ${script} ${timedOut ? 'timed out' : 'ended without an answer'}, so this call was not checked and did not run. `
    + `This is not a refusal of the call itself: try the same call again${manyParts ? ', or split it into smaller calls' : ''}.`;
}

/**
 * Dispatch allowlisted studio hooks for one HookServer event on a non-Claude
 * provider. Returns a deny/block/context result, or null for a silent allow.
 */
export async function runStudioHooks(
  event: StudioHookEvent,
  payload: StudioHookInput,
  opts: StudioHookOptions = {}
): Promise<StudioHookResult | null> {
  if (process.platform === 'win32') return null;

  const warn = opts.onWarn ?? defaultWarn;
  const settings = loadStudioHooks();
  const refuseUnread = settings.unknown === true && event === 'PreToolUse';
  const problem = settings.problem === undefined ? null : `${settings.path}: ${settings.problem}`;
  if (problem !== null && (refuseUnread || problem !== reportedProblem)) {
    warn({ event, script: SETTINGS_FILE, kind: 'guard', reason: 'settings', ms: 0, limitMs: 0, refused: refuseUnread, detail: problem });
  }
  reportedProblem = problem;
  if (refuseUnread) return denyResult(event, SETTINGS_FILE, notCheckedReason(`the list of safety checks could not be loaded (${problem})`));

  const onUnlisted = opts.onUnlisted ?? ((hook) => console.warn(`[studioHooks] not run and not in STUDIO_HOOKS_LEFT_OUT: ${hook}`));
  for (const hook of settings.list.unlisted) {
    const key = `${settings.path}\n${hook.key}`;
    if (reportedUnlisted.has(key)) continue;
    reportedUnlisted.add(key);
    onUnlisted(hook.label);
  }

  const hooks = settings.list.hooksByEvent[event];
  if (hooks.length === 0) return null;

  const calls = normalizeToolCalls(event, payload);
  if (calls.length === 0) return null;

  const perHookTimeoutMs = opts.perHookTimeoutMs ?? STUDIO_HOOK_LIMITS_DEFAULT.adviceMs;
  const totalBudgetMs = opts.totalBudgetMs ?? STUDIO_HOOK_LIMITS_DEFAULT.adviceTotalMs;
  const guardBudgetMs = opts.guardBudgetMs ?? STUDIO_HOOK_LIMITS_DEFAULT.guardMs;
  const contexts: string[] = [];
  // Only PreToolUse can refuse; on the other events a guard is held to the advice limits.
  const refuses = (h: RegisteredHook) => event === 'PreToolUse' && studioHookKind(h.script) === 'guard';

  // Guards run first, so advice never spends their time. Each group has one deadline for the
  // whole event, because the shim waiting on this answer has one too.
  for (const guards of [true, false]) {
    const budgetMs = guards ? guardBudgetMs : totalBudgetMs;
    const deadline = Date.now() + budgetMs;
    const group = hooks.filter((h) => refuses(h) === guards);

    for (const call of calls) for (const h of group) {
      if (event !== 'Stop' && !matcherMatches(h.matcher, call.tool_name)) continue;
      const kind = studioHookKind(h.script);
      const remaining = deadline - Date.now();
      if (remaining <= (guards ? 0 : MIN_ADVICE_RUN_MS)) {
        warn({ event, script: h.script, kind, reason: 'budget', ms: 0, limitMs: budgetMs, refused: guards, detail: `remaining=${remaining}ms` });
        if (guards) return denyResult(event, h.script, noAnswerReason(h.script, true, calls.length > 1));
        continue;
      }

      const limitMs = guards ? remaining : Math.min(perHookTimeoutMs || Infinity, remaining);
      const validCwd = call.cwd && existsSync(call.cwd) ? call.cwd : undefined;
      const res = await execHookAsync(h.command, JSON.stringify(call), limitMs, validCwd);
      if (res.error) {
        const refused = guards && res.noAnswer === true;
        warn({
          event,
          script: h.script,
          kind,
          reason: res.timedOut ? 'timeout' : 'error',
          ms: res.ms,
          limitMs: guards ? budgetMs : limitMs,
          refused,
          detail: res.error
        });
        if (refused) return denyResult(event, h.script, noAnswerReason(h.script, res.timedOut === true, calls.length > 1));
        continue;
      }
      const stdout = res.stdout;

      const out = parseHookStdout(stdout);
      if (!out) continue;

      const specific = asRecord(out.hookSpecificOutput);
      if (specific.permissionDecision === 'deny') {
        const reason = typeof specific.permissionDecisionReason === 'string' && specific.permissionDecisionReason.length > 0
          ? specific.permissionDecisionReason
          : `Denied by studio hook ${h.script}`;
        return denyResult(event, h.script, reason);
      }

      if (out.decision === 'block') {
        const reason = typeof out.reason === 'string' && out.reason.length > 0
          ? out.reason
          : `Blocked by studio hook ${h.script}`;
        return {
          decision: 'block',
          script: h.script,
          reason,
          response: { decision: 'block', reason }
        };
      }

      if (typeof specific.additionalContext === 'string' && specific.additionalContext.trim().length > 0) {
        contexts.push(specific.additionalContext);
      }
    }
  }

  if (contexts.length > 0) {
    const additionalContext = contexts.join('\n\n');
    return {
      decision: 'context',
      additionalContext,
      response: {
        hookSpecificOutput: {
          hookEventName: event,
          additionalContext
        }
      }
    };
  }

  return null;
}
