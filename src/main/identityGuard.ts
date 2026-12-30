import { realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { patchTextOf, shellCommandOf, toolWorkdirOf } from './agentGuard';
import { seats } from './agentIdentities';
import { escapeRegExp, readText } from './agentRenameRules';
import { lex } from './memoryGuard';

// Refuses a tool call that changes an agent's name, id or character by hand in the four files that hold them. Other edits of
// the same files pass. What this cannot read (a script file, a computed name) is put back by observeIdentities.

export { observeIdentities } from './agentIdentities';
export const IDENTITY_GUARD_ID = 'agent-identity';

type Kind = 'registry' | 'roster' | 'fleet' | 'config';
const FILE_NAME = /(?:registry|roster|fleet|config)\.json/;

export interface IdentityCall {
  hiveRoot: string;
  /** Where config.json is; null when it is not known. */
  userData: string | null;
  tool: string | undefined;
  input: unknown;
  cwd: string | null;
  /** The variables of the agent's shell, HOME among them. */
  env: Record<string, string>;
}

const deny = (kind: Kind, what: string): string =>
  `Denied by Camp: this changes ${what} in ${kind}.json. An agent's name, id and character change together and only through a rename: ` +
  'the Boss runs `hive-rename-agent <id> "<name>" [--character <c>]` (or Lime uses Edit Agent) and Camp does it at its next start. Other fields of the file may be edited.';

const real = (p: string): string => {
  try { return realpathSync(p); } catch { /* a new file */ }
  try { return join(realpathSync(dirname(p)), basename(p)); } catch { return p; }
};

/** Why a tool call may not run, or null. */
export function identityEditDeny(c: IdentityCall): string | null {
  const kinds: [string, Kind][] = [
    [join(c.hiveRoot, 'registry.json'), 'registry'], [join(c.hiveRoot, '..', 'roster.json'), 'roster'], [join(c.hiveRoot, 'fleet.json'), 'fleet'],
    ...(c.userData ? [[join(c.userData, 'config.json'), 'config'] as [string, Kind]] : [])
  ];
  const files = new Map(kinds.map(([p, k]) => [real(p), k]));
  const at = (p: string, cwd: string | null): string | null => (isAbsolute(p) ? p : cwd ? resolve(cwd, p) : null);
  const kindOf = (p: string, cwd: string | null): Kind | null => { const full = at(p, cwd); return full ? files.get(real(full)) ?? null : null; };

  const shell = shellCommandOf(c.tool, c.input);
  if (shell !== null) {
    if (!FILE_NAME.test(shell)) return null;
    const workdir = toolWorkdirOf(c.input);
    const kind = shellEdit(shell, workdir === null ? c.cwd : at(workdir, c.cwd), c, kindOf);
    return kind && deny(kind, 'the name, id or character of an agent');
  }
  for (const [path, next] of fileEdits(c.tool, c.input)) {
    const kind = kindOf(path, c.cwd);
    if (!kind) continue;
    const was = readText(at(path, c.cwd) as string);
    if (was === null) continue;
    let before: unknown;
    try { before = JSON.parse(was); } catch { continue; } // broken already: this may be the repair
    const text = next(was);
    if (text === null || text === was) continue;
    let after: unknown;
    try { after = JSON.parse(text); } catch { return deny(kind, 'the file to something that is not JSON, so agent identities would be lost,'); }
    const what = identityChange(kind, before, after, knownIds(c.hiveRoot));
    if (what) return deny(kind, what);
  }
  return null;
}

function knownIds(hiveRoot: string): Set<string> {
  try { return new Set(seats(JSON.parse(readText(join(hiveRoot, 'registry.json')) ?? '{}'), 'registry').map((x) => x.id)); } catch { return new Set(); }
}

// ---- file tools ----

/** The files a tool call writes, each with the text it would leave; null text when the tool itself will refuse the edit. */
function fileEdits(tool: string | undefined, input: unknown): [string, (was: string) => string | null][] {
  const patch = patchTextOf(tool, input);
  if (patch !== null) return patchEdits(patch);
  const i = (input ?? {}) as Record<string, any>;
  const path = i.file_path ?? i.TargetFile ?? i.path;
  if (typeof path !== 'string') return [];
  const content = i.content ?? i.CodeContent;
  if (typeof content === 'string') return [[path, () => content]];
  const list = (Array.isArray(i.edits) ? i.edits : Array.isArray(i.ReplacementChunks) ? i.ReplacementChunks : [i]) as Record<string, any>[];
  const steps = list.map((e) => ({ from: e.old_string ?? e.TargetContent, to: e.new_string ?? e.ReplacementContent, all: e.replace_all === true || e.AllowMultiple === true }));
  if (!steps.every((e) => typeof e.from === 'string' && typeof e.to === 'string')) return [];
  return [[path, (was) => steps.reduce<string | null>((text, e) => replaced(text, e.from, e.to, e.all), was)]];
}

const replaced = (text: string | null, from: string, to: string, all: boolean): string | null =>
  (text === null || !from || !text.includes(from) ? null : all ? text.replaceAll(from, () => to) : text.replace(from, () => to));

function patchEdits(patch: string): [string, (was: string) => string | null][] {
  return patch.split(/^(?=\*\*\* (?:Update|Add) File: )/m).flatMap((part) => {
    const head = /^\*\*\* (Update|Add) File: (.+)$/m.exec(part);
    if (!head) return [];
    const lines = part.split('\n').slice(1).filter((l) => !l.startsWith('*** '));
    const side = (own: string, all: string[]): string => all.filter((l) => l[0] === own || l[0] === ' ' || l === '').map((l) => l.slice(1)).join('\n');
    if (head[1] === 'Add') return [[head[2].trim(), () => side('+', lines)] as [string, () => string]];
    const hunks = lines.join('\n').split(/^@@.*\n?/m).map((h) => h.replace(/\n$/, '').split('\n')).filter((h) => h.some((l) => /^[+-]/.test(l)));
    return [[head[2].trim(), (was: string) => hunks.reduce<string | null>((text, h) => replaced(text, side('-', h), side('+', h), false), was)] as [string, (was: string) => string | null]];
  });
}

/** What an edit does to agent identities, or null. Removing a row or adding a new one is not a change of identity. */
function identityChange(kind: Kind, before: any, after: any, known: Set<string>): string | null {
  if (kind === 'config') return listChange(before, after, known);
  const rows = (v: any) => (kind === 'registry' ? seats(v, 'registry') : seats(kind === 'fleet' ? { agents: v?.agents } : v, 'roster'));
  const was = rows(before);
  const now = rows(after);
  const all = new Set([...known, ...was.map((x) => x.id)]);
  const gone = was.find((x) => !now.some((y) => y.id === x.id));
  if (gone && now.some((x) => !all.has(x.id))) return `the id ${gone.id}`;
  for (const x of was) {
    for (const y of now.filter((r) => r.id === x.id)) {
      if (kind === 'registry' && x.row.id === x.id && y.row.id !== x.id) return `the id ${x.id}`;
      const field = ['name', 'character'].find((k) => (kind !== 'registry' || k === 'name') && typeof x.row[k] === 'string' && x.row[k] !== y.row[k]);
      if (field && !was.some((z) => z.id === x.id && z.row[field] === y.row[field])) return `the ${field} of ${x.id}`;
    }
  }
  return null;
}

/** config.json has lists, keys and settings that name agents: in one of them a known id may come or go, but not turn into an unknown one. */
function listChange(before: any, after: any, known: Set<string>): string | null {
  if (typeof before === 'string') return known.has(before) && typeof after === 'string' && after && !known.has(after) ? `the id ${before}` : null;
  if (!before || !after || typeof before !== 'object' || typeof after !== 'object') return null;
  const words = (v: any): string[] => (Array.isArray(v) ? v.filter((x) => typeof x === 'string') : Object.keys(v));
  const [was, now] = [words(before), words(after)];
  const gone = was.find((id) => known.has(id) && !now.includes(id));
  if (gone && now.some((x) => !was.includes(x) && !known.has(x))) return `the id ${gone}`;
  for (const k of Object.keys(before)) {
    if (Array.isArray(before) && typeof before[k as never] === 'string') continue;
    const what = Object.hasOwn(after, k) ? listChange(before[k], after[k], known) : null;
    if (what) return what;
  }
  return null;
}

// ---- shell ----

const ASSIGNS = '(?:\\|=|[+*/]=|//=|=(?!=))';
/** jq, JavaScript and Python assigning one of the three fields, or jq renaming a key. */
const SETS_FIELD = [
  new RegExp(`\\.(?:name|character|id|key)[\\s)]*${ASSIGNS}`),
  new RegExp(`\\[\\s*["'](?:name|character|id)["']\\s*\\][\\s)]*${ASSIGNS}`)
];
const SED_PAIR = /(?:^|[\s;{}/\d$'"])s([^\w\s\\])((?:\\.|(?!\1)[^\\])*)\1((?:\\.|(?!\1)[^\\])*)\1/g;
const CALL_PAIR = /\b(?:g?sub|replace|replaceAll|re\.sub)\(\s*r?(["'/])((?:\\.|(?!\1)[^\\])*)\1g?\s*[;,]\s*r?(["'])((?:\\.|(?!\3)[^\\])*)\3/g;
const IDENTITY_FIELD = /["'](?:name|character|id)["']\s*:/;
const WRITE_REDIRECTS = new Set(['>', '>>', '>|', '&>', '&>>', '<>']);
/** Commands whose last argument is the file they write. */
const WRITES_LAST = new Set(['mv', 'cp', 'install', 'ln', 'rsync']);
const WRITES_ALL = new Set(['tee', 'sponge']);
const IN_PLACE = new Set(['sed', 'perl', 'ruby', 'yq']);
const RUNS_CODE = /^(?:python[\d.]*|node|bun|deno|perl|ruby)$/;
const CODE_WRITES = /open\([^)]*["'][rwa]b?\+?["']|write|dump\(|rename|replace\(/i;
const MAX_NESTING = 3;

/** The protected file a command line changes an identity in, or null. */
function shellEdit(line: string, cwd: string | null, c: IdentityCall, kindOf: (p: string, cwd: string | null) => Kind | null, depth = 0): Kind | null {
  const lexed = lex(line);
  if ('refused' in lexed) return null; // not a line bash would run as written
  const vars: Record<string, string> = { ...c.env };
  const dirs: (string | null)[] = [cwd];
  const expand = (s: string): string => s.replace(/^~(?=\/|$)/, () => vars.HOME ?? '~').replace(/\$\{?([A-Za-z_]\w*)\}?/g, (all, name: string) => vars[name] ?? all);
  const named = (text: string): Kind | null => {
    for (const m of expand(text).matchAll(/[^\s"'=;,()[\]<>|]*(?:registry|roster|fleet|config)\.json/g)) {
      for (const dir of dirs) { const kind = kindOf(m[0], dir); if (kind) return kind; }
    }
    return null;
  };
  let file: Kind | null = null;
  let writes = false;
  let text = '';
  for (const cmd of lexed.commands) {
    for (const w of cmd.words) { const set = /^([A-Za-z_]\w*)=(.*)$/s.exec(w.text); if (set) vars[set[1]] = expand(set[2]); }
    const words = cmd.words.map((w) => w.text);
    const cd = words.indexOf('cd');
    if (cd >= 0 && words[cd + 1]) { const to = expand(words[cd + 1]); dirs.push(isAbsolute(to) ? to : cwd ? resolve(cwd, to) : null); }
    const all = [...words, ...cmd.heredocs];
    const kind = all.map(named).find(Boolean) ?? null;
    file ??= kind;
    text += all.join('\n') + '\n';
    if (depth < MAX_NESTING) {
      const inner = words.filter((w) => /\s/.test(w) && FILE_NAME.test(w) && words.some((x) => /^(?:-\w*c|eval)$/.test(x) && x !== w) && words.some((x) => /(?:^|\/)(?:ba|z|da)?sh$|^eval$/.test(x)));
      for (const w of inner) { const hit = shellEdit(expand(w), cwd, c, kindOf, depth + 1); if (hit) return hit; }
    }
    const target = cmd.redirects.find((r) => WRITE_REDIRECTS.has(r.op) && named(r.target));
    if (target) { writes = true; file ??= named(target.target); }
    const programs = words.map((w) => basename(w));
    if (programs.some((p) => WRITES_LAST.has(p)) && named(words[words.length - 1] ?? '')) writes = true;
    if (kind && programs.some((p) => WRITES_ALL.has(p))) writes = true;
    if (kind && programs.some((p) => IN_PLACE.has(p)) && words.some((w) => /^-(?!-)\w*i|^--in-?place/.test(w))) writes = true;
    if (programs.some((p) => RUNS_CODE.test(p)) && CODE_WRITES.test(all.join('\n'))) writes = true;
  }
  return file && writes && (SETS_FIELD.some((r) => r.test(text)) || replacesIdentity(text, c.hiveRoot)) ? file : null;
}

/** A search and replace that swaps a known id, name or character, or rewrites one of the three fields. */
function replacesIdentity(text: string, hiveRoot: string): boolean {
  const pairs = [...[...text.matchAll(SED_PAIR)].map((m) => [m[2], m[3]]), ...[...text.matchAll(CALL_PAIR)].map((m) => [m[2], m[4]])];
  if (!pairs.length) return false;
  const known = new Set<string>();
  const ids = new Set<string>();
  for (const [file, s] of [[join(hiveRoot, 'registry.json'), 'registry'], [join(hiveRoot, '..', 'roster.json'), 'roster']] as const) {
    let value: unknown;
    try { value = JSON.parse(readText(file) ?? '{}'); } catch { continue; }
    for (const x of seats(value, s)) { ids.add(x.id); for (const k of ['name', 'character']) if (typeof x.row[k] === 'string') known.add(x.row[k]); }
  }
  return pairs.some(([from, to]) => {
    const was = from.replace(/\\(.)/g, '$1');
    const now = to.replace(/\\(.)/g, '$1');
    if (was === now || now.includes('&')) return false;
    if (IDENTITY_FIELD.test(was)) return true;
    const word = (w: string, s: string): boolean => new RegExp(`(?<![\\w-])${escapeRegExp(w)}(?![\\w-])`).test(s);
    return [...ids].some((id) => word(id, was) && !word(id, now)) || known.has(was.replace(/^["'^]+|["'$]+$/g, ''));
  });
}
