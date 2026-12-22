/**
 * Guards for an agent's memory.md (card 2196). An in-place edit with an empty line number once
 * archived and deleted a whole memory.md, so the PreToolUse hook judges every shell command that
 * names a memory.md. It fails closed (card lokveg): such a command passes only when it lexes fully
 * into simple commands from a read-only allowlist (cat, head, tail, grep, wc, sed printing without
 * -i, jq without in-place, echo/printf appending with >>, hive-archive, hive-send) plus a few
 * commands that cannot write a file, each with an allowlist of its options too (an unknown option,
 * a variable assignment, or a computed word where sed/rg/git/sort read options is refused). Heredocs, command and process substitution, eval, source,
 * nested shells, wrappers (sudo, env, xargs, find -exec) and anything the lexer cannot read are
 * refused, so no shell-lexing corner can smuggle an edit past it.
 * The backstop restores the last good copy when a memory.md shrinks to almost nothing between
 * two observations; an intended trim (hive-archive --move, a Write/Edit tool write) moves the copy.
 */
import { existsSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

export const MEMORY_EDIT_DENY =
  "Denied by Camp: a shell command naming memory.md may only read it (cat, head, tail, grep, wc, sed -n, jq) or append with echo/printf >>; " +
  'heredocs, $(...), backticks, eval, bash -c, sudo/env/xargs wrappers and in-place edits (sed -i, perl -i, a \'>\' redirect, truncate) are refused. ' +
  'Trim it with \`hive-archive --move "<fixed text>" [--move ...]\` (moves the matching lines to memory-archive.md, ' +
  'refuses an empty or unmatched pattern), or change it with the Edit/Write tools.';

/** The guard id hooks.ts logs on a denial; contextPack counts it like an AGENT_GUARDS id. */
export const MEMORY_GUARD_ID = 'memory-inplace';

/** The commands whose reads of memory.md the guard allows (a subset of its READERS allowlist: the ones that print or filter text). */
export const MEMORY_READ_COMMANDS = ['cat', 'head', 'tail', 'grep', 'egrep', 'fgrep', 'rg', 'wc', 'sed', 'jq', 'sort', 'cut', 'tr', 'nl'] as const;

/** The rule a worker's core carries while this guard fires (see CORE_DENIAL_THRESHOLD). */
export const MEMORY_GUARD_PROMPT_LINE =
  'memory.md: change it with the Edit/Write tools, append with echo/printf >>, trim with hive-archive --move. ' +
  `Shell reads (${MEMORY_READ_COMMANDS.map((c) => (c === 'sed' ? 'sed -n' : c)).join(' ')}) pass only when every command on the line is a read: ` +
  'a chained non-read command, heredoc, python or sed -i is denied.';

interface Redirect { op: string; target: string; dynamic: boolean; glob: boolean }
/** glob: the word has an unquoted * ? [ or { that bash would expand. */
interface Word { text: string; dynamic: boolean; glob: boolean }
interface SimpleCommand { words: Word[]; redirects: Redirect[] }
type Lexed = { commands: SimpleCommand[] } | { refused: string };

/** Redirects that write their target. */
const WRITES = new Set(['>', '>>', '>|', '&>', '&>>', '>&']);

/**
 * Simple commands with their words (quotes removed) and redirects, or the reason the line is
 * refused unread: a heredoc, a substitution, an unterminated quote.
 */
function lex(s: string, skipHeredocs = false): Lexed {
  const commands: SimpleCommand[] = [];
  let cmd: SimpleCommand = { words: [], redirects: [] };
  let cur = '';
  let has = false;
  let dynamic = false;
  let glob = false;
  const heredocs: { delim: string; strip: boolean }[] = [];
  let pendingOp: string | null = null;
  const pushWord = (): void => {
    if (!has) return;
    if (pendingOp) {
      // >&1, >&-: a descriptor copy, not a file.
      if (!(pendingOp === '>&' && /^(?:\d+-?|-)$/.test(cur))) cmd.redirects.push({ op: pendingOp, target: cur, dynamic, glob });
      pendingOp = null;
    } else cmd.words.push({ text: cur, dynamic, glob });
    cur = ''; has = false; dynamic = false; glob = false;
  };
  const endCommand = (): string | null => {
    if (pendingOp && !has) return 'a redirect with no target';
    pushWord();
    if (cmd.words.length || cmd.redirects.length) commands.push(cmd);
    cmd = { words: [], redirects: [] };
    return null;
  };
  const startOp = (op: string): void => {
    // 2>file: the digits are the descriptor, not a word.
    if (has && !dynamic && /^\d+$/.test(cur) && !pendingOp) { cur = ''; has = false; glob = false; }
    pushWord();
    pendingOp = op;
  };
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    const n = s[i + 1];
    if (c === "'") {
      const close = s.indexOf("'", i + 1);
      if (close < 0) return { refused: 'an unterminated quote' };
      cur += s.slice(i + 1, close); has = true; i = close;
      continue;
    }
    if (c === '"') {
      has = true;
      for (i++; ; i++) {
        if (i >= s.length) return { refused: 'an unterminated quote' };
        const d = s[i];
        if (d === '"') break;
        if (d === '\`') return { refused: 'command substitution' };
        if (d === '$') { if (s[i + 1] === '(') return { refused: 'command substitution' }; dynamic = true; }
        if (d === '\\' && i + 1 < s.length) { cur += s[++i]; continue; }
        cur += d;
      }
      continue;
    }
    if (c === '\\') {
      if (n === '\n') { i++; continue; }
      if (i + 1 >= s.length) return { refused: 'a trailing backslash' };
      cur += s[++i]; has = true;
      continue;
    }
    if (c === '\`') return { refused: 'command substitution' };
    if (c === '$') {
      if (n === '(') return { refused: 'command substitution' };
      if (n === "'") return { refused: 'ANSI-C quoting' };
      cur += c; has = true; dynamic = true;
      continue;
    }
    if (c === '#' && !has) {
      const nl = s.indexOf('\n', i);
      i = (nl < 0 ? s.length : nl) - 1;
      continue;
    }
    if ((c === '<' || c === '>') && n === '(') return { refused: 'process substitution' };
    if (c === '<') {
      if (n === '<' && skipHeredocs) {
        if (s[i + 2] === '<') { startOp('<<<'); i += 2; continue; }
        let j = i + 2;
        const strip = s[j] === '-';
        if (strip) j++;
        while (s[j] === ' ' || s[j] === '\t') j++;
        let delim = '';
        for (; j < s.length && !/[\s;|&()<>]/.test(s[j]); j++) {
          if (s[j] === "'" || s[j] === '"') {
            const close = s.indexOf(s[j], j + 1);
            if (close < 0) return { refused: 'an unterminated quote' };
            delim += s.slice(j + 1, close); j = close;
          } else if (s[j] === '\\' && j + 1 < s.length) delim += s[++j];
          else delim += s[j];
        }
        if (!delim) return { refused: 'a heredoc with no delimiter' };
        heredocs.push({ delim, strip });
        i = j - 1;
        continue;
      }
      if (n === '<') return { refused: 'a heredoc' };
      startOp('<');
      if (n === '&' || n === '>') i++;
      continue;
    }
    if (c === '>') {
      if (n === '>') { startOp('>>'); i++; } else if (n === '|') { startOp('>|'); i++; } else if (n === '&') { startOp('>&'); i++; } else startOp('>');
      continue;
    }
    if (c === '&' && n === '>') {
      const append = s[i + 2] === '>';
      startOp(append ? '&>>' : '&>');
      i += append ? 2 : 1;
      continue;
    }
    if (c === ' ' || c === '\t') { pushWord(); continue; }
    if (c === '\n' || c === ';' || c === '|' || c === '&' || c === '(' || c === ')') {
      const bad = endCommand();
      if (bad) return { refused: bad };
      if (c === '\n') {
        // Heredoc bodies are text for the command's stdin: bash never expands a glob in them.
        for (const h of heredocs.splice(0)) {
          let pos = i + 1;
          for (;;) {
            if (pos >= s.length) break;
            const eol = s.indexOf('\n', pos);
            const line = s.slice(pos, eol < 0 ? s.length : eol);
            pos = eol < 0 ? s.length : eol + 1;
            if ((h.strip ? line.replace(/^\t+/, '') : line) === h.delim) break;
          }
          i = pos - 1;
        }
      }
      continue;
    }
    if (c === '*' || c === '?' || c === '[' || c === '{') { dynamic = true; glob = true; }
    cur += c; has = true;
  }
  if (pendingOp && !has) return { refused: 'a redirect with no target' };
  endCommand();
  return { commands };
}

const MEMORY_NAME = 'memory.md';
const MAX_BRACE_ALTERNATIVES = 256;

/** Brace expansion as bash does it: {a,b} splits, an unmatched or comma-less brace is literal. null when it grows past the cap. */
function expandBraces(word: string): string[] | null {
  let depth = 0;
  let open = -1;
  const commas: number[] = [];
  for (let i = 0; i < word.length; i++) {
    const c = word[i];
    if (c === '{') { if (depth === 0) { open = i; commas.length = 0; } depth++; }
    else if (c === '}' && depth > 0) {
      depth--;
      if (depth === 0) {
        const body = word.slice(open + 1, i);
        const pre = word.slice(0, open);
        const post = word.slice(i + 1);
        let parts: string[];
        if (commas.length) {
          parts = [];
          let from = open + 1;
          for (const k of [...commas, i]) { parts.push(word.slice(from, k)); from = k + 1; }
        } else if (/^[A-Za-z0-9]+\.\.[A-Za-z0-9]+(?:\.\.-?\d+)?$/.test(body)) parts = ['*'];
        else {
          const rest = expandBraces(post);
          return rest === null ? null : rest.map(r => pre + '{' + body + '}' + r);
        }
        const out: string[] = [];
        for (const p of parts) {
          const inner = expandBraces(pre + p + post);
          if (inner === null) return null;
          out.push(...inner);
          if (out.length > MAX_BRACE_ALTERNATIVES) return null;
        }
        return out;
      }
    } else if (c === ',' && depth === 1) commas.push(i);
  }
  return [word];
}

const POSIX_CLASS: Record<string, RegExp> = {
  alpha: /[A-Za-z]/, alnum: /[A-Za-z0-9]/, lower: /[a-z]/, upper: /[A-Z]/, digit: /[0-9]/, xdigit: /[0-9A-Fa-f]/,
  punct: /[!-/:-@[-`{-~]/, graph: /[!-~]/, print: /[ -~]/, space: /\s/, blank: /[ \t]/, cntrl: /[\x00-\x1f\x7f]/, word: /\w/
};

/** The end index of the bracket expression starting at pat[i] === '[', or -1 when bash reads the '[' as a literal. */
function bracketEnd(pat: string, i: number): number {
  let k = i + 1;
  if (pat[k] === '!' || pat[k] === '^') k++;
  if (pat[k] === ']') k++;
  for (; k < pat.length; k++) {
    if (pat[k] === '[' && pat[k + 1] === ':') {
      const close = pat.indexOf(':]', k + 2);
      if (close >= 0) { k = close + 1; continue; }
    }
    if (pat[k] === ']') return k;
  }
  return -1;
}

function bracketMatches(body: string, ch: string): boolean {
  let negate = false;
  let i = 0;
  if (body[0] === '!' || body[0] === '^') { negate = true; i = 1; }
  let hit = false;
  for (; i < body.length; i++) {
    if (body[i] === '[' && body[i + 1] === ':') {
      const close = body.indexOf(':]', i + 2);
      if (close >= 0) {
        const re = POSIX_CLASS[body.slice(i + 2, close)];
        if (!re || re.test(ch)) hit = true;
        i = close + 1;
        continue;
      }
    }
    if (body[i + 1] === '-' && i + 2 < body.length) {
      if (body[i] <= ch && ch <= body[i + 2]) hit = true;
      i += 2;
    } else if (body[i] === ch) hit = true;
  }
  return hit !== negate;
}

/** Bash pathname matching of one pattern (no braces) against one name; a '[' with no closing ']' is a literal character. */
function globMatches(pat: string, str: string, p = 0, s = 0): boolean {
  while (p < pat.length) {
    const c = pat[p];
    if (c === '*') {
      while (pat[p] === '*') p++;
      if (p === pat.length) return true;
      for (let k = s; k <= str.length; k++) if (globMatches(pat, str, p, k)) return true;
      return false;
    }
    if (s >= str.length) return false;
    if (c === '?') { p++; s++; continue; }
    if (c === '[') {
      const end = bracketEnd(pat, p);
      if (end >= 0) {
        if (!bracketMatches(pat.slice(p + 1, end), str[s])) return false;
        p = end + 1; s++;
        continue;
      }
    }
    if (c !== str[s]) return false;
    p++; s++;
  }
  return s === str.length;
}

/** True when a glob or brace word can expand to a file named memory.md. Never throws: no RegExp is built from the word. */
function patternMatchesMemory(word: string): boolean {
  const alternatives = expandBraces(basename(word));
  if (alternatives === null) return true;
  return alternatives.some(a => globMatches(a, MEMORY_NAME));
}

/** An unquoted glob or brace word that bash could expand to memory.md. */
const globNamesMemory = (w: { text: string; glob: boolean }): boolean => w.glob && patternMatchesMemory(w.text);

/**
 * True when bash could reach a file called memory.md through the command: the text says memory.md
 * (also through quotes or escapes), or an unquoted glob or brace word expands to it. Quoted words and
 * heredoc bodies are never glob words. A line the lexer cannot read falls back to scanning its raw words.
 */
function namesMemory(command: string): boolean {
  if (/memory\.md/.test(command) || /memory\.md/.test(command.replace(/['"\\]/g, ''))) return true;
  const lexed = lex(command, true);
  if ('refused' in lexed) {
    return command.split(/[\s;|&()<>]+/).some(w => /[*?[{]/.test(w) && patternMatchesMemory(w.replace(/['"\\]/g, '')));
  }
  return lexed.commands.some(c => c.words.some(globNamesMemory) || c.redirects.some(r => r.glob && patternMatchesMemory(r.target)));
}

const namesMemoryWord = (w: { text: string; dynamic: boolean }): boolean => /memory\.md/.test(w.text) || (w.dynamic && patternMatchesMemory(w.text));

/** sed scripts that only print: [addr[,addr]]p or [addr]=, joined by ';' or newlines. */
function sedPrintsOnly(script: string): boolean {
  const addr = '(?:\\d+|\\$|/(?:[^/\\\\]|\\\\.)*/)';
  const one = new RegExp('^\\s*(?:' + addr + '(?:\\s*,\\s*' + addr + ')?)?\\s*[p=]\\s*$');
  return script.split(/[;\n]/).every(part => part.trim() === '' || one.test(part));
}

/**
 * The options one allowlisted command may take (Boss 06:05 CST: allowlist options, not just
 * commands). Short flags are read char by char from a cluster; a shortVal char takes the rest of
 * the cluster or the next word; long takes no value, longVal one (=v or next word), longOpt an
 * optional =v, long2 two words (jq --arg name v). extra matches a whole word (head -20). Any other
 * option is refused. strict: the command has options that write files or run programs, so a word
 * that could expand into an option ($x, a glob) is refused before '--' too.
 */
interface OptSpec {
  short?: string; shortVal?: string;
  long?: string[]; longVal?: string[]; longOpt?: string[]; long2?: string[];
  extra?: RegExp; strict?: boolean;
}
interface Parsed { operands: Word[]; values: [string, string][]; seen: Set<string>; rest: Word[] }

function parseOptions(name: string, words: Word[], spec: OptSpec, stopAtOperand = false): Parsed | { refused: string } {
  const operands: Word[] = [];
  const values: [string, string][] = [];
  const seen = new Set<string>();
  let i = 0;
  const next = (): string | null => (i + 1 < words.length ? words[++i].text : null);
  for (; i < words.length; i++) {
    const w = words[i];
    const t = w.text;
    if (t === '--' && !w.dynamic) { operands.push(...words.slice(i + 1)); i = words.length; break; }
    if (spec.strict && w.dynamic && /^[$*?[{]/.test(t)) return { refused: 'a computed word where ' + name + ' reads options' };
    if (!t.startsWith('-') || t === '-') {
      if (stopAtOperand) break;
      operands.push(w);
      continue;
    }
    if (spec.extra && spec.extra.test(t)) { seen.add(t); continue; }
    if (t.startsWith('--')) {
      const eq = t.indexOf('=');
      const opt = eq < 0 ? t.slice(2) : t.slice(2, eq);
      const has = (l?: string[]): boolean => !!l && l.includes(opt);
      seen.add(opt);
      if (has(spec.long2)) {
        const a = eq < 0 ? next() : t.slice(eq + 1);
        const b = next();
        if (a === null || b === null) return { refused: name + ' --' + opt + ' without its values' };
        values.push([opt, b]);
      } else if (has(spec.longVal)) {
        const v = eq < 0 ? next() : t.slice(eq + 1);
        if (v === null) return { refused: name + ' --' + opt + ' without a value' };
        values.push([opt, v]);
      } else if (has(spec.longOpt)) {
        if (eq >= 0) values.push([opt, t.slice(eq + 1)]);
      } else if (!(has(spec.long) && eq < 0)) return { refused: name + ' option --' + opt + ' is not on its allowlist' };
      continue;
    }
    for (let j = 1; j < t.length; j++) {
      const ch = t[j];
      seen.add(ch);
      if ((spec.shortVal ?? '').includes(ch)) {
        const v = j + 1 < t.length ? t.slice(j + 1) : next();
        if (v === null) return { refused: name + ' -' + ch + ' without a value' };
        values.push([ch, v]);
        break;
      }
      if (!(spec.short ?? '').includes(ch)) return { refused: name + ' option -' + ch + ' is not on its allowlist' };
    }
  }
  return { operands, values, seen, rest: words.slice(i) };
}

const NUM = /^-\d+$/;
const GREP: OptSpec = {
  short: 'abcEFGHhiIlLnoPqrRsTUvwxyzZ', shortVal: 'efmABCdD', extra: NUM,
  long: ['extended-regexp', 'fixed-strings', 'basic-regexp', 'perl-regexp', 'ignore-case', 'no-ignore-case', 'word-regexp',
    'line-regexp', 'count', 'files-with-matches', 'files-without-match', 'only-matching', 'quiet', 'silent', 'no-messages',
    'byte-offset', 'with-filename', 'no-filename', 'line-number', 'initial-tab', 'null', 'null-data', 'text', 'recursive',
    'dereference-recursive', 'invert-match'],
  longVal: ['regexp', 'file', 'max-count', 'after-context', 'before-context', 'context', 'include', 'exclude', 'exclude-dir',
    'exclude-from', 'label', 'binary-files', 'devices', 'directories'],
  longOpt: ['color', 'colour']
};
/** git history readers share one set; no --output/-O, --ext-diff or --textconv. */
const GIT_HISTORY: OptSpec = {
  short: 'pusRwbaWzN', shortVal: 'Un', extra: NUM, strict: true,
  long: ['stat', 'numstat', 'shortstat', 'name-only', 'name-status', 'cached', 'staged', 'no-color', 'patch', 'no-patch', 'raw',
    'summary', 'check', 'ignore-all-space', 'ignore-space-change', 'ignore-blank-lines', 'text', 'no-ext-diff', 'no-textconv',
    'exit-code', 'quiet', 'minimal', 'patience', 'histogram', 'find-renames', 'merge-base', 'full-index', 'oneline', 'graph',
    'all', 'no-merges', 'merges', 'reverse', 'follow', 'first-parent', 'abbrev-commit', 'date-order', 'topo-order',
    'full-history', 'left-right', 'boundary', 'source', 'mailmap', 'use-mailmap', 'no-decorate'],
  longOpt: ['color', 'word-diff', 'unified', 'stat', 'dirstat', 'abbrev', 'decorate', 'date', 'format', 'pretty', 'relative'],
  longVal: ['max-count', 'skip', 'since', 'until', 'after', 'before', 'author', 'committer', 'grep', 'diff-filter']
};
const GIT: Record<string, OptSpec> = {
  status: { short: 'sbvz', extra: /^-u(?:no|normal|all)?$/, strict: true,
    long: ['short', 'branch', 'long', 'verbose', 'show-stash', 'ahead-behind', 'no-ahead-behind', 'renames', 'no-renames'],
    longOpt: ['porcelain', 'untracked-files', 'ignored', 'ignore-submodules', 'column'] },
  diff: GIT_HISTORY, log: GIT_HISTORY, show: GIT_HISTORY,
  add: { short: 'AunvfN', strict: true, long: ['all', 'update', 'dry-run', 'verbose', 'force', 'intent-to-add', 'no-all', 'ignore-removal'] },
  commit: { short: 'aqvsn', shortVal: 'mFC', strict: true,
    long: ['all', 'amend', 'no-edit', 'quiet', 'allow-empty', 'no-verify', 'signoff', 'verbose', 'dry-run', 'only'],
    longVal: ['message', 'file', 'author', 'date', 'reuse-message'] },
  'ls-files': { short: 'cdmoiskuz', strict: true,
    long: ['cached', 'deleted', 'modified', 'others', 'ignored', 'stage', 'killed', 'unmerged', 'exclude-standard', 'full-name',
      'error-unmatch', 'directory', 'no-empty-directory'], longVal: ['exclude', 'exclude-from'] },
  blame: { short: 'wslefntpc', shortVal: 'L', strict: true,
    long: ['porcelain', 'line-porcelain', 'show-name', 'show-number', 'root', 'incremental'], longOpt: ['abbrev', 'date'] },
  grep: { short: 'nilwvcEFPhHqzao', shortVal: 'efABCm', extra: NUM, strict: true,
    long: ['line-number', 'ignore-case', 'files-with-matches', 'files-without-match', 'word-regexp', 'invert-match', 'count',
      'extended-regexp', 'fixed-strings', 'perl-regexp', 'cached', 'untracked', 'no-index', 'recursive', 'full-name', 'heading',
      'break', 'show-function', 'function-context', 'all-match', 'quiet', 'text', 'null', 'only-matching', 'column', 'no-color'],
    longOpt: ['color', 'max-depth'], longVal: ['and', 'or', 'not', 'max-count', 'threads'] },
  'rev-parse': { short: 'q', strict: true,
    long: ['show-toplevel', 'verify', 'quiet', 'git-dir', 'show-prefix', 'is-inside-work-tree', 'symbolic-full-name',
      'absolute-git-dir', 'show-cdup', 'git-common-dir'], longOpt: ['short', 'abbrev-ref'] }
};
/** git's own options before the subcommand; no -c (config can name a pager or diff program). */
const GIT_GLOBAL: OptSpec = { short: 'P', shortVal: 'C', strict: true, long: ['no-pager', 'no-optional-locks', 'literal-pathspecs'] };

/** Commands that read memory.md or cannot write a file, with the options each may take; null takes any words. */
const READERS: Record<string, OptSpec | null> = {
  cat: { short: 'AbeEnstTuv', long: ['show-all', 'number-nonblank', 'number', 'squeeze-blank', 'show-ends', 'show-tabs', 'show-nonprinting'] },
  head: { short: 'qvz', shortVal: 'nc', extra: NUM, long: ['quiet', 'silent', 'verbose', 'zero-terminated'], longVal: ['lines', 'bytes'] },
  tail: { short: 'qvzfF', shortVal: 'ncs', extra: NUM, long: ['quiet', 'silent', 'verbose', 'zero-terminated', 'retry'],
    longVal: ['lines', 'bytes', 'sleep-interval', 'pid'], longOpt: ['follow'] },
  grep: GREP, egrep: GREP, fgrep: GREP,
  // No --pre/--pre-glob (run a program per file) and no -z/--search-zip (runs decompressors).
  rg: { short: 'aciFHhIlLnNopqsSuUvwx', shortVal: 'eEgtTmABCMjr', extra: NUM, strict: true,
    long: ['hidden', 'no-ignore', 'no-ignore-vcs', 'files', 'files-with-matches', 'files-without-match', 'count', 'count-matches',
      'line-number', 'no-line-number', 'fixed-strings', 'ignore-case', 'smart-case', 'case-sensitive', 'word-regexp', 'line-regexp',
      'invert-match', 'only-matching', 'quiet', 'no-heading', 'heading', 'with-filename', 'no-filename', 'json', 'vimgrep',
      'follow', 'multiline', 'no-messages', 'text', 'stats', 'trim', 'column', 'null', 'byte-offset', 'passthru', 'unrestricted'],
    longVal: ['regexp', 'glob', 'iglob', 'type', 'type-not', 'max-count', 'after-context', 'before-context', 'context',
      'max-depth', 'replace', 'sort', 'sortr', 'threads', 'max-columns', 'encoding'], longOpt: ['color'] },
  wc: { short: 'clmwL', long: ['bytes', 'chars', 'lines', 'words', 'max-line-length'] },
  // -n/-E/-r and -e scripts only: no -i, -f, -s, -z, --in-place, --file; scripts are judged by sedPrintsOnly.
  sed: { short: 'nEr', shortVal: 'e', strict: true, long: ['quiet', 'silent', 'regexp-extended', 'posix', 'debug', 'sandbox'], longVal: ['expression'] },
  jq: { short: 'rjacnesSCMR', long: ['raw-output', 'join-output', 'ascii-output', 'compact-output', 'null-input', 'exit-status',
    'slurp', 'sort-keys', 'color-output', 'monochrome-output', 'raw-input', 'tab', 'args', 'jsonargs', 'seq', 'stream', 'raw-output0'],
    longVal: ['indent'], long2: ['arg', 'argjson', 'slurpfile', 'rawfile'] },
  // No -o/--output and no --compress-program.
  sort: { short: 'bdfgiMhnRrsuVcCz', shortVal: 'ktS', strict: true,
    long: ['numeric-sort', 'reverse', 'unique', 'ignore-case', 'human-numeric-sort', 'general-numeric-sort', 'version-sort',
      'month-sort', 'random-sort', 'stable', 'check', 'zero-terminated', 'ignore-leading-blanks', 'dictionary-order'],
    longVal: ['key', 'field-separator', 'buffer-size', 'parallel'] },
  cut: { short: 'sz', shortVal: 'bcdf', long: ['only-delimited', 'complement', 'zero-terminated'],
    longVal: ['bytes', 'characters', 'delimiter', 'fields', 'output-delimiter'] },
  tr: { short: 'cCdst', long: ['complement', 'delete', 'squeeze-repeats', 'truncate-set1'] },
  nl: { short: 'p', shortVal: 'bhfvisnwd' },
  ls: { short: 'aAlhtrSdR1FiGnogcuUXv', long: ['all', 'almost-all', 'human-readable', 'reverse', 'recursive', 'directory', 'classify', 'inode'],
    longOpt: ['color', 'time-style', 'sort', 'time', 'format'] },
  stat: { short: 'LftZ', shortVal: 'c', long: ['dereference', 'file-system', 'terse'], longVal: ['format', 'printf'] },
  file: { short: 'bhiLkNz', long: ['brief', 'mime', 'mime-type', 'mime-encoding', 'dereference', 'no-dereference'] },
  du: { short: 'abchsSLkmx', shortVal: 'd', long: ['summarize', 'human-readable', 'apparent-size', 'total', 'all', 'bytes'], longVal: ['max-depth'] },
  diff: { short: 'qsuwbBiNracpt', shortVal: 'UCW',
    long: ['brief', 'report-identical-files', 'ignore-all-space', 'ignore-space-change', 'ignore-blank-lines', 'ignore-case',
      'new-file', 'recursive', 'text', 'side-by-side', 'strip-trailing-cr', 'suppress-common-lines', 'expand-tabs'],
    longOpt: ['color', 'unified', 'context'], longVal: ['label', 'width', 'exclude'] },
  cmp: { short: 'bls', shortVal: 'in', long: ['print-bytes', 'verbose', 'quiet', 'silent'] },
  md5sum: { short: 'bctwz', long: ['binary', 'check', 'text', 'tag', 'quiet', 'status', 'strict', 'warn', 'zero', 'ignore-missing'] },
  sha256sum: { short: 'bctwz', long: ['binary', 'check', 'text', 'tag', 'quiet', 'status', 'strict', 'warn', 'zero', 'ignore-missing'] },
  basename: { short: 'az', shortVal: 's', long: ['multiple', 'zero'], longVal: ['suffix'] },
  dirname: { short: 'z', long: ['zero'] },
  realpath: { short: 'emLPqsz', long: ['canonicalize-existing', 'canonicalize-missing', 'logical', 'physical', 'quiet', 'strip', 'no-symlinks', 'zero'],
    longVal: ['relative-to', 'relative-base'] },
  readlink: { short: 'femnqsvz', long: ['canonicalize', 'canonicalize-existing', 'canonicalize-missing', 'no-newline', 'quiet', 'silent', 'verbose', 'zero'] },
  date: { short: 'uR', shortVal: 'drf', extra: /^-I(?:date|hours|minutes|seconds|ns)?$/, long: ['utc', 'universal', 'rfc-email'],
    longVal: ['date', 'reference', 'file'], longOpt: ['iso-8601', 'rfc-3339'] },
  cd: { short: 'LP' }, pwd: { short: 'LP' },
  // Text out or our own tools: their words are data, not options that write.
  echo: null, printf: null, true: null, false: null, test: null, '[': null,
  'hive-archive': null, 'hive-send': null, 'hive-ack': null, 'hive-card': null,
  git: GIT_GLOBAL
};

/** Why one simple command may not run in a line naming memory.md, or null when it may. */
function commandRefusal(c: SimpleCommand): string | null {
  const words = c.words;
  // An assignment can export a program to run (GIT_EXTERNAL_DIFF=, RIPGREP_CONFIG_PATH=, PAGER=).
  if (words.length && !words[0].dynamic && /^[A-Za-z_][A-Za-z0-9_]*\+?=/.test(words[0].text)) return 'a variable assignment';
  const head = words[0];
  if (head && head.dynamic) return 'a command name that is not literal';
  const name = head ? basename(head.text) : '';
  if (head && !Object.prototype.hasOwnProperty.call(READERS, name)) return name + ' is not a read-only command';
  for (const r of c.redirects) {
    if (!WRITES.has(r.op)) continue;
    if (r.op === '>>' && (name === 'echo' || name === 'printf')) continue;
    if (r.dynamic || namesMemoryWord({ text: r.target, dynamic: r.dynamic })) return 'a ' + r.op + ' redirect onto memory.md or a computed path';
  }
  const spec = head ? READERS[name] : null;
  if (!spec) return null;
  if (name === 'git') {
    const g = parseOptions('git', words.slice(1), spec, true);
    if ('refused' in g) return g.refused;
    const sub = g.rest[0];
    if (!sub || sub.dynamic || !Object.prototype.hasOwnProperty.call(GIT, sub.text)) return 'a git subcommand that can rewrite files';
    const p = parseOptions('git ' + sub.text, g.rest.slice(1), GIT[sub.text]);
    return 'refused' in p ? p.refused : null;
  }
  const p = parseOptions(name, words.slice(1), spec);
  if ('refused' in p) return p.refused;
  if (name === 'sed') {
    if (!['n', 'quiet', 'silent'].some(o => p.seen.has(o))) return 'sed without -n';
    const scripts = p.values.filter(([o]) => o === 'e' || o === 'expression').map(([, v]) => v);
    if (!scripts.length) {
      const first = p.operands[0];
      if (first && first.dynamic) return 'a sed script that is not literal';
      scripts.push(first ? first.text : '');
    }
    if (!scripts.every(sedPrintsOnly)) return 'a sed script that does more than print';
  }
  return null;
}

/** Why a command line naming memory.md is refused, or null when it is allowed (or names none). */
export function memoryCommandRefusal(command: string): string | null {
  if (!namesMemory(command)) return null;
  const lexed = lex(command);
  if ('refused' in lexed) return lexed.refused;
  for (const c of lexed.commands) {
    const why = commandRefusal(c);
    if (why) return why;
  }
  return null;
}

/** The refusal text when \`command\` names a memory.md and is not plainly a read or an append, else null. */
export function memoryInPlaceEditDeny(command: string): string | null {
  return memoryCommandRefusal(command) ? MEMORY_EDIT_DENY : null;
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
