/**
 * The design table of card 2228: a card that adds stored state or a lifecycle path carries, in its brief, a markdown
 * table of each state it stores, every path that reads or clears it, and the test that covers that path. Camp reviews
 * the table before the tests step, and the tests handoff must carry one test per row.
 */
export { isDesignStep } from './cardSteps';

export interface DesignRow { state: string; path: string; test: string }

const HEADER = ['state', 'path', 'test'];
/** A row's test name must be at least this long once trimmed and whitespace-collapsed (backticks stripped): a shorter one matches almost any test title. */
export const MIN_TEST_NAME_LENGTH = 8;
/** The error text of a brief with no table at all; any other parse error means a table was found and is wrong. */
export const NO_DESIGN_TABLE = 'no design table in the brief';
/** The error text of a header with no rows under it; like no table, it is not a wrong table, so the brief is tried. */
export const NO_DESIGN_ROWS = 'the design table has no rows';
const SEPARATOR = /^\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?$/;

/** Splits a row on its column pipes. A pipe escaped with a backslash, or inside a balanced backtick span, stays in its cell (the backslash is dropped); an unbalanced backtick protects nothing, so an uncertain row splits and is refused by the cell count. */
function cells(line: string): string[] {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
  const ticks = (s.match(/`/g) ?? []).length % 2 === 0;
  const out: string[] = [];
  let cur = '';
  let inTicks = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '\\' && s[i + 1] === '|') { cur += '|'; i++; continue; }
    if (ch === '`' && ticks) inTicks = !inTicks;
    if (ch === '|' && !inTicks) { out.push(cur.trim()); cur = ''; continue; }
    cur += ch;
  }
  out.push(cur.trim());
  return out;
}

const norm = (s: string): string => s.replace(/\s+/g, ' ').trim().toLowerCase();

const unquote = (s: string): string => s.replace(/`/g, '').trim();

const ONE_TITLE_RULE = 'one literal test title per row, in backticks; put notes in the Path cell; one row per generated test';

/** Camp's longest real JS test title is 238 characters; a part past this is prose. */
const MAX_TEST_TITLE_LENGTH = 240;
/** "Name (new, dir/File): (a) ..." or "(a) ... (b) ...": a description of tests. Real titles may start "(a) ..." or hold "(new array)", so only a Name followed by a "(new|existing ..." note, or both (a) and (b) in one part, count. */
const PROSE_NOTE = /^\S+ \((new|existing|modified|changed|updated)\b[^)]*\)|\(a\)[\s\S]*\(b\)/i;

/** Why a Test cell cannot be a literal title: wrapped in quotes (with or without trailing notes) or holding a <placeholder>. An inner apostrophe is fine. */
function untitleable(raw: string): string {
  const whole = raw.trim();
  const wrapped = /^`[^`]*`$/.test(whole);
  for (const part of (wrapped ? whole.slice(1, -1) : whole).split('; ').map((p) => p.trim())) {
    const ticked = wrapped || /^`[^`]*`$/.test(part);
    if (!wrapped && part.includes('`') && !ticked) return 'followed by notes outside the backticks';
    const test = unquote(part);
    if (/^['"\u2018\u201c]/.test(test)) return 'wrapped in quotes (or followed by notes after the quote)';
    if (PROSE_NOTE.test(test)) return 'a description with notes ("(new, path)", "(a) ... (b)"), not a test title';
    if (test.length > MAX_TEST_TITLE_LENGTH) return `longer than ${MAX_TEST_TITLE_LENGTH} characters, so it describes tests instead of naming one`;
    if (/<[^<>\s][^<>]*>/.test(test)) return 'a <placeholder> (angle brackets, including a generic like Array<string>, cannot be told from one: name the test without them)';
  }
  return '';
}

/** The last State | Path | Test table in `text` (leading pipes and the separator row are optional, so a plain briefAppend revision counts); a row with no test is an error naming that row. */
export function parseDesignTable(text: unknown): { rows: DesignRow[]; error?: undefined } | { rows?: undefined; error: string } {
  const lines = typeof text === 'string' ? text.split('\n') : [];
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    const head = cells(lines[i]).map((c) => c.toLowerCase());
    if (lines[i].includes('|') && head.length === HEADER.length && head.every((c, k) => c === HEADER[k])) start = i;
  }
  if (start < 0) return { error: NO_DESIGN_TABLE + ': add a markdown table with the columns State | Path | Test, one row per path that reads or clears each stored state' };
  const rows: DesignRow[] = [];
  const first = start + 1 < lines.length && SEPARATOR.test(lines[start + 1].trim()) ? start + 2 : start + 1;
  for (let i = first; i < lines.length && lines[i].trim().includes('|'); i++) {
    const c = cells(lines[i]);
    if (c.length > HEADER.length) return { error: `row ${i - first + 1} has ${c.length} cells; a '|' inside a cell splits it: write 'or' or escape it as \\|` };
    const [state = '', path = '', test = ''] = c.map(unquote);
    const rawTest = (c[2] ?? '').trim();
    if (!state && !path && !test) continue;
    if (!test) return { error: `the design table row "${state} | ${path}" has no test: every path needs the test that covers it` };
    const short = test.split('; ').map(norm).find((p) => p.length < MIN_TEST_NAME_LENGTH);
    if (short !== undefined) return { error: `the design table row "${state} | ${path}" names the test "${short || test}", which is too short to identify one test: use at least ${MIN_TEST_NAME_LENGTH} characters of the test title` };
    const bad = untitleable(rawTest);
    if (bad) return { error: `the design table row "${state} | ${path}" has a Test cell that is ${bad}, so it cannot match a test title: ${ONE_TITLE_RULE}` };
    rows.push({ state, path, test });
  }
  if (!rows.length) return { error: NO_DESIGN_ROWS };
  return { rows };
}

/** `text` with every State | Path | Test table replaced by `marker`, so a reviewer handed the current table separately
 *  does not judge a superseded revision, or one the brief cap cut short. */
export function withoutDesignTables(text: string, marker: string): string {
  const lines = text.split('\n');
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const head = cells(lines[i]).map((c) => c.toLowerCase());
    const isTable = lines[i].includes('|') && head.length === HEADER.length && head.every((c, k) => c === HEADER[k]) && i + 1 < lines.length && SEPARATOR.test(lines[i + 1].trim());
    if (!isTable) { out.push(lines[i]); continue; }
    i += 2;
    while (i < lines.length && lines[i].trim().includes('|')) i++;
    i--;
    out.push(marker);
  }
  return out.join('\n');
}

/** The parts of a row's Test cell no title contains. A cell may name several tests joined by '; '; each part needs a title. */
export function designPartsMissing(row: DesignRow, titles: readonly string[]): string[] {
  const have = titles.map(norm);
  const parts = row.test.split('; ').map(norm);
  return parts.filter((p) => p.length < MIN_TEST_NAME_LENGTH || !have.some((t) => t.includes(p)));
}

/** The rows with a test part no title covers: a title covers a part when it contains it. */
export function designRowsMissing(rows: readonly DesignRow[], titles: readonly string[]): DesignRow[] {
  return rows.filter((r) => designPartsMissing(r, titles).length > 0);
}
