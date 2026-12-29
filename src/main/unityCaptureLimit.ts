/** A limit on the Unity captures taken to judge a look. What is counted is a round: every capture of
 *  one card and kind in one code state. The rule agents follow is the game repo's
 *  feedback_unity_capture_is_the_final_one; this must not be stricter than it. */
import { dirname, basename, join, resolve, sep } from 'node:path';
import { codeStateOf, gitRunner, UNITY_CAPTURE_GIT_TIMEOUT_SEC_DEFAULT, type GitRun } from './unityCodeState';
import { agentStamp } from './agentTime';
import { gateLookOwedAt } from './gateResolution';

export const UNITY_CAPTURE_LIMIT_DEFAULT = 1;
export const UNITY_UI_CAPTURE_LIMIT_DEFAULT = 2;
export const UNITY_CAPTURE_LIMIT_PROJECTS_DEFAULT = ['GravityTactics'];
/** *Capture classes, less night-run and store footage (the deliverable) and builds; the *CaptureCheck probes do not match. */
export const UNITY_CAPTURE_METHODS_DEFAULT = [
  '^(?:\\w+\\.)*(?!(?:AutopilotRun|SteamMedia)Capture\\.)\\w*Capture\\.(?!Build)\\w+$',
  '^BoneCountryReview\\.'
];
export const UNITY_UI_CAPTURE_METHODS_DEFAULT = [
  '^(?:\\w+\\.)*(?:BattleUi|FlowUi|InventoryUi|PhoneBar|ParPlaque|BattleUnitPanelTooltip|TieBalloonTooltip|KeywordTags|NonDamageAbility|PremiseDialog|Dialog|Consent|FeedbackForm|FeedbackStars|TextLanguage|DepletedToolbar|FreeActionToolbarTap|FeltItemIcons|BricksIcon|CrystalFlow|FeatCrystal|GearOffer|UpgradeOffer|SkipOffer|ScrapStills|DigAgain|PvPGearNotes|PartyPortrait|ScreenPortrait|SetupScreenPortrait|GoblinMedallion|MapView)Capture\\.'
];
export const UNITY_CAPTURE_ROUNDS_FILE = 'unity-capture-rounds.json';
const ROUNDS_KEPT = 2000;
/** Where the game's harnesses write inside the project when not into the results folder. */
const PROJECT_OUTPUT_DIRS = ['MD_UNITY_OUT', 'Builds/Captures', 'Logs'];
const SCAN_MAX_ENTRIES = 20_000;
const SCAN_YIELD_EVERY = 200;
/** File times come from a coarser clock than now(). */
const MTIME_SLACK_MS = 1000;
const MEDIA = /\.(png|jpe?g|webp|gif|bmp|tga|exr|mp4|webm|mov|mkv|avi)$/i;

export type CaptureKind = 'ui' | 'other';
export interface CaptureSettings { limit?: unknown; uiLimit?: unknown; methods?: unknown; uiMethods?: unknown; projects?: unknown; gitTimeoutSec?: unknown }

const count = (v: unknown, fallback: number): number => (typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : fallback);

function patterns(v: unknown, fallback: string[]): RegExp[] {
  if (Array.isArray(v) && v.length && v.every((p) => typeof p === 'string' && p)) {
    try { return v.map((p) => new RegExp(p)); } catch { /* one bad regex: the whole list is bad */ }
  }
  return fallback.map((p) => new RegExp(p));
}

export function captureKind(method: unknown, s: CaptureSettings = {}): CaptureKind | null {
  if (typeof method !== 'string' || !patterns(s.methods, UNITY_CAPTURE_METHODS_DEFAULT).some((r) => r.test(method))) return null;
  return patterns(s.uiMethods, UNITY_UI_CAPTURE_METHODS_DEFAULT).some((r) => r.test(method)) ? 'ui' : 'other';
}

export function captureLimitFor(kind: CaptureKind, s: CaptureSettings = {}): number {
  return kind === 'ui' ? count(s.uiLimit, UNITY_UI_CAPTURE_LIMIT_DEFAULT) : count(s.limit, UNITY_CAPTURE_LIMIT_DEFAULT);
}

export interface CaptureFs {
  existsSync(path: string): boolean;
  readFileSync(path: string, encoding: 'utf8'): string;
  writeFileSync(path: string, data: string, encoding: 'utf8'): void;
  renameSync(from: string, to: string): void;
  readdirSync(path: string): string[];
  lstatSync(path: string): { isDirectory(): boolean; isFile(): boolean; mtimeMs: number };
}

/** The repo a checkout belongs to, named by its git common dir's folder, so a worktree counts as its repo. */
export function repoOf(project: string, fs: Pick<CaptureFs, 'readFileSync'>): string | null {
  const git = gitDirOf(project, fs);
  if (!git) return null;
  if (!git.linked) return basename(git.root);
  let real = git.gitdir;
  try { real = resolve(real, fs.readFileSync(join(real, 'commondir'), 'utf8').trim()); } catch { /* no common dir: its own */ }
  return basename(basename(real) === '.git' ? dirname(real) : real);
}

/** The checkout a folder is in: its root and git dir; `linked` when .git is a file pointing elsewhere. */
export function gitDirOf(project: string, fs: Pick<CaptureFs, 'readFileSync'>): { root: string; gitdir: string; linked: boolean } | null {
  const read = (p: string): string | null => { try { return fs.readFileSync(p, 'utf8').trim(); } catch { return null; } };
  for (let dir = project; ; dir = dirname(dir)) {
    const dot = join(dir, '.git');
    const link = read(dot);
    const gitdir = link === null ? null : /^gitdir: (.+)$/m.exec(link)?.[1];
    if (gitdir) return { root: dir, gitdir: resolve(dir, gitdir), linked: true };
    if (read(join(dot, 'HEAD')) !== null) return { root: dir, gitdir: dot, linked: false };
    if (dirname(dir) === dir) return null;
  }
}

export function inLimitedRepo(repo: string, s: CaptureSettings = {}): boolean {
  const list = Array.isArray(s.projects) && s.projects.every((p) => typeof p === 'string') ? s.projects as string[] : UNITY_CAPTURE_LIMIT_PROJECTS_DEFAULT;
  return list.includes(repo);
}

/** When Lime last said something about the card: an answer, a result reply or a reopen. */
export function limeFeedbackAt(card: Record<string, unknown> | null): number {
  if (!card) return 0;
  const rows = (v: unknown): Array<Record<string, unknown>> => (Array.isArray(v) ? v.filter((e) => !!e && typeof e === 'object') : []);
  const times = [
    card.limeFeedbackAt,
    ...rows(card.humanQA).filter((e) => e.a).map((e) => e.answeredAt),
    ...rows(card.sendBackHistory).filter((e) => String(e.answer).startsWith('Lime reopened')).map((e) => e.when)
  ];
  return Math.max(0, ...times.map((t) => (typeof t === 'string' ? Date.parse(t) || 0 : 0)));
}

export interface Round { key: string; kind: CaptureKind; state: string; at: number; dirs: string[] }
/** `at` is when the run started; `roots` are the project paths it may have written its images to. */
export interface Pending { key: string; kind: CaptureKind; state: string; run: string; free: boolean; at: number; since: number; roots: string[]; owed?: string }
/** An owed gate look (see gateLookOwedAt) once a run has taken it: at which code state, and whether it left an image. */
export interface Look { owed: string; state: string; used?: boolean }
export interface CaptureLedger { rounds: Round[]; pending: Record<string, Pending>; looks: Record<string, Look> }
export interface CaptureFacts {
  key: string; kind: CaptureKind; state: string; free: boolean;
  limit: number; grant: number; since: number; cardId: string | null; agentId: string; roots: string[];
  /** The gate look owed at this code state. */
  owed?: string;
}
export type CaptureVerdict = { action: 'allow' } | { action: 'wait'; reason: string } | { action: 'refuse'; reason: string };

/** An owed look is one look: it covers the code state it was first taken at, and no other. */
function takesOwedLook(ledger: CaptureLedger, f: CaptureFacts): boolean {
  if (!f.owed || f.free || f.limit === 0) return false;
  const taken = ledger.looks[f.key];
  return !taken || taken.owed !== f.owed || taken.state === f.state;
}

export function judgeCapture(ledger: CaptureLedger, f: CaptureFacts, live: (run: string) => boolean): CaptureVerdict {
  if (f.free || f.limit === 0 || takesOwedLook(ledger, f)) return { action: 'allow' };
  const mine = (r: { key: string; kind: CaptureKind }): boolean => r.key === f.key && r.kind === f.kind;
  const counted = ledger.rounds.filter((r) => mine(r) && r.at > f.since);
  const running = Object.values(ledger.pending).filter((p) => mine(p) && !p.free && p.at > f.since && live(p.run));
  if (counted.some((r) => r.state === f.state) || running.some((p) => p.state === f.state)) return { action: 'allow' };
  const max = f.limit + f.grant;
  const what = f.kind === 'ui' ? 'UI' : 'effect/animation';
  if (counted.length >= max) {
    const where = counted.slice(-3).map((r) => `${agentStamp(new Date(r.at).toISOString())} in ${r.dirs[r.dirs.length - 1]}`).join('; ');
    const who = f.cardId ? `card ${f.cardId}` : 'this agent on this branch';
    const ask = f.cardId ? 'For one more, ask the Boss' : 'Name the card this work belongs to in cardId, or ask the Boss for one';
    return { action: 'refuse', reason: `capture limit: ${who} has used ${counted.length} of ${max} ${what} look captures (${where}). Judge from those results. ${ask}, saying what the last capture showed and what has changed since.` };
  }
  const states = new Set(running.map((p) => p.state));
  if (counted.length + states.size >= max) return { action: 'wait', reason: `a ${what} capture of an earlier code state is still running, and it counts toward this card's capture limit` };
  return { action: 'allow' };
}

export interface CaptureRequest { file: string; agentId: string; cardId: string | null; method: unknown; project: string; env?: unknown }

export interface CaptureDeps {
  root(): string | null;
  fs(): CaptureFs;
  log(event: Record<string, unknown>): void;
  now(): number;
  card(id: string): Record<string, unknown> | null;
  settings?(): CaptureSettings | undefined;
  git(): GitRun | undefined;
  /** Is this agent/request run still in flight? */
  live(run: string): boolean;
}

interface GitFacts { repo: string; state: string; free: boolean; branch: string | null }
/** A queued look capture: what git last said, and after how many ended runs it was asked. */
interface Read { req: CaptureRequest; git: GitFacts | null; seen: number }

/** The paths inside the project that a run's output can be in: the ones its env names (a file and its folder) first. */
function outputRoots(project: string, env: unknown): string[] {
  const roots: string[] = [];
  for (const v of env && typeof env === 'object' ? Object.values(env) : []) {
    if (typeof v !== 'string' || !v) continue;
    const path = resolve(project, v);
    if (!path.startsWith(project + sep)) continue;
    roots.push(path);
    // Never the project itself: the walk would take in every texture under Assets.
    if (MEDIA.test(path) && dirname(path) !== project) roots.push(dirname(path));
  }
  return [...roots, ...PROJECT_OUTPUT_DIRS.map((d) => join(project, d))];
}

export class CaptureLimit {
  private ledger: CaptureLedger | null = null;
  private readonly reads = new Map<string, Read>();
  private readonly reading = new Map<string, Promise<void>>();
  /** Runs that have ended and whose images are still being looked for: they still count as running. */
  private readonly counting = new Set<string>();
  private ended = 0;

  constructor(private readonly deps: CaptureDeps) {}

  /** Starts the git read a look capture needs before it can be judged. A promise means "not judgeable yet";
   *  null means take() can answer now. After a run ends git is read again behind the last answer, so a
   *  capture already judged once never loses its place to a newer request. */
  prepare(req: CaptureRequest): Promise<void> | null {
    const s = this.deps.settings?.() ?? {};
    const kind = captureKind(req.method, s);
    if (!kind || !captureLimitFor(kind, s)) { this.reads.delete(req.file); return null; }
    const last = this.reads.get(req.file);
    const known = last?.req.project === req.project ? last : undefined;
    if (known) known.req = req;
    if (known && known.seen === this.ended) return null;
    const under = this.reading.get(req.file);
    if (under) return known ? null : under;
    const repo = repoOf(req.project, this.deps.fs());
    if (!repo || !inLimitedRepo(repo, s)) return null;
    const seen = this.ended;
    const p = this.gitFacts(req.project, repo, s)
      .then((git) => git ?? this.skip(req, 'git could not read the code state'))
      .catch((e) => this.skip(req, e instanceof Error ? e.message : String(e)))
      .then((git) => {
        this.reads.set(req.file, { req, git, seen });
        this.reading.delete(req.file);
      });
    this.reading.set(req.file, p);
    return known ? null : p;
  }

  /** The verdict for a prepared request, taken synchronously with the admission it guards. */
  take(file: string): { facts: CaptureFacts; verdict: CaptureVerdict } | null {
    const facts = this.facts(file);
    if (!facts) return null;
    const verdict = judgeCapture(this.load(), facts, (run) => this.live(run));
    if (verdict.action === 'refuse') {
      this.reads.delete(file);
      this.deps.log({ kind: 'unity-capture-refused', agentId: facts.agentId, cardId: facts.cardId, captureKind: facts.kind, state: facts.state, limit: facts.limit, grant: facts.grant });
    }
    return { facts, verdict };
  }

  started(file: string, run: string, resultsDir: string, f: CaptureFacts): void {
    this.reads.delete(file);
    for (const queued of this.reads.keys()) if (!this.deps.fs().existsSync(queued)) this.reads.delete(queued);
    const ledger = this.load();
    for (const [dir, p] of Object.entries(ledger.pending)) if (!this.live(p.run)) delete ledger.pending[dir];
    const owed = takesOwedLook(ledger, f) ? f.owed : undefined;
    if (owed && ledger.looks[f.key]?.owed !== owed) ledger.looks[f.key] = { owed, state: f.state };
    ledger.pending[resultsDir] = { key: f.key, kind: f.kind, state: f.state, run, free: f.free || !!owed, at: this.deps.now(), since: f.since, roots: f.roots, owed };
    this.save();
  }

  /** Every finished run comes through here, an adopted one included; only a capture with something to look at counts. */
  finished(resultsDir: string, ok: boolean, outputs: string[]): void {
    this.ended++;
    const p = this.load().pending[resultsDir];
    if (!p) return;
    // An owed look is free, but used only by a run that left something to look at.
    if (!ok || (p.free && !p.owed)) return this.settle(resultsDir, p, null);
    if (outputs.some((o) => MEDIA.test(o))) return this.settle(resultsDir, p, resultsDir);
    this.counting.add(p.run);
    void this.findMedia(p.roots, p.at - MTIME_SLACK_MS)
      .catch(() => null)
      .then((found) => {
        this.counting.delete(p.run);
        this.ended++;
        if (!found) this.deps.log({ kind: 'unity-capture-uncounted', key: p.key, captureKind: p.kind, resultsDir, reason: 'the run wrote no image or video' });
        this.settle(resultsDir, p, found && dirname(found));
      });
  }

  private live(run: string): boolean {
    return this.counting.has(run) || this.deps.live(run);
  }

  /** Drops the pending run. `where` names the folder its images are in: the run is then counted, or has used its owed look.
   *  An owed look that no run used or still holds is owed again. */
  private settle(resultsDir: string, p: Pending, where: string | null): void {
    const ledger = this.load();
    delete ledger.pending[resultsDir];
    const look = p.owed ? ledger.looks[p.key] : undefined;
    if (look && look.owed === p.owed) {
      if (where) look.used = true;
      else if (!look.used && !Object.values(ledger.pending).some((q) => q.key === p.key && q.owed === p.owed && this.live(q.run))) delete ledger.looks[p.key];
    } else if (where && !p.owed) {
      const round = ledger.rounds.find((r) => r.key === p.key && r.kind === p.kind && r.state === p.state && r.at > p.since);
      if (round) {
        round.at = Math.min(round.at, p.at);
        round.dirs.push(where);
      } else {
        ledger.rounds = [...ledger.rounds, { key: p.key, kind: p.kind, state: p.state, at: p.at, dirs: [where] }].slice(-ROUNDS_KEPT);
        this.deps.log({ kind: 'unity-capture-counted', key: p.key, captureKind: p.kind, state: p.state, resultsDir: where });
      }
    }
    this.save();
  }

  private async findMedia(roots: string[], since: number): Promise<string | null> {
    const fs = this.deps.fs();
    let looked = 0;
    for (const root of roots) {
      const queue = [root];
      for (let i = 0; i < queue.length && looked < SCAN_MAX_ENTRIES; i++) {
        if (looked++ % SCAN_YIELD_EVERY === 0) await new Promise((r) => setImmediate(r));
        try {
          const st = fs.lstatSync(queue[i]);
          if (st.isDirectory()) for (const n of fs.readdirSync(queue[i])) queue.push(join(queue[i], n));
          else if (st.isFile() && st.mtimeMs >= since && MEDIA.test(queue[i])) return queue[i];
        } catch { /* absent or vanished */ }
      }
    }
    return null;
  }

  private skip(req: CaptureRequest, reason: string): null {
    this.deps.log({ kind: 'unity-capture-limit-skipped', agentId: req.agentId, cardId: req.cardId, reason });
    return null;
  }

  private async gitFacts(project: string, repo: string, s: CaptureSettings): Promise<GitFacts | null> {
    const timeout = typeof s.gitTimeoutSec === 'number' && s.gitTimeoutSec > 0 ? s.gitTimeoutSec : UNITY_CAPTURE_GIT_TIMEOUT_SEC_DEFAULT;
    const git = this.deps.git() ?? gitRunner(timeout);
    const [state, head] = await Promise.all([codeStateOf(project, git), git(project, ['symbolic-ref', '-q', 'HEAD'])]);
    // Exit 1 is a detached HEAD.
    if (state === null || (head.code !== 0 && head.code !== 1)) return null;
    // Clean and already on origin/master: the starting capture, taken before the work.
    const free = !state.includes('+') && (await git(project, ['merge-base', '--is-ancestor', 'HEAD', 'origin/master'])).code === 0;
    return { repo, state, free, branch: head.code === 0 ? head.stdout.trim() : null };
  }

  /** The card is read here, not with git, so a grant or Lime's answer counts for a request already queued. */
  private facts(file: string): CaptureFacts | null {
    const read = this.reads.get(file);
    const s = this.deps.settings?.() ?? {};
    const kind = read && captureKind(read.req.method, s);
    if (!read?.git || !kind) return null;
    const { req, git } = read;
    let card: Record<string, unknown> | null = null;
    try { card = req.cardId ? this.deps.card(req.cardId) : null; } catch (e) {
      return this.skip(req, `card ${req.cardId} could not be read: ${String(e)}`);
    }
    const cardId = card ? req.cardId : null;
    return {
      key: cardId ?? `agent:${req.agentId}:${git.repo}:${git.branch ?? req.project}`,
      kind, state: git.state, free: git.free, owed: gateLookOwedAt(card, git.state), limit: captureLimitFor(kind, s), grant: count(card?.captureGrant, 0),
      since: limeFeedbackAt(card), cardId, agentId: req.agentId, roots: outputRoots(req.project, req.env)
    };
  }

  private file(): string | null {
    const root = this.deps.root();
    return root ? join(root, UNITY_CAPTURE_ROUNDS_FILE) : null;
  }

  private load(): CaptureLedger {
    if (this.ledger) return this.ledger;
    const file = this.file();
    let read: Partial<CaptureLedger> = {};
    try { if (file && this.deps.fs().existsSync(file)) read = JSON.parse(this.deps.fs().readFileSync(file, 'utf8')) as Partial<CaptureLedger>; } catch (e) {
      this.deps.log({ kind: 'unity-capture-limit-skipped', reason: `could not read ${file}: ${String(e)}` });
    }
    return (this.ledger = { rounds: Array.isArray(read.rounds) ? read.rounds : [], pending: read.pending ?? {}, looks: read.looks ?? {} });
  }

  private save(): void {
    const file = this.file();
    if (!file || !this.ledger) return;
    try {
      this.deps.fs().writeFileSync(`${file}.tmp`, JSON.stringify(this.ledger) + '\n', 'utf8');
      this.deps.fs().renameSync(`${file}.tmp`, file);
    } catch (e) {
      this.deps.log({ kind: 'unity-capture-limit-skipped', reason: `could not save ${file}: ${String(e)}` });
    }
  }
}
