/**
 * Regenerates the vault's WWR Reference (one page per game entity, written by GT's Core.Reference tool) whenever
 * GT's base branch tip differs from the last tip it generated from: on a merge into GT, and once at Camp start for
 * commits made outside Camp. The tool runs on a git-archive extract of the tip, never on the main checkout, so Lime's
 * open Editor and uncommitted work there are never read. Only the paths the tool's report names are committed in the
 * vault, by pathspec, so other sessions' staged work there is never swept in.
 */
import { execFile } from 'node:child_process';
import { isAbsolute, normalize } from 'node:path';
import { DEFAULT_PRIORITY } from '../shared/taskPriority';
import { tipFetchArgs } from './gitFetchTip';

export const WWR_REFERENCE_LOG_KIND = 'wwr-reference-regen';
/** Card ids this module opens start with this; only open cards under it are read for duplicate findings. */
export const WWR_REFERENCE_CARD_PREFIX = 'wwr-reference-';
/** What the archive extracts: the tool, the Core it reads, and the animation manifest its unit pages list. */
export const WWR_REFERENCE_ARCHIVE_PATHS = ['Core', 'Core.Reference', 'Assets/StreamingAssets/FeltGoblins/unity.json'] as const;
export const WWR_REFERENCE_PROJECT = 'Core.Reference/Core.Reference.csproj';
const GIT_TIMEOUT_MS = 2 * 60_000;
const TOOL_TIMEOUT_MS = 20 * 60_000;

export interface RunOutput { code: number | null; stdout: string; stderr: string }
/** Runs one program and resolves its exit, never rejects; a spawn failure or timeout is a null or nonzero code. */
export type Runner = (file: string, args: string[], opts: { cwd: string; timeoutMs: number; env?: Record<string, string> }) => Promise<RunOutput>;

export interface Report {
  gtCommit: string;
  dryRun: boolean;
  changedPages: string[];
  renamed: Array<{ kind: string; key: string; from: string; to: string; rewritten: string[]; skipped: string[] }>;
  removed: Array<{ kind: string; key: string; name: string; links: Array<{ file: string; line: number }> }>;
  deadLinks: Array<{ file: string; line: number; target: string }>;
}

export interface RegenState { lastTip?: string }

/** A todo pool card in the shape the ledger takes. */
export interface RegenCard { id: string; title: string; description: string; project?: string; status: 'todo'; assignment: 'pool'; dependsOn: string[]; priority: typeof DEFAULT_PRIORITY; createdAt: string }

export interface RegenDeps {
  /** GT's repo and the branch whose tip is generated from; repo '' when this Camp has no GT project. */
  gt(): { repo: string; branch: string };
  /** The one vault, or why there is none. */
  vault(): { ok: true; path: string } | { ok: false; error: string };
  /** The dotnet binary, or null when none is installed. */
  dotnet(): string | null;
  run: Runner;
  /** A fresh, empty scratch folder for one run, and its removal. */
  makeScratch(): string;
  removeScratch(dir: string): void;
  loadState(): RegenState;
  saveState(s: RegenState): void;
  log(row: Record<string, unknown>): void;
  /** The ledger's cards (any status). */
  cards(): ReadonlyArray<{ id?: unknown; status?: unknown; description?: unknown }>;
  /** The harness's card pathway; false when the ledger refused the card. */
  addCard(card: RegenCard): boolean;
  /** Where a card the ledger refused goes instead. */
  mailBoss(subject: string, body: string): void;
  now?: () => number;
}

/** The production runner: execFile, wrapped (agent scope), with a bounded buffer and timeout. */
export function execRunner(wrap: (file: string, args: string[]) => { file: string; args: string[] } = (file, args) => ({ file, args })): Runner {
  return (file, args, o) => new Promise((resolve) => {
    const w = wrap(file, args);
    try {
      execFile(w.file, w.args, { cwd: o.cwd, timeout: o.timeoutMs, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 * 1024, encoding: 'utf8', env: { ...process.env, ...(o.env ?? {}) } }, (err, stdout, stderr) => {
        const code = !err ? 0 : typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : null;
        resolve({ code, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') || (err && code === null ? String(err.message) : '') });
      });
    } catch (e) { resolve({ code: null, stdout: '', stderr: String((e as Error)?.message ?? e) }); }
  });
}

/** Stage names a failure card and its log row carry. */
type Stage = 'config' | 'tip' | 'archive' | 'tool' | 'report' | 'commit' | 'push';

class StageError extends Error {
  constructor(readonly stage: Stage, readonly summary: string, readonly detail = '') { super(summary); }
}

const tail = (s: string, n = 40): string => s.split('\n').filter((l) => l.trim()).slice(-n).join('\n');
const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');

/** The report the tool printed, or why it is not one. Every path it names must be a plain vault-relative path. */
export function parseReport(stdout: string, tip: string): { ok: true; report: Report } | { ok: false; error: string } {
  let raw: unknown;
  try { raw = JSON.parse(stdout.trim()); } catch (e) { return { ok: false, error: 'stdout is not one JSON object: ' + (e as Error).message }; }
  const r = raw as Partial<Report> | null;
  if (!r || typeof r !== 'object' || Array.isArray(r)) return { ok: false, error: 'stdout is not a JSON object' };
  if (r.gtCommit !== tip) return { ok: false, error: 'report gtCommit ' + String(r.gtCommit) + ' is not the archived tip' };
  if (r.dryRun !== false) return { ok: false, error: 'report says dryRun is not false' };
  if (!strings(r.changedPages) || !Array.isArray(r.renamed) || !Array.isArray(r.removed) || !Array.isArray(r.deadLinks)) {
    return { ok: false, error: 'report lacks changedPages, renamed, removed or deadLinks arrays' };
  }
  for (const n of r.renamed) if (!n || !strings(n.rewritten) || !strings(n.skipped)) return { ok: false, error: 'a renamed entry lacks rewritten or skipped arrays' };
  for (const m of r.removed) if (!m || !Array.isArray(m.links)) return { ok: false, error: 'a removed entry lacks a links array' };
  const bad = commitPaths(r as Report).find((p) => !safeVaultPath(p));
  if (bad !== undefined) return { ok: false, error: 'report names a path outside the vault: ' + JSON.stringify(bad) };
  return { ok: true, report: r as Report };
}

function safeVaultPath(p: string): boolean {
  if (!p || isAbsolute(p) || p.includes('\0') || p.startsWith(':')) return false;
  const n = normalize(p);
  return n === p && n !== '.' && !n.split('/').includes('..') && !n.split('/').includes('.git');
}

/** Every path the run wrote: the changed pages and each rename's rewritten notes. */
export function commitPaths(r: Report): string[] {
  return [...new Set([...r.changedPages, ...r.renamed.flatMap((n) => n.rewritten)])].sort();
}

/** One line per finding that needs a reader's judgment; the line is also its duplicate key. */
export function findingLines(r: Report): string[] {
  const out: string[] = [];
  for (const m of r.removed) {
    const what = m.kind + ' ' + m.name + ' (' + m.key + ') was removed';
    if (!m.links.length) out.push(what + '; no note links it');
    for (const l of m.links) out.push(what + '; ' + l.file + ':' + l.line + ' still links it');
  }
  for (const d of r.deadLinks) out.push('[[' + d.target + ']] at ' + d.file + ':' + d.line + ' resolves to no page');
  for (const n of r.renamed) {
    for (const f of n.skipped) out.push(f + ' still links [[' + n.from + ' (' + n.kind + ')]]: it had uncommitted edits, so the link to [[' + n.to + ' (' + n.kind + ')]] was not written');
  }
  return [...new Set(out)];
}

/** The numbered lines open cards of this module already carry. */
function carriedFindings(cards: ReturnType<RegenDeps['cards']>): Set<string> {
  const have = new Set<string>();
  for (const c of cards) {
    if (typeof c?.id !== 'string' || !c.id.startsWith(WWR_REFERENCE_CARD_PREFIX) || c.status === 'done' || typeof c.description !== 'string') continue;
    for (const line of c.description.split('\n')) {
      const m = /^\d+\. (.*)$/.exec(line);
      if (m) have.add(m[1]);
    }
  }
  return have;
}

/** Runs one regeneration at a time. A request during a run queues exactly one more, however many arrive. */
export class WwrReferenceRegen {
  private running: Promise<void> | null = null;
  private again = false;

  constructor(private readonly d: RegenDeps) {}

  /** The merge listener's entry: only a merge into GT's generated branch requests a run. Never throws. */
  onMerged(m: { repo: string; target: string }): Promise<void> {
    try {
      const gt = this.d.gt();
      if (!gt.repo || normalize(m.repo) !== normalize(gt.repo) || m.target !== gt.branch) return Promise.resolve();
    } catch { return Promise.resolve(); }
    return this.request();
  }

  /** Starts a run, or queues one behind the run in progress. The promise settles when the queue drains. */
  request(): Promise<void> {
    if (this.running) { this.again = true; return this.running; }
    this.running = this.drain().finally(() => { this.running = null; });
    return this.running;
  }

  private async drain(): Promise<void> {
    do {
      this.again = false;
      try {
        const tip = await this.runOnce();
        // A tip that moved during the run without a merge (a commit made outside Camp) gets one more run.
        if (!this.again && tip && (await this.readTip()).tip !== tip) this.again = true;
      } catch (e) { try { this.d.log({ kind: WWR_REFERENCE_LOG_KIND, ok: false, stage: 'internal', error: String((e as Error)?.message ?? e) }); } catch { /* log unavailable */ } }
    } while (this.again);
  }

  private async git(cwd: string, args: string[], env?: Record<string, string>): Promise<RunOutput> {
    return this.d.run('git', ['-C', cwd, ...args], { cwd, timeoutMs: GIT_TIMEOUT_MS, ...(env ? { env } : {}) });
  }

  private async gitOk(stage: Stage, cwd: string, args: string[], env?: Record<string, string>): Promise<string> {
    const r = await this.git(cwd, args, env);
    if (r.code !== 0) throw new StageError(stage, 'git ' + args[0] + ' exited ' + String(r.code), tail(r.stderr || r.stdout));
    return r.stdout.trim();
  }

  /** GT's generated branch tip, '' with the reason when it cannot be read. */
  private async readTip(): Promise<{ tip: string; error?: string }> {
    const gt = this.d.gt();
    if (!gt.repo) return { tip: '' };
    const r = await this.git(gt.repo, ['rev-parse', '--verify', '--quiet', 'refs/heads/' + gt.branch + '^{commit}']);
    const tip = r.stdout.trim();
    return r.code === 0 && /^[0-9a-f]{40}$/.test(tip) ? { tip } : { tip: '', error: tail(r.stderr) || 'exit ' + String(r.code) };
  }

  /** One run; resolves the tip it read, '' when there was none. */
  private async runOnce(): Promise<string> {
    const gt = this.d.gt();
    if (!gt.repo) return '';
    const read = await this.readTip();
    const tip = read.tip;
    if (!tip) { this.fail(new StageError('tip', 'GT branch ' + gt.branch + ' has no readable tip', read.error), ''); return ''; }
    if (this.d.loadState().lastTip === tip) return tip;
    const hasTool = await this.git(gt.repo, ['cat-file', '-e', tip + ':' + WWR_REFERENCE_PROJECT]);
    if (hasTool.code !== 0) { this.d.log({ kind: WWR_REFERENCE_LOG_KIND, tip, ok: true, skipped: 'no-tool' }); return tip; }
    let scratch = '';
    try {
      const vault = this.d.vault();
      if (!vault.ok) throw new StageError('config', vault.error);
      const dotnet = this.d.dotnet();
      if (!dotnet) throw new StageError('config', 'no dotnet on PATH');
      scratch = this.d.makeScratch();
      const archive = await this.d.run('bash', ['-e', '-o', 'pipefail', '-c', 'git -C "$1" archive "$2" -- "${@:4}" | tar -x -C "$3"', 'wwr-reference-archive', gt.repo, tip, scratch, ...WWR_REFERENCE_ARCHIVE_PATHS], { cwd: scratch, timeoutMs: GIT_TIMEOUT_MS });
      if (archive.code !== 0) throw new StageError('archive', 'git archive of ' + tip.slice(0, 9) + ' exited ' + String(archive.code), tail(archive.stderr));
      const dotnetEnv = { DOTNET_CLI_TELEMETRY_OPTOUT: '1', DOTNET_NOLOGO: '1' };
      // A building `dotnet run` prints compiler output to stdout ahead of the report, so build first and run --no-build.
      const build = await this.d.run(dotnet, ['build', WWR_REFERENCE_PROJECT, '-c', 'Release', '-v', 'q', '--nologo'], { cwd: scratch, timeoutMs: TOOL_TIMEOUT_MS, env: dotnetEnv });
      if (build.code !== 0) throw new StageError('tool', 'Core.Reference build exited ' + String(build.code), tail(build.stdout + '\n' + build.stderr));
      const tool = await this.d.run(dotnet, ['run', '--no-build', '--project', WWR_REFERENCE_PROJECT, '-c', 'Release', '--', '--vault', vault.path, '--gt-commit', tip, '--gt-root', scratch], {
        cwd: scratch, timeoutMs: TOOL_TIMEOUT_MS, env: dotnetEnv
      });
      if (tool.code !== 0) throw new StageError('tool', 'Core.Reference exited ' + String(tool.code), tail(tool.stderr));
      const parsed = parseReport(tool.stdout, tip);
      if (!parsed.ok) throw new StageError('report', 'the tool printed no valid report', parsed.error + '\n' + tail(tool.stderr, 10));
      const report = parsed.report;
      const paths = commitPaths(report);
      const commit = paths.length ? await this.commitAndPush(vault.path, tip, report, paths) : null;
      this.d.saveState({ lastTip: tip });
      const card = this.openFindingsCard(tip, report);
      this.d.log({
        kind: WWR_REFERENCE_LOG_KIND, tip, ok: true, ...(commit ? { commit } : {}),
        changedPages: report.changedPages.length, renamed: report.renamed.length, rewritten: report.renamed.reduce((n, r) => n + r.rewritten.length, 0),
        skippedFiles: report.renamed.reduce((n, r) => n + r.skipped.length, 0), removed: report.removed.length, deadLinks: report.deadLinks.length,
        ...card
      });
    } catch (e) {
      const err = e instanceof StageError ? e : new StageError('tool', String((e as Error)?.message ?? e));
      this.fail(err, tip);
    } finally {
      if (scratch) { try { this.d.removeScratch(scratch); } catch { /* the scratch reclaim sweeps it */ } }
    }
    return tip;
  }

  /** Stages and commits only the report's paths, then pushes; a rejected push is retried once over the fetched branch. */
  private async commitAndPush(vault: string, tip: string, report: Report, paths: string[]): Promise<string | null> {
    const lit = ['--literal-pathspecs'];
    await this.gitOk('commit', vault, [...lit, 'add', '--', ...paths]);
    const staged = await this.d.run('git', ['-C', vault, ...lit, 'diff', '--cached', '--quiet', '--', ...paths], { cwd: vault, timeoutMs: GIT_TIMEOUT_MS });
    if (staged.code === 0) return null;
    if (staged.code !== 1) throw new StageError('commit', 'git diff --cached exited ' + String(staged.code), tail(staged.stderr));
    const counts = [report.changedPages.length + ' pages', report.renamed.length + ' renames', report.removed.length + ' removals', report.deadLinks.length + ' dead links'].join(', ');
    const message = 'vault: regenerate WWR Reference from GT ' + tip.slice(0, 9) + '\n\nGenerated by Camp from GravityTactics ' + tip + ' (' + counts + ').';
    await this.gitOk('commit', vault, [...lit, 'commit', '-q', '-m', message, '--', ...paths]);
    const commit = await this.gitOk('commit', vault, ['rev-parse', 'HEAD']);
    const branch = await this.gitOk('push', vault, ['symbolic-ref', '--short', 'HEAD']);
    const remote = await this.gitOk('push', vault, ['config', '--get', 'branch.' + branch + '.remote']);
    const merge = await this.gitOk('push', vault, ['config', '--get', 'branch.' + branch + '.merge']);
    const first = await this.git(vault, ['push', '-q', remote, commit + ':' + merge]);
    if (first.code === 0) return commit;
    return this.rebaseAndPush(vault, commit, remote, merge, tail(first.stderr));
  }

  /**
   * The push was rejected: put the commit alone on the fetched remote branch and push that. The working tree is not
   * touched until the push lands, and then only by reset --keep, which refuses rather than overwrite local edits, so
   * other sessions' uncommitted vault work survives. Commits of others under ours are never rewritten.
   */
  private async rebaseAndPush(vault: string, commit: string, remote: string, merge: string, firstError: string): Promise<string> {
    const short = merge.replace(/^refs\/heads\//, '');
    const incoming = tipFetchArgs(remote, merge);
    await this.gitOk('push', vault, incoming.fetch);
    const upstream = await this.gitOk('push', vault, incoming.read);
    await this.git(vault, incoming.drop);
    const parent = await this.gitOk('push', vault, ['rev-parse', commit + '^']);
    const parentPushed = await this.git(vault, ['merge-base', '--is-ancestor', parent, upstream]);
    if (parentPushed.code !== 0) throw new StageError('push', 'push rejected and unpushed commits lie under the regen commit ' + commit.slice(0, 9) + ', so it was not rebased', firstError);
    const merged = await this.git(vault, ['merge-tree', '--write-tree', '--merge-base', parent, upstream, commit]);
    if (merged.code !== 0) throw new StageError('push', 'push rejected and the regen commit ' + commit.slice(0, 9) + ' conflicts with ' + remote + '/' + short, tail(merged.stdout));
    const tree = merged.stdout.trim().split('\n')[0];
    const body = await this.gitOk('push', vault, ['log', '-1', '--format=%B', commit]);
    const rebased = await this.gitOk('push', vault, ['commit-tree', tree, '-p', upstream, '-m', body]);
    const second = await this.git(vault, ['push', '-q', remote, rebased + ':' + merge]);
    if (second.code !== 0) throw new StageError('push', 'push of regen commit ' + commit.slice(0, 9) + ' rejected twice', tail(second.stderr));
    const head = await this.gitOk('push', vault, ['rev-parse', 'HEAD']);
    if (head !== commit) throw new StageError('push', 'pushed ' + rebased.slice(0, 9) + ' but the vault branch moved past ' + commit.slice(0, 9) + ' meanwhile; it now diverges from ' + remote + '/' + short);
    const reset = await this.git(vault, ['reset', '-q', '--keep', rebased]);
    if (reset.code !== 0) throw new StageError('push', 'pushed ' + rebased.slice(0, 9) + ' but reset --keep of the vault branch refused (local edits on files the fetch changed); it diverges from ' + remote + '/' + short, tail(reset.stderr));
    return rebased;
  }

  private openFindingsCard(tip: string, report: Report): Record<string, unknown> {
    const lines = findingLines(report);
    if (!lines.length) return {};
    const have = carriedFindings(this.d.cards());
    const fresh = lines.filter((l) => !have.has(l));
    if (!fresh.length) return { cardCarried: lines.length };
    const intro = 'Regenerating the WWR Reference from GravityTactics ' + tip + ' found what a reader has to judge: prose about removed content, links that resolve to no page, and notes the rename rewrite skipped because they had uncommitted edits. Fix each note by hand (the reference pages themselves are generated; edit the code, never the page).';
    const id = this.freeId(WWR_REFERENCE_CARD_PREFIX + tip.slice(0, 9));
    const title = 'WWR Reference: ' + fresh.length + ' finding' + (fresh.length === 1 ? '' : 's') + ' from GT ' + tip.slice(0, 9);
    return this.open(id, title, [intro, '', ...fresh.map((l, i) => (i + 1) + '. ' + l)].join('\n'), 'Vault') ? { card: id, cardFindings: fresh.length } : { cardRefused: id };
  }

  private fail(e: StageError, tip: string): void {
    const finding = 'Run failed at ' + e.stage + ': ' + e.summary.replace(/\b[0-9a-f]{9,40}\b/g, '<sha>');
    let card: Record<string, unknown> = {};
    try {
      if (carriedFindings(this.d.cards()).has(finding)) card = { cardCarried: 1 };
      else {
        const id = this.freeId(WWR_REFERENCE_CARD_PREFIX + 'failed-' + (tip ? tip.slice(0, 9) : 'no-tip'));
        const where = tip ? 'GravityTactics ' + tip : 'GravityTactics';
        const detail = e.detail ? ['', 'Output:', ...e.detail.split('\n').map((l) => '    ' + l)] : [];
        const description = ['Camp could not regenerate the WWR Reference from ' + where + '. The last generated tip is unchanged, so the next merge into GT or Camp start retries.', '', '1. ' + finding, ...detail].join('\n');
        card = this.open(id, 'WWR Reference regen failed at ' + e.stage, description) ? { card: id } : { cardRefused: id };
      }
    } catch { /* the log row still records the failure */ }
    this.d.log({ kind: WWR_REFERENCE_LOG_KIND, ...(tip ? { tip } : {}), ok: false, stage: e.stage, error: e.summary, ...card });
  }

  /** Opens a todo pool card; a refused card is mailed to the Boss instead, so the finding still reaches someone. */
  private open(id: string, title: string, description: string, project?: string): boolean {
    const card: RegenCard = { id, title, description, ...(project ? { project } : {}), status: 'todo', assignment: 'pool', dependsOn: [], priority: DEFAULT_PRIORITY, createdAt: new Date((this.d.now ?? Date.now)()).toISOString() };
    if (this.d.addCard(card)) return true;
    this.d.mailBoss(title, description);
    return false;
  }

  private freeId(base: string): string {
    const taken = new Set(this.d.cards().map((c) => c?.id));
    let id = base;
    for (let n = 2; taken.has(id); n++) id = base + '-' + n;
    return id;
  }
}
