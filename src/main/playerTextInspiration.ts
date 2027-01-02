// Merge review rule: a game diff that adds or changes player-facing text must name an inspiration
// ("Inspired by: <work>, <specific detail taken>") in the card or a branch commit, unless the card quotes
// the added wording verbatim (Lime dictated it). Deterministic; no model turn.

import { codeText, dataText, jsonText, tableText, unityYamlText, type CodeStyle, type HunkLine } from './playerTextLiterals';

/** Per game repo (matched on the repo folder name): the files whose text reaches the player. The first `code` entry
 *  that matches a file says how its literals are read. `tables` are Key,English,... sheets: only English counts.
 *  Prefabs and scenes are read in every repo listed. */
export const PLAYER_TEXT_PATHS: Array<{ repo: RegExp; code: Array<[RegExp, CodeStyle]>; tables: RegExp[]; data: RegExp[]; prose?: true }> = [
  {
    repo: /gravitytactics|wwr/i,
    code: [
      [/Core\/AbilityRegistry\.cs$/, 'every'], [/Core\/Run\/GearFeats\.cs$/, 'every'], [/Core\/View\/FloatingWordLabels\.cs$/, 'every'],
      [/Core\/Run\/(?:GearCatalog|DefaultAbilityPool|DefaultWheneverEffectPool|Events\/DefaultEventPool)\.cs$/, 'catalog'],
      // Simulator, AI, training, dev, scripted-battle and refusal code, board ids and data tables: no screen reads their sentences.
      [/(?:^|\/)Core\/(?:.*\/)?(?:(?:Sim|AI|Learn|Dev|Scripted|Compatibility)\/.*|BoardPool|ConsentTimeZoneData|PlayerActionApplier|CommandResolver)\.cs$/, 'setters'],
      [/Logic\.cs$/, 'logic'],
      // Debug, capture, VFX, attract-bot and scripted-replay code: only its setter lines, the rest is logs and reports.
      [/Assets\/_Project\/(?:.*\/)?(?:(?:Debug|Capture|VFX)\/.*|[^/]*(?:Autopilot|Watchdog)|AttractMode\/DemoSession|Scripted\/BattleActionPlayer)\.cs$/, 'setters'],
      [/(?:^|\/)Assets\/_Project\/.*\.cs$/, 'screen'],
      [/(?:^|\/)Core\/.*\.cs$/, 'screen']
    ],
    tables: [/Assets\/_Project\/Localization\/(?:UI|Content)\.csv$/],
    data: [/Localization\//i, /Resources\/.*\.(json|csv|txt)$/i, /Store\//i, /Trailer\//i]
  },
  // LitRPGEngine (TypeScript and JSON): `prose` counts only quoted strings of two or more words, so ids and keys do not.
  { repo: /litrpgengine/i, code: [[/^src\/.*\.ts$/, 'every'], [/^ui\/.*\.js$/, 'every'], [/^content\/.*\.ts$/, 'every']], tables: [], data: [/^content\/.*\.json$/], prose: true },
  {
    repo: /chillseekers/i,
    code: [[/Dialogue.*\.cs$/, 'every'], [/Tooltip.*\.cs$/, 'every'], [/\.rs$/, 'rust']],
    tables: [],
    data: [/Localization\//i, /Resources\/(Dialogue|Text|Localization)[^/]*\/.*\.(json|csv|txt)$/i]
  }
];

/** Editor tools and tests: their strings never reach a player. */
const NOT_SHIPPED = /(?:^|\/)(?:(?:[^/]*\.)?Editor|[^/]*Tests?|tests)\/|Tests?\.cs$|_tests?\.rs$/;
const UNITY_YAML = /\.(?:prefab|unity)$/;
/** Never text data, even inside a Localization folder: Unity's own files, the WWR .asset tables generated from
 *  UI.csv and Content.csv, and notes for developers (.md). */
const NOT_DATA = /\.(?:meta|asmdef)$|Assets\/_Project\/Localization\/.*\.asset$|Localization\/.*\.md$/i;
const PROSE_LITERAL = /'((?:[^'\\]|\\.){3,})'|"((?:[^"\\]|\\.){3,})"|`((?:[^`\\]|\\.){3,})`/g;
const TWO_WORDS = /[A-Za-z]{2}[,.;:!?]?\s+[A-Za-z]/;
/** A comment, or an error for a programmer. */
const NOT_SHOWN = /^\s*(\/\/|\/\*|\*)|\bnew Error\(/;

function proseIn(line: string): string[] {
  if (NOT_SHOWN.test(line)) return [];
  return [...line.matchAll(PROSE_LITERAL)].map((m) => m[1] ?? m[2] ?? m[3]).filter((s) => TWO_WORDS.test(s));
}
const proseText = (lines: readonly HunkLine[]): string[] => lines.filter((l) => l.changed).flatMap((l) => proseIn(l.text));

/** A real line: starts the line (bullet or quote marks allowed), and neither the work nor the detail is an
 *  unfilled <placeholder>, so a card quoting the template "Inspired by: <work>, <detail>" does not satisfy it. */
const INSPIRED_BY = /^[\s>*_`-]*Inspired by:\s*(?!<)[^\n,<]*\S[^\n,<]*,\s*(?!<)[^\s<]/im;
const FILE_HEADER = /^diff --git a\/(.+?) b\/(.+)$/;

export const PLAYER_TEXT_FINDING = 'Player-facing text changed with no "Inspired by: <work>, <specific detail taken>" line in the card result or a branch commit, and the card does not quote the added wording verbatim.';

/** One hunk as the file read before and after it, context lines included. */
interface Hunk { before: HunkLine[]; after: HunkLine[] }

function hunksByFile(diff: string): Map<string, Hunk[]> {
  const out = new Map<string, Hunk[]>();
  let hunks: Hunk[] | undefined;
  for (const raw of diff.split('\n')) {
    const h = FILE_HEADER.exec(raw);
    if (h) { hunks = []; out.set(h[2], hunks); continue; }
    if (!hunks) continue;
    if (raw.startsWith('@@')) { hunks.push({ before: [], after: [] }); continue; }
    const sign = raw[0];
    if (sign !== '+' && sign !== '-' && sign !== ' ') continue;
    if (!hunks.length) {
      if (raw.startsWith('+++') || raw.startsWith('---')) continue;
      hunks.push({ before: [], after: [] });
    }
    const hunk = hunks[hunks.length - 1];
    const line: HunkLine = { text: raw.slice(1).replace(/\r$/, ''), changed: sign !== ' ' };
    if (sign !== '+') hunk.before.push(line);
    if (sign !== '-') hunk.after.push(line);
  }
  return out;
}

type PathEntry = (typeof PLAYER_TEXT_PATHS)[number];

function readerFor(entry: PathEntry, file: string): ((lines: readonly HunkLine[]) => string[]) | undefined {
  if (NOT_SHIPPED.test(file)) return undefined;
  if (entry.prose) return [...entry.code.map(([r]) => r), ...entry.data].some((r) => r.test(file)) ? proseText : undefined;
  if (UNITY_YAML.test(file)) return unityYamlText;
  if (entry.tables.some((r) => r.test(file))) return tableText;
  const style = entry.code.find(([r]) => r.test(file))?.[1];
  if (style) return (lines) => codeText(lines, style);
  if (NOT_DATA.test(file) || !entry.data.some((r) => r.test(file))) return undefined;
  return /\.json$/i.test(file) ? jsonText : dataText;
}

function entryFor(repo: string): PathEntry | undefined {
  const name = repo.split('/').filter(Boolean).pop() ?? repo;
  return PLAYER_TEXT_PATHS.find((e) => e.repo.test(name));
}

/** True for a game repo whose diffs are checked for player text. */
export const checksPlayerText = (repo: string): boolean => entryFor(repo) !== undefined;

/** Git context for every diff given to this check. A setter must share a hunk with the literal it sets, and git's
 *  default 3 lines lose it in a long concatenated description or a folded m_text value. */
export const PLAYER_TEXT_CONTEXT = '-U25';

/** Sentence ends a joined line can be split at; the captured gap lets neighbours be rejoined exactly. */
const SENTENCE_GAP = /(?<=[.!?…])(\s+)/;

/** A string as the player reads it, from a source literal or a table cell: escapes undone, and a placeholder's name
 *  dropped, since code says {d} where its table says {damage}. */
const asShown = (s: string): string => s.replace(/\\n/g, '\n').replace(/\\(["'\\])/g, '$1').replace(/\{[^{}]*\}/g, '{}');

/** True when the wording already ships: whole, or split at sentence ends into parts that all do. A part before the
 *  last may have gained its period where the code joined it. */
function ships(line: string, shipped: ReadonlySet<string>): boolean {
  const parts = asShown(line).split(SENTENCE_GAP);
  const from = (i: number): boolean => {
    for (let end = i; end < parts.length; end += 2) {
      const piece = parts.slice(i, end + 1).join('');
      const last = end === parts.length - 1;
      if ((shipped.has(piece) || (!last && shipped.has(piece.replace(/\.$/, '')))) && (last || from(end + 2))) return true;
    }
    return false;
  };
  return from(0);
}

/** What to search the merge base for, one fixed string per sentence of each English table line the diff adds: the
 *  longest run that source code spells the same way. */
export function shippedSearchTerms(repo: string, diff: string): string[] {
  const entry = entryFor(repo);
  const terms = new Set<string>();
  for (const [file, strings] of addedTextByFile(repo, diff)) {
    if (!entry?.tables.some((r) => r.test(file))) continue;
    for (const sentence of strings.flatMap((s) => s.split(/(?<=[.!?…])\s+/))) {
      const runs = sentence.replace(/\{[^{}]*\}/g, '\n').split(/["'\\\n]/).map((r) => r.replace(/[.!?…]+$/, '').trim());
      const longest = runs.reduce((a, b) => (b.length > a.length ? b : a), '');
      if (longest) terms.add(longest);
    }
  }
  return [...terms];
}

/** The files of a list whose text reaches the player. */
export function playerTextFiles(repo: string, files: readonly string[]): string[] {
  const entry = entryFor(repo);
  return entry ? files.filter((f) => readerFor(entry, f)) : [];
}

/** The player text of a tree, given as its diff from the empty tree. */
export const shippedText = (repo: string, treeDiff: string): Set<string> => new Set(addedPlayerText(repo, treeDiff).map(asShown));

/** Per file, the player text a game repo's diff adds. Wording the same diff also removes was moved, not written, and so
 *  is a table line that already ships. */
function addedTextByFile(repo: string, diff: string, shipped?: ReadonlySet<string>): Map<string, string[]> {
  const entry = entryFor(repo);
  const added = new Map<string, string[]>();
  if (!entry) return added;
  const removed = new Set<string>();
  for (const [file, hunks] of hunksByFile(diff)) {
    const read = readerFor(entry, file);
    if (!read) continue;
    for (const h of hunks) for (const s of read(h.before)) removed.add(s);
    added.set(file, hunks.flatMap((h) => read(h.after)));
  }
  for (const [file, strings] of added) {
    const known = shipped && entry.tables.some((r) => r.test(file)) ? shipped : undefined;
    added.set(file, strings.filter((s) => !removed.has(s) && !(known && ships(s, known))));
  }
  return added;
}

/** The player text a game repo's diff adds: wording in code, prefabs and scenes, English table cells, data lines. */
export function addedPlayerText(repo: string, diff: string, shipped?: ReadonlySet<string>): string[] {
  return [...addedTextByFile(repo, diff, shipped).values()].flat();
}

/** The blocking finding text, or undefined when no player text changed or the change is accounted for.
 *  `sources` is the card brief plus commit messages: the places an Inspired-by line may live. */
export function playerTextFinding(opts: { repo: string; diff: string; card?: string; commits?: string; shipped?: ReadonlySet<string> }): string | undefined {
  const added = addedPlayerText(opts.repo, opts.diff, opts.shipped);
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
/** `flagged` is the wording the findings name that the Boss may keep: everything they quote, and nothing while a string Lime cut is still there. */
export interface PlayerTextReview { findings: string[]; ask: string[]; flagged?: string[]; unknownLoads?: string[] }
const quoted = (xs: readonly string[]): string => xs.map((x) => `«${x}»`).join(', ');

export function reviewPlayerText(o: { repo: string; card: string; messages: string; commits: readonly PlayerTextCommit[]; approved?: readonly string[]; cut?: readonly string[]; finalDiff?: string; shipped?: ReadonlySet<string> }): PlayerTextReview {
  const cardLow = o.card.toLowerCase();
  const still = o.finalDiff === undefined ? undefined : new Set(addedPlayerText(o.repo, o.finalDiff, o.shipped));
  // Wording the Boss or Lime kept raises no finding, unless Lime also cut it. An unreadable skill load still holds.
  const kept = new Set((o.approved ?? []).filter((s) => !o.cut?.includes(s)));
  // string -> the commit that last added it, and the file it is in
  const seen = new Map<string, { sha: string; load: PlayerTextCommit['load']; file: string }>();
  for (const c of o.commits) {
    for (const [file, strings] of addedTextByFile(o.repo, c.diff, o.shipped)) {
      for (const s of strings) {
        if (isExemptPlayerString(s) || cardLow.includes(s.toLowerCase()) || (still && !still.has(s))) continue;
        seen.set(s, { sha: c.sha, load: c.load, file });
      }
    }
  }
  if (!seen.size) return { findings: [], ask: [] };
  const requests = (o.card.match(WORDING_REQUEST) ?? []).length;
  const requestedFiles = [...new Set([...seen.values()].map((v) => v.file))].slice(0, requests);
  const unasked = [...seen.keys()].filter((s) => !kept.has(s) && !requestedFiles.includes(seen.get(s)!.file));
  const findings: string[] = [];
  const cut = [...seen.keys()].filter((s) => o.cut?.includes(s));
  if (cut.length) findings.push(`Lime cut ${quoted(cut)}; remove it from the branch.`);
  const noLoad = [...seen].filter(([s, v]) => v.load === false && !kept.has(s));
  if (noLoad.length) findings.push(`Player-facing text ${quoted(noLoad.map(([s]) => s))} was committed without loading the game-writing skill first (commit ${[...new Set(noLoad.map(([, v]) => v.sha.slice(0, 7)))].join(', ')}). Load game-writing, revise the wording under its rules, and commit again.`);
  const open = [...seen.keys()].filter((s) => !kept.has(s));
  const cited = !open.length || INSPIRED_BY.test(`${o.card}\n${o.messages}`);
  if (!cited) findings.push(`Player-facing text ${quoted(open)} has no "Inspired by: <work>, <specific detail taken>" line in the card result or a branch commit.`);
  if (findings.length) {
    if (unasked.length) findings.push(`The card did not ask for ${quoted(unasked)}: that wording was not asked for, so once fixed it goes to Lime as a proposal before it merges.`);
    const named = cited ? [...noLoad.map(([s]) => s), ...(noLoad.length ? unasked : [])] : [...open, ...unasked];
    // A keep never clears Lime's cut, so nothing is offered until the cut wording is gone.
    return { findings, ask: [], ...(cut.length ? {} : { flagged: [...new Set(named)] }) };
  }
  const unknown = [...new Set([...seen.values()].filter((v) => v.load === 'unknown').map((v) => v.sha))];
  if (unknown.length) return { findings: [], ask: [], unknownLoads: unknown };
  return { findings: [], ask: unasked };
}
