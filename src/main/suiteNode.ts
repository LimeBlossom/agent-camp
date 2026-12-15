import { execFile, spawnSync } from 'node:child_process';
import { statSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fallbackCommandDirs, userShellPath, userShellPathAsync } from './shellEnv';

/** The lowest Node the repo's suite runs under: pixi.js loads its ESM-only earcut through
 *  require(esm), which Node 20 cannot do. */
export const SUITE_NODE_MIN: readonly [number, number] = [22, 12];

export const STRIPPED_GIT_ENV_VARS = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR'] as const;

/** Copy `base` with git repo-override variables removed so child `git`, test, and build commands
 *  resolve the repository from their own `cwd` / `-C` argument rather than an inherited hook env. */
export function cleanGitEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = { ...base };
  for (const key of STRIPPED_GIT_ENV_VARS) delete env[key];
  return env;
}

/** cleanGitEnv plus LC_ALL=C and no LANGUAGE, so git's stderr is English in any host locale and the text classifiers
 *  (BRANCH_GONE, /conflict/i, classifyInfra) match. Only for git calls: test and build children keep their locale. */
export function gitTextEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = cleanGitEnv(base);
  env.LC_ALL = 'C';
  delete env.LANGUAGE;
  return env;
}

const VERSION_PROBE_MS = 5_000;
const WHERE_PROBE_MS = 3_000;
const NODE_BIN = process.platform === 'win32' ? 'node.exe' : 'node';

/** `major.minor.patch` from Node's own version string, or null when it does not parse. */
export function parseNodeVersion(text: string): [number, number, number] | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(text.trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

function atLeast(found: readonly number[], min: readonly number[]): boolean {
  for (let i = 0; i < min.length; i++) {
    if (found[i] !== min[i]) return found[i] > min[i];
  }
  return true;
}

function splitPath(value: string | undefined): string[] {
  return (value ?? '').split(path.delimiter).filter(Boolean);
}

/** Dirs a `node` can sit in, in the order a terminal would find it: the login-shell PATH (where nvm,
 *  fnm and asdf add theirs), the process PATH, then the fixed install dirs (resolveCommand's by default).
 *  Windows adds where `where` finds node and the default Program Files install. */
function nodeSearchDirs(fixedDirs: readonly string[]): string[] {
  const dirs = [...splitPath(userShellPath()), ...splitPath(process.env.PATH), ...fixedDirs];
  if (process.platform === 'win32') {
    const where = spawnSync('where', ['node'], { encoding: 'utf8', timeout: WHERE_PROBE_MS });
    for (const line of (where.stdout ?? '').split(/\r?\n/)) {
      if (line.trim()) dirs.push(path.dirname(line.trim()));
    }
    dirs.push(path.join(process.env.ProgramFiles ?? 'C:\\Program Files', 'nodejs'));
  }
  return dirs;
}

/** The node binaries among the search dirs, in that order, each once. */
function nodeCandidates(fixedDirs: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const dir of nodeSearchDirs(fixedDirs)) {
    const bin = path.join(dir, NODE_BIN);
    try {
      if (!statSync(bin).isFile() || seen.has(bin)) continue;
    } catch {
      continue;
    }
    seen.add(bin);
    out.push(bin);
  }
  return out;
}

/** What the search inputs were when the choice was made. A changed PATH, HOME or fixed dir set searches again. */
function discoveryKey(fixedDirs: readonly string[]): string {
  return [userShellPath(), process.env.PATH ?? '', process.env.HOME ?? '', fixedDirs.join(path.delimiter)].join('\0');
}

/** The node the last successful search chose. Kept for the process so a suite run does not probe
 *  every candidate again; dropped when the PATH inputs change or the binary is gone. */
let chosen: { node: string; key: string } | null = null;

/** The first node that meets SUITE_NODE_MIN, found on the login-shell PATH, the process PATH or the
 *  fixed install dirs (fixedDirs, which defaults to fallbackCommandDirs()). It is never the Electron
 *  runtime the app runs in (process.execPath): that is Node 20 under ELECTRON_RUN_AS_NODE. Throws,
 *  naming the versions found, when none qualifies, so a suite run fails loudly instead of running on
 *  an old Node. A failed search is not cached. */
export function suiteNode(fixedDirs: readonly string[] = fallbackCommandDirs()): string {
  const key = discoveryKey(fixedDirs);
  if (chosen && chosen.key === key && existsSync(chosen.node)) return chosen.node;
  chosen = null;
  const found: string[] = [];
  for (const bin of nodeCandidates(fixedDirs)) {
    const probe = spawnSync(bin, ['-p', 'process.versions.node'], { encoding: 'utf8', timeout: VERSION_PROBE_MS });
    const version = probe.status === 0 ? parseNodeVersion(probe.stdout ?? '') : null;
    if (!version) continue;
    if (atLeast(version, SUITE_NODE_MIN)) {
      chosen = { node: bin, key };
      return bin;
    }
    found.push(`${version.join('.')} at ${bin}`);
  }
  throw noSuiteNode(found);
}

function noSuiteNode(found: readonly string[]): Error {
  const min = SUITE_NODE_MIN.join('.');
  const seen = found.length ? found.join(', ') : 'no node on the login-shell or process PATH or in the fixed install dirs';
  return new Error(`the test suite needs Node ${min} or newer; found ${seen}`);
}

const probeVersionAsync = (bin: string): Promise<[number, number, number] | null> => new Promise((resolve) => {
  execFile(bin, ['-p', 'process.versions.node'], { encoding: 'utf8', timeout: VERSION_PROBE_MS }, (e, stdout) => resolve(e ? null : parseNodeVersion(stdout ?? '')));
});

/** suiteNode for a caller on Camp's main thread (card 3045): the login-shell PATH and the version probes run as
 *  async children. Same search, same cache. */
export async function suiteNodeAsync(fixedDirs: readonly string[] = fallbackCommandDirs()): Promise<string> {
  await userShellPathAsync();
  const key = discoveryKey(fixedDirs);
  if (chosen && chosen.key === key && existsSync(chosen.node)) return chosen.node;
  chosen = null;
  const found: string[] = [];
  for (const bin of nodeCandidates(fixedDirs)) {
    const version = await probeVersionAsync(bin);
    if (!version) continue;
    if (atLeast(version, SUITE_NODE_MIN)) {
      chosen = { node: bin, key };
      return bin;
    }
    found.push(`${version.join('.')} at ${bin}`);
  }
  throw noSuiteNode(found);
}
