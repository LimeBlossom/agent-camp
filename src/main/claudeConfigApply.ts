// Card 650: a change to the claude-config repo (~/.claude) lands only through Lime's own approval of the exact diff.
// The worker's patch is input only: Camp builds the tree from it, and Lime reads Camp's own diff of main against that
// tree. The approval rebuilds the tree from that diff and writes its content, outside the jail. main moves first, then
// the files, then the index, so a refusal before main moves has written nothing and a death after it is finished by the
// sweep. A card's own change (claudeProposal.ts, route 'lime') takes the same path: askLime posts the ask on the
// reviewer's accept, the answer closes the card with the landing, and a refusal gives the card back to its worker.
// State on the entry: applying -> committed -> pushed, or refused / declined. A 'refused' or 'declined' entry is spent.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { claudeConfigDir } from './claudeConfigFence';
import { gitTextEnv } from './suiteNode';
import { pushTarget } from './pushTarget';
import { removeTreeSync } from './removeTree';
import { campTempDir } from './campTempDir';
import { classifyAskAnswer } from './approvedMerge';
import { isQuestionAnswer } from '../shared/askAnswerClass';
import { isBacklogged } from '../shared/backlog';
import { isCardBlocked } from '../shared/waitingOn';
import { joinNote } from './taskPatch';
import { cardAuthor } from '../shared/settleHandoff';
import { dismissedByLime } from '../shared/owedQuestion';
import { answerLine, askStands, declinedChanges, isBoundAsk, limeChangeOpen } from './claudeCardState';
import type { HiveManager } from './hive';
import type { ConfigChange, HiveTask } from './hiveTypes';

export const MAX_CONFIG_PATCH_CHARS = 20000;
/** Pushes tried before the Boss is told to push by hand. */
export const CONFIG_PUSH_TRIES = 3;
/** Opens the summary ask_lime appends to the question; also how a question is known for a config ask when its card is gone. */
const BLOCK_HEAD = '**Config change (~/.claude)**';
const TARGET = 'main';
const REF = `refs/heads/${TARGET}`;
const ALLOWED_FILES = new Set(['CLAUDE.md', 'settings.json', 'statusline.sh']);
const ALLOWED_DIRS = new Set(['rules', 'hooks', 'bin', 'skills', 'agents', 'commands', 'tests', 'memory']);
const FETCH_HINT = 'In your copy run "git fetch", then "git rebase --autostash origin/main", check your files and send your done again';
const FILE_MODES = new Set(['100644', '100755']);
const GIT_TIMEOUT_MS = 30_000;
const GIT_MAX_OUTPUT = 64 * 1024 * 1024;
/** Fixed here so no git config changes what Lime is shown. */
const DIFF = ['-c', 'diff.suppressBlankEmpty=false', '-c', 'core.quotePath=true', 'diff-tree', '-r', '--no-renames', '--no-textconv', '--no-ext-diff'];
const PATCH = ['-p', '-U3', '--full-index', '--no-color', '--src-prefix=a/', '--dst-prefix=b/'];
/** Control, bidirectional and invisible characters and line separators show differently from what is written. Tab, newline and the emoji joiner and selector are fine. */
const UNSHOWABLE = /(?![\t\n\u200D\uFE0F])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u;
/** The whole alphabet of a path: Lime reads paths outside the diff's fence, where a line break or markup would hide text. */
const PLAIN_PATH = /^[A-Za-z0-9 ._/-]+$/;
const quoted = (path: string): string => JSON.stringify(path).replace(/[^ -~]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);

interface Git { ok: boolean; raw: Buffer; out: string; err: string }
function git(repo: string, args: string[], opts: { input?: string | Buffer; env?: NodeJS.ProcessEnv } = {}): Git {
  const r = spawnSync('git', ['-C', repo, ...args], { input: opts.input, env: { ...gitTextEnv(), ...opts.env }, timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_OUTPUT });
  const raw = r.stdout ?? Buffer.alloc(0);
  return { ok: r.status === 0, raw, out: raw.toString('utf8'), err: (r.stderr?.toString('utf8') || r.error?.message || '').trim() };
}

/** One touched path; from and to are its "mode sha" before and after, '' where it does not exist. */
interface Touched { path: string; from: string; to: string }

/** The one path rule, run when the question is asked and again at every apply. */
function pathError(repo: string, { path, from, to }: Touched): string | null {
  if (!PLAIN_PATH.test(path)) return `the path ${quoted(path)} is refused: use only plain letters, digits, space, dot, underscore, hyphen and slash`;
  const parts = path.split('/');
  const allowed = parts.length === 1 ? ALLOWED_FILES.has(path) : ALLOWED_DIRS.has(parts[0]);
  // memory/ takes only a visible Markdown file directly inside it, never a folder below it.
  if (parts[0] === 'memory' && (parts.length !== 2 || parts[1].startsWith('.') || !path.endsWith('.md'))) return `${path}: memory/ takes only a .md file directly inside it`;
  if (!allowed || parts.some((p) => p === '.git' || p === '.gitignore' || p === '.gitattributes')) return `${path} is outside what a config change may touch`;
  const mode = [from, to].map((side) => side.split(' ')[0]).find((side) => side && !FILE_MODES.has(side));
  if (mode) return `${path}: mode ${mode} is refused (no symlinks or gitlinks)`;
  if (git(repo, ['check-ignore', '-q', '--no-index', '--', path]).ok) return `${path} is git-ignored`;
  let dir = dirname(join(repo, path));
  while (!existsSync(dir)) dir = dirname(dir);
  if (relative(realpathSync(repo), realpathSync(dir)) !== relative(repo, dir)) return `${path}: a parent directory is a symlink`;
  return null;
}

function touched(repo: string, base: string, tree: string, env?: NodeJS.ProcessEnv): Touched[] {
  const raw = git(repo, [...DIFF, '--raw', '--no-abbrev', '-z', base, tree], { env }).out.split('\0');
  const files: Touched[] = [];
  for (let i = 0; i + 1 < raw.length; i += 2) {
    const [oldMode, newMode, oldSha, newSha] = raw[i].slice(1).split(' ');
    const side = (mode: string, sha: string): string => (mode === '000000' ? '' : `${mode} ${sha}`);
    files.push({ path: raw[i + 1], from: side(oldMode, oldSha), to: side(newMode, newSha) });
  }
  return files;
}

/** "mode sha" of the bytes on disk, '' for no file, 'other' for a link or folder. */
function onDisk(repo: string, path: string): string {
  const stat = lstatSync(join(repo, path), { throwIfNoEntry: false });
  if (!stat) return '';
  if (!stat.isFile()) return 'other';
  return `${stat.mode & 0o100 ? '100755' : '100644'} ${git(repo, ['hash-object', '--no-filters', '--', path]).out.trim()}`;
}

/** path -> "mode sha" for every line of `ls-files -s -z` or `ls-tree -r -z`; an unmerged path matches no version. */
function listed(repo: string, args: string[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const line of git(repo, args).out.split('\0').filter(Boolean)) {
    const [, mode, sha, stage, path] = /^(\d+) (?:blob |commit )?([0-9a-f]+)(?: (\d))?\t([\s\S]*)$/.exec(line) ?? [];
    map.set(path, stage && stage !== '0' ? 'unmerged' : `${mode} ${sha}`);
  }
  return map;
}

/** The path rules, and every touched file at its old or new version on disk and in the index: anything else is someone's edit. */
function filesError(repo: string, files: Touched[]): string | null {
  const index = listed(repo, ['ls-files', '-s', '-z']);
  for (const file of files) {
    const bad = pathError(repo, file);
    if (bad) return bad;
    for (const now of [onDisk(repo, file.path), index.get(file.path) ?? '']) {
      if (now !== file.from && now !== file.to) return `${file.path} has an uncommitted or staged edit; commit or undo it first`;
    }
  }
  return null;
}

/** A touched path with its added and removed line counts, from git's numstat of Camp's own diff. */
type Counted = Touched & { added: number; removed: number };
type Built = { ok: true; base: string; tree: string; diff: string; files: Counted[] } | { ok: false; error: string };

/** The patch applied to main in a scratch index, and Camp's own diff of the result, which is all Lime sees and Camp writes.
 *  Without `keep` new objects go to the scratch dir: the ask runs in the Boss's jail, where the repo is read-only. */
function build(repo: string, patch: string | Buffer, keep = false): Built {
  const head = git(repo, ['rev-parse', '--verify', REF]);
  if (!head.ok) return { ok: false, error: `cannot read ${TARGET} of ${repo}: ${head.err}` };
  const base = head.out.trim();
  const dir = campTempDir('config-index');
  try {
    const env: NodeJS.ProcessEnv = { GIT_INDEX_FILE: join(dir, 'index') };
    if (!keep) {
      env.GIT_OBJECT_DIRECTORY = join(dir, 'objects');
      env.GIT_ALTERNATE_OBJECT_DIRECTORIES = resolve(repo, git(repo, ['rev-parse', '--git-path', 'objects']).out.trim());
      mkdirSync(env.GIT_OBJECT_DIRECTORY);
    }
    const read = git(repo, ['read-tree', base], { env });
    if (!read.ok) return { ok: false, error: read.err };
    const applied = git(repo, ['apply', '--cached', '--whitespace=nowarn', '-'], { env, input: patch });
    if (!applied.ok) return { ok: false, error: `the patch is stale: it does not apply to ${TARGET} (${applied.err})` };
    const wrote = git(repo, ['write-tree'], { env });
    if (!wrote.ok) return { ok: false, error: wrote.err };
    const tree = wrote.out.trim();
    const files = touched(repo, base, tree, env);
    if (!files.length) return { ok: false, error: 'the patch changes nothing' };
    if (files.some((a) => files.some((b) => b.path.startsWith(`${a.path}/`)))) return { ok: false, error: 'the patch turns a file into a folder or back; split it' };
    const bad = filesError(repo, files);
    if (bad) return { ok: false, error: bad };
    const counts = git(repo, [...DIFF, '--numstat', '-z', base, tree], { env });
    const shown = git(repo, [...DIFF, ...PATCH, base, tree], { env });
    if (!counts.ok || !shown.ok) return { ok: false, error: `git diff-tree failed: ${counts.err || shown.err}` };
    if (/(^|\0)-\t-\t/.test(counts.out)) return { ok: false, error: 'git counts a file in it as binary, so Lime could not read what they approve' };
    if (shown.out.length > MAX_CONFIG_PATCH_CHARS) return { ok: false, error: `the diff is ${shown.out.length} characters, over ${MAX_CONFIG_PATCH_CHARS}; split it` };
    if (!Buffer.from(shown.out, 'utf8').equals(shown.raw) || UNSHOWABLE.test(shown.out)) {
      return { ok: false, error: 'the diff holds a control, bidirectional or invisible character or text that is not UTF-8, so it would not show as it is written' };
    }
    const lines = new Map(counts.out.split('\0').filter(Boolean).map((row) => row.split('\t')).map(([added, removed, path]) => [path, { added: Number(added), removed: Number(removed) }]));
    return { ok: true, base, tree, diff: shown.out, files: files.map((f) => ({ ...f, ...lines.get(f.path)! })) };
  } finally { removeTreeSync(dir); }
}

/** `rev`'s change since `base`, as Lime would be shown it on `main` now; an error says what the worker must do. */
export function previewChange(repo: string, base: string, rev: string): Built {
  const inMain = listed(repo, ['ls-tree', '-r', '-z', REF]);
  const moved = touched(repo, base, rev).find((f) => (inMain.get(f.path) ?? '') !== f.from);
  if (moved) return { ok: false, error: `${moved.path} has changed in the live ~/.claude since your copy was made. ${FETCH_HINT}` };
  const patch = git(repo, [...DIFF, ...PATCH, '--binary', base, rev]);
  if (!patch.ok) return { ok: false, error: `git diff-tree failed: ${patch.err}` };
  const built = build(repo, patch.raw);
  return !built.ok && /uncommitted or staged edit/.test(built.error) ? { ok: false, error: `the live file ${built.error}. When it is, ${FETCH_HINT[0].toLowerCase()}${FETCH_HINT.slice(1)}` } : built;
}

/** The block asks opened before the summary put under their question: why and the whole diff, fenced. Only binds those still open. */
function diffBlock(why: string, diff: string): string {
  const longest = Math.max(2, ...(diff.match(/`+/g) ?? []).map((run) => run.length));
  const fence = '`'.repeat(longest + 1);
  return `Why: ${why}\n\n${fence}diff\n${diff}${fence}`;
}

/** What Lime reads under the question: Camp's own file list and line counts, and why. The diff itself sits behind "Show the code". */
const askBlock = (files: Counted[], why: string): string => [BLOCK_HEAD, ...files.map((f) => `- \`${f.path}\`: +${f.added} -${f.removed}`), '', `Why: ${why}`].join('\n');

const digestOf = ({ diff, base, tree }: Pick<ConfigChange, 'diff' | 'base' | 'tree'>): string => createHash('sha256').update(`${base}\0${tree}\0${diff}`).digest('hex');

/** The question with its block under it. A fence the question left open is closed first, or the block would read as code. A change
 *  that summarises like an earlier ask on the card gets a version line: answers are matched by the question's text. */
export function configQuestion(prior: unknown, question: string, block: string, diff: string): string {
  let open = '';
  for (const line of question.split(/\r\n?|\n/)) {
    const [, run, rest] = /^\s*(`{3,})(.*)$/.exec(line) ?? [];
    if (run && !open) open = run;
    else if (run && run.length >= open.length && !rest.trim()) open = '';
  }
  const head = `${question.trimEnd()}${open ? `\n${open}` : ''}\n\n`;
  const asked = (Array.isArray(prior) ? prior : []) as Array<{ q?: unknown; configChange?: { diff?: unknown } } | null>;
  let q = head + block;
  for (let version = 2; asked.some((e) => e?.q === q && e.configChange?.diff !== diff); version++) q = `${head}Version ${version} of this change\n\n${block}`;
  return q;
}

/** The question without its diff, for any text that lands in an agent's context. */
export function withoutConfigDiff(q: string): string {
  const at = q.indexOf(BLOCK_HEAD);
  return at < 0 ? q : `${q.slice(0, at).trimEnd()} (config change diff omitted)`;
}

/** ask_lime's check and question block for on_approve {type:"claude-config", patch, why}. */
export function prepareConfigAsk(onApprove: unknown, repo = claudeConfigDir()): { ok: true; change: Pick<ConfigChange, 'diff' | 'base' | 'tree' | 'why' | 'digest'>; block: string } | { ok: false; error: string } {
  const a = (onApprove ?? {}) as { patch?: unknown; why?: unknown };
  const why = typeof a.why === 'string' ? a.why.trim().replace(/\s+/g, ' ') : '';
  if (typeof a.patch !== 'string' || !a.patch || !why) return { ok: false, error: 'on_approve claude-config needs patch (absolute path of a git diff against ~/.claude) and why' };
  if (UNSHOWABLE.test(why)) return { ok: false, error: 'on_approve: why holds a control, bidirectional or invisible character' };
  let patch: Buffer;
  try { patch = readFileSync(a.patch); } catch (e) { return { ok: false, error: `on_approve: cannot read the patch: ${(e as Error).message}` }; }
  if (patch.length > MAX_CONFIG_PATCH_CHARS) return { ok: false, error: `on_approve: the patch is ${patch.length} bytes, over ${MAX_CONFIG_PATCH_CHARS}; split it` };
  const seen = build(repo, patch);
  if (!seen.ok) return { ok: false, error: `on_approve: ${seen.error}` };
  const { base, tree, diff, files } = seen;
  return { ok: true, change: { diff, base, tree, why, digest: digestOf({ diff, base, tree }) }, block: askBlock(files, why) };
}

/** askLime's claude-config branch: undefined for any other on_approve, else the prepared ask or its refusal. */
export function configAskOf(opts: { onApprove?: unknown; approveAnswers?: unknown; tokens?: unknown }): ReturnType<typeof prepareConfigAsk> | undefined {
  if ((opts.onApprove as { type?: unknown } | undefined)?.type !== 'claude-config') return undefined;
  if (opts.approveAnswers !== undefined || opts.tokens !== undefined) return { ok: false, error: 'a claude-config ask takes no approve_answers or tokens: Lime answers yes or no to the diff' };
  return prepareConfigAsk(opts.onApprove);
}

// ---- the card ----

type Entry = NonNullable<HiveTask['humanQA']>[number];
const cardOf = (hive: HiveManager, id: string): HiveTask | undefined => ((hive.readLedger() ?? []) as Array<HiveTask | null>).find((t) => t?.id === id) as HiveTask | undefined;
const changeAt = (hive: HiveManager, id: string, at: number): ConfigChange | undefined => cardOf(hive, id)?.humanQA?.[at]?.configChange;
const closed = (card: HiveTask): boolean => card.status === 'done' || isBacklogged(card);

/** One card write of the entry's change (and, with unblock, the card back to todo unless a held answer or
 *  any wait the ordinary answer route honors still blocks it); false when it did not land. */
function stamp(hive: HiveManager, id: string, at: number, set: Partial<ConfigChange>, outcome?: string): boolean {
  const card = cardOf(hive, id);
  const entry = card?.humanQA?.[at];
  if (!card || !entry?.configChange) return false;
  const next = { ...entry.configChange, ...set };
  const humanQA = (card.humanQA as Entry[]).map((e, i) => (i === at ? { ...e, configChange: next } : e));
  const notes: unknown = outcome ? joinNote((card as { notes?: unknown }).notes, outcome) : undefined;
  const reopen = !!outcome && card.status === 'blocked' && !card.heldAnswer && !isCardBlocked({ ...card, humanQA }, hive.readLedger() ?? []);
  try { hive.patchTask(id, { humanQA, ...(notes ? { notes } : {}), ...(reopen ? { status: 'todo' as const } : {}) } as Partial<Omit<HiveTask, 'id'>>); } catch (e) { console.error('[claude-config stamp]', e); }
  return JSON.stringify(changeAt(hive, id, at)) === JSON.stringify(next);
}

const tell = (hive: HiveManager, to: string | undefined, id: string, what: string, body: string): void => {
  if (to) hive.send({ to, act: 'inform', subject: `Config change on ${id}: ${what}`, body }, 'human');
};
const godOf = (hive: HiveManager): string => hive.registry().godId ?? 'god';

/** Hands a card nothing blocks on as any todo card is: no restart of a busy worker, and a pool card goes back to the pool. */
function wake(hive: HiveManager, id: string): void {
  const card = cardOf(hive, id);
  const assignee = card?.assignee;
  if (assignee && !isCardBlocked(card, hive.readLedger() ?? [])) hive.startOrRequeueTodoCard(id, assignee);
}

/** The result mails, sent once; neither carries the question or its diff. */
function report(hive: HiveManager, id: string, at: number): void {
  const card = cardOf(hive, id);
  const change = card?.humanQA?.[at]?.configChange;
  // A card's own change ends with its card: closed when it landed, back with its worker when it did not.
  if (!card || !change || change.told || change.head) return;
  if (change.state === 'refused') {
    tell(hive, godOf(hive), id, 'refused', `Config change on ${id} was refused: ${change.reason}.`);
  } else if (change.state === 'committed' || change.state === 'pushed') {
    const sha = (change.commit ?? '').slice(0, 7);
    const body = `Config change on ${id} is live in ~/.claude, commit ${sha} (${change.files?.join(', ') ?? ''}). The push follows; you hear again only if it fails.`;
    tell(hive, card.assignee, id, 'applied', body);
    tell(hive, godOf(hive), id, 'applied', body);
  } else return;
  stamp(hive, id, at, { told: true });
}

/** What puts a card back with the worker its change came from, unless another wait still blocks it or it is shelved. */
function backToWorker(hive: HiveManager, card: HiveTask, patch: Partial<HiveTask>, note: string): Partial<HiveTask> {
  const next = { ...patch, review: undefined, notes: joinNote((card as { notes?: unknown }).notes, note) } as Partial<HiveTask>;
  if (closed(card) || card.heldAnswer || isCardBlocked({ ...card, ...next }, hive.readLedger() ?? [])) return next;
  const worker = hive.registry().agents[cardAuthor(card)];
  const canHold = !!worker && !worker.isGod && !worker.archived;
  // 'manual' as in askForFreshDone: a pool card would be taken off a worker that is busy now, with its copy.
  return { ...next, status: 'todo', bossTriage: undefined, ...(canHold ? { assignee: cardAuthor(card), assignment: 'manual' as const, releasedBy: undefined, preferredUntil: undefined } : {}) };
}

/** The write of backToWorker, one mail to the worker and its start. */
function giveBack(hive: HiveManager, id: string, patch: Partial<HiveTask>, what: string, line: string): boolean {
  const card = cardOf(hive, id);
  if (!card || !hive.patchTask(id, backToWorker(hive, card, patch, line) as Partial<Omit<HiveTask, 'id'>>)) return false;
  if (closed(card)) return true;
  tell(hive, cardAuthor(card) || undefined, id, what, line);
  wake(hive, id);
  return true;
}

const entrySet = (card: HiveTask, at: number, set: Partial<ConfigChange>): Entry[] =>
  (card.humanQA as Entry[]).map((e, i) => (i === at ? { ...e, configChange: { ...(e.configChange as ConfigChange), ...set } } : e));

/** Ends the card's change for now: the refusal is on it, no accept is, and its worker hears why once. */
function failChange(hive: HiveManager, id: string, why: string, at?: number, extra: Partial<HiveTask> = {}): boolean {
  const card = cardOf(hive, id);
  if (!card?.claudeChange) return false;
  const { accepted: _accepted, ...change } = card.claudeChange;
  const ended = at === undefined ? {} : { humanQA: entrySet(card, at, { state: 'refused', reason: why, told: true }) };
  return giveBack(hive, id, { ...extra, ...ended, claudeChange: { ...change, failed: why } }, 'not applied',
    `The ~/.claude change on ${id} was not applied: ${why}. Nothing in ~/.claude changed. Your next done must carry the files again, or claudeChange with paths [] to withdraw the change.`);
}

/** The reviewer accepted the card's change for Lime: one write holds the accept and the ask, or the refusal. */
export function askLime(hive: HiveManager, id: string, mark: string, patch: Partial<HiveTask>): void {
  const card = cardOf(hive, id);
  const c = card?.claudeChange;
  if (!card || !c) return;
  const repo = claudeConfigDir();
  const branch = hive.cardRepoBranch(card, card.review?.done);
  const seen = branch ? { ok: false as const, error: repoWorkError(branch) } : previewChange(repo, c.base, c.head);
  if (!seen.ok) { failChange(hive, id, seen.error, undefined, patch); return; }
  const why = git(repo, ['log', '-1', '--format=%s', c.head]).out.trim().replace(new RegExp(UNSHOWABLE, 'gu'), ' ') || id;
  const earlier = declinedChanges(card).filter((no) => no.files.some((d) => seen.files.some((f) => f.path === d.path && f.to === d.to)))
    .map((no) => `You were asked about ${no.files.map((f) => f.path).join(', ')} before. ${no.line}.`);
  const net = (patch.tokens ?? card.tokens) as { net?: unknown; reason?: unknown } | undefined;
  const question = [`${card.title}: apply this change to ~/.claude? The reviewer accepted it.`, ...earlier,
    ...(net?.net === 'higher' ? [`Token cost goes up: ${String(net.reason ?? 'no reason given')}`] : [])].join('\n\n');
  const entry: Entry = {
    q: configQuestion(card.humanQA, question, askBlock(seen.files, why), seen.diff), askedAt: new Date().toISOString(), askedBy: 'harness', answers: 'yes_no',
    configChange: { diff: seen.diff, base: seen.base, tree: seen.tree, why, digest: digestOf(seen), head: c.head }
  };
  const asked = hive.patchTask(id, { ...patch, claudeChange: { ...c, accepted: { mark } }, review: undefined, status: 'blocked', humanQA: [...(card.humanQA ?? []), entry] } as Partial<Omit<HiveTask, 'id'>>);
  hive.appendLog({ kind: asked ? 'claude-change-asked' : 'claude-change-ask-refused', id, head: c.head });
}

export const repoWorkError = (branch: string): string => `${branch} holds unmerged work of this card. A ~/.claude change that needs Lime's approval goes on its own card; here, withdraw it with claudeChange paths []`;

/** Lime's no, by answer or by closing the question: on the entry and, when the card still carries that commit, on the change. */
function declineChange(hive: HiveManager, id: string, at: number, a: string | undefined): void {
  const card = cardOf(hive, id);
  const entry = card?.humanQA?.[at];
  if (!card || !isBoundAsk(entry)) return;
  const line = answerLine({ a });
  const mine = card.claudeChange?.head === entry.configChange.head && limeChangeOpen(card);
  const humanQA = entrySet(card, at, { state: 'declined' });
  if (!mine) { hive.patchTask(id, { humanQA } as Partial<Omit<HiveTask, 'id'>>); return; }
  giveBack(hive, id, { humanQA, claudeChange: { ...(card.claudeChange as NonNullable<HiveTask['claudeChange']>), declined: line } }, 'not approved',
    `The ~/.claude change on ${id} was not applied. ${line}. Change the files and send your done, or send it without a claudeChange when nothing is left to do there.`);
}

/** Lime closed the question on the phone or desktop without an answer: that is a no. */
export function declineDismissed(hive: HiveManager, id: string): void {
  (cardOf(hive, id)?.humanQA ?? []).forEach((e, at) => {
    if (isBoundAsk(e) && !e.a && !e.configChange.state && dismissedByLime(e)) declineChange(hive, id, at, undefined);
  });
}

/** The landing of a card's own change: the commit, the landing on the card and the close are one write. */
function landedOnCard(hive: HiveManager, id: string, at: number, commit: string, files: string[]): boolean {
  const card = cardOf(hive, id);
  if (!card?.claudeChange) return false;
  const write = {
    humanQA: entrySet(card, at, { state: 'committed', files }), claudeChange: { ...card.claudeChange, landed: commit },
    notes: joinNote((card as { notes?: unknown }).notes, `Lime approved the change; it is live in ~/.claude, commit ${commit.slice(0, 7)} (${files.join(', ')})`)
  } as Partial<Omit<HiveTask, 'id'>>;
  const isLanded = (): boolean => cardOf(hive, id)?.claudeChange?.landed === commit;
  if (card.status === 'done') {
    hive.patchTask(id, write);
    if (!isLanded()) return false;
    tell(hive, godOf(hive), id, 'was live already', `The ~/.claude change on ${id} was live before the card was dropped: commit ${commit.slice(0, 7)} (${files.join(', ')}). To undo it, revert that commit.`);
  } else {
    let why = 'the ledger did not take it';
    hive.patchTask(id, { ...write, status: 'done', review: undefined, bossTriage: undefined }, { refused: (r) => { why = r; } });
    if (!isLanded()) {
      hive.patchTask(id, write);
      if (!isLanded()) return false;
      tell(hive, godOf(hive), id, 'live, card not closed', `The ~/.claude change is live, commit ${commit.slice(0, 7)}, but the close was refused: ${why}. Close ${id} by hand.`);
    }
  }
  hive.appendLog({ kind: 'claude-change-settled', id, head: card.claudeChange.head, landed: commit });
  return true;
}

/** Spends the approval, writing nothing more. `landed` is set when main already holds the commit; `left` are the files not yet at it. */
function refuse(hive: HiveManager, id: string, at: number, why: string, landed?: { commit: string; left: string[] }): void {
  const card = cardOf(hive, id);
  const change = card?.humanQA?.[at]?.configChange;
  if (card && change?.head) {
    // An answer to an older commit, or one the card was sent back from, ends only its own ask.
    if (card.claudeChange?.head === change.head && limeChangeOpen(card) && !card.claudeChange.failed) failChange(hive, id, why, at);
    else hive.patchTask(id, { humanQA: entrySet(card, at, { state: 'refused', reason: why, told: true }) } as Partial<Omit<HiveTask, 'id'>>);
    return;
  }
  const reason = `${why}. ${landed ? `Commit ${landed.commit.slice(0, 7)} is already on ${TARGET} but was not pushed. Still to be written: ${landed.left.join(', ') || 'nothing'}. Finish or revert it by hand` : 'Nothing was changed. To try again, send a new ask_lime with a fresh patch'}`;
  if (stamp(hive, id, at, { state: 'refused', reason })) report(hive, id, at);
}

function push(hive: HiveManager, repo: string, id: string, at: number): void {
  const change = changeAt(hive, id, at);
  const tries = change?.tries ?? 0;
  if (change?.state !== 'committed' || tries >= CONFIG_PUSH_TRIES) return;
  const out = pushTarget(repo, TARGET);
  if (out.push === 'pushed') { stamp(hive, id, at, { state: 'pushed' }); return; }
  if (!stamp(hive, id, at, { tries: tries + 1 })) return;
  const why = out.pushError ?? out.push;
  if (tries === 0) tell(hive, godOf(hive), id, 'push failed', `Config change on ${id} is committed but the push failed (${why}). Camp retries it.`);
  if (tries + 1 === CONFIG_PUSH_TRIES) tell(hive, godOf(hive), id, 'push gave up', `Config change on ${id}: ${CONFIG_PUSH_TRIES} pushes failed (${why}). Push ~/.claude by hand.`);
}

/** Sets one file to its committed version, whole or not at all: the new bytes are written inside .git and renamed over it. */
function writeFile(repo: string, { path, to }: Touched): void {
  const full = join(repo, path);
  if (!to) {
    rmSync(full, { force: true });
    for (let dir = dirname(full); dir !== repo; dir = dirname(dir)) {
      try { rmdirSync(dir); } catch { return; }
    }
    return;
  }
  const [mode, sha] = to.split(' ');
  const blob = git(repo, ['cat-file', 'blob', sha]);
  if (!blob.ok) throw new Error(blob.err);
  const bits = (lstatSync(full, { throwIfNoEntry: false })?.mode ?? 0o644) & 0o777;
  const temp = join(git(repo, ['rev-parse', '--absolute-git-dir']).out.trim(), 'camp-config-write');
  rmSync(temp, { force: true });
  writeFileSync(temp, blob.raw);
  chmodSync(temp, mode === '100755' ? bits | ((bits & 0o444) >> 2) : bits & ~0o111);
  mkdirSync(dirname(full), { recursive: true });
  renameSync(temp, full);
}

/** An 'applying' entry's work, the same on the approval and when the sweep resumes it: every gate, then main, files, index. */
function finish(hive: HiveManager, repo: string, id: string, at: number): void {
  const change = changeAt(hive, id, at);
  if (change?.state !== 'applying' || !change.commit) return;
  const { base, commit } = change;
  const main = git(repo, ['rev-parse', '--verify', REF]).out.trim();
  const landed = main === commit || git(repo, ['merge-base', '--is-ancestor', commit, REF]).ok;
  const inMain = listed(repo, ['ls-tree', '-r', '-z', REF]);
  const own = !!change.head;
  // A later commit that changed one of the files again has written it: the card's landing leaves that file alone.
  const files = touched(repo, base, commit).filter((f) => !(own && landed) || (inMain.get(f.path) ?? '') === f.to);
  const moved = landed ? files.find((f) => (inMain.get(f.path) ?? '') !== f.to) : undefined;
  const bad = offMain(repo)
    ?? (!landed && main !== base ? `${TARGET} moved while it was being applied` : null)
    ?? (moved ? `${moved.path} was changed on ${TARGET} since` : null)
    ?? (own && !landed && closed(cardOf(hive, id) as HiveTask) ? 'the card was closed' : null)
    ?? (files.length || (own && landed) ? filesError(repo, files) : 'its commit cannot be read');
  const stuck = (why: string): void => {
    if (!change.stuckTold && stamp(hive, id, at, { stuckTold: true })) tell(hive, godOf(hive), id, 'waiting', `Config change on ${id} is committed but ~/.claude could not be updated (${why}). Camp retries it.`);
  };
  if (bad && own && landed) { stuck(bad); return; }
  if (bad) {
    const index = listed(repo, ['ls-files', '-s', '-z']);
    const left = files.filter((f) => onDisk(repo, f.path) !== f.to || (index.get(f.path) ?? '') !== f.to).map((f) => f.path);
    refuse(hive, id, at, bad, landed ? { commit, left } : undefined);
    return;
  }
  if (!landed) {
    const ref = git(repo, ['update-ref', '-m', `claude-config ${id}`, REF, commit, base]);
    if (!ref.ok) { refuse(hive, id, at, `git update-ref failed: ${ref.err}`); return; }
  }
  try {
    for (const file of files) if (onDisk(repo, file.path) !== file.to) writeFile(repo, file);
    const entries = files.map((f) => `${f.to || `0 ${'0'.repeat(commit.length)}`}\t${f.path}\0`).join('');
    const index = git(repo, ['update-index', '-z', '--index-info'], { input: entries });
    if (!index.ok) throw new Error(index.err);
  } catch (e) {
    stuck((e as Error).message);
    return;
  }
  const card = cardOf(hive, id);
  const names = files.map((f) => f.path);
  if (own) {
    if (landedOnCard(hive, id, at, commit, names)) push(hive, repo, id, at);
    return;
  }
  if (!card || !stamp(hive, id, at, { state: 'committed', files: names }, closed(card) ? undefined : `Config change applied to ~/.claude, commit ${commit.slice(0, 7)} (${names.join(', ')})`)) return;
  report(hive, id, at);
  push(hive, repo, id, at);
  if (card.status === 'blocked') wake(hive, id);
}

/** Whether live main already has the commit: an apply that moved main is finished, never dropped. */
export const configMainHolds = (commit: string): boolean => git(claudeConfigDir(), ['merge-base', '--is-ancestor', commit, REF]).ok;

const offMain = (repo: string): string | null => (git(repo, ['symbolic-ref', '-q', 'HEAD']).out.trim() === REF ? null : `~/.claude is not on ${TARGET}`);

/** Turns Lime's approval into a commit of exactly the diff they were shown; a failed check spends the approval. */
function begin(hive: HiveManager, repo: string, id: string, at: number): void {
  const card = cardOf(hive, id);
  const entry = card?.humanQA?.[at];
  const change = entry?.configChange;
  if (!card || !entry || !change) return;
  if (entry.via) { refuse(hive, id, at, 'the approval was relayed; Lime must answer a new ask on their own surface'); return; }
  if (change.head) {
    const branch = askStands(card, change) ? hive.cardRepoBranch(card) : undefined;
    if (branch) { refuse(hive, id, at, repoWorkError(branch)); return; }
    if (card.status !== 'done' && !askStands(card, change)) { refuse(hive, id, at, 'the card has a newer change or was sent back since the ask'); return; }
  }
  if (closed(card)) { refuse(hive, id, at, `the card is ${card.status === 'done' ? 'done' : 'backlogged'}`); return; }
  // Bound to what Lime answered: the stored diff, base and tree are those of the ask, and the question ends with their summary.
  const inQuestion = entry.q.includes(diffBlock(change.why, change.diff));
  const unbound = 'the stored diff is not the one Lime was shown';
  if (!inQuestion && change.digest !== digestOf(change)) { refuse(hive, id, at, unbound); return; }
  const off = offMain(repo);
  if (off) { refuse(hive, id, at, off); return; }
  const built = build(repo, change.diff, true);
  if (!built.ok) { refuse(hive, id, at, built.error); return; }
  // On a main that moved the tree differs, but full blob ids in the diff still pin every touched file's old and new content.
  if (built.diff !== change.diff || (built.base === change.base && built.tree !== change.tree)) { refuse(hive, id, at, 'it no longer gives the diff Lime was shown'); return; }
  if (!inQuestion && !entry.q.endsWith(askBlock(built.files, change.why))) { refuse(hive, id, at, unbound); return; }
  const commit = git(repo, ['commit-tree', built.tree, '-p', built.base, '-m', `${id}: ${change.why}`]);
  if (!commit.ok) { refuse(hive, id, at, `git commit-tree failed: ${commit.err}`); return; }
  if (!stamp(hive, id, at, { state: 'applying', base: built.base, tree: built.tree, commit: commit.out.trim() })) return;
  finish(hive, repo, id, at);
}

/** Lime's answer on a config ask; undefined when the question is not one, so the usual routing takes it. */
export function routeConfigAnswer(hive: HiveManager, id: string, q: string, a: string): { assignee: string | null; boss: boolean } | undefined {
  const card = cardOf(hive, id);
  const all = card?.humanQA ?? [];
  const mine = all.map((e, i) => ({ e, i })).filter(({ e }) => e.q === q && e.configChange);
  if (!mine.length) {
    if (card || !q.includes(BLOCK_HEAD)) return undefined;
    tell(hive, godOf(hive), id, 'card gone', `Config change on ${id}: Lime answered "${a}" but the card is gone. Nothing was applied.`);
    return { assignee: null, boss: true };
  }
  // The same patch and why can be asked twice: the live entry is the newest one not yet spent.
  const live = [...mine].reverse().find(({ e }) => !e.configChange?.state) ?? mine[mine.length - 1];
  const { e: entry, i: at } = live;
  const none = { assignee: null, boss: false };
  if (entry.dismissedAt || entry.configChange?.state) return none;
  if (isQuestionAnswer(entry, a)) {
    tell(hive, godOf(hive), id, 'Lime asked', `Config change on ${id}: Lime asked "${a}". The ask stays open.`);
    return { assignee: null, boss: true };
  }
  if (classifyAskAnswer(entry, a) === 'approve') {
    if ((entry.a ?? '').trim() !== a.trim()) return none;
    begin(hive, claudeConfigDir(), id, at);
    return { assignee: card?.assignee ?? null, boss: true };
  }
  if (isBoundAsk(entry)) {
    declineChange(hive, id, at, a);
    return { assignee: card ? cardAuthor(card) || null : null, boss: false };
  }
  const unblock = !!card && !closed(card);
  if (!stamp(hive, id, at, { state: 'declined' }, unblock ? `Config change not applied. Lime answered: ${a}` : undefined)) return none;
  const body = `Config change on ${id} was not applied. Lime answered: ${a}`;
  tell(hive, card?.assignee, id, 'not approved', body);
  tell(hive, godOf(hive), id, 'not approved', body);
  if (unblock) wake(hive, id);
  return { assignee: card?.assignee ?? null, boss: true };
}

/** At Camp start and on the credits-job timer: finish what a death or a locked index left, send unsent results, retry pushes. */
export function sweepConfigChanges(hive: HiveManager): void {
  const repo = claudeConfigDir();
  for (const card of (hive.readLedger() ?? []) as HiveTask[]) {
    const all = card?.humanQA ?? [];
    if (all.some((e) => isBoundAsk(e) && !!e.dismissedAt && !e.configChange.state)) declineDismissed(hive, card.id);
    all.forEach((entry, at) => {
      const state = entry.configChange?.state;
      // Lime's approve is on the entry but a death or a failed stamp came first. An older copy of a re-asked question is spent.
      const unstarted = !!entry.configChange && !state && !entry.dismissedAt && !!entry.a
        && classifyAskAnswer(entry, entry.a) === 'approve' && !all.slice(at + 1).some((e) => e.q === entry.q);
      if (unstarted) begin(hive, repo, card.id, at);
      else if (state === 'applying') finish(hive, repo, card.id, at);
      else if (state === 'committed' || state === 'pushed' || state === 'refused') {
        report(hive, card.id, at);
        push(hive, repo, card.id, at);
      }
    });
  }
}
