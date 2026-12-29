import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { campTempDir } from './campTempDir';
import { cardAuthor } from '../shared/settleHandoff';
import { removeTreeSync } from './removeTree';
import type { RuleSkips } from './projects';

// Card 4946: the merge gate holds a card whose diff changes a declaration a recorded rule names, until the assignee
// confirms the rule still holds or updates the rule file in the same diff. Pure evaluator over git refs: the gate stores
// what it held on the card (card.ruleHold), and a ruleCheck patch confirms from that, with no git of its own.
// Git calls per evaluation: merge-base, ls-tree, diff and one cat-file --batch, plus git archive when .claude changed.

export const RULE_BYTES_LIMIT = 2 * 1024 * 1024;
/** Rule files a hold names in its text; the rest are counted. */
const RULE_FILES_SHOWN = 10;
const LINE_SHOWN_CHARS = 160;
const WIKILINK_TIMEOUT_MS = 10000;
const WIKILINK_BIN = path.join(os.homedir(), '.claude', 'bin', 'check-wikilinks');
const GIT_MAX_BUFFER = 64 * 1024 * 1024;
const MIN_IDENT = 4;

export type GitRun = (cwd: string, args: string[], input?: string) => { status: number | null; stdout: string; stderr: string };
export type CheckRun = (cmd: string, args: string[], opts: { cwd: string; timeoutMs: number }) => { status: number | null; stdout: string; stderr: string; signal?: string | null; error?: unknown };

export interface RuleMatch { path: string; line: number; text: string; ident: string }
/** What a confirmation covers: this rule text, these identifiers, these changed lines. */
export interface RuleEntry { path: string; ruleBlob: string; idents: string[]; diffDigest: string }
/** A stored confirmation (card.ruleChecks). */
export type RuleConfirmation = RuleEntry & { assignee: string };
export interface DeadLink { path: string; line: number; link: string }
export interface RuleHold { reason: string; matches: RuleMatch[]; entries: RuleEntry[]; wikilink?: DeadLink[] }
/** The log.jsonl row for a check that could not run: the done still passes, and this is the only trace. */
export interface RuleSkipRow { kind: 'rule-check-skipped'; id?: string; head: string; reason: string }
/** What the gate held a card on (card.ruleHold): the rules to confirm, and the head and dead links it judged. */
export interface CardRuleHold { entries: RuleEntry[]; head: string; repo: string; branch: string; wikilink?: true }

const defaultRuleGit: GitRun = (cwd, args, input) => {
  const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', input, maxBuffer: GIT_MAX_BUFFER });
  return { status: r.status ?? (r.error ? 1 : 0), stdout: r.stdout ?? '', stderr: r.stderr ?? (r.error ? r.error.message : '') };
};

const defaultCheckRun: CheckRun = (cmd, args, opts) => {
  const r = spawnSync(cmd, args, { cwd: opts.cwd, encoding: 'utf8', timeout: opts.timeoutMs, maxBuffer: GIT_MAX_BUFFER });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '', signal: r.signal, error: r.error };
};

interface Fail { ok: false; reason: string }
const unavailable = (why: string): Fail => ({ ok: false, reason: 'inputs unavailable: ' + why });
const isFail = (x: unknown): x is Fail => typeof x === 'object' && x !== null && (x as { ok?: unknown }).ok === false;

interface RuleMeta { path: string; sha: string; size: number }
interface Declaration { file: string; sign: '+' | '-'; text: string; names: string[] }
interface Tree { changed: Set<string>; lines: Declaration[]; files: Set<string>; rules: RuleMeta[] }

const RULE_FILE = /^\.claude\/(?:rules\/.+|skills\/[^/]+\/references\/.+)\.md$/;
const CODE_SPAN = /`([^`]+)`/g;
/** A code span that names one thing: Foo, Foo.Bar, Foo.Bar(x), Foo = 3. */
const NAMED = /^((?:[A-Za-z_]\w*\.)*)([A-Za-z_]\w*)(?:\(.*\))?(?:\s*=.*)?$/;
const TYPE_DECLARATION = /\b(?:class|struct|enum|interface|record|function|def|fn|type)\s+([A-Za-z_]\w*)/;
const MODIFIED = /^(?:\[[^\]]*\]\s*)*(?:public|private|protected|internal|static|readonly|const|virtual|override|abstract|sealed|async|partial|export|default|declare|let|var|event|delegate)\b/;
const MEMBER_NAME = /([A-Za-z_]\w*)\s*(?:<[^>()]*>)?\s*(?:\(|=(?!=)|\{|;|:)/;
const ASSIGNED = /^([A-Za-z_]\w*)\s*=(?!=)/;
const COMMENT = /^(?:\/\/|\*|\/\*|#)/;

/** An identifier only code spells: long enough, with an inner capital or an underscore. Plain words never hold a merge. */
const codeShaped = (id: string): boolean => id.length >= MIN_IDENT && (/[a-z0-9][A-Z]/.test(id) || /[A-Za-z0-9]_[A-Za-z0-9]/.test(id));

/** The names a changed line declares or sets. A line that only uses a name declares nothing, so callers never match. */
function declaredNames(text: string): string[] {
  const line = text.trim();
  if (!line || COMMENT.test(line)) return [];
  const names = [TYPE_DECLARATION.exec(line)?.[1], MODIFIED.test(line) ? MEMBER_NAME.exec(line)?.[1] : ASSIGNED.exec(line)?.[1]];
  return [...new Set(names.filter((n): n is string => !!n && codeShaped(n)))];
}

const sha1 = (s: string) => createHash('sha1').update(s).digest('hex');
const stem = (file: string) => path.posix.basename(file).replace(/\..*$/, '');

/** The declarations a diff changes. One removed here and added back unchanged elsewhere only moved. */
function readDiff(diff: string): Pick<Tree, 'changed' | 'lines' | 'files'> {
  const lines: Declaration[] = [];
  const files = new Set<string>();
  const deleted: string[] = [];
  const addedStems = new Set<string>();
  let file = '';
  let inHunk = false;
  for (const raw of diff.split('\n')) {
    const head = /^diff --git a\/(.*) b\/(.*)$/.exec(raw);
    if (head) { file = head[2]; files.add(file); inHunk = false; continue; }
    if (raw.startsWith('@@')) { inHunk = true; continue; }
    if (file.startsWith('.claude/') || /\.(?:meta|md)$/.test(file)) continue;
    if (!inHunk) {
      if (raw.startsWith('deleted file mode')) deleted.push(file);
      if (raw.startsWith('new file mode')) addedStems.add(stem(file));
      continue;
    }
    if (raw[0] !== '+' && raw[0] !== '-') continue;
    const names = declaredNames(raw.slice(1));
    if (names.length) lines.push({ file, sign: raw[0], text: raw.slice(1).trim(), names });
  }
  const added = new Set(lines.filter((l) => l.sign === '+').map((l) => l.text));
  const changed = new Set(lines.filter((l) => l.sign === '-' && !added.has(l.text)).flatMap((l) => l.names));
  for (const f of deleted) if (codeShaped(stem(f)) && !addedStems.has(stem(f))) { changed.add(stem(f)); lines.push({ file: f, sign: '-', text: '', names: [stem(f)] }); }
  return { changed, lines, files };
}

function readTree(o: { repo: string; targetRef: string; branchRef: string; git: GitRun }): Tree | Fail {
  if (!o.targetRef || !o.branchRef) return unavailable('empty ref');
  const call = (args: string[]): string | Fail => {
    try {
      const r = o.git(o.repo, args);
      return r.status === 0 ? r.stdout : unavailable(args[0] + ' exited ' + r.status + ': ' + String(r.stderr).trim().slice(0, 200));
    } catch (e) {
      return unavailable(args[0] + ' threw: ' + (e instanceof Error ? e.message : String(e)));
    }
  };
  const mb = call(['merge-base', o.targetRef, o.branchRef]);
  if (isFail(mb)) return mb;
  if (!mb.trim()) return unavailable('merge-base is empty');
  const ls = call(['ls-tree', '-r', '-l', '-z', o.branchRef, '--', '.claude/rules', '.claude/skills']);
  if (isFail(ls)) return ls;
  const rules: RuleMeta[] = [];
  for (const rec of ls.split('\0')) {
    const m = /^\d+ blob ([0-9a-f]+)\s+(\d+)\t(.+)$/.exec(rec);
    if (m && RULE_FILE.test(m[3])) rules.push({ path: m[3], sha: m[1], size: Number(m[2]) });
  }
  const total = rules.reduce((s, r) => s + r.size, 0);
  if (total > RULE_BYTES_LIMIT) return { ok: false, reason: 'the recorded rules total ' + total + ' bytes, over 2 MiB' };
  const df = call(['diff', '--no-color', '--no-ext-diff', '--no-renames', '--src-prefix=a/', '--dst-prefix=b/', '--unified=0', mb.trim(), o.branchRef]);
  return isFail(df) ? df : { ...readDiff(df), rules };
}

/** One cat-file --batch call for the given blobs. A short, missing or mis-headed blob fails the whole read. */
function readBlobs(o: { repo: string; git: GitRun }, shas: string[]): Map<string, string> | Fail {
  const out = new Map<string, string>();
  if (!shas.length) return out;
  let r: { status: number | null; stdout: string; stderr: string };
  try { r = o.git(o.repo, ['cat-file', '--batch'], shas.join('\n') + '\n'); } catch (e) { return unavailable('cat-file threw: ' + (e instanceof Error ? e.message : String(e))); }
  if (r.status !== 0) return unavailable('cat-file exited ' + r.status);
  const buf = Buffer.from(r.stdout, 'utf8');
  let pos = 0;
  for (const sha of shas) {
    const nl = buf.indexOf(10, pos);
    if (nl < 0) return unavailable('cat-file header missing for ' + sha);
    const header = buf.subarray(pos, nl).toString('utf8').split(' ');
    const size = Number(header[2]);
    if (header.length !== 3 || header[0] !== sha || header[1] !== 'blob' || !Number.isInteger(size) || size < 0) return unavailable('cat-file header bad for ' + sha);
    const start = nl + 1;
    const end = start + size;
    if (end >= buf.length || buf[end] !== 10) return unavailable('cat-file blob short for ' + sha);
    out.set(sha, buf.subarray(start, end).toString('utf8'));
    pos = end + 1;
  }
  return out;
}

/** The lines of a rule file whose code spans name a changed declaration. */
function ruleMatches(rulePath: string, text: string, changed: Set<string>): RuleMatch[] {
  const out: RuleMatch[] = [];
  text.split('\n').forEach((line, i) => {
    const named = new Set([...line.matchAll(CODE_SPAN)].map((m) => NAMED.exec(m[1].trim())?.[2]));
    for (const ident of named) if (ident && changed.has(ident)) out.push({ path: rulePath, line: i + 1, text: line.trim(), ident });
  });
  return out;
}

function entryFor(rule: RuleMeta, matches: RuleMatch[], lines: Declaration[]): RuleEntry {
  const idents = [...new Set(matches.map((m) => m.ident))].sort();
  const picked = lines.filter((l) => l.names.some((n) => idents.includes(n))).map((l) => l.file + '\0' + l.sign + l.text).sort();
  return { path: rule.path, ruleBlob: rule.sha, idents, diffDigest: sha1(picked.join('\n')) };
}

/** Does a stored confirmation cover this entry? Same assignee, rule text, identifiers and changed lines. */
export function confirms(stored: unknown, e: RuleEntry, assignee: unknown): boolean {
  if (!stored || typeof stored !== 'object') return false;
  const c = stored as Partial<RuleConfirmation>;
  return c.path === e.path && !!c.assignee && c.assignee === assignee && c.ruleBlob === e.ruleBlob && c.diffDigest === e.diffDigest
    && Array.isArray(c.idents) && [...c.idents].sort().join() === e.idents.join();
}

/** Whose word a confirmation is: the card's worker, also once a hand-off to review released the assignee (card 3523). */
export const ruleWorker = (card: object): string => cardAuthor(card as Parameters<typeof cardAuthor>[0]);

/** Only a ruleCheck and its note: what the worker of a held, handed-off card may still patch. */
export function confirmsReleasedHold(card: Record<string, unknown>, sender: string, fields: readonly string[]): boolean {
  return !card.assignee && !!card.ruleHold && ruleWorker(card) === sender && fields.includes('ruleCheck') && fields.every((f) => f === 'ruleCheck' || f === 'notesAppend');
}

/** The confirmations a ruleCheck patch stores for the rules the card is held on, or why it is refused. */
export function planRuleCheck(card: Record<string, unknown>, paths: unknown, evidence: unknown): RuleConfirmation[] | string {
  const held = (card.ruleHold as CardRuleHold | undefined)?.entries ?? [];
  if (!held.length) return 'no recorded rule is held on this card, so there is nothing to confirm';
  const named = held.map((e) => e.path);
  if (!Array.isArray(paths) || !paths.length || paths.some((p) => !named.includes(p))) return `ruleCheck lists rule files this card is held on: ${named.join(', ')}`;
  if (typeof evidence !== 'string' || !evidence.trim()) return 'ruleCheck needs notesAppend: what you checked and why each rule still holds';
  const prior = Array.isArray(card.ruleChecks) ? card.ruleChecks as RuleConfirmation[] : [];
  return [...prior.filter((c) => !paths.includes(c.path)), ...held.filter((e) => paths.includes(e.path)).map((e) => ({ ...e, assignee: ruleWorker(card) }))];
}

/** Every rule the card is held on is confirmed. A dead wikilink is only cleared by a commit. */
export function ruleHoldAnswered(card: { ruleHold?: CardRuleHold; ruleChecks?: readonly unknown[] }): boolean {
  const held = card.ruleHold;
  return !held || (!held.wikilink && held.entries.every((e) => (card.ruleChecks ?? []).some((c) => confirms(c, e, ruleWorker(card)))));
}

function parseLinks(stdout: string, dir: string): { path: string; line: number; link: string }[] {
  const out: { path: string; line: number; link: string }[] = [];
  for (const raw of stdout.split('\n')) {
    const m = /^(.+?):(\d+): \[\[(.+)\]\]$/.exec(raw.trim());
    if (m) out.push({ path: path.relative(dir, m[1]), line: Number(m[2]), link: m[3] });
  }
  return out;
}

type LinkRun = { ok: true; links: { path: string; line: number; link: string }[] } | Fail;

function runChecker(run: CheckRun, dir: string): LinkRun {
  let r: ReturnType<CheckRun>;
  try { r = run(WIKILINK_BIN, [dir], { cwd: dir, timeoutMs: WIKILINK_TIMEOUT_MS }); } catch (e) { return unavailable('check-wikilinks threw: ' + (e instanceof Error ? e.message : String(e))); }
  if (r.error || r.signal || (r.status !== 0 && r.status !== 1)) return unavailable('check-wikilinks ended with status ' + r.status + (r.signal ? ' ' + r.signal : ''));
  const links = parseLinks(r.stdout, dir);
  if (r.status === 1 && links.length === 0) return unavailable('check-wikilinks exited 1 with no links');
  return { ok: true, links };
}

/** Dead links the branch adds over the target (by file and link text, so a shifted line is not new). Fails open. Only
 *  .claude is unpacked: it is all check-wikilinks reads in a repo, and a full checkout of a Unity repo is gigabytes. */
function deadLinksAdded(o: { repo: string; targetRef: string; branchRef: string; git: GitRun; run: CheckRun }): DeadLink[] | Fail {
  let dir = '';
  try {
    dir = campTempDir('wikilinks');
    const linksAt = (name: string, ref: string): LinkRun => {
      const at = path.join(dir, name);
      const packed = o.git(o.repo, ['-c', 'core.autocrlf=false', 'archive', '--format=tar', '--prefix=' + name + '/', '-o', at + '.tar', ref, '--', '.claude']);
      if (packed.status !== 0) return unavailable(name + ' archive failed: ' + String(packed.stderr).trim());
      const un = spawnSync('tar', ['-xf', at + '.tar', '-C', dir], { encoding: 'utf8' });
      return un.status === 0 ? runChecker(o.run, at) : unavailable(name + ' unpack failed: ' + String(un.stderr).trim());
    };
    const branch = linksAt('branch', o.branchRef);
    if (!branch.ok || !branch.links.length) return branch.ok ? [] : branch;
    const target = linksAt('target', o.targetRef);
    if (!target.ok) return target;
    const known = target.links.map((l) => l.path + '|' + l.link);
    return branch.links.filter((l) => {
      const i = known.indexOf(l.path + '|' + l.link);
      if (i >= 0) known.splice(i, 1);
      return i < 0;
    });
  } catch (e) {
    return unavailable(e instanceof Error ? e.message : String(e));
  } finally {
    if (dir) removeTreeSync(dir);
  }
}

function reasonOf(matches: RuleMatch[], links: DeadLink[]): string {
  const parts: string[] = [];
  const files = [...new Set(matches.map((m) => m.path))];
  if (files.length) {
    const shown = files.slice(0, RULE_FILES_SHOWN).map((f) => {
      const own = matches.filter((m) => m.path === f);
      return `${own.map((m) => `${f}:${m.line} (${m.ident})`).join(', ')} "${own[0].text.slice(0, LINE_SHOWN_CHARS)}"`;
    });
    parts.push('recorded rules name code this card changed: ' + shown.join('; ') + (files.length > RULE_FILES_SHOWN ? `; and ${files.length - RULE_FILES_SHOWN} more: ${files.slice(RULE_FILES_SHOWN).join(', ')}` : ''));
  }
  if (links.length) parts.push('dead wikilinks added: ' + links.map((l) => `${l.path}:${l.line} [[${l.link}]]`).join(', '));
  return parts.join('; ');
}

/** The gate's rule hold: null when nothing is held. An input that cannot be read passes with a logged reason (fail open). */
export function ruleHoldReason(o: { repo: string; targetRef: string; branchRef: string; ruleChecks: readonly unknown[]; assignee: unknown; skips?: RuleSkips; git?: GitRun; run?: CheckRun; log?: (m: string) => void }): RuleHold | null {
  const log = o.log ?? (() => {});
  const git = o.git ?? defaultRuleGit;
  const tree = readTree({ repo: o.repo, targetRef: o.targetRef, branchRef: o.branchRef, git });
  if (isFail(tree)) { log('rule check skipped: ' + tree.reason); return null; }
  for (const name of o.skips?.names ?? []) tree.changed.delete(name);
  const matches: RuleMatch[] = [];
  const entries: RuleEntry[] = [];
  // A rule file this diff edits was updated on this card.
  const rules = tree.changed.size ? tree.rules.filter((r) => !tree.files.has(r.path)) : [];
  const texts = readBlobs({ repo: o.repo, git }, rules.map((r) => r.sha));
  if (isFail(texts)) { log('rule check skipped: ' + texts.reason); return null; }
  for (const rule of rules) {
    const found = ruleMatches(rule.path, texts.get(rule.sha) ?? '', tree.changed);
    if (!found.length) continue;
    const entry = entryFor(rule, found, tree.lines);
    if (o.ruleChecks.some((c) => confirms(c, entry, o.assignee))) continue;
    matches.push(...found);
    entries.push(entry);
  }
  const added = [...tree.files].some((f) => f.startsWith('.claude/'))
    ? deadLinksAdded({ repo: o.repo, targetRef: o.targetRef, branchRef: o.branchRef, git, run: o.run ?? defaultCheckRun })
    : [];
  if (isFail(added)) log('wikilink check skipped: ' + added.reason);
  const links = isFail(added) ? [] : added;
  if (!entries.length && !links.length) return null;
  return { reason: reasonOf(matches, links) + (o.skips?.problem ? `; ${o.skips.problem}` : ''), matches, entries, ...(links.length ? { wikilink: links } : {}) };
}

/** The merge tool's rule hold: the refusal text when the card's diff is held, else null. A card the ledger lacks skips the check with a console line; a check that cannot run (tasks null: no readable ledger) goes to skipped. */
export function cardRuleHoldMessage(cardId: string | undefined, tasks: readonly unknown[] | null, o: { repo: string; targetRef: string; branchRef: string; skips?: RuleSkips; run?: CheckRun; skipped?: (reason: string) => void }): string | null {
  const log = (m: string): void => { console.warn(`[ruleCheck] ${m}`); o.skipped?.(m); };
  if (!tasks) { log('rule check skipped: the hive ledger tasks.json cannot be read'); return null; }
  const card = cardId ? tasks.find((t) => (t as { id?: unknown } | null)?.id === cardId) as Record<string, unknown> | undefined : undefined;
  if (!card) { console.warn(`[ruleCheck] rule check skipped: no card ${cardId ?? '(none)'} in the ledger`); return null; }
  const held = ruleHoldReason({ ...o, ruleChecks: Array.isArray(card.ruleChecks) ? card.ruleChecks : [], assignee: ruleWorker(card), log });
  return held ? `card ${cardId} is held: ${held.reason}. Its assignee confirms or updates them once its done is held at the merge gate` : null;
}
