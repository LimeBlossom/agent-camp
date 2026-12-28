import { execFile } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { cp, readdir, symlink, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { campTempDir } from './campTempDir';
import { removeTree } from './removeTree';

/** Public sync (card 2230): publishes lime/local to the public agent-camp repo as ONE fast-forward commit a day. */
export const PUBLIC_SYNC_MESSAGE_PREFIX = 'Sync with Camp';
const OUTPUT_MAX_BYTES = 64 * 1024 * 1024;
const execFileAsync = promisify(execFile);

/** Runs a child without blocking: this process also carries every terminal's keystrokes. stdin is closed, so nothing waits on a prompt. */
async function run(cmd: string, args: string[], opts: { cwd?: string; timeout: number }): Promise<string> {
  const child = execFileAsync(cmd, args, { ...opts, encoding: 'utf8', maxBuffer: OUTPUT_MAX_BYTES });
  child.child.stdin?.end();
  return (await child).stdout.trim();
}

/** The publisher's GitHub login is read from git config at run time: the audit denylists it, so no literal may sit in the exported tree. */
export async function publicIdentity(cwd?: string): Promise<{ name: string; url: string; email: string }> {
  const name = await run('git', ['config', 'user.name'], { cwd, timeout: 10_000 });
  return { name, url: 'https://github.com/' + name + '/agent-camp.git', email: name + '@users.noreply.github.com' };
}
const GIT_TIMEOUT_MS = 120_000;
const TEST_TIMEOUT_MS = 300_000;
const DETAIL_MAX = 4000;

export interface PublicSyncState { lastSha?: string; lastDay?: string; failedSha?: string }
export type BuildResult = { ok: true; dir: string } | { ok: false; kind: 'audit' | 'tests'; detail: string };
export type CommitResult = { ok: true; sha?: string; changed: boolean } | { ok: false; detail: string };
export type PushResult = { ok: true } | { ok: false; rejected?: boolean; detail: string };

type Awaitable<T> = T | Promise<T>;
export interface PublicSyncDeps {
  head: () => Awaitable<string>;
  today: () => string;
  readState: () => PublicSyncState;
  writeState: (s: PublicSyncState) => void;
  buildExport: (sha: string) => Awaitable<BuildResult>;
  commitOnMain: (dir: string, message: string) => Awaitable<CommitResult>;
  pushFastForward: () => Awaitable<PushResult>;
  fileCard: (subject: string, body: string) => void;
  log: (row: Record<string, unknown>) => void;
}

export type PublicSyncResult =
  | 'skipped-unchanged' | 'skipped-today' | 'skipped-failed-same-sha'
  | 'audit-hit' | 'tests-red' | 'push-rejected' | 'nothing-to-commit' | 'published' | 'error';

export async function runPublicSync(deps: PublicSyncDeps): Promise<{ result: PublicSyncResult; detail?: string }> {
  const done = (result: PublicSyncResult, detail?: string): { result: PublicSyncResult; detail?: string } => {
    try { deps.log({ kind: 'public-sync', result, ...(detail ? { detail: detail.slice(0, 500) } : {}) }); } catch { /* log only */ }
    return { result, detail };
  };
  let head = '';
  let state: PublicSyncState = {};
  const today = (() => { try { return deps.today(); } catch { return ''; } })();
  const fail = (result: PublicSyncResult, why: string, detail: string) => {
    deps.fileCard('Public sync stopped: ' + why, 'lime/local ' + head + ' was not published to the public repo (' + why + ').\n\n' + detail);
    state = { ...state, failedSha: head, lastDay: today };
    deps.writeState(state);
    return done(result, detail);
  };
  try {
    head = await deps.head();
    state = deps.readState();
    if (head === state.lastSha) return done('skipped-unchanged');
    if (state.lastDay === today) return done('skipped-today');
    if (head === state.failedSha) return done('skipped-failed-same-sha');
    const built = await deps.buildExport(head);
    if (!built.ok) return built.kind === 'audit' ? fail('audit-hit', 'private-name audit hit', built.detail) : fail('tests-red', 'public tests red', built.detail);
    const commit = await deps.commitOnMain(built.dir, PUBLIC_SYNC_MESSAGE_PREFIX + ' ' + today);
    if (!commit.ok) return fail('error', 'commit on agent-camp main failed', commit.detail);
    if (!commit.changed) {
      deps.writeState({ lastSha: head, lastDay: today });
      return done('nothing-to-commit');
    }
    const push = await deps.pushFastForward();
    if (!push.ok) return fail(push.rejected ? 'push-rejected' : 'error', push.rejected ? 'push rejected (non-fast-forward)' : 'push failed', push.detail);
    deps.writeState({ lastSha: head, lastDay: today });
    return done('published');
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    try { return fail('error', 'unexpected error', detail); } catch { return done('error', detail); }
  }
}

function tail(s: string): string { return s.length > DETAIL_MAX ? s.slice(-DETAIL_MAX) : s; }
function errText(e: unknown): string {
  const x = e as { stdout?: Buffer | string; stderr?: Buffer | string; message?: string };
  return tail([x.stdout, x.stderr].map((b) => (b ? String(b) : '')).join('\n').trim() || x.message || String(e));
}

/** Real deps: git and node child processes started by the hive process (no jail), once a day at most. */
export function createPublicSyncDeps(opts: {
  repo: string; exportScript: string; stateFile: string; fileCard: (s: string, b: string) => void; log: (row: Record<string, unknown>) => void;
}): PublicSyncDeps {
  const git = (cwd: string, args: string[]): Promise<string> => run('git', args, { cwd, timeout: GIT_TIMEOUT_MS });
  let cloneDir = '';
  return {
    head: () => git(opts.repo, ['rev-parse', 'refs/heads/lime/local']),
    today: () => { const d = new Date(); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); },
    readState: () => { try { return JSON.parse(readFileSync(opts.stateFile, 'utf8')) as PublicSyncState; } catch { return {}; } },
    writeState: (s) => writeFileSync(opts.stateFile, JSON.stringify(s, null, 2)),
    buildExport: async (sha) => {
      const dir = join(campTempDir('public-sync'), 'export');
      try {
        await run('bash', [opts.exportScript, opts.repo, sha, dir], { timeout: TEST_TIMEOUT_MS });
      } catch (e) {
        return { ok: false, kind: 'audit', detail: errText(e) };
      }
      const tests = existsSync(join(dir, 'test')) ? (await readdir(join(dir, 'test'))).filter((f) => /^public-.*\.test\.cjs$/.test(f)).map((f) => join('test', f)) : [];
      if (tests.length) {
        // The export has no node_modules, but a public test may load a dev dependency (typescript, through load-ts): link the source
        // checkout's install in for the run and take the link out again, so it never reaches the export commit (card 4051).
        const link = join(dir, 'node_modules');
        const source = join(opts.repo, 'node_modules');
        let linked = false;
        if (!existsSync(link) && existsSync(source)) { try { await symlink(source, link, 'dir'); linked = true; } catch { /* the tests then report the missing module */ } }
        try {
          await run('node', ['--test', ...tests], { cwd: dir, timeout: TEST_TIMEOUT_MS });
        } catch (e) {
          return { ok: false, kind: 'tests', detail: errText(e) };
        } finally {
          if (linked) { try { await unlink(link); } catch { /* best effort */ } }
        }
      }
      return { ok: true, dir };
    },
    commitOnMain: async (dir, message) => {
      try {
        cloneDir = join(campTempDir('public-sync-main'), 'main');
        const who = await publicIdentity();
        await run('git', ['clone', '--quiet', '--branch', 'main', who.url, cloneDir], { timeout: GIT_TIMEOUT_MS });
        for (const name of await readdir(cloneDir)) if (name !== '.git') await removeTree(join(cloneDir, name));
        for (const name of await readdir(dir)) if (name !== '.git') await cp(join(dir, name), join(cloneDir, name), { recursive: true });
        await git(cloneDir, ['add', '-A']);
        if (!(await git(cloneDir, ['status', '--porcelain']))) return { ok: true, changed: false };
        await git(cloneDir, ['-c', 'user.name=' + who.name, '-c', 'user.email=' + who.email, 'commit', '--quiet', '-m', message]);
        return { ok: true, changed: true, sha: await git(cloneDir, ['rev-parse', 'HEAD']) };
      } catch (e) {
        return { ok: false, detail: errText(e) };
      }
    },
    // Plain push: git refuses a non-fast-forward update by itself. Never --force.
    pushFastForward: async () => {
      try {
        await git(cloneDir, ['push', 'origin', 'main']);
        return { ok: true };
      } catch (e) {
        const detail = errText(e);
        return { ok: false, rejected: /non-fast-forward|rejected|fetch first/i.test(detail), detail };
      }
    },
    fileCard: opts.fileCard,
    log: opts.log
  };
}
