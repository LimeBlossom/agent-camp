/**
 * The design table of card 2228: a card that adds stored state or a lifecycle path carries, in its brief, a markdown
 * table of each state it stores, every path that reads or clears it, and the test that covers that path. Camp reviews
 * the table before the tests step, and the tests handoff must carry one test per row.
 */
export { isDesignStep } from './cardSteps';

export interface DesignRow { state: string; path: string; test: string }

const HEADER = ['state', 'path', 'test'];
/** A row's test name must be at least this long once normalised: a shorter one matches almost any test title. */
export const MIN_TEST_NAME_LENGTH = 8;
const SEPARATOR = /^\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?$/;

function cells(line: string): string[] {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|')) s = s.slice(0, -1);
  return s.split('|').map((c) => c.trim());
}

const norm = (s: string): string => s.replace(/\s+/g, ' ').trim().toLowerCase();

const unquote = (s: string): string => s.replace(/`/g, '').trim();

/** The last State | Path | Test table in `text` (leading pipes and the separator row are optional, so a plain briefAppend revision counts); a row with no test is an error naming that row. */
export function parseDesignTable(text: unknown): { rows: DesignRow[]; error?: undefined } | { rows?: undefined; error: string } {
  const lines = typeof text === 'string' ? text.split('\n') : [];
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    const head = cells(lines[i]).map((c) => c.toLowerCase());
    if (lines[i].includes('|') && head.length === HEADER.length && head.every((c, k) => c === HEADER[k])) start = i;
  }
  if (start < 0) return { error: 'no design table in the brief: add a markdown table with the columns State | Path | Test, one row per path that reads or clears each stored state' };
  const rows: DesignRow[] = [];
  const first = start + 1 < lines.length && SEPARATOR.test(lines[start + 1].trim()) ? start + 2 : start + 1;
  for (let i = first; i < lines.length && lines[i].trim().includes('|'); i++) {
    const c = cells(lines[i]);
    const [state = '', path = '', test = ''] = c.map(unquote);
    if (!state && !path && !test) continue;
    if (!test) return { error: `the design table row "${state} | ${path}" has no test: every path needs the test that covers it` };
    const short = test.split('; ').map(norm).find((p) => p.length < MIN_TEST_NAME_LENGTH);
    if (short !== undefined) return { error: `the design table row "${state} | ${path}" names the test "${short || test}", which is too short to identify one test: use at least ${MIN_TEST_NAME_LENGTH} characters of the test title` };
    rows.push({ state, path, test });
  }
  if (!rows.length) return { error: 'the design table has no rows' };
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
