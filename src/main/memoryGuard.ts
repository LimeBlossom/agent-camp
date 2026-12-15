/**
 * Guards for an agent's memory.md (card 2196). An in-place edit with an empty line number once
 * archived and deleted a whole memory.md, so the PreToolUse hook refuses `sed -i`, `perl -i`, a
 * truncating redirect, `truncate`, `tee` without -a, `dd of=` and a cp/mv/install/ln destination
 * aimed at memory.md; appends, reads and hive-archive pass. The command is lexed (quotes, heredoc
 * bodies, comments) so text that only mentions memory.md is not refused (card 2204).
 * The backstop restores the last good copy when a memory.md shrinks to almost nothing between
 * two observations; an intended trim (hive-archive --move, a Write/Edit tool write) moves the copy.
 */
import { existsSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

export const MEMORY_EDIT_DENY =
  "Denied by Camp: do not edit memory.md in place (sed -i, perl -i, a '>' redirect or truncate can wipe it). " +
  'Trim it with `hive-archive --move "<fixed text>" [--move ...]` (moves the matching lines to memory-archive.md, ' +
  'refuses an empty or unmatched pattern), or change it with the Edit/Write tools. Appending with >> is fine.';

interface Redirect { op: string; target: string }
interface SimpleCommand { words: string[]; redirects: Redirect[] }
interface Lexed { commands: SimpleCommand[]; nested: string[] }

/** Nested shells deeper than this are not followed. */
const MAX_NESTING = 4;
/** Redirect operators that truncate their target. */
const TRUNCATING = new Set(['>', '>|', '&>', '>&']);
/** Words that run the rest of the command as a command. */
const WRAPPERS = new Set(['sudo', 'env', 'command', 'exec', 'nice', 'nohup', 'time', 'builtin', 'timeout', 'stdbuf', 'ionice']);
/**
 * Options of each wrapper that take a value in the next word (when the value is not attached), as
 * short letters and long names. A value is never the wrapped command: `sudo -u sed` runs as user sed.
 */
const WRAPPER_VALUE_OPTIONS: Record<string, { short: string; long: string[] }> = {
  sudo: { short: 'ughpCrtDRTU', long: ['--user', '--group', '--host', '--prompt', '--close-from', '--role', '--type', '--chdir', '--chroot', '--command-timeout', '--other-user'] },
  env: { short: 'uCS', long: ['--unset', '--chdir', '--split-string'] },
  nice: { short: 'n', long: ['--adjustment'] },
  time: { short: 'fo', long: ['--format', '--output'] },
  exec: { short: 'a', long: [] },
  timeout: { short: 'sk', long: ['--signal', '--kill-after'] },
  stdbuf: { short: 'ioe', long: ['--input', '--output', '--error'] },
  ionice: { short: 'cnpPu', long: ['--class', '--classdata', '--pid', '--pgid', '--uid'] }
};
/** Wrappers whose first operand is theirs, not the command's (timeout 5 cmd). */
const WRAPPER_OPERAND = new Set(['timeout']);
/** env options whose value is itself a command line. */
const ENV_SCRIPT_OPTIONS = { short: 'S', long: '--split-string' };
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh']);

/** The body of a `$(...)` starting just after its opening parenthesis, and the index after its close. */
function substitution(s: string, start: number): { body: string; end: number } {
  let depth = 1;
  let q: string | null = null;
  for (let i = start; i < s.length; i++) {
    const c = s[i];
    if (q) { if (c === q) q = null; else if (q === '"' && c === '\\') i++; continue; }
    if (c === "'" || c === '"') q = c;
    else if (c === '\\') i++;
    else if (c === '(') depth++;
    else if (c === ')' && --depth === 0) return { body: s.slice(start, i), end: i + 1 };
  }
  return { body: s.slice(start), end: s.length };
}

/** Simple commands with their words (quotes removed) and redirects, plus the scripts of command substitutions. */
function lex(s: string): Lexed {
  const commands: SimpleCommand[] = [];
  const nested: string[] = [];
  let cmd: SimpleCommand = { words: [], redirects: [] };
  let cur = '';
  let has = false;
  let pendingOp: string | null = null;
  const heredocs: { delim: string; strip: boolean }[] = [];
  let heredocDelimNext: boolean | null = null;
  const pushWord = (): void => {
    if (!has) return;
    if (heredocDelimNext !== null) { heredocs.push({ delim: cur, strip: heredocDelimNext }); heredocDelimNext = null; }
    else if (pendingOp) {
      // >&1, >&-: a descriptor copy, not a file.
      if (!(pendingOp === '>&' && /^(?:\d+-?|-)$/.test(cur))) cmd.redirects.push({ op: pendingOp, target: cur });
      pendingOp = null;
    } else cmd.words.push(cur);
    cur = ''; has = false;
  };
  const endCommand = (): void => {
    pushWord();
    if (cmd.words.length || cmd.redirects.length) commands.push(cmd);
    cmd = { words: [], redirects: [] };
    pendingOp = null;
  };
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "'") {
      const close = s.indexOf("'", i + 1);
      const end = close < 0 ? s.length : close;
      cur += s.slice(i + 1, end); has = true; i = end;
      continue;
    }
    if (c === '"') {
      has = true;
      for (i++; i < s.length && s[i] !== '"'; i++) {
        if (s[i] === '\\' && i + 1 < s.length) { cur += s[++i]; continue; }
        if (s[i] === '$' && s[i + 1] === '(') { const sub = substitution(s, i + 2); nested.push(sub.body); cur += '$(' + sub.body + ')'; i = sub.end - 1; continue; }
        if (s[i] === '`') { const close = s.indexOf('`', i + 1); const end = close < 0 ? s.length : close; nested.push(s.slice(i + 1, end)); i = end; continue; }
        cur += s[i];
      }
      continue;
    }
    if (c === '\\') { if (s[i + 1] === '\n') i++; else if (i + 1 < s.length) { cur += s[++i]; has = true; } continue; }
    if (c === '$' && s[i + 1] === '(') { const sub = substitution(s, i + 2); nested.push(sub.body); cur += '$(' + sub.body + ')'; has = true; i = sub.end - 1; continue; }
    if (c === '`') { const close = s.indexOf('`', i + 1); const end = close < 0 ? s.length : close; nested.push(s.slice(i + 1, end)); has = true; i = end; continue; }
    if (c === '#' && !has) { const nl = s.indexOf('\n', i); i = (nl < 0 ? s.length : nl) - 1; continue; }
    if (c === '\n') {
      endCommand();
      // Heredoc bodies start on the next line and are data, not commands.
      while (heredocs.length) {
        const h = heredocs.shift()!;
        for (;;) {
          const nl = s.indexOf('\n', i + 1);
          const line = s.slice(i + 1, nl < 0 ? s.length : nl);
          i = nl < 0 ? s.length : nl;
          if ((h.strip ? line.replace(/^\t+/, '') : line) === h.delim || nl < 0) break;
        }
      }
      continue;
    }
    if (c === ' ' || c === '\t') { pushWord(); continue; }
    if (c === ';' || c === '(' || c === ')') { endCommand(); continue; }
    if (c === '|') {
      if (s[i + 1] === '|' || s[i + 1] === '&') i++;
      endCommand();
      continue;
    }
    if (c === '&') {
      if (s[i + 1] === '>') {
        pushWord();
        const append = s[i + 2] === '>';
        pendingOp = append ? '&>>' : '&>';
        i += append ? 2 : 1;
        continue;
      }
      if (s[i + 1] === '&') i++;
      endCommand();
      continue;
    }
    if (c === '>' || c === '<') {
      // A word of digits right before the operator is its file descriptor.
      if (has && /^\d+$/.test(cur)) { cur = ''; has = false; } else pushWord();
      if (c === '<') {
        if (s[i + 1] === '<' && s[i + 2] === '<') { i += 2; pendingOp = '<<<'; continue; }
        if (s[i + 1] === '<') { const strip = s[i + 2] === '-'; i += strip ? 2 : 1; heredocDelimNext = strip; continue; }
        if (s[i + 1] === '>') i++;
        if (s[i + 1] === '&') i++;
        pendingOp = '<';
        continue;
      }
      const next = s[i + 1];
      if (next === '>') { pendingOp = '>>'; i++; }
      else if (next === '|') { pendingOp = '>|'; i++; }
      else if (next === '&') { pendingOp = '>&'; i++; }
      else pendingOp = '>';
      continue;
    }
    cur += c; has = true;
  }
  endCommand();
  return { commands, nested };
}

const isMemory = (w: string): boolean => basename(w) === 'memory.md';

/**
 * The words after a wrapper's options: a value option consumes the next word unless its value is
 * attached (`-ubob`, `--user=bob`), a long name may be any unique prefix (`--us`), also at the end of a cluster (`-Eu bob`); `--` ends the options.
 * An `env -S` value is a command line, so it is pushed to `scripts`.
 */
function skipWrapperOptions(wrapper: string, w: string[], scripts: string[]): string[] {
  const spec = WRAPPER_VALUE_OPTIONS[wrapper] ?? { short: '', long: [] };
  let k = 0;
  while (k < w.length && /^-/.test(w[k])) {
    const word = w[k++];
    if (word === '--') break;
    let value: string | null = null;
    let isScript = false;
    if (word.startsWith('--')) {
      const eq = word.indexOf('=');
      const name = eq < 0 ? word : word.slice(0, eq);
      const hits = spec.long.filter((l) => l.startsWith(name));
      const full = spec.long.includes(name) ? name : hits.length === 1 ? hits[0] : null;
      if (!full) continue;
      isScript = wrapper === 'env' && full === ENV_SCRIPT_OPTIONS.long;
      value = eq >= 0 ? word.slice(eq + 1) : (k < w.length ? w[k++] : null);
    } else {
      const at = [...word.slice(1)].findIndex((ch) => spec.short.includes(ch));
      if (at < 0) continue;
      const letterIndex = at + 1;
      isScript = wrapper === 'env' && word[letterIndex] === ENV_SCRIPT_OPTIONS.short;
      value = letterIndex + 1 < word.length ? word.slice(letterIndex + 1) : (k < w.length ? w[k++] : null);
    }
    if (isScript && value) scripts.push(value);
  }
  return w.slice(k);
}

/** True when one simple command rewrites a memory.md in place; scripts it runs are pushed to `scripts`. */
function commandEditsMemory(c: SimpleCommand, scripts: string[]): boolean {
  if (c.redirects.some((r) => TRUNCATING.has(r.op) && isMemory(r.target))) return true;
  let w = c.words;
  while (w.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w[0]) || WRAPPERS.has(basename(w[0])) || (w[0] === '{'))) {
    const wrapper = basename(w[0]);
    w = w.slice(1);
    w = skipWrapperOptions(WRAPPERS.has(wrapper) ? wrapper : '', w, scripts);
    if (WRAPPER_OPERAND.has(wrapper) && w.length) w = w.slice(1);
  }
  if (!w.length) return false;
  const name = basename(w[0]);
  const args = w.slice(1);
  const optionsEnd = args.indexOf('--');
  const opts = (optionsEnd < 0 ? args : args.slice(0, optionsEnd)).filter((a) => /^-./.test(a));
  const operands = args.filter((a, k) => !(/^-./.test(a) && (optionsEnd < 0 || k < optionsEnd)) && a !== '--');
  const shortHas = (letter: string): boolean => opts.some((o) => /^-[A-Za-z]/.test(o) && !o.startsWith('--') && o.slice(1).split(/[^A-Za-z]/)[0].includes(letter));
  if (name === 'eval') {
    scripts.push(args.join(' '));
    return false;
  }
  if (SHELLS.has(name)) {
    const at = args.findIndex((a) => /^-[A-Za-z]*c[A-Za-z]*$/.test(a));
    if (at >= 0 && at + 1 < args.length) scripts.push(args[at + 1]);
    return false;
  }
  switch (name) {
    case 'sed':
    case 'perl':
      return (shortHas('i') || opts.some((o) => /^--in-place(?:=|$)/.test(o))) && args.some(isMemory);
    case 'truncate':
      return args.some(isMemory);
    case 'tee':
      return !(shortHas('a') || opts.includes('--append')) && operands.some(isMemory);
    case 'dd':
      return args.some((a) => a.startsWith('of=') && isMemory(a.slice(3)));
    case 'cp':
    case 'mv':
    case 'install':
    case 'ln':
      return operands.length >= 2 && isMemory(operands[operands.length - 1]);
    default:
      return false;
  }
}

function editsMemory(command: string, depth: number): boolean {
  if (depth > MAX_NESTING || !command.includes('memory.md')) return false;
  const { commands, nested } = lex(command);
  const scripts = [...nested];
  if (commands.some((c) => commandEditsMemory(c, scripts))) return true;
  return scripts.some((s) => editsMemory(s, depth + 1));
}

/** The refusal text when `command` edits a memory.md in place, else null. */
export function memoryInPlaceEditDeny(command: string): string | null {
  return editsMemory(command, 0) ? MEMORY_EDIT_DENY : null;
}

export const MEMORY_SNAPSHOT_FILE = '.memory-last-good';
/** Present while a Write/Edit tool call on memory.md is in flight: the backstop holds off. */
export const MEMORY_WRITE_PENDING_FILE = '.memory-write-pending';
/** A pending marker older than this is from a tool call whose PostToolUse never came. */
export const MEMORY_WRITE_PENDING_MS = 60_000;
/** memory.md counts as wiped only when it falls under MEMORY_FLOOR_BYTES; any larger shrink is a legitimate trim (hive-archive --move --all, a Write compaction). */
export const MEMORY_FLOOR_BYTES = 200;

/** Write the current memory.md as the agent's last-good copy (after a harness-made or tool-made trim). */
export function snapshotMemory(agentDir: string): void {
  try { writeFileSync(join(agentDir, MEMORY_SNAPSHOT_FILE), readFileSync(join(agentDir, 'memory.md'))); } catch { /* no memory.md yet */ }
}

/** A Write/Edit tool call on memory.md started: hold the backstop until it ends. */
export function memoryWriteStarted(agentDir: string): void {
  try { writeFileSync(join(agentDir, MEMORY_WRITE_PENDING_FILE), ''); } catch { /* no agent folder */ }
}

/** A Write/Edit tool call on memory.md ended: its result is the new last-good copy. */
export function memoryWriteEnded(agentDir: string): void {
  snapshotMemory(agentDir);
  try { unlinkSync(join(agentDir, MEMORY_WRITE_PENDING_FILE)); } catch { /* none */ }
}

function writePending(agentDir: string, now: number): boolean {
  try { return now - statSync(join(agentDir, MEMORY_WRITE_PENDING_FILE)).mtimeMs < MEMORY_WRITE_PENDING_MS; } catch { return false; }
}

/** One observation of an agent's memory.md. A shrink past the limits restores the snapshot and
 *  returns {from,to}; otherwise the file becomes the new snapshot and null is returned. */
export function observeMemory(agentDir: string, now = Date.now()): { from: number; to: number } | null {
  if (writePending(agentDir, now)) return null;
  const memPath = join(agentDir, 'memory.md');
  const snapPath = join(agentDir, MEMORY_SNAPSHOT_FILE);
  // A deleted or moved-away memory.md is the emptiest wipe: it counts as 0 bytes, never as a snapshot.
  let cur: Buffer | null = null;
  try { cur = readFileSync(memPath); } catch { /* missing */ }
  let prior: Buffer | null = null;
  try { if (existsSync(snapPath)) prior = readFileSync(snapPath); } catch { /* none */ }
  const curLength = cur ? cur.length : 0;
  if (prior && prior.length >= MEMORY_FLOOR_BYTES
      && curLength < MEMORY_FLOOR_BYTES) {
    const tmp = memPath + '.restore-tmp';
    writeFileSync(tmp, prior);
    renameSync(tmp, memPath);
    return { from: prior.length, to: curLength };
  }
  if (cur && (!prior || !prior.equals(cur))) writeFileSync(snapPath, cur);
  return null;
}
