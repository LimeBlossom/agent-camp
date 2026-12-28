// Seams for the HiveManager merge path: a disk store and a git runner, each with a real adapter and an in-memory fake.
// Default wiring is the real adapter, so behaviour is unchanged; unit tests swap in the fakes (hive.setStore, hive.setFfMergeDeps).
import { appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { removeTreeSync } from './removeTree';
import { defaultGit } from './harnessFfMerge';
import { asyncGit, type GateGit } from './gateConflict';

/** The git shape HarnessFfMergeDeps.git takes: sync, cwd first, optional stdin. */
export type HiveGitRunner = (cwd: string, args: string[], input?: string) => { status: number; stdout: string; stderr: string };

export interface HiveStat { mtimeMs: number; size: number; ino: number }

/** The disk calls the hive's json/message/merge-state paths make. readText throws like readFileSync when the file is missing. */
export interface HiveStore {
  exists(p: string): boolean;
  readText(p: string): string;
  writeText(p: string, text: string): void;
  /** Appends, creating the file when missing. */
  append(p: string, text: string): void;
  rename(from: string, to: string): void;
  /** null when the path is missing. */
  stat(p: string): HiveStat | null;
  /** [] when the directory is missing. */
  readdir(p: string): string[];
  mkdirp(p: string): void;
  remove(p: string): void;
  copy(from: string, to: string): void;
  chmod(p: string, mode: number): void;
}

export const nodeHiveStore: HiveStore = {
  exists: (p) => existsSync(p),
  readText: (p) => readFileSync(p, 'utf8'),
  writeText: (p, text) => writeFileSync(p, text, 'utf8'),
  append: (p, text) => appendFileSync(p, text, 'utf8'),
  rename: (a, b) => renameSync(a, b),
  stat: (p) => { try { const s = statSync(p); return { mtimeMs: s.mtimeMs, size: s.size, ino: s.ino }; } catch { return null; } },
  readdir: (p) => { try { return readdirSync(p); } catch { return []; } },
  mkdirp: (p) => { mkdirSync(p, { recursive: true }); },
  remove: (p) => removeTreeSync(p),
  copy: (a, b) => copyFileSync(a, b),
  chmod: (p, mode) => chmodSync(p, mode)
};

export const nodeGitRunner: HiveGitRunner = defaultGit;
/** The async git the gate-conflict resolver and the merge tip reads use (hive.asyncGit); the real adapter spawns git. */
export const nodeAsyncGit: GateGit = asyncGit;

/** An in-memory HiveStore. Directories are implied by file paths; `mkdirp` records one so an empty dir lists. */
export function memoryHiveStore(seed: Record<string, string> = {}): HiveStore & { files: Map<string, string>; modes: Map<string, number> } {
  const files = new Map<string, string>();
  const dirs = new Set<string>();
  const meta = new Map<string, HiveStat>();
  const modes = new Map<string, number>();
  let clock = 1;
  let inode = 1;
  const touch = (p: string, text: string, keepIno = false): void => {
    files.set(p, text);
    meta.set(p, { mtimeMs: clock++, size: Buffer.byteLength(text), ino: keepIno ? meta.get(p)?.ino ?? inode++ : inode++ });
  };
  const missing = (p: string): Error => Object.assign(new Error(`ENOENT: no such file or directory, '${p}'`), { code: 'ENOENT' });
  const hasDir = (p: string): boolean => dirs.has(p) || [...files.keys()].some((f) => f.startsWith(p.endsWith('/') ? p : p + '/'));
  for (const [p, t] of Object.entries(seed)) touch(p, t);
  return {
    files, modes,
    exists: (p) => files.has(p) || hasDir(p),
    readText: (p) => { const t = files.get(p); if (t === undefined) throw missing(p); return t; },
    writeText: (p, text) => { touch(p, text, true); },
    append: (p, text) => { touch(p, (files.get(p) ?? '') + text, true); },
    rename: (a, b) => { const t = files.get(a); if (t === undefined) throw missing(a); const m = meta.get(a)!; files.delete(a); meta.delete(a); files.set(b, t); meta.set(b, m); },
    stat: (p) => meta.get(p) ?? (hasDir(p) ? { mtimeMs: 0, size: 0, ino: 0 } : null),
    readdir: (p) => {
      const prefix = p.endsWith('/') ? p : p + '/';
      const names = new Set<string>();
      for (const f of [...files.keys(), ...dirs]) if (f.startsWith(prefix)) names.add(f.slice(prefix.length).split('/')[0]);
      return [...names];
    },
    mkdirp: (p) => { for (let d = p; d && d !== dirname(d); d = dirname(d)) dirs.add(d); },
    remove: (p) => { for (const f of [...files.keys()]) if (f === p || f.startsWith(p + '/')) { files.delete(f); meta.delete(f); } dirs.delete(p); },
    copy: (a, b) => { const t = files.get(a); if (t === undefined) throw missing(a); touch(b, t); },
    chmod: (p, mode) => { modes.set(p, mode); }
  };
}

export interface FakeGitCall { cwd: string; args: string[]; input?: string }
export type FakeGitReply = Partial<{ status: number; stdout: string; stderr: string }> | string;

/** A scripted git. Rules match by args joined with spaces: a string is a prefix, a RegExp a test; first match wins.
 *  Unmatched calls succeed with empty output (status 0), which suits probes like `rev-parse --git-dir`. `calls` records every call. */
export function fakeGitRunner(rules: Array<[string | RegExp, FakeGitReply | ((call: FakeGitCall) => FakeGitReply)]> = []): HiveGitRunner & { calls: FakeGitCall[]; rules: typeof rules } {
  const calls: FakeGitCall[] = [];
  const run = ((cwd: string, args: string[], input?: string) => {
    const call: FakeGitCall = { cwd, args, ...(input !== undefined ? { input } : {}) };
    calls.push(call);
    const line = args.join(' ');
    for (const [match, reply] of rules) {
      if (typeof match === 'string' ? !line.startsWith(match) : !match.test(line)) continue;
      const r = typeof reply === 'function' ? reply(call) : reply;
      return typeof r === 'string' ? { status: 0, stdout: r, stderr: '' } : { status: r.status ?? 0, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
    }
    return { status: 0, stdout: '', stderr: '' };
  }) as HiveGitRunner & { calls: FakeGitCall[]; rules: typeof rules };
  run.calls = calls;
  run.rules = rules;
  return run;
}

/** The async twin of fakeGitRunner: the same rules and replies, resolved as a promise, calls recorded in order. */
export function fakeAsyncGit(rules: Parameters<typeof fakeGitRunner>[0] = []): GateGit & { calls: FakeGitCall[] } {
  const sync = fakeGitRunner(rules);
  const run = ((cwd: string, args: string[], input?: string) => Promise.resolve(sync(cwd, args, input))) as GateGit & { calls: FakeGitCall[] };
  run.calls = sync.calls;
  return run;
}
