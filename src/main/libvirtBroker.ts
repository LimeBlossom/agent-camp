/**
 * Card 4406: the libvirt broker. No worker gets the system libvirt socket; a worker with an open libvirt card
 * drops agents/<id>/libvirt-requests/<job>.json and Camp runs one fixed operation on the win11 domain through
 * virsh, then writes libvirt-results/<job>.json. Anything else is refused before virsh is reached.
 */

import { execFile, type ExecFileException } from './childProcess';
import { mkdirSync, readdirSync, readFileSync, rmSync, lstatSync, openSync, writeSync, closeSync, constants as fsc } from 'node:fs';
import { basename, join } from 'node:path';
import { campTempDir } from './campTempDir';
import { removeTreeSync } from './removeTree';
import { freshDir, openFresh, writeFresh } from './workerFiles';
import { clearSignInBlock, screenPng, signIn, type SignInDeps } from './libvirtSignIn';

export const LIBVIRT_DOMAIN = 'win11';
export const LIBVIRT_URI = 'qemu:///system';
export const LIBVIRT_REQUESTS_DIR = 'libvirt-requests';
export const LIBVIRT_RESULTS_DIR = 'libvirt-results';
const MAX_MIB = 262144;
const EXEC_TIMEOUT_SEC_DEFAULT = 600;
const EXEC_TIMEOUT_SEC_MAX = 3600;
const PULL_MAX_BYTES = 4 * 1024 ** 3;
const PULL_CHUNK = 1024 * 1024;

export interface VirshOut { code: number; stdout: string; stderr: string }
/** `stdin` is for a command whose arguments are secret: any process of this user can read argv in /proc. Its output is never returned. */
export type VirshRun = (argv: string[], timeoutMs?: number, stdin?: string) => Promise<VirshOut>;

export interface LibvirtDeps extends SignInDeps {
  hiveRoot: () => string;
  allowed: (agentId: string) => boolean;
  /** The Boss needs no libvirt card to clear a blocked sign-in, and gets no other op. */
  isBoss: (agentId: string) => boolean;
  run: VirshRun;
  log: (event: Record<string, unknown>) => void;
}

/** Why virsh failed when it printed nothing. Never err.message: Node puts the whole argv in it. */
function silentFailure(err: ExecFileException): string {
  if (typeof err.code === 'string') return 'virsh failed: ' + err.code;
  if (err.killed) return 'virsh timed out';
  return err.signal ? 'virsh was killed by ' + err.signal : 'virsh exited with ' + err.code;
}

/** The real virsh, always on the system URI; never a shell. */
export const runVirsh: VirshRun = (argv, timeoutMs = EXEC_TIMEOUT_SEC_MAX * 1000, stdin) => {
  const options = { maxBuffer: 64 * 1024 * 1024, timeout: Math.ceil(Math.min(timeoutMs, EXEC_TIMEOUT_SEC_MAX * 1000)) };
  if (stdin !== undefined) return runVirshStdin(argv, options, stdin);
  return new Promise((resolve) => {
    execFile('virsh', argv, options, (err, stdout, stderr) => {
      const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? (err as unknown as { code: number }).code : 1) : 0;
      resolve({ code, stdout: String(stdout), stderr: String(stderr || (err ? silentFailure(err) : '')) });
    });
  });
};

/**
 * virsh reading its command from stdin. It saves every line to a history file unless VIRSH_HISTSIZE is 0, and 0 empties
 * the file that is there, so it gets a cache folder of its own and Lime's history stays. It echoes the command and exits 0
 * when the command failed, so failure is read from "error:" (LC_ALL keeps that word English) and its words are dropped.
 */
async function runVirshStdin(argv: string[], options: { maxBuffer: number; timeout: number }, stdin: string): Promise<VirshOut> {
  const cache = campTempDir('virsh-cache');
  try {
    const env = { ...process.env, VIRSH_HISTSIZE: '0', XDG_CACHE_HOME: cache, LC_ALL: 'C' };
    return await new Promise<VirshOut>((resolve) => {
      let unread = false;
      const child = execFile('virsh', argv, { ...options, env }, (err, _stdout, stderr) => {
        if (err) resolve({ code: 1, stdout: '', stderr: silentFailure(err) });
        else if (unread || /^error:/m.test(String(stderr))) resolve({ code: 1, stdout: '', stderr: 'virsh reported an error' });
        else resolve({ code: 0, stdout: '', stderr: '' });
      });
      child.stdin?.on('error', () => { unread = true; }); // virsh ended before it read the command
      child.stdin?.end(stdin);
    });
  } finally {
    try { removeTreeSync(cache); } catch { /* an empty folder stays in the temp dir */ }
  }
}

const PULL_MAX_EMPTY = 3;

const refuse = (error: string): { ok: false; error: string } => ({ ok: false, error: 'refused: ' + error });
const SIMPLE = new Set(['start', 'shutdown', 'destroy']);

export class LibvirtBroker {
  private readonly running = new Set<string>();
  private signingIn = false;
  constructor(private readonly deps: LibvirtDeps) {}

  async tick(): Promise<void> {
    const agentsDir = join(this.deps.hiveRoot(), 'agents');
    let ids: string[] = [];
    try { ids = readdirSync(agentsDir); } catch { return; }
    const jobs: Promise<void>[] = [];
    for (const agentId of ids) {
      const dir = join(agentsDir, agentId, LIBVIRT_REQUESTS_DIR);
      // worker-writable: a link or file where the dir belongs is unlinked, never followed
      try { if (!lstatSync(dir).isDirectory()) rmSync(dir, { force: true }); } catch { /* absent */ }
      if (this.deps.allowed(agentId)) { try { mkdirSync(dir, { recursive: true }); } catch { /* retried next tick */ } }
      let files: string[] = [];
      try { files = readdirSync(dir).filter((f) => f.endsWith('.json')).sort(); } catch { continue; }
      for (const f of files) {
        const file = join(dir, f);
        try { if (!lstatSync(file).isFile()) { rmSync(file, { force: true }); continue; } } catch { continue; }
        if (this.running.has(file)) continue;
        this.running.add(file);
        jobs.push(this.handle(agentId, file).finally(() => this.running.delete(file)));
      }
    }
    await Promise.all(jobs);
  }

  private async handle(agentId: string, file: string): Promise<void> {
    const jobId = basename(file, '.json').replace(/[^A-Za-z0-9._-]/g, '_');
    let req: Record<string, unknown> | null = null;
    try { const fd = openSync(file, fsc.O_RDONLY | fsc.O_NOFOLLOW); let p: unknown; try { p = JSON.parse(readFileSync(fd, 'utf8')); } finally { closeSync(fd); } if (p && typeof p === 'object' && !Array.isArray(p)) req = p as Record<string, unknown>; } catch { /* refused below */ }
    try { rmSync(file, { force: true }); } catch { /* best effort */ }
    const outDir = join(this.deps.hiveRoot(), 'agents', agentId, LIBVIRT_RESULTS_DIR);
    let result: Record<string, unknown>;
    const clears = req?.op === 'signin-clear' && this.deps.isBoss(agentId);
    if (!clears && !this.deps.allowed(agentId)) result = { ok: false, error: 'refused: no open libvirt card' };
    else if (!req) result = refuse('request is not a JSON object');
    else {
      try { result = await this.serve(req, outDir, jobId, clears); } catch (e) { result = { ok: false, error: e instanceof Error ? e.message : String(e) }; }
    }
    try { freshDir(outDir); writeFresh(join(outDir, jobId + '.json'), JSON.stringify(result, null, 2) + '\n'); } catch { /* the log row still lands */ }
    this.deps.log({ kind: 'libvirt-job', agentId, jobId, op: req && typeof req.op === 'string' ? req.op : null, ok: result.ok === true, ...(result.error ? { error: String(result.error).slice(0, 200) } : {}) });
  }

  private async screenshot(outDir: string, jobId: string): Promise<{ ok: true; file: string } | { ok: false; error: string }> {
    const shot = await screenPng((command, args, timeoutMs) => this.deps.run(['-c', LIBVIRT_URI, command, LIBVIRT_DOMAIN, ...args], timeoutMs));
    if (!shot.ok) return shot;
    const dest = join(outDir, jobId + '.out');
    freshDir(outDir);
    removeTreeSync(dest);
    mkdirSync(dest);
    const file = join(dest, 'screen.png');
    writeFresh(file, shot.png);
    return { ok: true, file };
  }

  private async signIn(outDir: string, jobId: string): Promise<Record<string, unknown>> {
    this.signingIn = true;
    try {
      return await signIn({
        virshStdin: (command, args, timeoutMs) => this.deps.run(['-q', '-c', LIBVIRT_URI], timeoutMs, [command, LIBVIRT_DOMAIN, ...args].join(' ') + '\n'),
        agent: (cmd, timeoutMs) => this.agent(cmd, timeoutMs),
        picture: async () => {
          try { return await this.screenshot(outDir, jobId); } catch { return { ok: false, error: 'the picture could not be saved' }; }
        }
      }, this.deps);
    } catch {
      return { ok: false, op: 'signin', status: 'failed', error: 'the sign-in stopped on an error in Camp' };
    } finally { this.signingIn = false; }
  }

  private virsh(...rest: string[]): Promise<VirshOut> { return this.deps.run(['-c', LIBVIRT_URI, ...rest]); }

  private async agent(cmd: Record<string, unknown>, timeoutMs?: number): Promise<{ ok: true; ret: Record<string, unknown> } | { ok: false; error: string }> {
    const r = await this.deps.run(['-c', LIBVIRT_URI, 'qemu-agent-command', LIBVIRT_DOMAIN, JSON.stringify(cmd)], timeoutMs);
    if (r.code !== 0) return { ok: false, error: (r.stderr || r.stdout).trim().slice(0, 500) || 'virsh failed' };
    try { const p = JSON.parse(r.stdout) as { return?: unknown }; return { ok: true, ret: { value: p.return } }; } catch { return { ok: false, error: 'bad guest-agent reply' }; }
  }

  private async serve(req: Record<string, unknown>, outDir: string, jobId: string, clears: boolean): Promise<Record<string, unknown>> {
    if (req.domain !== undefined && req.domain !== LIBVIRT_DOMAIN) return refuse('only the ' + LIBVIRT_DOMAIN + ' domain');
    const op = req.op;
    if (this.signingIn) return refuse('a sign-in is running; try again when it ends');
    if (clears) { clearSignInBlock(this.deps); return { ok: true, op }; }
    if (op === 'signin') return this.signIn(outDir, jobId);
    if (op === 'screenshot') return { op, ...await this.screenshot(outDir, jobId) };
    if (typeof op === 'string' && SIMPLE.has(op)) {
      const r = await this.virsh(op, LIBVIRT_DOMAIN);
      return { ok: r.code === 0, op, stdout: r.stdout.trim(), ...(r.code === 0 ? {} : { error: r.stderr.trim().slice(0, 500) }) };
    }
    if (op === 'setmem') {
      const mib = req.mib;
      if (typeof mib !== 'number' || !Number.isInteger(mib) || mib < 1 || mib > MAX_MIB) return refuse('mib must be a whole number from 1 to ' + MAX_MIB);
      const kib = String(mib * 1024);
      const r = req.max === true ? await this.virsh('setmaxmem', LIBVIRT_DOMAIN, kib, '--config') : await this.virsh('setmem', LIBVIRT_DOMAIN, kib, '--current');
      return { ok: r.code === 0, op, ...(r.code === 0 ? {} : { error: r.stderr.trim().slice(0, 500) }) };
    }
    if (op === 'exec') return this.exec(req);
    if (op === 'pull') return this.pull(req, outDir, jobId);
    return refuse('op ' + JSON.stringify(typeof op === 'string' ? op.slice(0, 40) : op) + ' is not allowed (start, shutdown, destroy, setmem, exec, pull, screenshot, signin)');
  }

  private async exec(req: Record<string, unknown>): Promise<Record<string, unknown>> {
    const path = req.path;
    const args = req.args === undefined ? [] : req.args;
    if (typeof path !== 'string' || !path || !Array.isArray(args) || args.some((a) => typeof a !== 'string')) return refuse('exec needs path (string) and args (string list)');
    const timeoutSec = Math.min(EXEC_TIMEOUT_SEC_MAX, Math.max(1, typeof req.timeoutSec === 'number' ? Math.floor(req.timeoutSec) : EXEC_TIMEOUT_SEC_DEFAULT));
    const start = await this.agent({ execute: 'guest-exec', arguments: { path, arg: args, 'capture-output': true } });
    if (!start.ok) return { ok: false, op: 'exec', error: start.error };
    const pid = (start.ret.value as { pid?: number } | undefined)?.pid;
    if (typeof pid !== 'number') return { ok: false, op: 'exec', error: 'guest-exec returned no pid' };
    const deadline = Date.now() + timeoutSec * 1000;
    for (;;) {
      const st = await this.agent({ execute: 'guest-exec-status', arguments: { pid } });
      if (!st.ok) return { ok: false, op: 'exec', error: st.error };
      const v = st.ret.value as { exited?: boolean; exitcode?: number; 'out-data'?: string; 'err-data'?: string } | undefined;
      if (v?.exited) {
        const dec = (s?: string): string => (s ? Buffer.from(s, 'base64').toString('utf8') : '');
        return { ok: (v.exitcode ?? 0) === 0, op: 'exec', exitCode: v.exitcode ?? 0, stdout: dec(v['out-data']), stderr: dec(v['err-data']) };
      }
      if (Date.now() > deadline) return { ok: false, op: 'exec', error: 'timed out after ' + timeoutSec + 's (pid ' + pid + ' left running)' };
      await new Promise((r) => setTimeout(r, 1000));
    }
  }

  private async pull(req: Record<string, unknown>, outDir: string, jobId: string): Promise<Record<string, unknown>> {
    const guestPath = req.guestPath;
    if (typeof guestPath !== 'string' || !guestPath) return refuse('pull needs guestPath (string)');
    const base = guestPath.split(/[\\/]/).pop()!.replace(/[^A-Za-z0-9._ -]/g, '_');
    const name = !base || /^\.+$/.test(base) ? 'file' : base;
    const open = await this.agent({ execute: 'guest-file-open', arguments: { path: guestPath, mode: 'r' } });
    if (!open.ok) return { ok: false, op: 'pull', error: open.error };
    const handle = open.ret.value as number;
    const dest = join(outDir, jobId + '.out');
    const file = join(dest, name);
    let total = 0;
    let fd = -1;
    try {
      freshDir(outDir);
      removeTreeSync(dest);
      mkdirSync(dest);
      fd = openFresh(file);
      let empty = 0;
      for (;;) {
        const rd = await this.agent({ execute: 'guest-file-read', arguments: { handle, count: PULL_CHUNK } });
        if (!rd.ok) return { ok: false, op: 'pull', error: rd.error };
        const v = rd.ret.value as { 'buf-b64'?: string; eof?: boolean } | undefined;
        const buf = Buffer.from(v?.['buf-b64'] ?? '', 'base64');
        if (!buf.length && !v?.eof && ++empty >= PULL_MAX_EMPTY) return { ok: false, op: 'pull', error: 'guest agent returned empty reads without eof' };
        if (buf.length) empty = 0;
        total += buf.length;
        if (total > PULL_MAX_BYTES) return { ok: false, op: 'pull', error: 'file larger than ' + PULL_MAX_BYTES + ' bytes' };
        writeSync(fd, buf);
        if (v?.eof) break;
      }
    } finally {
      if (fd >= 0) closeSync(fd);
      await this.agent({ execute: 'guest-file-close', arguments: { handle } });
    }
    return { ok: true, op: 'pull', file, bytes: total };
  }
}
