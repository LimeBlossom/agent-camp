import { execFile } from 'node:child_process';

/** Card 3045: the git reads the router needs (worktree and branch heads, ancestry, worktree lists) run as async
 *  children. A caller asks for a result no older than a time it names; on a miss the read starts and
 *  GitReadPending is thrown, so the caller leaves its done (or held done) where it is for a later pass. */
export class GitReadPending extends Error {
  constructor(readonly key: string) {
    super(`git read in flight: ${key}`);
  }
}

export interface GitReadResult { status: number; stdout: string; stderr: string }
type GitRun = (cwd: string, args: string[]) => Promise<GitReadResult>;

interface Entry {
  /** When the read behind `result` started: it reflects the repo at that time or later. */
  startedAt: number;
  result?: GitReadResult;
  /** The start time of the read still running, if any. */
  running?: number;
  /** A caller waits on this read: its settle starts a router pass even when the answer did not change. */
  wake: boolean;
  promise?: Promise<void>;
}

/** Results unread for this long are dropped, so commit-keyed reads (merge-base of two heads) do not pile up. */
const ENTRY_IDLE_MS = 10 * 60_000;
/** A worktree list or a rev-parse is small; this only bounds a broken repo's output. */
const GIT_READ_MAX_BUFFER = 16 * 1024 * 1024;

export const execGit = (cwd: string, args: string[], env?: NodeJS.ProcessEnv): Promise<GitReadResult> => new Promise((resolve) => {
  execFile('git', ['-C', cwd, ...args], { encoding: 'utf8', maxBuffer: GIT_READ_MAX_BUFFER, ...(env ? { env } : {}) }, (err, stdout, stderr) => {
    const code = (err as { code?: unknown } | null)?.code;
    resolve({ status: err ? (typeof code === 'number' ? code : 1) : 0, stdout: stdout ?? '', stderr: stderr ?? '' });
  });
});

export class AsyncGitReads {
  private readonly entries = new Map<string, Entry & { lastUsed: number }>();

  /** `settled` runs when a read settles that a caller waits on or whose answer changed: the router takes it then. */
  constructor(private readonly settled: () => void, private readonly run: GitRun = (cwd, args) => execGit(cwd, args), private readonly now: () => number = Date.now) {}

  /** The result of `git -C cwd ...args` from a read started at or after `notBefore`. Otherwise starts one (unless a
   *  fresh enough one runs) and throws GitReadPending. `wake`: the caller waits on this answer specifically. */
  read(cwd: string, args: string[], notBefore: number, wake: boolean): GitReadResult {
    const key = JSON.stringify([cwd, ...args]);
    const now = this.now();
    this.prune(now);
    let e = this.entries.get(key);
    if (e?.result && e.startedAt >= notBefore) { e.lastUsed = now; return e.result; }
    if (!e) { e = { startedAt: -Infinity, wake: false, lastUsed: now }; this.entries.set(key, e); }
    e.lastUsed = now;
    e.wake = e.wake || wake;
    if (e.running === undefined || e.running < notBefore) this.start(key, e, cwd, args, now);
    throw new GitReadPending(key);
  }

  /** Every read still running, for a caller that routes to the end (routeSettled). */
  inFlight(): Promise<void>[] {
    return [...this.entries.values()].flatMap((e) => (e.running !== undefined && e.promise ? [e.promise] : []));
  }

  private start(key: string, e: Entry, cwd: string, args: string[], startedAt: number): void {
    e.running = startedAt;
    e.promise = this.run(cwd, args).then((result) => {
      if (this.entries.get(key) !== e) return;
      if (e.running === startedAt) e.running = undefined;
      if (startedAt < e.startedAt) return;
      const changed = !e.result || e.result.status !== result.status || e.result.stdout !== result.stdout;
      e.startedAt = startedAt;
      e.result = result;
      const wake = e.wake || changed;
      e.wake = false;
      if (wake) this.settled();
    });
  }

  private prune(now: number): void {
    for (const [key, e] of this.entries) if (e.running === undefined && now - e.lastUsed > ENTRY_IDLE_MS) this.entries.delete(key);
  }
}
