/**
 * Whether an agent used what `mempalace search` returned, from the tool calls HookServer already sees.
 * Appends to the agent's memory-search-log.jsonl, beside the search rows the shim writes
 * (mempalaceSearchLog.ts):
 *   {kind:'session', search, session}      the session that ran a search
 *   {kind:'use', search, session, path}    a returned note was opened later in that session
 *   {kind:'grep', session, target}         mined notes were grepped with no search before it (once a session)
 * An open is a file-read call or a shell read naming the note. The agent's own memory.md never counts:
 * sessions read it anyway. The vault is not tracked because the palace does not hold it.
 */
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readFileSync, writeSync } from 'node:fs';
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { shellCommandOf } from './agentGuard';
import { commandWords, lex } from './memoryGuard';

export const MEMORY_SEARCH_LOG_FILE = 'memory-search-log.jsonl';

export interface MemoryToolCall {
  hiveRoot: string;
  agentId: string;
  sessionId: string;
  event: string;
  tool: string | undefined;
  input: unknown;
  cwd: string | undefined;
}

type Row = Record<string, unknown>;

interface SessionState {
  session: string;
  /** Bytes of the log already read. */
  bytes: number;
  /** This session's searches: id → returned note paths not opened yet. */
  searches: Map<string, Set<string>>;
  grepLogged: boolean;
}

const READ_TOOLS = new Set(['Read', 'read', 'read_file', 'view_file', 'Grep']);
const PATH_KEYS = ['file_path', 'absolute_path', 'AbsolutePath', 'filePath', 'path'];
const GREPS = new Set(['grep', 'egrep', 'fgrep', 'rg', 'ag']);
const SHELL_READERS = new Set([...GREPS, 'cat', 'head', 'tail', 'sed', 'awk', 'nl', 'less', 'more', 'bat']);
/** Commands whose arguments name what the command they feed reads. */
const LISTERS = new Set(['find', 'ls', 'fd']);
/** Commands that run a command named among their arguments. */
const WRAPPERS = new Set(['xargs', 'sudo', 'env', 'timeout', 'nice', 'stdbuf', 'nohup', 'command', 'git']);
const SHELLS = new Set(['bash', 'sh', 'zsh']);
/** grep options that give the pattern, so no argument is read as one. */
const PATTERN_OPTION = /^(?:-[a-zA-Z]*[ef]|--regexp|--file)$/;
/** grep and rg options whose value is the next argument. */
const VALUE_OPTION = /^-[ABCmgtT]$/;
const MINED_NOTES = /(?:agents\/[\w.*-]+|\$\{?AGENT_DIR\}?)\/(?:memory-archive\.md|research|reviews)(?![\w-])/;

function rowsFrom(file: string, start: number): { rows: Row[]; end: number } {
  const bytes = readFileSync(file).subarray(start);
  const end = bytes.lastIndexOf(0x0a) + 1;
  const rows: Row[] = [];
  for (const line of bytes.subarray(0, end).toString('utf8').split('\n')) {
    if (!line) continue;
    try {
      const row = JSON.parse(line) as unknown;
      if (row && typeof row === 'object') rows.push(row as Row);
    } catch { /* torn line */ }
  }
  return { rows, end: start + end };
}

/** Size of a regular file, 0 when absent. The agent can write its folder, so a link there is never followed. */
function logSize(file: string): number {
  const st = lstatSync(file, { throwIfNoEntry: false });
  return st?.isFile() ? st.size : 0;
}

/** This runs on Camp's main thread: a FIFO in place of the log must never make the open wait. */
function append(file: string, row: Row): void {
  const flags = constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const fd = openSync(file, flags, 0o644);
  try { if (fstatSync(fd).isFile()) writeSync(fd, JSON.stringify(row) + '\n'); } finally { closeSync(fd); }
}

function returnedPaths(row: Row, agentId: string): Set<string> {
  const out = new Set<string>();
  for (const hit of Array.isArray(row.results) ? row.results as Array<{ paths?: unknown } | null> : []) {
    const paths = hit?.paths;
    for (const p of Array.isArray(paths) ? paths as unknown[] : []) {
      if (typeof p === 'string' && p !== `agents/${agentId}/memory.md`) out.add(p);
    }
  }
  return out;
}

/** The hive-relative path of the file or folder a read or grep tool names, or null. */
function toolPath(c: MemoryToolCall): string | null {
  if (!c.tool || !READ_TOOLS.has(c.tool) || !c.input || typeof c.input !== 'object') return null;
  const input = c.input as Row;
  const raw = PATH_KEYS.map((k) => input[k]).find((v): v is string => typeof v === 'string' && v !== '');
  if (!raw || (!isAbsolute(raw) && !c.cwd)) return null;
  const abs = isAbsolute(raw) ? resolve(raw) : resolve(c.cwd as string, raw);
  const stage = join(dirname(c.hiveRoot), 'palace-stage');
  const inHive = abs.startsWith(stage + sep) ? join('agents', relative(stage, abs)) : relative(c.hiveRoot, abs);
  return inHive.split(sep).join('/');
}

interface ShellRead {
  tool: string;
  inputs: string[];
}

interface ShellReads {
  reads: ShellRead[];
  /** The line runs a mempalace search itself. */
  searched: boolean;
}

const baseName = (word: string): string => word.slice(word.lastIndexOf('/') + 1);

/** The arguments of a reading command that it reads: not options, and not a grep pattern. */
function readArguments(tool: string, args: string[]): string[] {
  const out: string[] = [];
  let pattern = GREPS.has(tool) && !args.some((a) => PATTERN_OPTION.test(a) || /^--(?:regexp|file)=/.test(a));
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (PATTERN_OPTION.test(arg) || VALUE_OPTION.test(arg)) i++;
    else if (arg.startsWith('-') && arg.length > 1) continue;
    else if (pattern) pattern = false;
    else out.push(arg);
  }
  return out;
}

/** A shell word as named from the folder an earlier `cd` left the line in. */
const under = (dir: string, word: string): string => (!dir || /^(?:[/$~-]|$)/.test(word) ? word : posix.join(dir, word));

/**
 * What each reading command of a shell line reads: its arguments and `<` inputs, those of the
 * commands piped or substituted into it, and a `for` list it works from. Relative names are joined
 * to the folder of an earlier `cd`, which is itself read by a command that names no file. A write
 * target, a heredoc body and a grep pattern are never read. A line that cannot be lexed reads nothing.
 */
function shellReads(line: string, out: ShellReads = { reads: [], searched: false }, dir = ''): ShellReads {
  const lexed = lex(line);
  if ('refused' in lexed) return out;
  let fed: string[] = [];
  let cwd = dir;
  let loop: string[] = [];
  const from = (words: string[]): string[] => words.map((w) => under(cwd, w));
  for (const command of lexed.commands) {
    let words = commandWords(command.words).map((w) => w.text);
    while (words.length && /^\w+=/.test(words[0])) words = words.slice(1);
    let name = words.length ? baseName(words[0]) : '';
    const runs = name === 'find'
      ? words.findIndex((w) => w === '-exec' || w === '-execdir') + 1
      : WRAPPERS.has(name) ? words.findIndex((w, i) => i > 0 && SHELL_READERS.has(baseName(w))) : 0;
    let carried = fed;
    if (runs > 0 && runs < words.length) {
      if (name === 'find') carried = [...fed, ...from(words.slice(1, runs - 1))];
      words = words.slice(runs);
      name = baseName(words[0]);
    }
    const args = words.slice(1);
    const redirected = from(command.redirects.filter((r) => r.op === '<').map((r) => r.target));
    let inputs: string[] = [];
    if (name === 'mempalace' && args[0] === 'search') out.searched = true;
    else if (name === 'cd') {
      const to = args.find((a) => !a.startsWith('-'));
      cwd = to ? under(cwd, to) : '';
    } else if (name === 'for') loop = from(args.slice(args.indexOf('in') + 1));
    else if (SHELLS.has(name) && args.includes('-c')) shellReads(args[args.indexOf('-c') + 1] ?? '', out, cwd);
    else if (SHELL_READERS.has(name)) {
      const own = readArguments(name, args);
      inputs = [...from(own), ...redirected, ...carried];
      // No file named (`rg word`, `cat "$f"`): the folder itself is what is read.
      if (cwd && own.every((a) => /^\$\{?\w+\}?$/.test(a))) inputs.push(cwd);
      if (own.some((a) => a.startsWith('$'))) inputs.push(...loop);
      out.reads.push({ tool: name, inputs });
    } else if (LISTERS.has(name)) {
      inputs = from(args);
      if (cwd && args.every((a) => a.startsWith('-'))) inputs.push(cwd);
    }
    fed = command.fed ? [...fed, ...inputs] : [];
  }
  return out;
}

function shellOpens(command: string, note: string, agentId: string): boolean {
  const inputs = shellReads(command).reads.flatMap((r) => r.inputs);
  const names = [note, note.replace(/^agents\//, 'palace-stage/')];
  const own = `agents/${agentId}/`;
  if (note.startsWith(own)) names.push(`$AGENT_DIR/${note.slice(own.length)}`, `\${AGENT_DIR}/${note.slice(own.length)}`);
  return inputs.some((input) => names.some((name) => {
    for (let at = input.indexOf(name); at >= 0; at = input.indexOf(name, at + 1)) {
      if (!/^(?:[\w-]|\.\w)/.test(input.slice(at + name.length))) return true;
    }
    return false;
  }));
}

/** The mined notes a call greps, or null. */
function greppedNotes(c: MemoryToolCall, command: string | null, path: string | null): string | null {
  if (command !== null) {
    const { reads, searched } = shellReads(command);
    if (searched) return null;
    for (const input of reads.filter((r) => GREPS.has(r.tool)).flatMap((r) => r.inputs)) {
      const notes = MINED_NOTES.exec(input);
      if (notes) return notes[0];
    }
    return null;
  }
  return c.tool === 'Grep' && path !== null && MINED_NOTES.test(path) ? path : null;
}

export class MempalaceUse {
  private states = new Map<string, SessionState>();

  /** Call on every tool hook. Best effort: a log it cannot read or write never disturbs the hook. */
  observe(c: MemoryToolCall): void {
    if (c.event !== 'PreToolUse' && c.event !== 'PostToolUse') return;
    const file = join(c.hiveRoot, 'agents', c.agentId, MEMORY_SEARCH_LOG_FILE);
    try {
      const state = this.stateFor(file, c);
      // Matched before new rows are read: a call cannot have used a search it ran itself.
      if (c.event === 'PostToolUse') this.match(file, state, c);
      this.takeSearches(file, state, c);
    } catch { /* best effort */ }
  }

  /** A session first seen here (or after a Camp restart) is rebuilt from the log's own rows. */
  private stateFor(file: string, c: MemoryToolCall): SessionState {
    const known = this.states.get(c.agentId);
    if (known?.session === c.sessionId) return known;
    const state: SessionState = { session: c.sessionId, bytes: 0, searches: new Map(), grepLogged: false };
    if (logSize(file) > 0) {
      const { rows, end } = rowsFrom(file, 0);
      state.bytes = end;
      const mine = new Set(rows.filter((r) => r.kind === 'session' && r.session === c.sessionId).map((r) => r.search));
      for (const r of rows) {
        if (r.kind === undefined && typeof r.id === 'string' && mine.has(r.id)) state.searches.set(r.id, returnedPaths(r, c.agentId));
        else if (r.kind === 'use' && typeof r.search === 'string' && typeof r.path === 'string') state.searches.get(r.search)?.delete(r.path);
        else if (r.kind === 'grep' && r.session === c.sessionId) state.grepLogged = true;
      }
    }
    this.states.set(c.agentId, state);
    return state;
  }

  private takeSearches(file: string, state: SessionState, c: MemoryToolCall): void {
    const size = logSize(file);
    if (size <= state.bytes) { state.bytes = size; return; }
    const { rows, end } = rowsFrom(file, state.bytes);
    state.bytes = end;
    for (const r of rows) {
      if (r.kind !== undefined || typeof r.id !== 'string' || state.searches.has(r.id)) continue;
      state.searches.set(r.id, returnedPaths(r, c.agentId));
      append(file, { ts: new Date().toISOString(), kind: 'session', search: r.id, agent: c.agentId, session: c.sessionId });
    }
  }

  private match(file: string, state: SessionState, c: MemoryToolCall): void {
    const command = shellCommandOf(c.tool, c.input);
    const path = command === null ? toolPath(c) : null;
    if (command === null && path === null) return;
    for (const [search, unopened] of state.searches) {
      for (const note of [...unopened]) {
        if (command !== null ? !shellOpens(command, note, c.agentId) : path !== note) continue;
        unopened.delete(note);
        append(file, { ts: new Date().toISOString(), kind: 'use', search, agent: c.agentId, session: c.sessionId, path: note, via: command !== null ? 'shell' : 'read' });
      }
    }
    if (state.grepLogged || state.searches.size > 0) return;
    const target = greppedNotes(c, command, path);
    if (target === null || !existsSync(join(dirname(c.hiveRoot), 'palace'))) return;
    state.grepLogged = true;
    append(file, { ts: new Date().toISOString(), kind: 'grep', agent: c.agentId, session: c.sessionId, target });
  }
}
