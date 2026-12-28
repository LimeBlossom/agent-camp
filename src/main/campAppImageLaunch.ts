import { spawn } from 'node:child_process';
import { accessSync, closeSync, constants, mkdtempSync, openSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTreeSync } from './removeTree';

/** What the watchdog learns about a launched build: still running, or how it ended. */
export interface LaunchReport {
  describe(): string;
  /** Removes the stderr capture dir; a still-running child keeps writing to its unlinked file. */
  dispose?(): void;
}

/** A healthy replacement runs for days; its stderr capture stops growing here. */
export const STDERR_CAPTURE_BYTES = 64 * 1024;

/** Enough of the end of stderr to show why a build died, no more. */
const STDERR_TAIL_BYTES = 2000;

export function appImageEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  const mount = env.APPDIR;
  for (const key of ['APPIMAGE', 'APPDIR', 'ARGV0', 'OWD', 'ELECTRON_RUN_AS_NODE', 'CAMP_HIVE_HOST']) delete env[key];
  for (const key of ['PATH', 'LD_LIBRARY_PATH', 'XDG_DATA_DIRS', 'GSETTINGS_SCHEMA_DIR']) {
    if (mount && env[key]) env[key] = env[key].split(':').filter((dir) => dir !== mount && !dir.startsWith(mount + '/')).join(':');
  }
  // A sandboxed parent cannot use setuid fusermount. The AppImage runtime can
  // extract itself without privileges and cleans the temporary image on exit.
  if (/^NoNewPrivs:\s+1$/m.test(readFileSync('/proc/self/status', 'utf8'))) env.APPIMAGE_EXTRACT_AND_RUN = '1';
  return env;
}

// Node cannot close fds between fork and exec, and Electron-as-Node passes its
// own non-CLOEXEC fds (some on the old AppImage mount) to every child. bash
// closes everything above stderr, then execs the build in its place.
const CLOSE_FDS = 'for fd in /proc/self/fd/*; do n=${fd##*/}; [ "$n" -gt 2 ] && eval "exec $n>&-"; done; ';
const EXEC = 'exec "$@"';

// Keep the first bytes of stderr (the boot failure), then drain the rest so the file stays bounded.
const CAP_STDERR = `exec 2> >(head -c ${STDERR_CAPTURE_BYTES} >&2; cat >/dev/null); `;

// A second Camp exits on the single-instance lock while the old one lives.
const WAIT_FOR_PID = 'pid=$1; shift; while kill -0 "$pid" 2>/dev/null; do sleep 0.2; done; ';

// Card 1146: the old AppImage runtime (parent of the old main) lingers with ppid 1 for days when
// it does not follow its child out. After the main exits give it 5s, then TERM it, but only if
// its cmdline still names the AppImage (the pid may have been reused).
const REAP_RUNTIME = 'rt=$1; shift; img=$1; if [ "$rt" -gt 1 ]; then for i in $(seq 25); do kill -0 "$rt" 2>/dev/null || break; sleep 0.2; done; if kill -0 "$rt" 2>/dev/null && tr "\\0" " " < /proc/$rt/cmdline 2>/dev/null | grep -qF -- "$img"; then kill -TERM "$rt" 2>/dev/null; fi; fi; ';

/** The AppImage runtime that parents this main process, or 0 when the parent is not one. */
export function runtimePidToReap(image: string, ppid: number, readCmdline: (pid: number) => string = (p) => readFileSync(`/proc/${p}/cmdline`, 'utf8').split('\0').join(' ')): number {
  try { return ppid > 1 && readCmdline(ppid).includes(image) ? ppid : 0; } catch { return 0; }
}

export function afterExitArgv(image: string, args: string[], pid: number, runtimePid: number): string[] {
  return ['-c', WAIT_FOR_PID + REAP_RUNTIME + CLOSE_FDS + EXEC, 'camp-launch', String(pid), String(runtimePid), image, ...args];
}

function stderrTail(file: string): string {
  try {
    const size = statSync(file).size;
    return readFileSync(file, 'utf8').slice(-STDERR_TAIL_BYTES) || (size ? '' : '(empty)');
  } catch { return '(unreadable)'; }
}

function launch(script: string, launchArgs: string[], path: string): Promise<LaunchReport> {
  return new Promise((resolve, reject) => {
    try { accessSync(path, constants.X_OK); } catch (error) { reject(error); return; }
    const dir = mkdtempSync(join(tmpdir(), 'camp-launch-'));
    const errFile = join(dir, 'stderr.log');
    const dispose = () => removeTreeSync(dir);
    let errFd: number | undefined;
    let child: ReturnType<typeof spawn>;
    try {
      errFd = openSync(errFile, 'w');
      child = spawn('/bin/bash', ['-c', script, 'camp-launch', ...launchArgs], { detached: true, stdio: ['ignore', 'ignore', errFd], env: appImageEnv() });
    } catch (error) {
      // A synchronous throw never reaches the 'error' handler below, so release what was made here.
      if (errFd !== undefined) try { closeSync(errFd); } catch { /* already closed */ }
      try { dispose(); } catch { /* best-effort */ }
      reject(error);
      return;
    }
    const fd = errFd;
    let ended: string | undefined;
    child.once('error', (error) => { closeSync(fd); dispose(); reject(error); });
    child.once('exit', (code, signal) => { ended = signal ? `was killed by ${signal}` : `exited with code ${code}`; });
    child.once('spawn', () => {
      closeSync(fd);
      child.unref();
      resolve({
        dispose,
        describe: () => `${path} ${ended ?? `was still running (pid ${child.pid}) with no app-start`}; stderr tail: ${stderrTail(errFile)}`
      });
    });
  });
}

export function launchAppImage(path: string, args: string[]): Promise<LaunchReport> {
  return launch(CLOSE_FDS + CAP_STDERR + EXEC, [path, ...args], path);
}

export function launchAppImageAfterExit(path: string, args: string[], pid: number): Promise<void> {
  return new Promise((resolve, reject) => {
    try { accessSync(path, constants.X_OK); } catch (error) { reject(error); return; }
    const child = spawn('/bin/bash', afterExitArgv(path, args, pid, runtimePidToReap(path, process.ppid)), { detached: true, stdio: 'ignore', env: appImageEnv() });
    child.once('error', reject);
    child.once('spawn', () => { child.unref(); resolve(); });
  });
}
