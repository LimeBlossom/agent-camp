// Merge review rule: a game diff that adds or changes player-facing text must name an inspiration
// ("Inspired by: <work>, <specific detail taken>") in the card or a branch commit, unless the card quotes
// the added wording verbatim (Lime dictated it). Deterministic; no model turn.

/** Per game repo (matched on the repo folder name): the files whose string literals reach the player. */
export const PLAYER_TEXT_PATHS: Array<{ repo: RegExp; code: RegExp[]; data: RegExp[] }> = [
  {
    repo: /gravitytactics|wwr/i,
    code: [
      /Core\/AbilityRegistry\.cs$/, /Core\/Run\/GearFeats\.cs$/, /Core\/View\/FloatingWordLabels\.cs$/,
      /Logic\.cs$/
    ],
    data: [/Localization\//i, /Resources\/.*\.(json|csv|txt)$/i, /Store\//i, /Trailer\//i]
  },
  { repo: /chillseekers/i, code: [/Dialogue.*\.cs$/, /Tooltip.*\.cs$/], data: [/Localization\//i, /Resources\/(Dialogue|Text|Localization)[^/]*\/.*\.(json|csv|txt)$/i] }
];

/** A Logic.cs line only counts when it touches text the player reads. */
const LOGIC_TEXT_LINE = /\b(Description|DamageInfo|Tooltip|DisplayName|Label|Popup)\b/;
const STRING_LITERAL = /"((?:[^"\\]|\\.){3,})"/g;
const WORDY = /[A-Za-z]{3}/;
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
      if (isData) { if (WORDY.test(line)) found.push(line.trim()); continue; }
      if (logicOnly && !LOGIC_TEXT_LINE.test(line)) continue;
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
