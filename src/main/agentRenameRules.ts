import { createHash } from 'node:crypto';
import { accessSync, closeSync, constants, fsyncSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

// What counts as an agent's id inside a file, and the edits that swap it. An edit replaces single JSON strings or path
// folders in the raw text, so the rest of the file keeps its bytes.

export interface Edit { at: number; was: string; now: string }
export interface Swap { from: string; to: string }

export const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');
export const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** Claude Code's folder name for a cwd. */
export const dashedPath = (p: string): string => p.replace(/[^a-zA-Z0-9]/g, '-');

/** What may follow an id that ends a path in running text or in a config value. */
const PATH_END = '(?=$|[/"\'\\s)\\]},:;`*\\\\])';

/** The id as a folder of a path, also in the dashed folder name Claude Code gives a cwd under `roots`. */
function folderPattern(id: string, roots: readonly string[], end: string): RegExp {
  const dashed = roots.map((r) => escapeRegExp(dashedPath(r))).join('|');
  const plain = `(?<=/)${escapeRegExp(id)}${end}`;
  return new RegExp(dashed ? `${plain}|(?<=(?:^|/)(?:${dashed})-)${escapeRegExp(dashedPath(id))}(?=$|[-/"'\\s])` : plain, 'g');
}

/** The id rule for one swap: `roots` are the folders whose children are named by agent id, in every spelling. */
export class IdRule {
  private readonly inProse: RegExp;
  private readonly inPath: RegExp;
  private readonly mention: RegExp;
  constructor(readonly swap: Swap, private readonly roots: readonly string[]) {
    this.inProse = folderPattern(swap.from, roots, '(?=/)');
    this.inPath = folderPattern(swap.from, roots, PATH_END);
    this.mention = new RegExp(`(?<![A-Za-z0-9_-])${escapeRegExp(swap.from)}(?![A-Za-z0-9_]|-[A-Za-z0-9])`);
  }

  /** One whole string: an id, a name built from it, or a path. A prose sentence changes only in the paths it cites. */
  value(s: string, config = false): string {
    const { from, to } = this.swap;
    if (s === from) return to;
    if (s === `pty-${from}`) return `pty-${to}`;
    if (!s.includes(from) && !s.includes(dashedPath(from))) return s;
    return s.replace(config || !/\s/.test(s) ? this.inPath : this.inProse, (hit) => (hit === from ? to : dashedPath(to)));
  }

  /** Running text: every path in it. */
  text(s: string): Edit[] {
    if (this.swap.from === this.swap.to) return [];
    return [...s.matchAll(this.inPath)].map((m) => ({ at: m.index, was: m[0], now: m[0] === this.swap.from ? this.swap.to : dashedPath(this.swap.to) }));
  }

  /** True when the text names the id in any form, not as part of a longer one. */
  mentions(s: string): boolean {
    return this.mention.test(s) || this.text(s).length > 0;
  }

  reversed(): IdRule {
    return new IdRule({ from: this.swap.to, to: this.swap.from }, this.roots);
  }
}

export type JsonPath = readonly (string | number)[];
export interface JsonString { at: number; end: number; value: string; key: boolean; path: JsonPath }

/** Every string of a JSON text with its place in the file and in the value. Throws on text that is not JSON. */
export function jsonStrings(text: string): JsonString[] {
  JSON.parse(text);
  const out: JsonString[] = [];
  const stack: { path: JsonPath; list: boolean; index: number; key: string | null }[] = [];
  const token = /"(?:[^"\\]|\\.)*"|[{}[\],]/g;
  for (let m = token.exec(text); m; m = token.exec(text)) {
    const top = stack[stack.length - 1];
    const here = (): JsonPath => (top ? [...top.path, top.list ? top.index : top.key ?? ''] : []);
    if (m[0] === '{' || m[0] === '[') stack.push({ path: here(), list: m[0] === '[', index: 0, key: null });
    else if (m[0] === '}' || m[0] === ']') stack.pop();
    else if (m[0] === ',') { if (top.list) top.index++; else top.key = null; }
    else {
      const value = JSON.parse(m[0]) as string;
      const key = !!top && !top.list && top.key === null;
      if (key) top.key = value;
      out.push({ at: m.index, end: token.lastIndex, value, key, path: here() });
    }
  }
  return out;
}

const samePath = (a: JsonPath, b: JsonPath): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

/** The edits that give each JSON string the value `next` returns for it. */
export function jsonEdits(text: string, next: (s: JsonString) => string): Edit[] {
  return jsonStrings(text).flatMap((s) => {
    const now = next(s);
    return now === s.value ? [] : [{ at: s.at, was: text.slice(s.at, s.end), now: JSON.stringify(now) }];
  });
}

/** The id rule over a JSON text, plus `set`: exact places that get a value of their own (a name, a character). */
export function idEdits(text: string, rule: IdRule, o: { config?: boolean; set?: { path: JsonPath; to: string }[]; only?: (s: JsonString) => boolean } = {}): Edit[] {
  return jsonEdits(text, (s) => {
    const own = s.key ? undefined : o.set?.find((x) => samePath(x.path, s.path));
    if (own) return own.to;
    return o.only && !o.only(s) ? s.value : rule.value(s.value, o.config);
  });
}

export function applyEdits(text: string, edits: readonly Edit[]): string {
  let out = '';
  let at = 0;
  for (const e of [...edits].sort((a, b) => a.at - b.at)) { out += text.slice(at, e.at) + e.now; at = e.at + e.was.length; }
  return out + text.slice(at);
}

/** The edits that turn the result of `edits` back into the text they were made for. */
export function inverseEdits(edits: readonly Edit[]): Edit[] {
  let shift = 0;
  return [...edits].sort((a, b) => a.at - b.at).map((e) => {
    const back = { at: e.at + shift, was: e.now, now: e.was };
    shift += e.now.length - e.was.length;
    return back;
  });
}

/** The file's text, or null when there is none. */
/** Whether this user may list a folder and reach what is in it. */
export function mayEnter(dir: string): boolean {
  try { accessSync(dir, constants.R_OK | constants.X_OK); return true; } catch { return false; }
}

export function readText(file: string): string | null {
  try { return readFileSync(file, 'utf8'); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
}

const tempFor = (file: string): string => join(dirname(file), `.${basename(file)}.rename-tmp`);
const realFile = (file: string): string => { try { return realpathSync(file); } catch { return file; } };

/** Removes what a stop in the middle of replaceFile left beside the file. */
export function dropTemp(file: string): void { rmSync(tempFor(realFile(file)), { force: true }); }

/** Writes a file whole or not at all: a temp file beside it, flushed, then renamed over. The mode stays, and a link stays a link. */
export function replaceFile(file: string, text: string, unchangedFrom?: string): void {
  const target = realFile(file);
  const temp = tempFor(target);
  let mode: number | undefined;
  try { mode = statSync(target).mode & 0o7777; } catch { /* a new file */ }
  try {
    writeFileSync(temp, text, mode === undefined ? {} : { mode });
    const fd = openSync(temp, 'r+');
    try { fsyncSync(fd); } finally { closeSync(fd); }
    if (unchangedFrom !== undefined && readFileSync(target, 'utf8') !== unchangedFrom) throw new Error(`${basename(file)} changed while it was read`);
    renameSync(temp, target);
  } catch (e) {
    rmSync(temp, { force: true });
    throw e;
  }
}
