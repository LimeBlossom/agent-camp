// Merge review rule: a game diff that adds or changes player-facing text must name an inspiration
// ("Inspired by: <work>, <specific detail taken>") in the card or a branch commit, unless the card quotes
// the added wording verbatim (Lime dictated it). Deterministic; no model turn.

/** Per game repo (matched on the repo folder name): the files whose string literals reach the player. */
export const PLAYER_TEXT_PATHS: Array<{ repo: RegExp; code: RegExp[]; data: RegExp[]; prose?: true }> = [
  {
    repo: /gravitytactics|wwr/i,
    code: [
      /Core\/AbilityRegistry\.cs$/, /Core\/Run\/GearFeats\.cs$/, /Core\/View\/FloatingWordLabels\.cs$/,
      /Logic\.cs$/
    ],
    data: [/Localization\//i, /Resources\/.*\.(json|csv|txt)$/i, /Store\//i, /Trailer\//i]
  },
  // LitRPGEngine (TypeScript and JSON): `prose` counts only quoted strings of two or more words, so ids and keys do not.
  { repo: /litrpgengine/i, code: [/^src\/.*\.ts$/, /^ui\/.*\.js$/, /^content\/.*\.ts$/], data: [/^content\/.*\.json$/], prose: true },
  // ChillSeekersDemake (Rust): only literals in a text-drawing call count (RS_TEXT_CALL), so keys and paths do not.
  { repo: /chillseekers/i, code: [/Dialogue.*\.cs$/, /Tooltip.*\.cs$/, /\.rs$/], data: [/Localization\//i, /Resources\/(Dialogue|Text|Localization)[^/]*\/.*\.(json|csv|txt)$/i] }
];

/** A Logic.cs line only counts when it touches text the player reads. */
const LOGIC_TEXT_LINE = /\b(Description|DamageInfo|Tooltip|DisplayName|Label|Popup)\b/;
/** A Rust line draws text the player reads: a draw/label/caption-style call. A comment line never counts. */
const RS_TEXT_CALL = /\b(draw_text(?:_ex)?|draw_centered_text|centered_text|text|label|caption|title|subtitle|tooltip|message|hint|say|dialogue|show_text|print_text|banner|toast)\s*\(/;
const RS_COMMENT = /^\s*(\/\/|\/\*|\*)/;
const STRING_LITERAL = /"((?:[^"\\]|\\.){3,})"/g;
const WORDY = /[A-Za-z]{3}/;
const PROSE_LITERAL = /'((?:[^'\\]|\\.){3,})'|"((?:[^"\\]|\\.){3,})"|`((?:[^`\\]|\\.){3,})`/g;
const TWO_WORDS = /[A-Za-z]{2}[,.;:!?]?\s+[A-Za-z]/;
/** A comment, or an error for a programmer. */
const NOT_SHOWN = /^\s*(\/\/|\/\*|\*)|\bnew Error\(/;

function proseIn(line: string): string[] {
  if (NOT_SHOWN.test(line)) return [];
  return [...line.matchAll(PROSE_LITERAL)].map((m) => m[1] ?? m[2] ?? m[3]).filter((s) => TWO_WORDS.test(s));
}
/** A real line: starts the line (bullet or quote marks allowed), and neither the work nor the detail is an
 *  unfilled <placeholder>, so a card quoting the template "Inspired by: <work>, <detail>" does not satisfy it. */
const INSPIRED_BY = /^[\s>*_`-]*Inspired by:\s*(?!<)[^\n,<]*\S[^\n,<]*,\s*(?!<)[^\s<]/im;
const FILE_HEADER = /^diff --git a\/(.+?) b\/(.+)$/;

export const PLAYER_TEXT_FINDING = 'Player-facing text changed with no "Inspired by: <work>, <specific detail taken>" line in the card result or a branch commit, and the card does not quote the added wording verbatim.';

function addedByFile(diff: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  let cur: string[] | undefined;
  for (const line of diff.split('\n')) {
    const h = FILE_HEADER.exec(line);
    if (h) { cur = []; out.set(h[2], cur); continue; }
    if (cur && line.startsWith('+') && !line.startsWith('+++')) cur.push(line.slice(1));
  }
  return out;
}

/** The added text lines of a game repo's diff: string literals for code files, whole lines for data files. */
export function addedPlayerText(repo: string, diff: string): string[] {
  const name = repo.split('/').filter(Boolean).pop() ?? repo;
  const entry = PLAYER_TEXT_PATHS.find((e) => e.repo.test(name));
  if (!entry) return [];
  const found: string[] = [];
  for (const [file, lines] of addedByFile(diff)) {
    const isData = entry.data.some((r) => r.test(file));
    const isCode = entry.code.some((r) => r.test(file));
    if (!isData && !isCode) continue;
    const logicOnly = isCode && /Logic\.cs$/.test(file);
    for (const line of lines) {
      if (entry.prose) { found.push(...proseIn(line)); continue; }
      if (isData) { if (WORDY.test(line)) found.push(line.trim()); continue; }
      if (logicOnly && !LOGIC_TEXT_LINE.test(line)) continue;
      if (/\.rs$/.test(file) && (RS_COMMENT.test(line) || !RS_TEXT_CALL.test(line))) continue;
      for (const m of line.matchAll(STRING_LITERAL)) if (WORDY.test(m[1])) found.push(m[1]);
    }
  }
  return found;
}

/** The blocking finding text, or undefined when no player text changed or the change is accounted for.
 *  `sources` is the card brief plus commit messages: the places an Inspired-by line may live. */
export function playerTextFinding(opts: { repo: string; diff: string; card?: string; commits?: string }): string | undefined {
  const added = addedPlayerText(opts.repo, opts.diff);
  if (!added.length) return undefined;
  const sources = `${opts.card ?? ''}\n${opts.commits ?? ''}`;
  if (INSPIRED_BY.test(sources)) return undefined;
  const card = (opts.card ?? '').toLowerCase();
  if (added.every((t) => card.includes(t.toLowerCase()))) return undefined;
  return PLAYER_TEXT_FINDING;
}

// --- Card 827: the game-writing gate ---------------------------------------------------------------------------
// Each added player string (not exempt, not quoted in the card) needs the game-writing skill loaded before its own
// commit and an Inspired-by line. Wording the card did not ask for, once those are met, is asked of Lime (keep or
// cut) and is not merged until she answers. Vault: Game Design/Theory/Player Text Names an Inspiration.md.

const CONTROL_PROMPT = /^(press|hold|tap|click|release|use|hit)\s+\S+(\s+(or|\/|\+)\s+\S+)?\s+to\s+\w+/i;
const RULE_VERBS = /^(push|pull|move|reach|collect|avoid|find|get|break|slide|melt|light|open|close|climb|jump|match|place|drop|pick|keep|clear|defeat|stand|step|carry|fill|follow|guide|hit|lead|press|hold|tap|use|turn|bring|grab|save|stay|wait|walk|run|swap|rotate|stack|cross)\b/i;
const ARTICLE = /^(a|an|the)\b/i;
const FINAL_PUNCT = /[.!?…]$/;
const MID_SENTENCE_END = /[.!?…]\s+\S/;
const LABEL_MAX_WORDS = 3;
const RULE_MAX_WORDS = 12;
const words = (s: string): string[] => s.trim().split(/\s+/).filter(Boolean);

/** Control prompts ("Press A to play"), menu labels (3 words or fewer, no leading article, no final .!?…) and
 *  one-line rules (a listed imperative, 12 words or fewer, one sentence) need no skill and no citation. */
export function isExemptPlayerString(s: string): boolean {
  const t = s.trim();
  const n = words(t).length;
  if (CONTROL_PROMPT.test(t) && n <= RULE_MAX_WORDS && !MID_SENTENCE_END.test(t)) return true;
  if (n <= LABEL_MAX_WORDS && !ARTICLE.test(t) && !FINAL_PUNCT.test(t)) return true;
  return RULE_VERBS.test(t) && n <= RULE_MAX_WORDS && !MID_SENTENCE_END.test(t);
}

/** "Add a subtitle", "write the intro lines": each such request covers the strings of one file, taken in commit order.
 *  Cheap and approximate: a request names a kind of wording, not the file it lands in. */
const WORDING_REQUEST = /\b(add|adds|adding|write|writes|change|reword|rewrite|rename|update|new)\b[^.\n]{0,40}?\b(subtitles?|taglines?|captions?|flavou?r|lines?|text|dialogue|tooltips?|descriptions?|names?|messages?|hints?|blurbs?|copy|intro|outro|quotes?)\b/gi;

export interface PlayerTextCommit { sha: string; diff: string; load: true | false | 'unknown' }
export interface PlayerTextReview { findings: string[]; ask: string[]; unknownLoads?: string[] }
const quoted = (xs: readonly string[]): string => xs.map((x) => `«${x}»`).join(', ');

export function reviewPlayerText(o: { repo: string; card: string; messages: string; commits: readonly PlayerTextCommit[]; approved?: readonly string[]; cut?: readonly string[]; finalDiff?: string }): PlayerTextReview {
  const cardLow = o.card.toLowerCase();
  const still = o.finalDiff === undefined ? undefined : new Set(addedPlayerText(o.repo, o.finalDiff));
  // string -> the commit that last added it, and the file it is in
  const seen = new Map<string, { sha: string; load: PlayerTextCommit['load']; file: string }>();
  for (const c of o.commits) {
    for (const [file, lines] of addedByFile(c.diff)) {
      const one = `diff --git a/${file} b/${file}\n${lines.map((l) => `+${l}`).join('\n')}\n`;
      for (const s of addedPlayerText(o.repo, one)) {
        if (isExemptPlayerString(s) || cardLow.includes(s.toLowerCase()) || (still && !still.has(s))) continue;
        seen.set(s, { sha: c.sha, load: c.load, file });
      }
    }
  }
  if (!seen.size) return { findings: [], ask: [] };
  const requests = (o.card.match(WORDING_REQUEST) ?? []).length;
  const requestedFiles = [...new Set([...seen.values()].map((v) => v.file))].slice(0, requests);
  const approved = new Set(o.approved ?? []);
  const unasked = [...seen.keys()].filter((s) => !approved.has(s) && !requestedFiles.includes(seen.get(s)!.file));
  const findings: string[] = [];
  const cut = [...seen.keys()].filter((s) => o.cut?.includes(s));
  if (cut.length) findings.push(`Lime cut ${quoted(cut)}; remove it from the branch.`);
  const noLoad = [...seen].filter(([, v]) => v.load === false);
  if (noLoad.length) findings.push(`Player-facing text ${quoted(noLoad.map(([s]) => s))} was committed without loading the game-writing skill first (commit ${[...new Set(noLoad.map(([, v]) => v.sha.slice(0, 7)))].join(', ')}). Load game-writing, revise the wording under its rules, and commit again.`);
  if (!INSPIRED_BY.test(`${o.card}\n${o.messages}`)) findings.push(`Player-facing text ${quoted([...seen.keys()])} has no "Inspired by: <work>, <specific detail taken>" line in the card result or a branch commit.`);
  if (findings.length) {
    if (unasked.length) findings.push(`The card did not ask for ${quoted(unasked)}: that wording was not asked for, so once fixed it goes to Lime as a proposal before it merges.`);
    return { findings, ask: [] };
  }
  const unknown = [...new Set([...seen.values()].filter((v) => v.load === 'unknown').map((v) => v.sha))];
  if (unknown.length) return { findings: [], ask: [], unknownLoads: unknown };
  return { findings: [], ask: unasked };
}
