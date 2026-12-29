// Reads player-facing strings out of one side of a diff hunk: C#, Rust, Unity YAML and string tables. Which files
// reach the player is decided in playerTextInspiration.ts; this file only knows what a string on screen looks like.

/** One line of a hunk side. `changed` is false for a context line, which is read only to understand its neighbors. */
export interface HunkLine { text: string; changed: boolean }

const WORDY = /[A-Za-z]{3}/;
const RICH_TEXT_TAG = /<[^<>]*>/g;
const FORMAT_HOLE = /\{[^{}]*\}/g;
/** One unspaced token with an inner separator: a table key, an asset path, a snake_case id or a file name. */
const KEY_OR_PATH = /^(?=\S*[._/:]\w)[\w./:-]+$/;

/** True when the string has a word a player would read once tags and {holes} are gone, and is not a key or path. */
export function isWording(s: string): boolean {
  return WORDY.test(s.replace(RICH_TEXT_TAG, ' ').replace(FORMAT_HOLE, ' ')) && !KEY_OR_PATH.test(s);
}

/** Line number of an offset. Offsets must be asked for in increasing order. */
function lineCounter(src: string): (offset: number) => number {
  let line = 0;
  let at = 0;
  return (offset) => {
    for (; at < offset; at++) if (src[at] === '\n') line++;
    return line;
  };
}

const joined = (lines: readonly HunkLine[]): string => lines.map((l) => l.text).join('\n');
const anyChanged = (lines: readonly HunkLine[], first: number, last: number): boolean => lines.slice(first, last + 1).some((l) => l.changed);

// --- C# and Rust -------------------------------------------------------------------------------------------------

interface Literal { value: string; length: number; first: number; last: number }
/** `mask` has the length of the source, with comments blanked and every literal filled with quote marks. */
interface Lexed { mask: string; literals: Map<number, Literal> }

const COMMENT_OR_CHAR = [
  String.raw`\/\/[^\n]*`,
  String.raw`\/\*[\s\S]*?(?:\*\/|(?![\s\S]))`,
  String.raw`^[ \t]*\*(?=[\s\/])[^\n]*`,
  String.raw`'(?:\\.[^'\n]{0,8}|[^\\'\n])'`
];
/** The four C# string forms, each capturing its content: raw, $"", @"" and plain. A plain one ends with its line. */
const STRINGS = [
  String.raw`\$*"""([\s\S]*?)"""`,
  String.raw`\$"((?:[^"\\\n{]|\\.|\{\{|\{(?:[^"{}\n]|"[^"\n]*")*\})*)"`,
  String.raw`\$?@\$?"((?:[^"]|"")*)"`,
  String.raw`\$?"((?:[^"\\\n]|\\[\s\S])*)(?:"|$)`
];
/** The two Rust string forms. Both run over line ends; a raw one has no escapes, with or without hashes. */
const RUST_STRINGS = [
  String.raw`(?<!\w)[bc]?r(?<hashes>#*)"(?<raw>[\s\S]*?)(?<rawEnd>"\k<hashes>|(?![\s\S]))`,
  String.raw`"(?<plain>(?:[^"\\]|\\[\s\S])*)(?<plainEnd>"|(?![\s\S]))`
];
const CS_TOKEN = new RegExp([...COMMENT_OR_CHAR, ...STRINGS].join('|'), 'gm');
const RS_TOKEN = new RegExp([...COMMENT_OR_CHAR, ...RUST_STRINGS].join('|'), 'gm');

/** A literal's place in the source, and whether its opening and closing quotes are in the source. */
interface Quoted { start: number; end: number; opened: boolean; closed: boolean }

/** Lexes src from offset from. With rust, strings run over line ends and each literal's quotes are noted. */
function lexFrom(src: string, from: number, rust: boolean, literals: Map<number, Literal>, quoted: Quoted[], lineOf: (offset: number) => number): string {
  const token = rust ? RS_TOKEN : CS_TOKEN;
  return src.slice(from).replace(token, (m: string, ...args: unknown[]) => {
    const named = typeof args[args.length - 1] === 'object' ? args.pop() as Record<string, string | undefined> : {};
    args.pop(); // the whole source
    const start = from + (args.pop() as number);
    const value = rust ? named.raw ?? named.plain : (args as Array<string | undefined>).find((g) => g !== undefined);
    if (value === undefined) return m.replace(/[^\n]/g, ' ');
    literals.set(start, { value, length: m.length, first: lineOf(start), last: lineOf(start + m.length) });
    quoted.push({ start, end: start + m.length, opened: true, closed: (named.rawEnd ?? named.plainEnd ?? '"') !== '' });
    return m.replace(/[^\n]/g, '"');
  });
}

/** The rest of a string the hunk starts inside, with its closing quote. */
const CUT_STRING = /^(?:[^"\\]|\\[\s\S])*"/;
/** The same for a raw string with hashes, which a bare quote does not close. */
const CUT_RAW_STRING = /^[\s\S]*?"#+/;
const CUT_END = /"#*$/;
/** What code can put before an opening quote: nothing, punctuation that takes a value, or one of these words. */
const OPENS_AFTER = /(?:^|[^\w)\].'"\\]|(?<!\w)(?:return|break|in|if|match|while|else|extern))$/;
/** What code cannot put after a closing quote: another literal, a call, or a word other than these. */
const CLOSES_BEFORE_CODE = /^(?!(?:as|if|fn)(?!\w))["(\w]/;
const STRING_PREFIX = /(?<!\w)[bc]$/;

/** How many quotes of this reading sit where code cannot put them. */
function misplacedQuotes(mask: string, quoted: readonly Quoted[]): number {
  let n = 0;
  for (const q of quoted) {
    if (q.opened && !OPENS_AFTER.test(mask.slice(Math.max(0, q.start - LOOK_BACK), q.start).replace(STRING_PREFIX, '').trimEnd())) n++;
    if (q.closed && CLOSES_BEFORE_CODE.test(mask.slice(q.end, q.end + LOOK_BACK).trimStart())) n++;
  }
  return n;
}

/** A hunk side can start in code, inside a string or inside a raw string, and the readings swap every string with
 *  the code around it. Rust is read as starting in code unless that leaves a quote where code cannot put one and
 *  one of the other two readings leaves none. */
function lex(src: string, rust: boolean): Lexed {
  const read = (cut: string | undefined): Lexed & { misplaced: number } => {
    const literals = new Map<number, Literal>();
    const quoted: Quoted[] = [];
    const lineOf = lineCounter(src);
    const from = cut?.length ?? 0;
    if (cut !== undefined) {
      literals.set(0, { value: cut.replace(CUT_END, ''), length: from, first: 0, last: lineOf(from) });
      quoted.push({ start: 0, end: from, opened: false, closed: true });
    }
    const mask = src.slice(0, from).replace(/[^\n]/g, '"') + lexFrom(src, from, rust, literals, quoted, lineOf);
    return { mask, literals, misplaced: rust ? misplacedQuotes(mask, quoted) : 0 };
  };
  let best = read(undefined);
  if (!rust) return best;
  for (const cutString of [CUT_STRING, CUT_RAW_STRING]) {
    const cut = best.misplaced > 0 ? cutString.exec(src) : null;
    const other = cut ? read(cut[0]) : best;
    if (other.misplaced === 0) best = other;
  }
  return best;
}

/** Calls whose arguments are log text, keys, paths, formats or match values, not wording. */
// GameObject, Renderer, SoftLight, Part, ProfilingSampler and AddRasterRenderPass take an engine object's name.
const NOT_WORDING_CALL = /(?:^|\.)(?:(?:Log|Load|Get|Find)(?:[A-Z]\w*)?|Assert|Bind|ToString|Contains|StartsWith|EndsWith|Equals|(?:Fail|CanRun)(?:[A-Z]\w*)?|\w*Sink|IndexOf|GameObject|Renderer|SoftLight|Part|ProfilingSampler|AddRasterRenderPass|\w*Exception|Console\.(?:(?:Error|Out)\.)?Write(?:Line)?)$/;
const CALLEE = /([\w.]+)\s*(?:<[^<>()]*>\s*)?$/;
/** An attribute whose text only the inspector, the editor menus or the compiler shows. */
const EDITOR_ATTRIBUTE = /\[[^[\]]*(?<!\w)(?:Tooltip|Header|InspectorName|ContextMenu|MenuItem|AddComponentMenu|CreateAssetMenu|FormerlySerializedAs|Obsolete)\s*$/;
const COMPARED = /[=!]=\s*$/;
/** A `...Name` that names something of the engine's (a sorting layer, a scene, a VFX object), not a thing on screen. */
const ENGINE_NAME = String.raw`\w*(?:Layer|Scene|Pass|Texture|Root|Resource|Preset|Quad|Object|Map|Shader|Material|Sprite|Clip|Prefab|Asset|File|Folder|Param|Scenario)Name`;
/** `name = "..."` and `passName: "..."` name an engine object; `iconPath = "..."` is a path, spaces and all. */
const NAMING = new RegExp(String.raw`(?<!\w)(?:(?:name|${ENGINE_NAME}|\w*[Pp]ath)\s*\+?=|passName\s*:)\s*$`);
const INDEXED = /[\w)\]]$/;
/** How far back to look for a callee name or a comparison: longer than any real one, short enough to stay linear. */
const LOOK_BACK = 120;

/** Where a region of player text ends: at the end of one value, at the call's closing bracket, or never. */
type RegionEnd = 'value' | 'call' | 'never';

function collect(code: Lexed, from: number, end: RegionEnd, out: Set<Literal>): void {
  const { mask, literals } = code;
  const before = (i: number): string => mask.slice(Math.max(from, i - LOOK_BACK), i);
  const skipping: boolean[] = [];
  for (let i = from; i < mask.length; i++) {
    const c = mask[i];
    if (c === '"') {
      const lit = literals.get(i);
      if (!lit) continue;
      // NAMING looks past `from`: a setter region starts after the name it was found by.
      if (!skipping.includes(true) && !COMPARED.test(before(i)) && !NAMING.test(mask.slice(Math.max(0, i - LOOK_BACK), i))) out.add(lit);
      i += lit.length - 1;
    } else if (c === '(') skipping.push(NOT_WORDING_CALL.test(CALLEE.exec(before(i))?.[1] ?? '') || EDITOR_ATTRIBUTE.test(before(i)));
    else if (c === '[') skipping.push(INDEXED.test(before(i)));
    else if (c === '{') skipping.push(false);
    else if (c === ')' || c === ']' || c === '}') {
      if (!skipping.length && end !== 'never') return;
      skipping.pop();
    } else if (end === 'value' && !skipping.length && (c === ',' || c === ';')) return;
  }
}

// `go.name = "..."` names a GameObject and `[Tooltip("...")]` is inspector help, so lowercase `name =` and a bare
// Tooltip( call are left out on purpose.
const PASCAL = 'Name|DisplayName|Description|DamageInfo|Title|Label|Tooltip|Popup|Prompt|ControllerPrompt';
const CAMEL = 'displayName|description|damageInfo|title|label|tooltip|prompt|controllerPrompt';
// A name that ends in a setter name sets one too (`WakeDescription`), when it is capitalized: `fileName` is a path.
const SETTER = String.raw`(?!${ENGINE_NAME}(?!\w))(?:[A-Z]\w*)?(?:${PASCAL})`;
const CS_ASSIGNED = new RegExp(String.raw`(?<!\w)(?:${SETTER}|${CAMEL}|(?<=[.{,]\s*)text)(?:\s*\{[^{}]*\})?\s*\+?=(?![=>])`, 'g');
const CS_GETTER = new RegExp(String.raw`(?<!\w)${SETTER}\s*(?:=>|\{\s*get\s*(?:=>|\{\s*return\b))`, 'g');
const CS_NAMED_ARG = new RegExp(String.raw`(?<=[(,]\s*|^[ \t]*)(?:${PASCAL}|${CAMEL}|name):(?!:)`, 'gm');
const CS_TEXT_CALL = /(?<!\w)(?:SetText|new\s+Label)\s*\(/g;
/** A result or validator message. Nothing on screen reads it. */
const CS_MESSAGE = /(?<!\w)Message\s*\+?=(?![=>])/g;
/** A getter that returns an engine object's name, which the sentence rule would otherwise read. */
const CS_ENGINE_GETTER = new RegExp(String.raw`(?<!\w)${ENGINE_NAME}\s*(?:=>|\{\s*get\s*(?:=>|\{\s*return\b))`, 'g');
/** A UI helper that draws a control with its label, such as AddButton("walk", "Walk"). Not AddText: its first string
 *  names the object, and the sentence rule reads the wording. */
const CS_CONTROL_CALL = /(?<!\w)(?:(?:Add|Create)\w*(?:Button|Slider|Field|Title|Label|Header)|(?:MenuUI|GUILayout|GUI)\.(?:Button|Label))\s*\(/g;
/** Two or more words once rich-text tags are gone: on screen wherever it is held, unless a skipped call takes it.
 *  A leading "[Tag]" marks a log line. */
const SENTENCE = /^(?!\[\w+\])[\s\S]*\S\s+\S/;
/** A Logic.cs line counts when it touches text the player reads in any form, a Popup(...) call included. */
const LOGIC_TEXT_LINE = /\b(Description|DamageInfo|Tooltip|DisplayName|Label|Popup)\b/;
/** A Rust call that draws text the player reads. */
const RS_TEXT_CALL = /\b(?:draw_text(?:_ex)?|draw_centered_text|centered_text|text|centred|centered|line|label|caption|title|subtitle|tooltip|message|hint|say|dialogue|show_text|print_text|banner|toast)\s*\(/g;

/** An id in a content table ("pummel", "campfire"): one lowercase word. */
const LOWERCASE_ID = /^[a-z][a-z0-9]*$/;
/** A model, type or object name such as "TowerCrab". */
const CAMEL_ID = /^[A-Za-z][a-z0-9]*(?:[A-Z][a-z0-9]*)+$/;

/** How a code file's literals are read: every one, a content table's (every one but its ids), only those that set
 *  player text, the same plus every sentence and control label (screen), the same plus every sentence and text line
 *  (logic), or those in a Rust text call. */
export type CodeStyle = 'every' | 'catalog' | 'setters' | 'screen' | 'logic' | 'rust';

export function codeText(lines: readonly HunkLine[], style: CodeStyle): string[] {
  const code = lex(joined(lines), style === 'rust');
  const hits = new Set<Literal>();
  const regions = (pattern: RegExp, end: RegionEnd): void => {
    for (const m of code.mask.matchAll(pattern)) collect(code, m.index! + m[0].length, end, hits);
  };
  const wholeLines = (pattern: RegExp, among: Iterable<Literal>): void => {
    const masked = code.mask.split('\n');
    for (const lit of among) if (masked[lit.first].search(pattern) >= 0) hits.add(lit);
  };
  if (style === 'every' || style === 'catalog') collect(code, 0, 'never', hits);
  else if (style === 'rust') { regions(RS_TEXT_CALL, 'call'); wholeLines(RS_TEXT_CALL, code.literals.values()); }
  else {
    for (const p of [CS_ASSIGNED, CS_GETTER, CS_NAMED_ARG]) regions(p, 'value');
    regions(CS_TEXT_CALL, 'call');
    // Through collect(), so a log, comparison or attribute is still left out.
    const all = new Set<Literal>();
    if (style !== 'setters') {
      collect(code, 0, 'never', all);
      const messages = new Set<Literal>();
      for (const p of [CS_MESSAGE, CS_ENGINE_GETTER]) {
        for (const m of code.mask.matchAll(p)) collect(code, m.index! + m[0].length, 'value', messages);
      }
      for (const lit of all) if (!messages.has(lit) && SENTENCE.test(lit.value.replace(RICH_TEXT_TAG, ''))) hits.add(lit);
    }
    if (style === 'logic') wholeLines(LOGIC_TEXT_LINE, all);
    else if (style === 'screen') {
      const labels = new Set<Literal>();
      for (const m of code.mask.matchAll(CS_CONTROL_CALL)) collect(code, m.index! + m[0].length, 'call', labels);
      for (const lit of labels) if (!LOWERCASE_ID.test(lit.value)) hits.add(lit);
    }
  }
  return [...hits]
    .filter((l) => anyChanged(lines, l.first, l.last) && isWording(l.value) && !(style === 'catalog' ? LOWERCASE_ID.test(l.value) : style !== 'every' && style !== 'rust' && CAMEL_ID.test(l.value) && /[a-z]/.test(l.value)))
    .map((l) => l.value);
}

// --- Unity prefabs and scenes ------------------------------------------------------------------------------------

/** A text component's value, or a prefab override of one, with the deeper-indented lines Unity folds long text onto. */
const YAML_TEXT = /^([ \t]*)(?:- )?(?:m_[tT]ext|propertyPath: m_[tT]ext\n[ \t]*value):[ \t]*(.*(?:\n(?:[ \t]*\n)*\1[ \t]+\S.*)*)/gm;

function yamlScalar(raw: string): string {
  const t = raw.trim();
  const unfold = (s: string): string => s.replace(/\s*\n\s*/g, ' ');
  if (t.startsWith("'")) return unfold(t.replace(/^'|'$/g, '')).replace(/''/g, "'");
  if (!t.startsWith('"')) return unfold(t);
  return unfold(t.replace(/^"|"$/g, '').replace(/\\\n[ \t]*/g, ''))
    .replace(/\\(?:u([0-9A-Fa-f]{4})|x([0-9A-Fa-f]{2})|(.))/g, (_m, u?: string, x?: string, ch?: string) =>
      u || x ? String.fromCharCode(parseInt((u || x)!, 16)) : ch === 'n' ? '\n' : ch === 't' ? '\t' : ch === 'r' ? '' : ch!);
}

export function unityYamlText(lines: readonly HunkLine[]): string[] {
  const src = joined(lines);
  const lineOf = lineCounter(src);
  const out: string[] = [];
  for (const m of src.matchAll(YAML_TEXT)) {
    const first = lineOf(m.index!);
    const last = lineOf(m.index! + m[0].length);
    const value = yamlScalar(m[2]);
    if (anyChanged(lines, first, last) && isWording(value)) out.push(value);
  }
  return out;
}

// --- String tables (Key,English,Japanese,Japanese Status) ----------------------------------------------------------

const TABLE_HEADER = /^\uFEFF?"?Key"?,/;
const TABLE_ROW = /^"?[\w./:-]+"?,/;
const ENGLISH_CELL = /^[^,]*,(?:"((?:[^"]|"")*)"?|([^,]*))/;
const quotesOpen = (s: string): boolean => (s.match(/"/g) ?? []).length % 2 === 1;

/** The English cell of each changed row. A Japanese-only edit yields the same English on both sides of the diff. */
export function tableText(lines: readonly HunkLine[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const first = i;
    let row = lines[i].text;
    if (TABLE_HEADER.test(row)) continue;
    const isRow = TABLE_ROW.test(row);
    while (isRow && quotesOpen(row) && i + 1 < lines.length) row += `\n${lines[++i].text}`;
    // A line that starts no row is the tail of a multi-line cell whose key is outside the hunk.
    const cell = isRow ? ENGLISH_CELL.exec(row) : null;
    const value = cell ? (cell[1]?.replace(/""/g, '"') ?? cell[2] ?? '') : row.trim();
    if (anyChanged(lines, first, i) && WORDY.test(value)) out.push(value);
  }
  return out;
}

/** A JSON string, with the colon that marks it as a key. */
const JSON_STRING = /"((?:[^"\\]|\\.)*)"(\s*:)?/g;

/** The string values of changed JSON lines: keys, numbers and type names are not wording. */
export function jsonText(lines: readonly HunkLine[]): string[] {
  return lines.filter((l) => l.changed)
    .flatMap((l) => [...l.text.matchAll(JSON_STRING)].filter((m) => !m[2] && isWording(m[1]) && !CAMEL_ID.test(m[1])).map((m) => m[1]));
}

/** Other text data: every changed line that has a word in it. */
export function dataText(lines: readonly HunkLine[]): string[] {
  return lines.filter((l) => l.changed && WORDY.test(l.text)).map((l) => l.text.trim());
}
