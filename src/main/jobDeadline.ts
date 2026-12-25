import { spawn } from 'node:child_process';

const KILL_GRACE_MS = 2000;

/** `reason` when it is raceDeadline's own rejection, so an abort that passes it on can be told from any other. */
export function deadlineError(reason: unknown): Error | undefined {
  return (reason as { deadline?: boolean } | null)?.deadline ? (reason as Error) : undefined;
}

export function deadlinePassed(ms: number, label: string): Error {
  return Object.assign(new Error(`${label} timed out after ${Math.max(1, Math.round(ms / 60000))} min`), { deadline: true });
}

/** Settle with `promise`, or reject once `ms` pass. The job is not stopped here; this only frees whatever awaits it. */
export function raceDeadline<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(deadlinePassed(ms, label)), ms);
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

export interface ExecInGroupOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs: number;
  maxBuffer?: number;
  /** Aborting kills the group; the promise rejects with `aborted: true`. */
  signal?: AbortSignal;
}

export interface ExecInGroupError extends Error {
  code?: number | string;
  killed?: boolean;
  aborted?: boolean;
  signal?: string | null;
  stdout: string;
  stderr: string;
}

/** Like execFile, but the child leads its own process group and a timeout kills the whole group.
 *  execFile kills only the child, so a grandchild holding the pipes open keeps the promise pending. */
export function execInGroup(file: string, args: string[], options: ExecInGroupOptions): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { cwd: options.cwd, env: options.env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let settled = false;
    let killed = false;
    let aborted = false;
    const limit = options.maxBuffer ?? 64 * 1024 * 1024;
    const settle = (fn: () => void): void => { if (settled) return; settled = true; clearTimeout(timer); clearTimeout(hard); fn(); };
    const fail = (extra: Partial<ExecInGroupError>, message: string): void => settle(() => reject(Object.assign(new Error(message), { stdout, stderr }, extra)));
    const killGroup = (): void => {
      killed = true;
      try { if (child.pid) process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* already gone */ } }
    };
    const append = (which: 'out' | 'err') => (chunk: Buffer): void => {
      if (which === 'out') stdout += chunk.toString(); else stderr += chunk.toString();
      if (stdout.length + stderr.length > limit) { killGroup(); fail({ code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }, 'maxBuffer exceeded'); }
    };
    child.stdout?.on('data', append('out'));
    child.stderr?.on('data', append('err'));
    const onAbort = (): void => {
      aborted = true;
      killGroup();
      // Settle even when something still holds the pipes after the kill.
      setTimeout(() => fail({ killed: true, aborted: true }, `${file} aborted`), KILL_GRACE_MS).unref();
    };
    if (options.signal?.aborted) onAbort(); else options.signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(killGroup, options.timeoutMs);
    // Settle even when something still holds the pipes after the kill.
    const hard = setTimeout(() => fail({ killed: true }, `${file} timed out`), options.timeoutMs + KILL_GRACE_MS);
    child.on('error', (error) => fail({ code: (error as NodeJS.ErrnoException).code }, error.message));
    child.on('close', (code, signal) => {
      options.signal?.removeEventListener('abort', onAbort);
      if (aborted) return fail({ killed: true, aborted: true, signal }, `${file} aborted`);
      if (killed) return fail({ killed: true, signal }, `${file} timed out`);
      if (code === 0) return settle(() => resolve({ stdout, stderr }));
      fail({ code: code ?? undefined, signal }, `${file} exited with ${code ?? signal}`);
    });
  });
}
