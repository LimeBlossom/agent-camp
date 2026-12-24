import { execFile, spawn } from 'node:child_process';
import { access, readlink } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { loadavg, cpus } from 'node:os';
import { promisify } from 'node:util';
import { inBuildPriority } from './agentScope';

const exec = promisify(execFile);
const target = 'refs/heads/lime/local';
const gitTimeoutMs = 30_000;
const defaultBuildTimeoutMs = 15 * 60_000;
const exitTipMoved = 75;
const exitAlreadyInstalled = 76;
const exitNotChecked = 77;
const killGraceMs = 5_000;
const defaultRetryMs = 60_000;
/** build() result for a tip the script found already installed: nothing to retry. */
const installedResult = 'already-installed';
/** A killed build is retried once the one-minute load per core is at or below this. */
const retryLoadPerCore = 1;
/** A killed build is retried after this long even if the box stays loaded. */
const defaultRetryMaxWaitMs = 30 * 60_000;

/** A build killed at its time bound: the box was likely too loaded, so it is worth one retry. */
export class BuildTimeoutError extends Error {}
/** local-build.sh could not start-check the package in time: not installed, and retried like a killed build. */
export class BuildNotCheckedError extends BuildTimeoutError {}
const packageName = /^PokeCamp-([a-f0-9]{40})\.AppImage$/;

type Options = {
  repo: string;
  installDir: string;
  settleMs?: number;
  /** Bound on one build; on expiry its process group is killed and the build fails loudly. */
  buildTimeoutMs?: number;
  /** One-minute load per core; a bound-killed build waits for it to drop before its one retry. */
  loadPerCore?: () => number;
  /** Longest a bound-killed build waits for the load to drop before retrying anyway. */
  retryMaxWaitMs?: number;
  /** A tip whose build was skipped because the tip moved is tried again after this long. */
  retryMs?: number;
  /** Source of the build script for a sha; defaults to local-build.sh at that commit. */
  buildScript?: (sha: string) => Promise<string>;
  packageTip?: (sha: string, handle: { cancel: () => void; cancelled: boolean }) => Promise<string | null>;
  log: (event: Record<string, unknown>) => void;
  mailBoss: (subject: string, body: string) => void;
};

export class CampBuildQueue {
  private pending: { sha: string; since: number } | undefined;
  private attempted: string | undefined;
  /** The tip whose build was killed at the bound and awaits its single retry. */
  private retry: { sha: string; since: number } | undefined;
  private skippedRetryAt: number | undefined;
  private polling = false;
  private building: { sha: string; since: number; cancel: () => void; cancelled: boolean } | undefined;
  private readonly packageTip: NonNullable<Options['packageTip']>;

  constructor(private readonly options: Options) {
    this.packageTip = options.packageTip ?? ((sha, handle) => this.build(sha, handle));
  }

  /** True only while a package is being built; a settling or idle tip is not a build. */
  isBuilding(): boolean {
    return this.building !== undefined;
  }

  /** What the queue holds: a build in flight, a tip waiting to settle, or nothing. */
  status(now = Date.now()): { state: 'idle' | 'queued' | 'building'; sha?: string; ageMs?: number } {
    if (this.building) return { state: 'building', sha: this.building.sha, ageMs: now - this.building.since };
    if (this.pending && (this.pending.sha !== this.attempted || this.retry?.sha === this.pending.sha)) return { state: 'queued', sha: this.pending.sha, ageMs: now - this.pending.since };
    return { state: 'idle' };
  }

  /** The tip killed at the bound and waiting for its single retry; a restart now would drop that retry. */
  retryWait(now = Date.now()): { sha: string; ageMs: number } | undefined {
    if (!this.retry || this.retry.sha !== this.pending?.sha) return undefined;
    return { sha: this.retry.sha, ageMs: Math.max(0, now - this.retry.since) };
  }

  async poll(now = Date.now()): Promise<void> {
    if (this.polling) {
      await this.cancelStaleBuild();
      return;
    }
    this.polling = true;
    try {
      const sha = await this.readTip();
      if (sha !== this.pending?.sha) {
        this.pending = sha ? { sha, since: now } : undefined;
        this.attempted = undefined;
        this.retry = undefined;
        this.skippedRetryAt = undefined;
      }
      if (!this.pending) return;
      const retrying = this.retry?.sha === this.pending.sha && this.attempted === this.pending.sha;
      const skippedDue = this.skippedRetryAt !== undefined && now >= this.skippedRetryAt;
      if (this.pending.sha === this.attempted && !(retrying && this.retryDue(now)) && !skippedDue) return;
      if (now - this.pending.since < (this.options.settleMs ?? 10_000)) return;
      const tip = this.pending.sha;
      const isRetry = retrying;
      this.attempted = tip;
      this.skippedRetryAt = undefined;
      if (isRetry) this.retry = undefined;
      try {
        if (await this.installedSha() === tip) return;
        const building = { sha: tip, since: now, cancel: () => undefined, cancelled: false };
        this.building = building;
        const path = await this.packageTip(tip, building);
        if (path === null) this.skippedRetryAt = now + (this.options.retryMs ?? defaultRetryMs);
        else if (path !== installedResult) this.options.log({ kind: 'build-done', sha: tip, path });
      } catch (error) {
        if (error instanceof BuildTimeoutError && !isRetry) {
          // The wait runs from the kill, which lands one build bound after this poll's `now`.
          const boundMs = error instanceof BuildNotCheckedError ? 0 : this.options.buildTimeoutMs ?? defaultBuildTimeoutMs;
          this.retry = { sha: tip, since: now + boundMs };
          this.options.log({ kind: 'build-retry-scheduled', sha: tip, tail: String(error.message).slice(-8192) });
          return;
        }
        const tail = String(error instanceof Error ? error.message : error).slice(-8192);
        this.options.log({ kind: 'build-error', sha: tip, tail });
        this.options.mailBoss(`Poke Camp build failed at ${tip.slice(0, 8)}`,
          `Build of ${tip} failed. The launcher keeps its last good package.\n\n${tail}`);
      }
    } finally {
      this.building = undefined;
      this.polling = false;
    }
  }

  private retryDue(now: number): boolean {
    const retry = this.retry;
    if (!retry) return false;
    if (now - retry.since >= (this.options.retryMaxWaitMs ?? defaultRetryMaxWaitMs)) return true;
    const load = this.options.loadPerCore ?? (() => loadavg()[0] / Math.max(1, cpus().length));
    return load() <= retryLoadPerCore;
  }

  /** A build in flight is thrown away only when lime/local no longer contains it (a rewind); a build a merge moved
   *  past still finishes and installs, then the next poll builds the new tip. */
  private async cancelStaleBuild(): Promise<void> {
    const building = this.building;
    if (!building || building.cancelled) return;
    const tip = await this.readTip();
    if (!tip || tip === building.sha || this.building !== building) return;
    if (await this.tipContains(building.sha)) return;
    if (this.building !== building || building.cancelled) return;
    building.cancelled = true;
    building.cancel();
  }

  private async tipContains(sha: string): Promise<boolean> {
    try {
      await exec('git', ['-C', this.options.repo, 'merge-base', '--is-ancestor', sha, target], { timeout: gitTimeoutMs });
      return true;
    } catch {
      return false;
    }
  }

  private async readTip(): Promise<string | undefined> {
    try {
      const { stdout } = await exec('git', ['-C', this.options.repo, 'rev-parse', '--verify', target], { timeout: gitTimeoutMs });
      const sha = stdout.trim();
      return /^[a-f0-9]{40}$/.test(sha) ? sha : undefined;
    } catch {
      return undefined;
    }
  }

  private async installedSha(): Promise<string | undefined> {
    const launcher = join(this.options.installDir, 'current.AppImage');
    try {
      const image = resolve(this.options.installDir, await readlink(launcher));
      await access(image);
      return packageName.exec(basename(image))?.[1];
    } catch {
      return undefined;
    }
  }

  private async build(sha: string, handle: { cancel: () => void; cancelled: boolean }): Promise<string | null> {
    const { repo, installDir } = this.options;
    const script = this.options.buildScript
      ? await this.options.buildScript(sha)
      : (await exec('git', ['-C', repo, 'show', `${sha}:local-build.sh`], { timeout: gitTimeoutMs })).stdout;
    const timeoutMs = this.options.buildTimeoutMs ?? defaultBuildTimeoutMs;
    const status = await new Promise<number | null>((resolve, reject) => {
      const run = inBuildPriority('bash', ['-s', '--', 'autobuild', repo, sha, installDir]);
      const child = spawn(run.file, run.args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: true,
        env: { ...process.env, MD_DRY: '', TUNNELMOLE_TELEMETRY: '0' }
      });
      let timedOut = false;
      const killGroup = (signal: NodeJS.Signals): void => {
        try { if (child.pid) process.kill(-child.pid, signal); } catch { /* group already gone */ }
      };
      const stop = (): void => {
        killGroup('SIGTERM');
        setTimeout(() => killGroup('SIGKILL'), killGraceMs).unref();
      };
      handle.cancel = stop;
      const timer = setTimeout(() => { timedOut = true; stop(); }, timeoutMs);
      let tail = '';
      const collect = (chunk: Buffer): void => { tail = (tail + chunk.toString()).slice(-8192); };
      child.stdout.on('data', collect);
      child.stderr.on('data', collect);
      child.on('error', (error) => { clearTimeout(timer); reject(error); });
      child.stdin.on('error', (error: NodeJS.ErrnoException) => {
        if (error.code !== 'EPIPE') reject(error);
      });
      child.on('close', (code, signal) => {
        clearTimeout(timer);
        killGroup('SIGKILL');
        if (handle.cancelled) resolve(exitTipMoved);
        else if (timedOut) reject(new BuildTimeoutError(`local-build.sh exceeded the ${Math.round(timeoutMs / 1000)}s build bound and was killed\n${tail}`));
        else if (code === 0 || code === exitTipMoved || code === exitAlreadyInstalled) resolve(code);
        else if (code === exitNotChecked) reject(new BuildNotCheckedError(`local-build.sh: build not checked\n${tail}`));
        else reject(new Error(`local-build.sh exited with ${code ?? signal}\n${tail}`));
      });
      child.stdin.end(script);
    });
    if (status === exitTipMoved || status === exitAlreadyInstalled) {
      this.options.log({ kind: 'build-skipped', sha, reason: status === exitTipMoved ? 'tip moved' : 'already installed' });
      return status === exitTipMoved ? null : installedResult;
    }
    return join(installDir, 'builds', `PokeCamp-${sha}.AppImage`);
  }
}

/** What the autobuild holds against a restart: a build in flight or a killed build waiting to retry (both Camp's
 *  queue), else the build lock held outside Camp. */
export function autobuildBlocker(
  queue: Pick<CampBuildQueue, 'status' | 'retryWait'> | undefined,
  locked: () => boolean,
  now = Date.now()
): { autobuild: 'queue' | 'lock' | null; autobuildDetail?: string } {
  const seconds = (ms: number | undefined): number => Math.round((ms ?? 0) / 1000);
  const built = queue?.status(now);
  if (built?.state === 'building' && built.sha) return { autobuild: 'queue', autobuildDetail: `${built.sha.slice(0, 8)} building for ${seconds(built.ageMs)}s` };
  const wait = queue?.retryWait(now);
  if (wait) return { autobuild: 'queue', autobuildDetail: `${wait.sha.slice(0, 8)} waiting to retry for ${seconds(wait.ageMs)}s` };
  return { autobuild: locked() ? 'lock' : null };
}
