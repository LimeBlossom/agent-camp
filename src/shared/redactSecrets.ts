/**
 * The one redaction rule for every text Camp logs, stores or sends on: handoff notes, evidence files, snip
 * context, helper errors and the tool labels the phone shows. Pure, because the renderer's bundle imports it.
 *
 * It matches credential shapes (provider key prefixes, JWTs, PEM keys, auth headers, URL passwords) and the value
 * of a sensitively named key or flag, not entropy, so commit hashes, ids and paths survive. Hiding a non-secret is
 * acceptable; leaking a real secret is not.
 */

const REDACTED = '[redacted]';

/** The key parts that make a token name a count of tokens, not a credential. */
const COUNT_PART = 'limit|count|budget|max';

/** How far a key name runs past its secret word. Bounded so a long line is read in linear time. */
const NAME_RUN = 64;

const SECRET_WORD = '(?:api[_-]?key|access[_-]?key|private[_-]?key|secret|token|password|passwd|pwd|credential)';

// A sensitive name, its own closing quote if it has one (`"`, `'`, or `\\"` inside a JSON string), the separator,
// then an opening quote or a bare value.
const SECRET_ASSIGNMENT = new RegExp(
  `${SECRET_WORD}(?:[\\w-]|\\.(?=[\\w-])){0,${NAME_RUN}}`
  + `(\\\\*["'])?(\\s*[:=]\\s*)(?:(\\\\*)(["'])|((?:[^\\s"&]|&(?![\\w.%-]{1,${NAME_RUN}}=))+))`,
  'gi'
);

// `--api-key value`, `--secret-key value`: a flag naming a secret. A name that goes on to count tokens
// (--max-tokens, --token-limit) or that negates (--no-credential-check) carries no credential.
// The empty group stands where an assignment has its key quote.
const SECRET_FLAG = new RegExp(
  `(?<![\\w-])--?[\\w-]{0,${NAME_RUN}}?${SECRET_WORD}(?:(?<!token)s)?`
  + `(?:(?!(?<=token)s)(?![_-]?(?:${COUNT_PART})(?![a-z]))(?<!--no-[\\w-]{0,${NAME_RUN}})[\\w.-]{1,${NAME_RUN}})?`
  + `(?![\\w.-])((?!))?(\\s+)(?:(\\\\*)(["'])|(?!-)([^\\s"]+))`,
  'gi'
);

// Where a shape may start: not inside a word, though the n of an escaped newline is no word.
const START = String.raw`(?:(?<![A-Za-z0-9_])|(?<=\\[nrt]))`;

// One Digest parameter, its value bare or quoted (plain, or escaped inside a JSON string).
const DIGEST_PARAM = String.raw`[\w-]+=(?:\\*"[^"\\\r\n]*\\*"|[^\s,"'\\}]+)`;

const SECRET_SHAPES: ReadonlyArray<[RegExp, string]> = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, REDACTED],
  [/\beyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, REDACTED],
  [/(?:sk-ant-[A-Za-z0-9_-]{8,}|xapp-[A-Za-z0-9-]{10,}|github_pat_[A-Za-z0-9_]{20,}|A[KS]IA[0-9A-Z]{16}|AIza[A-Za-z0-9_-]{20,})/g, REDACTED],
  [new RegExp(`${START}(?:sk|gh[pousr]|xox[baprs])[-_][A-Za-z0-9_-]{8,}`, 'g'), REDACTED],
  // A full-length key is hidden whatever it touches (an ANSI colour code, `%3D`). `task-2026…` holds `sk-` too, so
  // that shape also needs the long mixed run a real key has.
  [/(?:gh[pousr]_[A-Za-z0-9]{20,}|xox[baoprs]-[A-Za-z0-9-]{10,})/g, REDACTED],
  [/sk-(?=[A-Za-z0-9_-]{0,64}?(?=[A-Za-z]{0,64}\d)(?=\d{0,64}[A-Za-z])[A-Za-z0-9]{16})[A-Za-z0-9_-]{16,}/g, REDACTED],
  // Digest carries its credential in named parameters, so the rest of the header goes.
  [new RegExp(`(authorization(?:\\\\*["'])?\\s*[:=]\\s*(?:\\\\*["'])?digest\\s+)${DIGEST_PARAM}(?:,\\s*${DIGEST_PARAM})*`, 'gi'), `$1${REDACTED}`],
  // Authorization and Proxy-Authorization, as a header line or a (JSON) key: the scheme stays.
  [/(authorization(?:\\*["'])?\s*[:=]\s*(?:\\*["'])?(?:(?:bearer|basic|token|apikey|bot|digest)\s+)?)(?:[^\s"'\\,&]|,(?=[\w.+/=-]))+/gi, `$1${REDACTED}`],
  // A scheme with no header name. "Bearer token" and "Basic usage" are prose.
  [/\b(bearer\s+)(?!(?:token|auth)s?(?!\w|[-.]\w))(?:[^\s"'\\,]|,(?=[\w.+/=-]))+/gi, `$1${REDACTED}`],
  [/\b([Bb]asic\s+)(?=[A-Za-z0-9+/]*(?:[0-9+/=]|[a-z][A-Z]))[A-Za-z0-9+/=]{8,}/g, `$1${REDACTED}`],
  // user:password@ in a URL.
  [new RegExp(`(\\b[a-z][a-z0-9+.-]{0,${NAME_RUN}}://[^\\s:@/"']*:)[^\\s@/"']+(?=@)`, 'gi'), `$1${REDACTED}`]
];

/** A number under a key that names a count (`max_tokens=100`, `tokens: 1,200}`) is not a credential. */
const COUNT = /^~?\d+(?:[.,]\d{3})*(?:\.\d+)?[km]?(?=[;:.!?)\]}\\'"]*(?:$|,(?:$|[\w.-]+[=:]|[,)\]}\\])))/i;
const TOKEN_NAME = /^token(?![\w.-]*(?:secret|passw|pwd|key))/i;
const COUNT_KEY_PART = new RegExp(`^(?:${COUNT_PART})s?$`);

const FILE_NAME = /\.(?:[cm]?[jt]sx?|cs|py|go|rs|md|txt|log|json|ya?ml|toml|sh)$/i;

/** Values that are no secret: a literal, bare punctuation (`===`, `{`), or one already hidden. */
const NOT_A_SECRET = /^(?:(?:null|undefined|true|false|none)(?=[,;:.!?)\]}\\'"]*$)|[=>()[\]{}]+$|\[redacted\b)/i;

/**
 * Where the value of a quoted string ends. `depth` is how many backslashes
 * escaped the opening quote: 0 in plain text, 1 inside a JSON string, 3 inside
 * two. The closing quote carries the same, and a quote inside the value more. A
 * string cut off before its close ends with its line.
 */
function quotedValueEnd(s: string, from: number, quote: string, depth: number): number {
  let slashes = 0;
  for (let i = from; i < s.length; i++) {
    const c = s[i];
    if (c === '\\') { slashes++; continue; }
    if (c === '\n' || c === '\r') return i;
    if (c === quote) {
      if (slashes % (2 * depth + 2) === depth) return i - depth;
      // Fewer backslashes than the opening: the enclosing string closed first.
      if (slashes < depth) return i - slashes;
    }
    slashes = 0;
  }
  return s.length;
}

// What can follow a quote that closes a string, and rarely starts a secret.
const AFTER_CLOSING_QUOTE = /^(?:$|[\s)\]}>,;:.|&+$\\"'`])/;

/**
 * Tells whether a quote is already open on the line at `at`, escaped by the same
 * number of backslashes. Calls must move forward, so a line is read only once.
 */
const LETTER_OR_DIGIT = /[a-z0-9]/i;
function openQuoteTracker(s: string): (at: number, quote: string, depth: number) => boolean {
  const open = new Set<string>();
  let next = 0;
  let slashes = 0;
  return (at, quote, depth) => {
    for (; next < at - depth; next++) {
      const c = s[next];
      if (c === '\\') { slashes++; continue; }
      if (c === '\n' || c === '\r') open.clear();
      // An apostrophe inside a word opens nothing.
      else if (c === '"' || (c === "'" && !(LETTER_OR_DIGIT.test(s[next - 1] ?? '') && LETTER_OR_DIGIT.test(s[next + 1] ?? '')))) {
        const key = c + slashes;
        if (!open.delete(key)) open.add(key);
      }
      slashes = 0;
    }
    return open.has(quote + depth);
  };
}

/**
 * Whether the key names a count: plural `tokens`, or a count part (`max_token`, `tokenLimit`). A singular
 * `token` or `bot_token` names a credential, all digits or not. `before` is the key's text ahead of the match.
 */
function namesCount(before: string, name: string): boolean {
  if (!TOKEN_NAME.test(name)) return false;
  if (/^tokens/i.test(name)) return true;
  const key = (/[\w.-]*$/.exec(before)?.[0] ?? '') + name;
  const parts = key.replace(/([a-z\d])([A-Z])/g, '$1_$2').toLowerCase().split(/[^a-z]+/);
  return parts.some((part) => COUNT_KEY_PART.test(part));
}

/** Hide each value `pattern` finds after a sensitive name, leaving the name, separator and quotes. */
function redactValues(s: string, pattern: RegExp): string {
  const re = new RegExp(pattern);
  let out = '';
  let done = 0;
  const isOpen = openQuoteTracker(s);
  for (let m = re.exec(s); m; m = re.exec(s)) {
    const [whole, keyQuote, separator, slashes, quote, bare] = m;
    const name = whole.slice(0, whole.indexOf(separator));
    let start = re.lastIndex;
    let end: number;
    if (bare === undefined) {
      // `"api_key=" file`: the quote closes a mention of the key, no value follows.
      if (keyQuote === undefined && AFTER_CLOSING_QUOTE.test(s.slice(start, start + 1))
        && isOpen(start - 1, quote, slashes.length)) continue;
      end = quotedValueEnd(s, start, quote, slashes.length);
    } else if (keyQuote !== undefined) {
      // A quoted key with a bare value (a JSON number, say) stays; look inside it.
      re.lastIndex -= bare.length;
      continue;
    } else {
      start -= bare.length;
      // Trailing punctuation closes the text around the value; a trailing backslash escapes what follows it.
      end = start + (bare.replace(/(?<![,;)\]}\\'])[,;)\]}\\']+$/, '') || bare).length;
    }
    const value = s.slice(start, end);
    if (!value || NOT_A_SECRET.test(value) || (COUNT.test(value) && namesCount(s.slice(Math.max(0, m.index - NAME_RUN), m.index), name))) continue;
    // PWD and OLDPWD are the shell's working directories; DB_PWD is a password.
    const shellDir = name.startsWith('PWD') && !/\w/.test(s.slice(0, m.index).replace(/OLD$/, '').slice(-1));
    if (shellDir && value.startsWith('/')) continue;
    // `token.ts:42` points into a file.
    if (keyQuote === undefined && separator.includes(':') && FILE_NAME.test(name)) continue;
    out += s.slice(done, start) + REDACTED;
    done = re.lastIndex = end;
  }
  return out + s.slice(done);
}

export function redactSecrets(text: unknown): string {
  if (typeof text !== 'string') return '';
  const shaped = SECRET_SHAPES.reduce((s, [re, to]) => s.replace(re, to), text);
  return redactValues(redactValues(shaped, SECRET_FLAG), SECRET_ASSIGNMENT);
}
