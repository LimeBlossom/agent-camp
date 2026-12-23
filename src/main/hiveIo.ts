// HiveManager: log and JSON file io.
// Each function is a HiveManager method moved verbatim (card 4500); the class keeps a one-line delegate, so call it as this.name().
import type { AgentUsageSample } from './usage';
import { HIVE_COMMIT_MAX_FILE_BYTES, type HiveCommitHealth, excludePathspecs, oversizedPaths, removeTmpObjects } from './hiveCommitGuard';
import { basename, join, resolve } from 'node:path';
import { execFile, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, rmSync, statSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { HIVE_COMMIT_MAX_DELAY_MS, HIVE_COMMIT_PATHSPECS, HIVE_COMMIT_QUIET_MS, HIVE_GIT_ASYNC_TIMEOUT_MS, HIVE_GIT_CONFIG, HIVE_GIT_MAX_BUFFER, MESSAGE_CACHE_MAX, combinedCommitMessage, deepFreeze, delay, dropUndefinedDeep, ensureMineIgnore, livePathspecs, shortRand, type HiveMessage } from './hiveTypes';
import type { HiveManager } from './hive';
import { frictionFromLog } from './friction';



// — log —
export function appendLog(this: HiveManager, event: Record<string, unknown>): void {
  const root = this.root();
  if (!root) return;
  const row = { ts: Date.now(), ...event };
  this.appends.append(join(root, 'log.jsonl'), JSON.stringify(row) + '\n');
  try { this.logSink?.(event.kind); } catch { /* side work never fails a log write */ }
  const turn = this.turnTracker.feed(row);
  if (turn) this.recordFocusedTurn({ agentId: turn.agentId, sessionId: turn.pick?.sessionId, start: turn.start, end: turn.end, model: turn.pick?.model, effort: turn.pick?.effort });
  // Card 3530: a refusal the harness logs is also one friction row (records and surfaces only).
  const friction = frictionFromLog(event);
  if (friction) { try { this.recordFriction({ ...friction, source: 'harness', ts: row.ts }); } catch { /* best-effort */ } }
  if (event.kind === 'app-start') {
    try { this.sweepAllInboxesStaleWrapup(); } catch { /* best-effort */ }
    try { this.replayRecordedApprovals(); } catch { /* best-effort */ }
  }
}



/**
 * Append one cost sample to the durable, append-only ledger at
 * `<root>/cost-ledger.jsonl` (Lane A #6.6d). This is the SOLE durable cost
 * store; its row is exactly the shape Kevin (#4) reserves for the cost_ledger
 * SQLite table, so migration is a mechanical INSERT…SELECT.
 *
 * 🔒 PII: persist ONLY the allowlisted AgentUsageSample — NEVER a raw OTel
 * record (those carry user.email / account / org / hashed-user-id). The sample
 * is PII-free by construction upstream (the provider's normalize step), so we
 * add no redaction here; we just must not widen what we write. The file lives
 * at the hive ROOT, so `mempalace mine` (which only scans per-agent dirs) never
 * ingests it — no palace noise, no MINE_IGNORE entry needed.
 *
 * Like appendLog: append to disk now (durable immediately), let it ride the
 * next natural commit. Best-effort — never throws into the beat.
 */
export function appendCostLedger(this: HiveManager, sample: AgentUsageSample): void {
  const root = this.root();
  if (!root) return;
  // Samples are cumulative, so a row identical to the last one written for this
  // session adds nothing. The memo is in-process: the first sample after a restart
  // is always written, which keeps costLifetime's reset signature and open segment.
  const key = `${root}\0${sample.agentId}\0${sample.sessionId}`;
  const fingerprint = [sample.input, sample.output, sample.cacheRead, sample.cacheCreation, sample.model, sample.usd].join('\0');
  if (this.lastLedgerFingerprint.get(key) === fingerprint) return;
  this.lastLedgerFingerprint.set(key, fingerprint);
  // Fully snake_case so the row maps 1:1 onto Kevin's (#4) cost_ledger SQLite
  // columns (agent_id, session_id, ts, input, output, cache_read,
  // cache_creation, model, usd) — migration is a straight INSERT…SELECT.
  const row = {
    agent_id: sample.agentId,
    session_id: sample.sessionId,
    ts: sample.ts,
    input: sample.input,
    output: sample.output,
    cache_read: sample.cacheRead,
    cache_creation: sample.cacheCreation,
    model: sample.model,
    usd: sample.usd
  };
  this.appends.append(join(root, 'cost-ledger.jsonl'), JSON.stringify(row) + '\n');
}



// — json + atomic io —
export function readJson<T>(this: HiveManager, p: string, fallback: T): T {
  try { return JSON.parse(this.store.readText(p)) as T; } catch { return fallback; }
}


export function readJsonCached<T>(this: HiveManager, p: string, fallback: T): T {
  const s = this.store.stat(p);
  if (!s) { this.parseCache.delete(p); return fallback; }
  const key = `${s.mtimeMs}:${s.size}:${s.ino}`;
  const hit = this.parseCache.get(p);
  if (hit?.key === key) return hit.value as T;
  let value: unknown;
  try { value = JSON.parse(this.store.readText(p)); } catch { this.parseCache.delete(p); return fallback; }
  if (this.freezeCachedReads) deepFreeze(value);
  this.parseCache.set(p, { key, value });
  return value as T;
}


export function readMessageFile(this: HiveManager, p: string): HiveMessage | null {
  try {
    const s = this.store.stat(p);
    if (!s) return null;
    const key = `${s.mtimeMs}:${s.size}:${s.ino}`;
    const hit = this.messageCache.get(p);
    if (hit?.key === key) return structuredClone(hit.msg);
    const msg = JSON.parse(this.store.readText(p)) as HiveMessage;
    if (this.messageCache.size >= MESSAGE_CACHE_MAX) this.messageCache.clear();
    this.messageCache.set(p, { key, msg });
    return structuredClone(msg);
  } catch { return null; }
}


export function writeJson(this: HiveManager, p: string, data: unknown): void {
  this.store.writeText(p, JSON.stringify(data, null, 2));
  this.forgetCachedParse(p);
}


export function atomicWriteJson(this: HiveManager, p: string, data: unknown): void {
  const tmp = `${p}.tmp-${shortRand()}`;
  this.store.writeText(tmp, JSON.stringify(data, null, 2));
  this.store.rename(tmp, p);
  this.forgetCachedParse(p);
}


/** atomicWriteJson for tasks.json that leaves `data` as the parsed value of the file it wrote, so the next read does
 *  not parse it again. `data` joins the shared read-only values: the caller must not change it after this call. */
export function atomicWriteLedgerKeep(this: HiveManager, p: string, data: { tasks: unknown[] }): void {
  // A patch clears a field by setting it undefined, and JSON drops the key: cached cards must not keep it.
  for (const card of data.tasks) {
    if (!card || typeof card !== 'object' || this.jsonCleanCards.has(card)) continue;
    dropUndefinedDeep(card);
    this.jsonCleanCards.add(card);
  }
  const tmp = `${p}.tmp-${shortRand()}`;
  // Compact: the 27 MB ledger is rewritten on every card change and indentation doubles the stringify cost.
  const text = JSON.stringify(data);
  this.store.writeText(tmp, text);
  const s = this.store.stat(tmp)!;
  this.store.rename(tmp, p);
  this.forgetCachedParse(p);
  // Under node:test only (the compare walks the whole value): what a reader gets from the cache must be what it would parse.
  if (process.env.NODE_TEST_CONTEXT && !isDeepStrictEqual(JSON.parse(text), data)) throw new Error(`${p}: the written value does not survive a JSON round trip`);
  if (this.freezeCachedReads) deepFreeze(data);
  this.parseCache.set(p, { key: `${s.mtimeMs}:${s.size}:${s.ino}`, value: data });
}


/** A write within one mtime tick at the same size and inode keeps the stat key, so both parse caches drop the path. */
export function forgetCachedParse(this: HiveManager, p: string): void {
  if (this.passMemo && basename(p) === 'registry.json') this.passMemo.registry = undefined;
  this.parseCache.delete(p);
  this.messageCache.delete(p);
}



// — git (single committer, retry + stale-lock recovery) —
//
// `gc.autoDetach=false` is what makes this call actually synchronous.
//
// A commit runs `gc --auto`, and git detaches that into a BACKGROUND process
// by default. `spawnSync` returns when `git commit` exits, so the caller
// believes the hive is quiescent while a gc it cannot see is still writing
// into `.git/objects/`. Anything that touches the hive directory right after
// a commit races that process: removing a hive home throws ENOTEMPTY, and a
// read can catch a half-written pack.
//
// It reproduces on its own — create a HiveManager on a fresh temp home, call
// ensureAgent, then remove the home: ~3.5% of iterations throw ENOTEMPTY,
// and the leftover is always `.git/objects/`, sometimes still holding a
// `bitmap-ref-tips_*` temp file that vanishes a fraction of a second later.
// With this flag, gc runs inline and 200 iterations pass clean.
//
// The gc still happens — this only stops it from outliving the command that
// triggered it, which is what "single committer" was supposed to mean.
export function git(this: HiveManager, args: string[], cwd: string): { ok: boolean; out: string; err: string; timedOut: boolean } {
  const res = spawnSync('git', [...HIVE_GIT_CONFIG, ...args], {
    cwd, encoding: 'utf8', timeout: 8000
  });
  const timedOut = (res.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT';
  return { ok: res.status === 0, out: res.stdout ?? '', err: res.stderr ?? '', timedOut };
}



/** git() without blocking the main thread; same config. A timed-out run is killed. */
export function gitAsync(this: HiveManager, args: string[], cwd: string, stdin?: string): Promise<{ ok: boolean; out: string; err: string; timedOut: boolean }> {
  return new Promise((resolve) => {
    const child = execFile('git', [...HIVE_GIT_CONFIG, ...args], {
      cwd, encoding: 'utf8', timeout: HIVE_GIT_ASYNC_TIMEOUT_MS, maxBuffer: HIVE_GIT_MAX_BUFFER
    }, (err, stdout, stderr) => {
      const e = err as (NodeJS.ErrnoException & { killed?: boolean; signal?: string }) | null;
      resolve({ ok: !e, out: stdout ?? '', err: stderr ?? (e ? String(e.message) : ''), timedOut: !!e?.killed && !!e.signal });
    });
    if (stdin !== undefined) child.stdin?.end(stdin); else child.stdin?.end();
  });
}



/**
 * Stop versioning the cost ledger.
 *
 * `cost-ledger.jsonl` is append-only and gains a row per usage sample, so a
 * repo that tracks it stores a fresh copy of the WHOLE file on every hive
 * commit — and the hive commits constantly. A quarter-gigabyte ledger with a
 * few thousand commits behind it is several hundred gigabytes of blob that
 * git has to walk, which is what turns a routine `gc` into a multi-gigabyte
 * `pack-objects` run. The ignore line in ensureHive keeps new copies out;
 * this drops the one already in the index, because git keeps recording a
 * file it is already tracking no matter what .gitignore says — so the ignore
 * line alone reads as a fix while the repo goes on growing. The ledger stays
 * on disk, so the cost history the app reads is untouched.
 */
export function untrackCostLedger(this: HiveManager, root: string): void {
  if (this.untrackedCostLedger) return;
  this.untrackedCostLedger = true;
  // Probe before mutating: `rm --cached` on a repo that never tracked it
  // would still rewrite the index on every launch, inside the retry path.
  const tracked = this.git(['ls-files', '--', 'cost-ledger.jsonl'], root);
  if (!tracked.ok || !tracked.out.trim()) return;
  this.git(['rm', '--cached', '-q', '--ignore-unmatch', '--', 'cost-ledger.jsonl'], root);
  console.warn('[hive] untracked the cost ledger from the hive repo');
}



/**
 * Stop versioning Codex worker homes that are ALREADY in the index.
 *
 * Adding `.codex/` to each agent's .gitignore only keeps NEW paths out; git
 * happily keeps recording a file it is already tracking, so a hive that
 * predates that ignore line goes on committing every SQLite and transcript
 * revision exactly as before — the .gitignore reads as a fix while the repo
 * keeps growing. This closes that: once per process, refresh every agent's
 * ignore file (agents that are not running never pass through spawn, and the
 * mine loop only reaches them if mempalace is installed) and drop any tracked
 * `.codex` path from the index. The files stay on disk, so `codex --resume`
 * is unaffected; only their history stops.
 */
export function untrackCodexHomes(this: HiveManager, root: string): void {
  if (this.untrackedCodexHomes) return;
  this.untrackedCodexHomes = true;
  const agentsDir = join(root, 'agents');
  if (!existsSync(agentsDir)) return;
  try {
    for (const id of readdirSync(agentsDir)) ensureMineIgnore(join(agentsDir, id));
  } catch { /* best-effort */ }
  // Probe before mutating: `rm --cached` on a clean repo would still rewrite
  // the index on every launch, and this runs inside the commit retry path.
  const tracked = this.git(['ls-files', '--', 'agents/*/.codex'], root);
  if (!tracked.ok || !tracked.out.trim()) return;
  this.git(['rm', '-r', '--cached', '-q', '--ignore-unmatch', '--', 'agents/*/.codex'], root);
  console.warn('[hive] untracked previously-committed Codex homes from the hive repo');
}



/** Whether the hive commit is working, for fleet.json. */
export function commitHealth(this: HiveManager): HiveCommitHealth { return this.commitMonitor.snapshot(); }



/** Queue a hive commit. A burst of changes becomes one commit, run off the main
 *  thread HIVE_COMMIT_QUIET_MS after the last change (at most HIVE_COMMIT_MAX_DELAY_MS
 *  after the first): every git call used to be a spawnSync here, and a 172-patch
 *  retag froze the UI for its whole length. */
export function commit(this: HiveManager, message: string): void {
  const root = this.root();
  if (!root || !existsSync(join(root, '.git'))) return;
  const now = Date.now();
  if (this.pendingCommits.length === 0) this.firstPendingAt = now;
  this.pendingCommits.push(message);
  if (this.commitTimer) clearTimeout(this.commitTimer);
  const wait = Math.max(0, Math.min(HIVE_COMMIT_QUIET_MS, this.firstPendingAt + HIVE_COMMIT_MAX_DELAY_MS - now));
  this.commitTimer = setTimeout(() => { this.commitTimer = null; void this.flushCommits(); }, wait);
  this.commitTimer.unref?.();
}



/** Commit whatever is queued now. Resolves once no commit is running, so it is also
 *  the way to wait for the hive to be quiescent (quit, tests). One committer at a time. */
export async function flushCommits(this: HiveManager): Promise<void> {
  await this.flushWrites();
  if (this.commitTimer) { clearTimeout(this.commitTimer); this.commitTimer = null; }
  while (this.committing) await this.committing;
  if (this.pendingCommits.length === 0) return;
  const messages = this.pendingCommits.splice(0);
  this.committing = this.commitQueued(messages).finally(() => { this.committing = null; });
  await this.committing;
}



export async function commitQueued(this: HiveManager, messages: string[]): Promise<void> {
  const root = this.root();
  if (!root || !existsSync(join(root, '.git'))) return;
  this.untrackCostLedger(root);
  this.untrackCodexHomes(root);
  if (!this.sweptOrphanTmpObjects) {
    this.sweptOrphanTmpObjects = true;
    const freed = removeTmpObjects(join(root, '.git'));
    if (freed) console.warn(`[hive] removed ${freed} bytes of orphaned git tmp objects`);
  }
  const error = await this.tryCommit(root, combinedCommitMessage(messages));
  if (error === null) { this.commitMonitor.ok(); return; }
  const last = Number((await this.gitAsync(['log', '-1', '--format=%ct'], root)).out.trim());
  this.commitMonitor.fail(error, Date.now(), last > 0 ? last * 1000 : null);
  const warning = this.commitMonitor.warning();
  if (!warning) return;
  const godId = this.registry().godId ?? 'god';
  this.appendLog({ kind: 'hive-commit-failing', health: this.commitMonitor.snapshot() });
  this.routeMessage(this.normalize({ to: godId, act: 'inform', bossKind: 'camp-failure', subject: 'Hive auto-commit is failing', body: warning, requires_reply: false }, 'harness'));
}



/** One commit attempt with lock retries: null on success or nothing to commit, else why it failed. */
export async function tryCommit(this: HiveManager, root: string, message: string): Promise<string | null> {
  const git = (args: string[], stdin?: string) => this.gitAsync(args, root, stdin);
  for (let attempt = 0; attempt < 5; attempt++) {
    this.clearStaleLock(root);
    let added = true;
    for (const full of HIVE_COMMIT_PATHSPECS) {
      const spec = livePathspecs(root, full);
      if (spec.length === 0) continue;
      const big = await oversizedPaths(root, git, spec);
      const fresh = big.filter((p) => !this.loggedOversized.has(p));
      if (fresh.length) {
        for (const p of fresh) this.loggedOversized.add(p);
        console.warn(`[hive] not committing ${fresh.length} file(s) over ${HIVE_COMMIT_MAX_FILE_BYTES} bytes:`, fresh.join(', '));
      }
      const startedAt = Date.now();
      const add = await git(['add', '-A', '--', ...spec, ...excludePathspecs(big)]);
      if (add.ok) continue;
      added = false;
      if (add.timedOut) removeTmpObjects(join(root, '.git'), startedAt);
      if (!/index\.lock/i.test(add.err)) {
        const why = add.err.trim() || 'git add timed out';
        console.warn('[hive] commit skipped, git add failed:', why);
        return why;
      }
    }
    if (!added) { await delay(50 * (attempt + 1)); continue; }
    // Tracked files the pathspecs never stage (an oversized log, legacy agent-folder files) leave
    // `git commit` exiting 1 with "no changes added to commit" when nothing else changed.
    const staged = await git(['diff', '--cached', '--quiet']);
    if (staged.ok) return null;
    const startedAt = Date.now();
    const commit = await git(['commit', '-q', '-F', '-'], message);
    if (commit.ok) return null;
    if (/nothing to commit/i.test(commit.out + commit.err)) return null;
    if (commit.timedOut) removeTmpObjects(join(root, '.git'), startedAt);
    if (/index\.lock/i.test(commit.err)) { await delay(50 * (attempt + 1)); continue; }
    const why = (commit.err || commit.out).trim() || (commit.timedOut ? 'git commit timed out' : 'git commit failed');
    console.warn(`[hive] commit gave up after ${attempt + 1} attempts:`, why);
    return why;
  }
  console.warn('[hive] commit gave up after 5 attempts');
  return 'index.lock held through 5 attempts';
}



export function clearStaleLock(this: HiveManager, root: string): void {
  const STALE_THRESHOLD_MS = 10_000;
  try {
    for (const lock of ['index.lock', 'HEAD.lock']) {
      const path = join(root, '.git', lock);
      if (existsSync(path) && Date.now() - statSync(path).mtimeMs > STALE_THRESHOLD_MS) rmSync(path);
    }
  } catch { /* noop */ }
}
