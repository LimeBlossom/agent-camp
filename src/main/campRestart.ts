import { accessSync, constants, readFileSync, readdirSync, realpathSync, renameSync, statSync, symlinkSync, unlinkSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import type { RestartPhase } from '../shared/restartPendingStatus';

export const RESTART_CAMP_ACT = 'restart-camp';
const PACKAGE = /^PokeCamp-([a-f0-9]{40})\.AppImage$/;
const SHA = /^[a-f0-9]{40}$/;
const TOKEN_ARG = '--camp-restart-token=';
const OLD_SHA_ARG = '--camp-restart-old-sha=';
const EXPECTED_SHA_ARG = '--camp-restart-expected-sha=';
const ROLLBACK_ARG = '--camp-restart-rollback';
const WEEKLY_MODEL_CHECK_ARG = '--camp-restart-weekly-model-check';

export function weeklyModelCheckPaths(home = homedir()): { launcher: string; pending: string } {
  return {
    launcher: join(home, '.claude', 'bin', 'camp-weekly-model-check', 'run.sh'),
    pending: join(home, '.claude', 'state', 'camp-weekly-model-check', 'pending.json')
  };
}

/** `phase` and `joined` answer a restart request: a second one joins the restart already pending. */
type Result = { ok: true; phase?: RestartPhase; joined?: true } | { ok: false; error: string; busy?: true };
/** cancel clears a pending shutdown switch (restartPending.ts). */
export type CampRestartRequest = { force?: boolean; when?: 'now'; cancel?: boolean };
export type RestartResult = Result;
type MailBoss = (subject: string, body: string, opts?: { digest?: boolean }) => void;

export function validateCampRestart(sender: string, godId: string | null, body: unknown):
  { ok: true; request: CampRestartRequest } | { ok: false; error: string } {
  if (!godId || sender !== godId) return { ok: false, error: 'Only the Boss may restart Camp.' };
  if (body === undefined) return { ok: true, request: {} };
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { ok: false, error: 'Expected a restart request object.' };
  const { force, when, cancel } = body as Record<string, unknown>;
  if (force !== undefined && typeof force !== 'boolean') return { ok: false, error: 'force must be a boolean.' };
  if (when !== undefined && when !== 'now') return { ok: false, error: 'when must be "now": agents resume after a restart, so it no longer waits for the floor to go idle.' };
  if (cancel !== undefined && typeof cancel !== 'boolean') return { ok: false, error: 'cancel must be a boolean.' };
  if (cancel && (when !== undefined || force !== undefined)) return { ok: false, error: 'cancel takes no other field.' };
  if (cancel) return { ok: true, request: { cancel: true } };
  return { ok: true, request: { ...(when === undefined ? {} : { when }), ...(force === undefined ? {} : { force }) } };
}

function restartArgument(arg: string): boolean {
  return arg === ROLLBACK_ARG || arg === WEEKLY_MODEL_CHECK_ARG ||
    [TOKEN_ARG, OLD_SHA_ARG, EXPECTED_SHA_ARG].some((prefix) => arg.startsWith(prefix));
}

/** Chromium rewrites its browser process title into one space-joined string,
 *  so /proc/<pid>/cmdline is split on spaces as well as NULs. */
export function isCampRestartReplacement(cmdline: string, token: string): boolean {
  const words = cmdline.split(/[\0 ]/);
  return words.includes(TOKEN_ARG + token) && !words.some((word) => word.startsWith('--type='));
}

export function readCampBuildSha(appPath: string): string | undefined {
  try {
    const sha = readFileSync(join(appPath, 'out', 'camp-build-sha'), 'utf8').trim();
    if (SHA.test(sha)) return sha;
  } catch { /* legacy packages and dev builds have no embedded SHA */ }
  return undefined;
}

export function readCampRestartArgs(args: string[]): {
  token: string; oldSha: string; expectedSha: string; rollback: boolean; weeklyModelCheck?: true;
} | undefined {
  const value = (prefix: string): string => args.find((arg) => arg.startsWith(prefix))?.slice(prefix.length) ?? '';
  const token = value(TOKEN_ARG);
  const oldSha = value(OLD_SHA_ARG);
  const expectedSha = value(EXPECTED_SHA_ARG);
  if (/^[a-f0-9-]{36}$/.test(token) && SHA.test(oldSha) && SHA.test(expectedSha)) {
    return {
      token, oldSha, expectedSha, rollback: args.includes(ROLLBACK_ARG),
      ...(args.includes(WEEKLY_MODEL_CHECK_ARG) ? { weeklyModelCheck: true } : {})
    };
  }
  return undefined;
}

export interface WatchdogRequest {
  token: string;
  execPath: string;
  rollbackPath: string;
  expectedSha: string;
  args: string[];
  rollbackArgs: string[];
  rollbackSha: string;
  rollbackToken: string;
  weeklyModelCheck?: boolean;
}

export interface PreparedWatchdog {
  arm(): void;
  cancel(): void;
}

interface RestartOptions {
  /** Waits for long tool calls to end (capped); runs after closing time, before the watchdog. */
  drain?: (requestedAtMs: number, isCancelled: () => boolean) => Promise<unknown>;
  /** Writes hive/restart-resume.json for the next boot; a failure never blocks the restart. */
  writeResumeRecord?: (meta: { restartToken: string; fromSha: string; toSha: string }) => void;
  platform: string;
  packaged: boolean;
  appImage?: string;
  installDir: string;
  oldSha?: string;
  args: string[];
  getBlockers: () => string[];
  startWatchdog: (request: WatchdogRequest) => PreparedWatchdog | Promise<PreparedWatchdog>;
  weeklyModelCheck?: boolean;
  teardownAndQuit: (via: 'restart') => void;
  /** Card 857: holds the merge lane from before the drain until the quit, so no gate starts that the quit would kill. */
  holdGate?: () => void;
  /** Releases the lane hold when the restart is cancelled or fails; a quit never releases it. */
  releaseGate?: () => void;
  /** Marks Camp quitting, so a gate killed by the quit leaves no saved verdict; cleared again if the quit throws. */
  setQuitting?: (quitting: boolean) => void;
  beginShutdown?: (complete: () => Promise<Result>, cancel: () => void) => Result;
  /** True once the caller called the restart off: the watchdog is dropped and nothing quits. */
  isCancelled?: () => boolean;
}

function managedImage(path: string, builds: string): { path: string; sha: string; modifiedAt: number } {
  const image = realpathSync(path);
  if (dirname(image) !== builds) throw new Error('AppImage is outside the managed builds directory.');
  const sha = PACKAGE.exec(basename(image))?.[1];
  const stat = statSync(image);
  if (!sha || !stat.isFile()) throw new Error('AppImage must be a managed build.');
  accessSync(image, constants.X_OK);
  return { path: image, sha, modifiedAt: stat.mtimeMs };
}

/** current.AppImage and the image a failed start rolls back to (the running build's, else the newest other). */
function resolveImages(installDir: string, oldSha: string): { target: ReturnType<typeof managedImage>; rollback: ReturnType<typeof managedImage> } {
  const builds = realpathSync(join(installDir, 'builds'));
  const target = managedImage(join(installDir, 'current.AppImage'), builds);
  const candidates = readdirSync(builds).filter((name) => PACKAGE.test(name)).flatMap((name) => {
    try {
      const entry = managedImage(join(builds, name), builds);
      return entry.sha === target.sha ? [] : [entry];
    } catch { return []; }
  });
  const rollback = candidates.find((entry) => entry.sha === oldSha) ??
    candidates.sort((a, b) => b.modifiedAt - a.modifiedAt)[0];
  if (!rollback) throw new Error('No previous managed AppImage is available for rollback.');
  return { target, rollback };
}

/** Everything a restart needs before any wrap-up: a packaged Linux AppImage with an embedded
 *  build SHA, a managed current.AppImage and a rollback image. The restart-pending switch runs
 *  it up front, so a long hold never ends in a refusal it could have given at once. */
export function campRestartPrecheck(opts: Pick<RestartOptions, 'platform' | 'packaged' | 'appImage' | 'installDir' | 'oldSha'>): Result {
  if (!opts.packaged) return { ok: false, error: 'Cannot relaunch a dev build.' };
  if (opts.platform !== 'linux' || !opts.appImage) return { ok: false, error: 'Restart requires a Linux AppImage.' };
  if (!opts.oldSha || !SHA.test(opts.oldSha)) return { ok: false, error: 'The running AppImage has no embedded build SHA.' };
  try {
    resolveImages(opts.installDir, opts.oldSha);
  } catch (error) {
    return { ok: false, error: String(error) };
  }
  return { ok: true };
}

/** The wrap-up ended: run the restart. A refusal or a throw aborts it, unless a later
 *  shutdown has replaced this one. */
export async function finishCampShutdown(shutdown: { complete: () => Promise<Result> }, isCurrent: () => boolean, abort: (error: string) => void): Promise<void> {
  let result: Result;
  try { result = await shutdown.complete(); } catch (error) { result = { ok: false, error: String(error) }; }
  if (!result.ok && isCurrent()) abort(result.error);
}

export class CampRestartController {
  private pending = false;

  constructor(private readonly options: RestartOptions) {}

  async request(request: CampRestartRequest): Promise<Result> {
    const opts = this.options;
    if (this.pending) return { ok: false, error: 'A Camp restart is already pending.' };
    const precheck = campRestartPrecheck(opts);
    if (!precheck.ok) return precheck;
    const oldSha = opts.oldSha as string;
    const blockers = request.force ? [] : opts.getBlockers();
    if (blockers.length) return { ok: false, error: blockers.join(' ') };
    const execPath = join(opts.installDir, 'current.AppImage');

    this.pending = true;
    const requestedAtMs = Date.now();
    let cancelled = false;
    let quitting = false;
    const cancel = () => {
      cancelled = true;
      this.pending = false;
      // Once the quit has run, the lane stays held: the process is going away.
      if (!quitting) opts.releaseGate?.();
    };
    const complete = async (): Promise<Result> => {
      let watchdog: PreparedWatchdog | undefined;
      try {
        // The hold starts on the next turn of the event loop, so a job whose lane link already fired still starts;
        // every link after it waits until the quit or the release.
        if (opts.holdGate) {
          await new Promise<void>((resolve) => setImmediate(resolve));
          if (cancelled) return { ok: false, error: 'Camp restart cancelled.' };
          opts.holdGate();
        }
        if (opts.drain) {
          await opts.drain(requestedAtMs, () => cancelled);
          if (cancelled) { opts.releaseGate?.(); return { ok: false, error: 'Camp restart cancelled.' }; }
        }
        const { target, rollback } = resolveImages(opts.installDir, oldSha);
        const token = randomUUID();
        const rollbackToken = randomUUID();
        const baseArgs = opts.args.filter((arg) => !restartArgument(arg) && !arg.startsWith('munderdifflin://'));
        const args = [...baseArgs, TOKEN_ARG + token, OLD_SHA_ARG + oldSha, EXPECTED_SHA_ARG + target.sha];
        if (opts.weeklyModelCheck) args.push(WEEKLY_MODEL_CHECK_ARG);
        const rollbackArgs = [...baseArgs, TOKEN_ARG + rollbackToken, OLD_SHA_ARG + oldSha, EXPECTED_SHA_ARG + rollback.sha, ROLLBACK_ARG];
        watchdog = await opts.startWatchdog({
          token, execPath, rollbackPath: rollback.path, expectedSha: target.sha, args, rollbackArgs,
          ...(opts.weeklyModelCheck ? { weeklyModelCheck: true } : {}),
          rollbackSha: rollback.sha, rollbackToken
        });
        if (cancelled || opts.isCancelled?.()) {
          watchdog.cancel();
          opts.releaseGate?.();
          return { ok: false, error: 'Camp restart cancelled.' };
        }
        try {
          opts.writeResumeRecord?.({ restartToken: token, fromSha: oldSha, toSha: target.sha });
        } catch (error) {
          console.error('[restart] resume record:', error);
        }
        watchdog.arm();
        quitting = true;
        opts.setQuitting?.(true);
        opts.teardownAndQuit('restart');
        return { ok: true };
      } catch (error) {
        watchdog?.cancel();
        if (quitting) { quitting = false; opts.setQuitting?.(false); }
        cancel();
        return { ok: false, error: String(error) };
      }
    };

    if (!opts.beginShutdown) return complete();
    try {
      const result = opts.beginShutdown(complete, cancel);
      if (!result.ok) cancel();
      return result;
    } catch (error) {
      cancel();
      return { ok: false, error: String(error) };
    }
  }
}

export function recordCampRestartStartup(options: {
  appStart: Record<string, unknown>;
  sha?: string;
  restart?: { token: string; oldSha: string; expectedSha?: string; rollback?: boolean; weeklyModelCheck?: boolean };
  log: (event: Record<string, unknown>) => void;
  mailBoss: MailBoss;
}): void {
  const { appStart, sha, restart, log, mailBoss } = options;
  const proved = restart && sha && (!restart.expectedSha || restart.expectedSha === sha);
  log({ ...appStart, ...(sha ? { sha } : {}), ...(proved ? { restartToken: restart.token } : {}) });
  if (proved && !restart.rollback && !restart.weeklyModelCheck) {
    mailBoss('Camp restarted', `Build ${restart.oldSha.slice(0, 8)} -> ${sha.slice(0, 8)}.`, { digest: true });
  }
}

/** Points the current.AppImage symlink at the rollback image, but only while it still names the failed build (card 3074). */
export function repointFailedCurrent(currentPath: string, failedSha: string, rollbackPath: string): boolean {
  const builds = dirname(realpathSync(rollbackPath));
  const current = managedImage(currentPath, builds);
  if (current.sha !== failedSha) return false;
  const swap = `${currentPath}.repoint-${process.pid}`;
  try { unlinkSync(swap); } catch { /* no stale swap link */ }
  symlinkSync(realpathSync(rollbackPath), swap);
  renameSync(swap, currentPath);
  return true;
}

interface WatchdogOptions extends Pick<WatchdogRequest, 'token' | 'execPath' | 'rollbackPath' | 'expectedSha'> {
  timeoutMs: number;
  /** False when another Camp started meanwhile, so nothing is left to launch. */
  waitForOldExit: () => Promise<boolean | void>;
  beforeLaunch?: () => Promise<void>;
  launch: (path: string) => Promise<{ describe(): string; dispose?(): void } | void>;
  stopReplacement: () => Promise<void>;
  verifyRollback?: () => Promise<boolean>;
  /** Called once the rollback image has launched, so current.AppImage stops naming the failed build. */
  repointCurrent?: () => void;
  readStartupEvents: () => Record<string, unknown>[];
  now: () => number;
  wait: () => Promise<void>;
  /** Each outcome becomes a pool card in the running Camp (card 2284). */
  fileFailure: MailBoss;
}

/** A rollback launched on the 12-08 restart took 102 s to log app-start on a loaded machine. */
export const CAMP_READY_TIMEOUT_MS = 180_000;

const OLD_EXIT_KILL_MS = 20_000;

/** Waits until the old Camp is gone, however long its exit waits on the disk: it has quit by now, so giving up here leaves
 *  no Camp at all. One that outlives OLD_EXIT_KILL_MS is killed. False when somebody else started a Camp during the wait. */
export async function waitForOldCampExit(o: {
  running: () => boolean; kill: () => void; otherStarted: () => boolean; now: () => number; wait: () => Promise<void>;
}): Promise<boolean> {
  const killAt = o.now() + OLD_EXIT_KILL_MS;
  let killed = false;
  while (o.running()) {
    if (o.otherStarted()) return false;
    if (!killed && o.now() >= killAt) { killed = true; o.kill(); }
    await o.wait();
  }
  return !o.otherStarted();
}

export async function runCampRestartWatchdog(options: WatchdogOptions): Promise<void> {
  const { token, execPath, rollbackPath, expectedSha, fileFailure } = options;
  try {
    if (await options.waitForOldExit() === false) return;
  } catch (error) {
    fileFailure('Camp restart did not complete', String(error));
    return;
  }
  try {
    await options.beforeLaunch?.();
  } catch (error) {
    try { fileFailure('Weekly CLI maintenance did not complete', String(error)); }
    catch { /* relaunch even if the outcome cannot be delivered */ }
  }
  let replacementReport: { describe(): string; dispose?(): void } | undefined;
  let launched = false;
  try {
    const matches = (event: Record<string, unknown>) =>
      event?.kind === 'app-start' && event.restartToken === token && event.sha === expectedSha;
    replacementReport = await options.launch(execPath) ?? undefined;
    launched = true;
    const deadline = options.now() + options.timeoutMs;
    while (options.now() < deadline) {
      if (options.readStartupEvents().some(matches)) { replacementReport?.dispose?.(); return; }
      await options.wait();
    }
  } catch (error) {
    const real = replacementReport;
    replacementReport = launched && real
      ? { describe: () => `${real.describe()}; then watching for startup threw: ${String(error)}`, dispose: () => real.dispose?.() }
      : { describe: () => `launch threw: ${String(error)}` };
  }

  let rollbackReport: { dispose?(): void } | undefined;
  try {
    await options.stopReplacement();
    rollbackReport = await options.launch(rollbackPath) ?? undefined;
    try { options.repointCurrent?.(); } catch { /* the rollback is already running; the outcome still files */ }
    const verified = await options.verifyRollback?.();
    const detail = verified === false ? ' Startup could not be confirmed.' : '';
    const subject = verified === false ? 'Camp rollback startup unconfirmed' : 'Camp restart rolled back';
    fileFailure(subject, `Build ${expectedSha.slice(0, 8)} did not start (${replacementReport?.describe() ?? execPath}). Launched ${basename(rollbackPath)}.${detail}`);
  } catch (error) {
    fileFailure('Camp rollback failed', `Build ${expectedSha.slice(0, 8)} did not start. ${String(error)}`);
  } finally {
    try { replacementReport?.dispose?.(); } catch { /* best effort */ }
    try { rollbackReport?.dispose?.(); } catch { /* best effort */ }
  }
}
