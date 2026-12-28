/**
 * Guards for an agent's memory.md (card 2196). An in-place edit with an empty line number once
 * archived and deleted a whole memory.md, so the PreToolUse hook judges every shell command that
 * names a memory.md or could reach one through a glob. It judges each simple command of the line,
 * substitutions included (card 672): a command that names memory.md, or carries a glob or computed
 * word or redirect target that could resolve to it, must be on a read-only allowlist (cat, head,
 * tail, grep, wc, sed printing without -i, jq without in-place, echo/printf appending with >>,
 * hive-archive, hive-send, plus a few that cannot change a file's content), each with an allowlist
 * of its options. A computed word opens that judging only when it is put together from pieces ($f$g,
 * mem$x): a lone "$f" or $(...) says nothing about the name, so a line with nothing else on it that
 * reaches memory.md passes, whatever the value turns out to be. Quoted * ? [ are literal there, and a
 * word echo or printf only prints (not substituted or piped on) opens nothing.
 * The other commands on the line are left alone, except the ones that act on what they do not spell out: a git subcommand that can
 * rewrite files (the hive repository tracks the memory.md files) outside a literal -C elsewhere,
 * find -delete/-exec, xargs, eval, source and a shell or interpreter fed code from a string or its
 * input, behind a wrapper too. A line the lexer cannot read is refused.
 * The backstop restores the last good copy when a memory.md shrinks to almost nothing between
 * two observations; an intended trim (hive-archive --move, a Write/Edit tool write) moves the copy.
 */
import { existsSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, relative, sep } from 'node:path';

export const MEMORY_EDIT_DENY =
  "Denied by Camp: a shell command naming memory.md may only read it (cat, head, tail, grep, wc, sed -n, jq) or append with echo/printf >>; " +
  'the same holds for a command that could reach it through a glob, variable or $(...). ' +
  'Trim it with \`hive-archive --move "<fixed text>" [--move ...]\` (moves the matching lines to memory-archive.md, ' +
  'refuses an empty or unmatched pattern), or change it with the Edit/Write tools.';

/** The guard id hooks.ts logs on a denial; contextPack counts it like an AGENT_GUARDS id. */
export const MEMORY_GUARD_ID = 'memory-inplace';

/** The commands whose reads of memory.md the guard allows (a subset of its READERS allowlist: the ones that print or filter text). */
export const MEMORY_READ_COMMANDS = ['cat', 'head', 'tail', 'grep', 'egrep', 'fgrep', 'rg', 'wc', 'sed', 'jq', 'sort', 'cut', 'tr', 'nl'] as const;

/** The rule a worker's core carries while this guard fires (see CORE_DENIAL_THRESHOLD). */
export const MEMORY_GUARD_PROMPT_LINE =
  'memory.md: change it with the Edit/Write tools, append with echo/printf >>, trim with hive-archive --move. ' +
  `Shell reads (${MEMORY_READ_COMMANDS.map((c) => (c === 'sed' ? 'sed -n' : c)).join(' ')}) pass, and other commands may share the line; ` +
  'python, sed -i or a redirect that could reach memory.md is denied.';

interface Redirect { op: string; target: string; shape: string; dynamic: boolean; glob: boolean }
/** glob: the word has an unquoted * ? [ or { that bash would expand. shape: the text with each quoted * ? [ blanked. */
interface Word { text: string; shape: string; dynamic: boolean; glob: boolean }
/** heredocs: the bodies fed to this command's stdin. fed: its output goes into another command, by substitution or a pipe. */
interface SimpleCommand { words: Word[]; redirects: Redirect[]; heredocs: string[]; fed: boolean }
type Lexed = { commands: SimpleCommand[] } | { refused: string };

/** Redirects that write their target. */
const WRITES = new Set(['>', '>>', '>|', '&>', '&>>', '>&', '<>']);

/** Words that look like globs to the lexer and are bash syntax. */
const SYNTAX_WORD = /^(?:\[\[?|\]\]?|\{\}?|\})$/;

/** Stands in a word's shape for a quoted wildcard: any character memory.md does not have. */
const LITERAL = '\x01';

/** Words that end a compound command: a pipe after one takes the output of what came before it. */
const CLOSERS = new Set(['}', 'fi', 'done', 'esac']);

/** Reserved words that may stand before a simple command. */
const KEYWORDS = new Set(['if', 'then', 'elif', 'else', 'while', 'until', 'do', '!', '{', '}', 'time', 'fi', 'done', 'esac']);

export const commandWords = (words: Word[]): Word[] => {
  let i = 0;
  while (i < words.length && !words[i].dynamic && KEYWORDS.has(words[i].text)) i++;
  return words.slice(i);
};

const ANSI_C: Record<string, string> = { a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v', '\\': '\\', "'": "'", '"': '"', '?': '?' };
const MAX_CODE_POINT = 0x10ffff;
/** \cX is the control character X stands for: its low five bits. */
const CONTROL_BITS = 0x1f;
/** \c? is DEL, not the control bits of '?'. */
const DEL = 0x7f;
/** \nnn and \x{...} name one byte: bash drops the higher bits. */
const BYTE_BITS = 0xff;

/** The text bash makes of a $'...' body. A NUL ends it; an escape bash does not know keeps its backslash. */
export function ansiC(body: string): string {
  // \x{...} takes any number of digits and its '}' is optional; \c\\ takes both backslashes.
  const escape = /\\(?:x\{([0-9A-Fa-f]*)\}?|x([0-9A-Fa-f]{1,2})|u([0-9A-Fa-f]{1,4})|U([0-9A-Fa-f]{1,8})|([0-7]{1,3})|c(\\\\|[\s\S])|([\s\S]))/g;
  return body.replace(escape, (all: string, braced?: string, x?: string, u?: string, wide?: string, octal?: string, control?: string, other?: string) => {
    if (control !== undefined) return String.fromCharCode(control === '?' ? DEL : control.charCodeAt(0) & CONTROL_BITS);
    if (other !== undefined) return Object.prototype.hasOwnProperty.call(ANSI_C, other) ? ANSI_C[other] : all;
    // The last two hex digits are the low byte, however many came before them.
    const code = braced !== undefined ? parseInt(braced.slice(-2) || '0', 16)
      : octal !== undefined ? parseInt(octal, 8) & BYTE_BITS
        : parseInt((x ?? u ?? wide) as string, 16);
    return code <= MAX_CODE_POINT ? String.fromCodePoint(code) : '';
  }).split('\0')[0];
}

/** The index of the ')' closing the parenthesis pair that opens before s[from], counting nested pairs; -1 when none. */
function closingParen(s: string, from: number): number {
  let depth = 0;
  for (let k = from; k < s.length; k++) {
    if (s[k] === '(') depth++;
    else if (s[k] === ')') { if (depth === 0) return k; depth--; }
  }
  return -1;
}

/**
 * Simple commands with their words (quotes removed), redirects and heredoc bodies, or the reason
 * the line cannot be read. The commands inside $(...), backticks and <(...) are commands of the
 * line too, and the word that held one reads as computed.
 */
export function lex(s: string): Lexed {
  const commands: SimpleCommand[] = [];
  const end = lexInto(s, 0, commands, false, false);
  return typeof end === 'number' ? { commands } : end;
}

/**
 * Lex from s[start] into commands. nested: stop at the ')' that closes a substitution and return its
 * index. substituted: these commands are the body of one, so their output is used.
 */
function lexInto(s: string, start: number, commands: SimpleCommand[], nested: boolean, substituted: boolean): number | { refused: string } {
  const empty = (): SimpleCommand => ({ words: [], redirects: [], heredocs: [], fed: substituted });
  let cmd = empty();
  let cur = '';
  /** Where cur holds a quoted * ? or [. */
  let quotedWild: number[] = [];
  /** Add quoted text to the word: bash never reads its * ? [ as wildcards. */
  const literal = (text: string): void => {
    for (let k = 0; k < text.length; k++) if ('*?['.includes(text[k])) quotedWild.push(cur.length + k);
    cur += text;
  };
  const shape = (): string => {
    const out = cur.split('');
    for (const at of quotedWild) out[at] = LITERAL;
    return out.join('');
  };
  let has = false;
  let dynamic = false;
  let glob = false;
  let parens = 0;
  let cases = 0;
  let pattern = false;
  // [[, ]], case, in and esac are syntax only unquoted: a quoted one is an ordinary word.
  let quoted = false;
  let testing = false;
  const heredocs: { delim: string; strip: boolean; quoted: boolean; cmd: SimpleCommand }[] = [];
  let pendingOp: string | null = null;
  const pushWord = (): void => {
    if (!has) return;
    if (pendingOp) {
      // >&1, >&-: a descriptor copy, not a file.
      if (!(pendingOp === '>&' && /^(?:\d+-?|-)$/.test(cur))) cmd.redirects.push({ op: pendingOp, target: cur, shape: shape(), dynamic, glob });
      pendingOp = null;
    } else {
      const syntax = SYNTAX_WORD.test(cur);
      cmd.words.push({ text: cur, shape: shape(), dynamic: dynamic && !syntax, glob: glob && !syntax });
      const own = commandWords(cmd.words);
      const head = own[0]?.text;
      if (!quoted) {
        if (cur === '[[' && own.length === 1) testing = true;
        else if (cur === ']]') testing = false;
        else if (cur === 'in' && head === 'case') { cases++; pattern = true; }
        else if (cur === 'esac' && cases > 0 && !head) cases--;
      }
    }
    cur = ''; quotedWild = []; has = false; dynamic = false; glob = false; quoted = false;
  };
  const endCommand = (): string | null => {
    if (pendingOp && !has) return 'a redirect with no target';
    pushWord();
    if (cmd.words.length || cmd.redirects.length) commands.push(cmd);
    cmd = empty();
    testing = false;
    return null;
  };
  const startOp = (op: string): void => {
    // 2>file: the digits are the descriptor, not a word.
    if (has && !dynamic && /^\d+$/.test(cur) && !pendingOp) { cur = ''; has = false; glob = false; }
    pushWord();
    pendingOp = op;
  };
  /** A substitution whose body starts at s[from]: lex it, return the index of its ')'. */
  const substitute = (from: number): number | { refused: string } => lexInto(s, from, commands, true, true);
  /** s[i] is a '$' or a backtick: add it to the current word and return the last index it took. */
  const expansion = (i: number, inQuotes: boolean): number | { refused: string } => {
    const n = s[i + 1];
    has = true;
    if (s[i] === '\x60') {
      let j = i + 1;
      let body = '';
      for (; j < s.length && s[j] !== '\x60'; j++) body += s[j] === '\\' && j + 1 < s.length ? s[++j] : s[j];
      if (j >= s.length) return { refused: 'an unterminated backtick' };
      const inner = lexInto(body, 0, commands, false, true);
      if (typeof inner !== 'number') return inner;
      cur += '$()'; dynamic = true;
      return j;
    }
    if (n === '(' && s[i + 2] === '(') {
      const close = closingParen(s, i + 3);
      if (close >= 0 && s[close + 1] === ')') {
      // Arithmetic is a number; only the substitutions inside it run.
      if (s.slice(i + 3, close).includes('\x60')) return { refused: 'a backtick in arithmetic' };
      for (const m of s.slice(i + 3, close).matchAll(/\$\((?!\()/g)) {
        const inner = substitute(i + 3 + m.index + 2);
        if (typeof inner !== 'number') return inner;
      }
      cur += '0';
      return close + 1;
    }
    }
    if (n === '(') {
      const close = substitute(i + 2);
      if (typeof close !== 'number') return close;
      cur += '$()'; dynamic = true;
      return close;
    }
    dynamic = true;
    if (n === "'" && !inQuotes) {
      // ANSI-C quoting: its escapes can spell any name, so the word carries the text they stand for.
      let j = i + 2;
      while (j < s.length && s[j] !== "'") j += s[j] === '\\' ? 2 : 1;
      if (j >= s.length) return { refused: 'an unterminated quote' };
      literal(ansiC(s.slice(i + 2, j)));
      quoted = true;
      return j;
    }
    if (n === '{' && !inQuotes) {
      let depth = 0;
      for (let j = i + 1; j < s.length; j++) {
        if (s[j] === '{') depth++;
        else if (s[j] === '}' && --depth === 0) {
          const body = s.slice(i, j + 1);
          if (body.includes('\x60')) return { refused: 'a backtick inside \${}' };
          // A substitution inside \${...} runs too.
          for (let k = body.indexOf('$('); k >= 0; k = body.indexOf('$(', k + 1)) {
            const close = substitute(i + k + 2);
            if (typeof close !== 'number') return close;
          }
          cur += body;
          return j;
        }
      }
      return { refused: 'an unterminated \${' };
    }
    // Quoted "$*" and "$?" are still parameters: take the sign with the $, or it reads as quoted text.
    if (inQuotes && (n === '*' || n === '?')) { cur += '$' + n; return i + 1; }
    cur += '$';
    return i;
  };
  for (let i = start; i < s.length; i++) {
    const c = s[i];
    const n = s[i + 1];
    if (pattern) {
      // A case pattern is matched against the subject, never run or expanded against the disk.
      const bad = endCommand();
      if (bad) return { refused: bad };
      if (c === ' ' || c === '\t' || c === '\n') continue;
      if (c === '#') { const nl = s.indexOf('\n', i); i = (nl < 0 ? s.length : nl) - 1; continue; }
      pattern = false;
      if (!/^esac(?![A-Za-z0-9_])/.test(s.slice(i, i + 5))) {
        let j = c === '(' ? i + 1 : i;
        for (; j < s.length && s[j] !== ')'; j++) {
          if (s[j] === '\\') j++;
          else if (s[j] === "'" || s[j] === '"') { const close = s.indexOf(s[j], j + 1); if (close < 0) return { refused: 'an unterminated quote' }; j = close; }
          else if (s[j] === '\x60' || (s[j] === '$' && s[j + 1] === '(')) return { refused: 'a substitution in a case pattern' };
        }
        if (j >= s.length) return { refused: 'a case pattern with no )' };
        i = j;
        continue;
      }
    }
    if (c === "'") {
      const close = s.indexOf("'", i + 1);
      if (close < 0) return { refused: 'an unterminated quote' };
      literal(s.slice(i + 1, close)); has = true; quoted = true; i = close;
      continue;
    }
    if (c === '"') {
      has = true; quoted = true;
      for (i++; ; i++) {
        if (i >= s.length) return { refused: 'an unterminated quote' };
        const d = s[i];
        if (d === '"') break;
        if (d === '\x60' || d === '$') {
          const last = expansion(i, true);
          if (typeof last !== 'number') return last;
          i = last;
          continue;
        }
        if (d === '\\' && i + 1 < s.length) { literal(s[++i]); continue; }
        literal(d);
      }
      continue;
    }
    if (c === '\\') {
      if (n === '\n') { i++; continue; }
      if (i + 1 >= s.length) return { refused: 'a trailing backslash' };
      literal(s[++i]); has = true; quoted = true;
      continue;
    }
    if (c === '\x60' || c === '$') {
      const last = expansion(i, false);
      if (typeof last !== 'number') return last;
      i = last;
      continue;
    }
    if (c === '#' && !has) {
      const nl = s.indexOf('\n', i);
      i = (nl < 0 ? s.length : nl) - 1;
      continue;
    }
    // Inside [[ ]] the operators are words of the test, not separators or redirects.
    if (testing && '|&()<>'.includes(c) && !(cur === ']]' && !quoted)) {
      pushWord();
      continue;
    }
    if ((c === '<' || c === '>') && n === '(') {
      const close = substitute(i + 2);
      if (typeof close !== 'number') return close;
      cur += '$()'; has = true; dynamic = true; i = close;
      continue;
    }
    if (c === '<') {
      if (n === '<') {
        if (s[i + 2] === '<') { startOp('<<<'); i += 2; continue; }
        pushWord();
        let j = i + 2;
        const strip = s[j] === '-';
        if (strip) j++;
        while (s[j] === ' ' || s[j] === '\t') j++;
        let delim = '';
        let quoted = false;
        for (; j < s.length && !/[\s;|&()<>]/.test(s[j]); j++) {
          if (s[j] === "'" || s[j] === '"') {
            const close = s.indexOf(s[j], j + 1);
            if (close < 0) return { refused: 'an unterminated quote' };
            delim += s.slice(j + 1, close); j = close; quoted = true;
          } else if (s[j] === '\\' && j + 1 < s.length) { delim += s[++j]; quoted = true; }
          else delim += s[j];
        }
        if (!delim) return { refused: 'a heredoc with no delimiter' };
        heredocs.push({ delim, strip, quoted, cmd });
        i = j - 1;
        continue;
      }
      startOp(n === '>' ? '<>' : '<');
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
    if (c === '(' && n === '(' && !has) {
      // (( ... )): arithmetic, so its < > are comparisons.
      const close = closingParen(s, i + 2);
      if (close >= 0 && s[close + 1] === ')' && !/memory\.md|\x60|\$\(/.test(s.slice(i + 2, close))) { i = close + 1; continue; }
    }
    if (c === '\n' || c === ';' || c === '|' || c === '&' || c === '(' || c === ')') {
      const ended = cmd;
      const bad = endCommand();
      if (bad) return { refused: bad };
      if (c === '|' && n !== '|' && s[i - 1] !== '|') {
        // After a group or compound command the pipe takes every command in it: mark all so far.
        const group = !ended.words.length || CLOSERS.has(ended.words[0].text);
        for (const fed of group ? commands : [ended]) fed.fed = true;
      }
      if (c === '(') parens++;
      else if (c === ')') {
        if (parens === 0 && nested) return i;
        parens--;
      } else if (c === ';' && (n === ';' || n === '&') && cases > 0) {
        i += n === ';' && s[i + 2] === '&' ? 2 : 1;
        pattern = true;
      } else if (c === '\n') {
        // Heredoc bodies are text for the command's stdin: bash never expands a glob in them.
        for (const h of heredocs.splice(0)) {
          let pos = i + 1;
          const lines: string[] = [];
          while (pos < s.length) {
            const eol = s.indexOf('\n', pos);
            const line = s.slice(pos, eol < 0 ? s.length : eol);
            pos = eol < 0 ? s.length : eol + 1;
            if ((h.strip ? line.replace(/^\t+/, '') : line) === h.delim) break;
            lines.push(line);
          }
          const body = lines.join('\n');
          h.cmd.heredocs.push(body);
          if (!h.quoted) {
            // An unquoted body runs its substitutions.
            for (const m of body.matchAll(/(?<!\\)(?:\$\((?!\()|\x60([^\x60]*)\x60)/g)) {
              const inner = m[1] === undefined ? lexInto(body, m.index + 2, commands, true, true) : lexInto(m[1], 0, commands, false, true);
              if (typeof inner !== 'number') return inner;
            }
          }
          i = pos - 1;
        }
      }
      continue;
    }
    if (c === '*' || c === '?' || c === '[' || c === '{') { dynamic = true; glob = true; }
    cur += c; has = true;
  }
  if (nested) return { refused: 'an unterminated substitution' };
  if (pendingOp && !has) return { refused: 'a redirect with no target' };
  endCommand();
  return s.length;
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

/** A computed word as a glob: a variable or substitution can be anything, a counter or status only a number. */
function asPattern(text: string): string {
  let out = text.replace(/\$\{#[^{}]*\}|\$[?!#$]/g, '0');
  for (let prev = ''; prev !== out;) { prev = out; out = out.replace(/\$\{[^{}]*\}/g, '*'); }
  return out.replace(/\$\(\)|\$[A-Za-z_]\w*|\$[0-9@*-]/g, '*');
}

/** True when the word names memory.md, or is a glob or computed word that could resolve to one (also as the value of an of=, --output= word). */
function reaches(w: { text: string; dynamic: boolean }): boolean {
  if (/memory\.md/.test(w.text)) return true;
  if (!w.dynamic) return false;
  const eq = w.text.indexOf('=');
  return patternMatchesMemory(asPattern(w.text)) || (eq >= 0 && patternMatchesMemory(asPattern(w.text.slice(eq + 1))));
}

const redirectReaches = (r: Redirect): boolean => reaches({ text: r.target, dynamic: r.dynamic });

/**
 * A computed word put together from pieces that could name memory.md: more than one lone variable or
 * substitution. "$tmp" says nothing about the name, so it opens no judging; $f$g and mem$x spell one out.
 */
function assembles(w: { text: string; dynamic: boolean }): boolean {
  if (!w.dynamic) return false;
  if (/memory\.md/.test(w.text)) return true;
  const eq = w.text.indexOf('=');
  return (eq < 0 ? [w.text] : [w.text, w.text.slice(eq + 1)]).some((text) => {
    const pattern = asPattern(text);
    return basename(pattern) !== '*' && patternMatchesMemory(pattern);
  });
}

/** find -name expands its own pattern, quoted or not: what it prints can be handed to a writer. */
function findsMemory(words: Word[]): boolean {
  const own = commandWords(words);
  return !!own[0] && basename(own[0].text) === 'find' && own.some((w, i) => /^-i?name$/.test(w.text) && !!own[i + 1] && patternMatchesMemory(own[i + 1].text));
}

/**
 * The index of the first word the command only prints: the arguments of an echo or printf whose output
 * stays on the terminal or in a file. Every word counts when another command takes that output (a
 * substitution, a pipe) or printf -v assigns it.
 */
function printedFrom(c: SimpleCommand): number {
  const own = commandWords(c.words);
  let at = 0;
  while (at < own.length && ASSIGNMENT.test(own[at].text)) at++;
  const name = own[at] && !own[at].dynamic ? basename(own[at].text) : '';
  const prints = (name === 'echo' || name === 'printf') && !c.fed && !c.redirects.some(r => r.target === '$()')
    && !(name === 'printf' && own[at + 1]?.text.startsWith('-v'));
  return prints ? c.words.length - own.length + at + 1 : c.words.length;
}

/**
 * True when bash could reach a file called memory.md through the command: the text says memory.md
 * (also through quotes or escapes), an unquoted glob or brace word expands to it, or a computed word
 * assembles it. Quoted words, case patterns and heredoc bodies are never glob words. A line the lexer
 * cannot read falls back to scanning its raw words.
 */
function namesMemory(command: string): boolean {
  if (/memory\.md/.test(command) || /memory\.md/.test(command.replace(/['"\\]/g, ''))) return true;
  const lexed = lex(command);
  if ('refused' in lexed) {
    return command.split(/[\s;|&()<>]+/).some(w => {
      const text = w.replace(/['"\\]/g, '');
      return (/[*?[{]/.test(w) && patternMatchesMemory(text)) || assembles({ text, dynamic: text.includes('$') });
    });
  }
  return lexed.commands.some((c) => {
    const printed = printedFrom(c);
    return c.words.some((w, i) => (w.glob && reaches(w)) || (i < printed && assembles({ text: w.shape, dynamic: w.dynamic })))
      || c.redirects.some(r => (r.glob && redirectReaches(r)) || assembles({ text: r.shape, dynamic: r.dynamic }))
      || findsMemory(c.words);
  });
}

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
  short: 'pusRwbaWzN', shortVal: 'UnSG', extra: NUM, strict: true,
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
  ls: { short: 'aAlhtrSdR1FiGnogcuUXvp', long: ['all', 'almost-all', 'human-readable', 'reverse', 'recursive', 'directory', 'classify', 'inode'],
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
  sha1sum: { short: 'bctwz', long: ['binary', 'check', 'text', 'tag', 'quiet', 'status', 'strict', 'warn', 'zero', 'ignore-missing'] },
  sha256sum: { short: 'bctwz', long: ['binary', 'check', 'text', 'tag', 'quiet', 'status', 'strict', 'warn', 'zero', 'ignore-missing'] },
  basename: { short: 'az', shortVal: 's', long: ['multiple', 'zero'], longVal: ['suffix'] },
  dirname: { short: 'z', long: ['zero'] },
  realpath: { short: 'emLPqsz', long: ['canonicalize-existing', 'canonicalize-missing', 'logical', 'physical', 'quiet', 'strip', 'no-symlinks', 'zero'],
    longVal: ['relative-to', 'relative-base'] },
  readlink: { short: 'femnqsvz', long: ['canonicalize', 'canonicalize-existing', 'canonicalize-missing', 'no-newline', 'quiet', 'silent', 'verbose', 'zero'] },
  date: { short: 'uR', shortVal: 'drf', extra: /^-I(?:date|hours|minutes|seconds|ns)?$/, long: ['utc', 'universal', 'rfc-email'],
    longVal: ['date', 'reference', 'file'], longOpt: ['iso-8601', 'rfc-3339'] },
  uniq: { short: 'cdui' }, comm: { short: '123z' },
  cd: { short: 'LP' }, pwd: { short: 'LP' },
  // Cannot change what a file holds.
  mkdir: null, rmdir: null, touch: null, sleep: null, wait: null, kill: null, exit: null, return: null, break: null, continue: null,
  ':': null, read: null, export: null, local: null, declare: null, typeset: null, readonly: null, unset: null, set: null, shift: null,
  shopt: null, type: null, which: null, pgrep: null, ps: null, case: null, '[[': null, seq: null, identify: null, ffprobe: null,
  // Text out or our own tools: their words are data, not options that write.
  echo: null, printf: null, true: null, false: null, test: null, '[': null,
  'hive-archive': null, 'hive-send': null, 'hive-ack': null, 'hive-card': null,
  git: GIT_GLOBAL
};

/** Commands that only print or filter, safe to hand names the guard cannot see (xargs, find -exec). */
const NAME_SAFE = new Set(['cat', 'head', 'tail', 'grep', 'egrep', 'fgrep', 'wc', 'ls', 'stat', 'file', 'du', 'md5sum', 'sha256sum',
  'basename', 'dirname', 'realpath', 'readlink', 'echo', 'jq']);

/** git subcommands that leave the working files alone; any other can rewrite an agent's tracked memory.md. */
const GIT_KEEPS_FILES = new Set(['status', 'diff', 'log', 'show', 'add', 'commit', 'ls-files', 'blame', 'grep', 'rev-parse', 'branch',
  'rev-list', 'merge-base', 'cat-file', 'ls-tree', 'ls-remote', 'for-each-ref', 'show-ref', 'show-branch', 'describe', 'shortlog',
  'remote', 'fetch', 'push', 'config', 'tag', 'check-ignore', 'diff-tree', 'name-rev', 'count-objects', 'var', 'version',
  'symbolic-ref', 'cherry', 'range-diff', 'merge-tree', 'reflog', 'hash-object', 'archive']);
/** Subcommands that keep the files only with these first arguments. */
const GIT_KEEPS_FILES_WITH: Record<string, string[]> = { worktree: ['list', 'add', 'prune'], stash: ['list', 'show'] };

/** A variable that makes a later command run another program or work on another tree. */
const PROGRAM_ENV = /^(?:GIT_(?:EXTERNAL_DIFF|DIR|WORK_TREE|CONFIG\w*|EXEC_PATH|SSH\w*|\w*EDITOR|PAGER|INDEX_FILE)|\w*PAGER|RIPGREP_CONFIG_PATH|BASH_ENV|LD_\w+)$/;
const ASSIGNMENT = /^([A-Za-z_]\w*)(?:\[[^\]]*\])?\+?=([\s\S]*)$/;

function assignmentRefusal(w: Word): string | null {
  const m = ASSIGNMENT.exec(w.text);
  if (!m) return null;
  const [, name, value] = m;
  if (PROGRAM_ENV.test(name) && value !== '' && value !== 'cat') return 'a variable assignment that changes what a command runs';
  if (/memory\.md/.test(value) || (w.glob && reaches({ text: value, dynamic: true }))) return 'a variable assignment naming memory.md';
  return null;
}

/** The command a wrapper runs: timeout, nice, nohup, stdbuf, setsid, command, env and sudo pass their words on. */
function unwrap(words: Word[]): Word[] {
  let rest = words;
  for (;;) {
    const name = rest[0] && !rest[0].dynamic ? basename(rest[0].text) : '';
    if (!['timeout', 'nice', 'nohup', 'stdbuf', 'setsid', 'command', 'env', 'sudo'].includes(name)) return rest;
    // command -v only asks where a program is.
    if (name === 'command' && /^-[vV]/.test(rest[1]?.text ?? '')) return [];
    let i = 1;
    while (i < rest.length && (rest[i].text.startsWith('-') || ASSIGNMENT.test(rest[i].text))) i += /^-[nskug]$/.test(rest[i].text) ? 2 : 1;
    if (name === 'timeout') i++;
    rest = rest.slice(i);
  }
}

/** True when every -C is literal and the folder git then runs in exists outside the hive, under either spelling of its path. */
function outsideHive(dirs: Word[], hiveRoot: string | undefined): boolean {
  if (!hiveRoot || !dirs.length) return false;
  let at = '';
  for (const d of dirs) {
    if (d.dynamic) return false;
    const t = d.text.startsWith('~/') ? join(homedir(), d.text.slice(2)) : d.text;
    if (isAbsolute(t)) at = t;
    else if (at) at = at + sep + t;
    else return false;
  }
  try {
    const within = relative(realpathSync.native(hiveRoot), realpathSync.native(at));
    return within === '..' || within.startsWith('..' + sep) || isAbsolute(within);
  } catch { return false; }
}

/** git: a subcommand that can rewrite files runs only outside the hive; one that names memory.md takes only allowlisted options. */
function gitRefusal(words: Word[], touches: boolean, literal: boolean, hiveRoot: string | undefined): string | null {
  const dirs: Word[] = [];
  let i = 1;
  let elsewhere = false;
  for (; i < words.length && words[i].text.startsWith('-'); i++) {
    const t = words[i].text;
    if (t === '-C' && words[i + 1]) dirs.push(words[++i]);
    else if (t === '-c') i++;
    else if (/^--(?:git-dir|work-tree)/.test(t)) { elsewhere = true; if (!t.includes('=')) i++; }
  }
  const sub = words[i];
  if (!sub) return null;
  if (sub.dynamic) return 'a git subcommand that is not literal';
  const args = words.slice(i + 1);
  const keeps = GIT_KEEPS_FILES.has(sub.text) || (GIT_KEEPS_FILES_WITH[sub.text]?.includes(args[0]?.text ?? '') ?? false);
  const outputs = args.some(w => /^(?:-o|--output)/.test(w.text) && touches);
  if (!keeps) {
    return !elsewhere && !outputs && outsideHive(dirs, hiveRoot) ? null
      : 'git ' + sub.text + ' can rewrite files (in another repository, run it with a literal git -C <path outside the hive>)';
  }
  if (!touches) return null;
  const spec = Object.prototype.hasOwnProperty.call(GIT, sub.text) ? GIT[sub.text] : null;
  if (!spec) return outputs ? 'git ' + sub.text + ' with an output file' : null;
  const g = parseOptions('git', words.slice(1, i + 1), { ...GIT_GLOBAL, strict: literal }, true);
  if ('refused' in g) return g.refused;
  const p = parseOptions('git ' + sub.text, args, { ...spec, strict: literal });
  return 'refused' in p ? p.refused : null;
}

/**
 * find acts only through these words. A -name that rules memory.md out, standing before the action and
 * not widened by -o or !, narrows the names find hands over; the words the line spells out are still judged.
 */
function findRefusal(words: Word[], hiveRoot: string | undefined): string | null {
  const widened = words.some(w => ['-o', '-or', '!', '-not', ','].includes(w.text));
  let narrowed = false;
  for (let i = 1; i < words.length; i++) {
    const t = words[i].text;
    const value = words[i + 1];
    if (t === '-name' && value) {
      if (!widened && !patternMatchesMemory(value.dynamic ? asPattern(value.text) : value.text)) narrowed = true;
      i++;
    } else if (t === '-delete') {
      if (!narrowed) return 'find -delete';
    } else if (['-fprint', '-fprint0', '-fprintf', '-fls'].includes(t)) {
      if (!narrowed || !value || reaches(value)) return 'find ' + t;
      i++;
    } else if (['-exec', '-execdir', '-ok', '-okdir'].includes(t)) {
      let end = i + 1;
      while (end < words.length && words[end].text !== ';' && words[end].text !== '+') end++;
      const run = words.slice(i + 1, end);
      if (!narrowed) {
        if (!NAME_SAFE.has(basename(run[0]?.text ?? ''))) return 'find ' + t + ' running a command that is not read-only';
      } else {
        // {} is a name that cannot be a memory.md; the rest of the command is judged like any other.
        const why = commandRefusal({ words: run.map(w => ({ ...w, text: w.text.replace(/\{\}/g, 'found') })), redirects: [], heredocs: [], fed: false }, hiveRoot);
        if (why) return 'find ' + t + ' running ' + why;
      }
      i = end;
    }
  }
  return null;
}

/** A device that is the command's own input. */
const STDIN_PATH = /^(?:-|\/dev\/stdin|\/dev\/fd\/0|\/proc\/self\/fd\/0)$/;

/** An interpreter's options: code puts the program on the line, value eats the next word, info runs nothing. */
interface Interpreter { code: RegExp; value: RegExp; info: RegExp }
const INTERPRETERS: Record<string, Interpreter> = {
  python: { code: /^-[bBdEhiIOPqRsSuvx]*[cm]/, value: /^-[WX]$/, info: /^(?:-V+|--version|-h|--help)$/ },
  node: { code: /^(?:-e|-p|-pe|--eval|--print|--test)(?:=|$)/, value: /^(?:-r|--require|--import|--loader)$/, info: /^(?:-v|--version|-h|--help)$/ },
  perl: { code: /^-[wWnplaspt0]*[eE]/, value: /^-I$/, info: /^(?:-v|--version|-h|--help|-V)$/ },
  ruby: { code: /^-[wWnplas]*e/, value: /^-[Ir]$/, info: /^(?:-v|--version|-h|--help)$/ }
};

/** True when the interpreter takes its program from its input: no script, no code on the line. */
function interpretsInput(spec: Interpreter, args: Word[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const t = args[i].text;
    if (STDIN_PATH.test(t)) return true;
    if (!t.startsWith('-')) return false;
    if (spec.code.test(t) || spec.info.test(t)) return false;
    if (spec.value.test(t)) i++;
  }
  return true;
}

/** How a shell gets code the line does not run as its own commands, or null when it runs a script file. */
function shellCode(args: Word[]): string | null {
  let i = 0;
  for (; i < args.length && /^[-+]./.test(args[i].text) && args[i].text !== '--'; i++) {
    const t = args[i].text;
    if (t === '--version' || t === '--help') return null;
    if (t === '--rcfile' || t === '--init-file') i++;
    if (t.startsWith('--')) continue;
    if (t.includes('c')) return 'a string';
    if (t.startsWith('-') && t.includes('s')) return 'its input';
    i += t.match(/[oO]/g)?.length ?? 0;
  }
  if (args[i]?.text === '--') i++;
  return !args[i] || STDIN_PATH.test(args[i].text) ? 'its input' : null;
}

/** Commands that take their names or code from somewhere the guard cannot see, refused wherever they stand in the line. */
function hiddenInputRefusal(name: string, words: Word[], c: SimpleCommand): string | null {
  const args = words.slice(1);
  if (['parallel', 'eval', 'source', '.', 'patch', 'ed', 'ex'].includes(name)) return name + ' runs words the guard cannot see';
  if (name === 'xargs') {
    let i = 0;
    while (i < args.length && args[i].text.startsWith('-')) i += /^-[nPILdasE]$/.test(args[i].text) ? 2 : 1;
    return !args[i] || NAME_SAFE.has(basename(args[i].text)) ? null : 'xargs handing names to a command that is not read-only';
  }
  if (/^(?:bash|sh|zsh|dash)$/.test(name)) {
    const from = shellCode(args);
    return from ? name + ' running code from ' + from : null;
  }
  const language = /^python[\d.]*$/.test(name) ? 'python' : name;
  if (Object.prototype.hasOwnProperty.call(INTERPRETERS, language)) {
    // A heredoc or a < file is code the line shows; a pipe or a terminal is not.
    const shown = c.heredocs.length || c.redirects.some(r => r.op === '<' || r.op === '<<<');
    return !shown && interpretsInput(INTERPRETERS[language], args) ? name + ' running code from its input' : null;
  }
  return null;
}

/** A program that acts on names or code it does not spell out, as a word of the command that runs it. */
const RUN_PROGRAM = /^(?:(?:\/usr)?(?:\/local)?\/s?bin\/)?(git|find|xargs|parallel|eval|source|bash|sh|zsh|dash|python[\d.]*|node|perl|ruby)$/;

/**
 * A command that is not on the read-only list may be a wrapper (env, timeout, flock, ionice, exec),
 * so each such program it names is judged as if it ran. No wrapper's options are parsed.
 */
function wrappedRefusal(words: Word[], c: SimpleCommand, touches: boolean, literal: boolean, hiveRoot: string | undefined): string | null {
  const head = words[0] ? basename(words[0].text) : '';
  if (!head || Object.prototype.hasOwnProperty.call(READERS, head) || RUN_PROGRAM.test(head)) return null;
  if (head === 'command' && /^-[vV]/.test(words[1]?.text ?? '')) return null;
  // A command handed over as one string cannot be judged.
  if (head === 'env' && words.some(w => /^(?:-S|--split-string)/.test(w.text))) return 'env running a string';
  if (/^(?:flock|su|runuser|script)$/.test(head) && words.some(w => /^(?:-[a-z]*c$|--command)/.test(w.text))) return head + ' running a string';
  for (let i = 1; i < words.length; i++) {
    const dot = words[i].text === '.' && /^(?:builtin|command)$/.test(words[i - 1].text);
    const name = dot ? '.' : RUN_PROGRAM.exec(words[i].text)?.[1];
    if (!name) continue;
    // env assignments standing between the wrapper and the program reach it.
    for (const w of words.slice(1, i)) {
      const why = assignmentRefusal(w);
      if (why) return why;
    }
    const run = words.slice(i);
    const why = name === 'git' ? gitRefusal(run, touches, literal, hiveRoot)
      : name === 'find' ? findRefusal(run, hiveRoot)
        : hiddenInputRefusal(name, run, c);
    if (why) return why;
  }
  return null;
}

/**
 * Why one simple command may not run in a line naming memory.md, or null when it may. A command
 * whose words, redirects and heredoc cannot reach a memory.md is left alone, unless it can act on
 * names or files it does not spell out (git, find, xargs, a shell reading a string).
 */
function commandRefusal(c: SimpleCommand, hiveRoot: string | undefined): string | null {
  let words = commandWords(c.words);
  const bound = ['for', 'select'].includes(words[0]?.text ?? '') ? words.splice(0) : [];
  let a = 0;
  while (a < words.length && ASSIGNMENT.test(words[a].text)) a++;
  const assignments = words.slice(0, a);
  if (/^(?:export|declare|typeset|local|readonly)$/.test(words[a]?.text ?? '')) assignments.push(...words.slice(a + 1));
  for (const w of assignments) {
    const why = assignmentRefusal(w);
    if (why) return why;
  }
  words = words.slice(a);
  const spelled = words;
  // A wrapper in front of a command that spells out memory.md stays refused; in front of a glob it is looked through.
  if (!c.words.some(w => /memory\.md/.test(w.text))) words = unwrap(words);
  const head = words[0];
  const name = head ? basename(head.text) : '';
  for (const r of c.redirects) {
    if (!WRITES.has(r.op) || (r.op === '>>' && (name === 'echo' || name === 'printf'))) continue;
    if (redirectReaches(r)) return 'a ' + r.op + ' redirect that can write memory.md';
  }
  if (!head || bound.length) return null;
  const literal = c.words.some(w => /memory\.md/.test(w.text)) || c.redirects.some(r => /memory\.md/.test(r.target))
    || c.heredocs.some(h => /memory\.md/.test(h));
  const touches = literal || c.words.some(reaches) || c.redirects.some(redirectReaches);
  const wrapped = wrappedRefusal(spelled, c, touches, literal, hiveRoot);
  if (wrapped) return wrapped;
  if (name === 'git') return gitRefusal(words, touches, literal, hiveRoot);
  if (name === 'find') return findRefusal(words, hiveRoot);
  const hidden = hiddenInputRefusal(name, words, c);
  if (hidden) return hidden;
  if (name === 'xargs' || !touches) return null;
  if (head.dynamic && reaches(head)) return 'a command name that is not literal';
  if (!Object.prototype.hasOwnProperty.call(READERS, name)) return name + ' is not a read-only command';
  const spec = READERS[name];
  if (!spec) return null;
  // A computed word can become an option only where it can turn a read of a named memory.md into an edit.
  const p = parseOptions(name, words.slice(1), { ...spec, strict: spec.strict && literal });
  if ('refused' in p) return p.refused;
  if (name === 'uniq' && p.operands.length > 1) return 'uniq with an output file';
  if (name === 'sed') {
    if (!['n', 'quiet', 'silent'].some(o => p.seen.has(o))) return 'sed without -n';
    const scripts = p.values.filter(([o]) => o === 'e' || o === 'expression').map(([, v]) => v);
    if (!scripts.length) {
      const first = p.operands[0];
      if (first && first.dynamic && literal) return 'a sed script that is not literal';
      scripts.push(first ? first.text : '');
    }
    // A computed line number, where no memory.md is named.
    const read = literal ? scripts : scripts.map(v => v.replace(/\$\(\)|\$\{[^{}]*\}|\$[A-Za-z_]\w*|\$0|0(?=\))/g, '1'));
    if (!read.every(sedPrintsOnly)) return 'a sed script that does more than print';
  }
  return null;
}

const REFUSED_PART_CHARS = 160;

/** The command as the refusal quotes it. */
function commandText(c: SimpleCommand): string {
  const text = [...commandWords(c.words).map(w => w.text), ...c.redirects.map(r => r.op + ' ' + r.target)].join(' ').replace(/\s+/g, ' ');
  return text.length > REFUSED_PART_CHARS ? text.slice(0, REFUSED_PART_CHARS) + '...' : text;
}

/**
 * Why a command line naming memory.md is refused, or null when it is allowed (or names none).
 * hiveRoot: the hive whose git repository tracks the agents' memory.md files.
 */
export function memoryCommandRefusal(command: string, hiveRoot?: string): string | null {
  if (!namesMemory(command)) return null;
  const lexed = lex(command);
  if ('refused' in lexed) return lexed.refused;
  for (const c of lexed.commands) {
    const why = commandRefusal(c, hiveRoot);
    if (why) return why + ': \x60' + commandText(c) + '\x60';
  }
  return null;
}

/** The refusal text when \x60command\x60 could change a memory.md, naming the refused part, else null. */
export function memoryInPlaceEditDeny(command: string, hiveRoot?: string): string | null {
  const why = memoryCommandRefusal(command, hiveRoot);
  return why ? MEMORY_EDIT_DENY + ' Refused: ' + why : null;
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
