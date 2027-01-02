/** The pure argv, environment and text builders behind a broker Unity run: no disk, no processes. */
import { join } from 'node:path';

/** Where Unity Hub installs editors by default, one folder per version. */
export function unityEditorRootUnder(home: string): string {
  return join(home, 'Unity', 'Hub', 'Editor');
}

const EARLYOOM_KILL = /earlyoom.*sending SIG(?:TERM|KILL) to process (\d+) uid \d+ "Unity/;

/** The earlyoom journal line that killed one of this run's Unity processes, or null. `pids` are the host
 *  pids recorded for the run, which is what earlyoom logs: bwrap renumbers them only inside the sandbox.
 *  Another run's kill in the same minutes names another pid. */
export function earlyoomKillLine(journal: string, pids: readonly number[]): string | null {
  const ours = (l: string): boolean => pids.includes(Number(EARLYOOM_KILL.exec(l)?.[1]));
  return journal.split('\n').find(ours)?.trim() ?? null;
}

/** journalctl args that list earlyoom kill lines since the epoch-ms. "earlyoom" is the
 *  SYSLOG_IDENTIFIER, so it is selected with -t; --grep only sees the MESSAGE field. */
export function earlyoomJournalArgs(sinceMs: number): string[] {
  return ['--since', `@${Math.floor(sinceMs / 1000)}`, '--no-pager', '-o', 'short-iso', '-t', 'earlyoom', '--grep', 'sending SIG'];
}

/** The earlyoom kill reason, quoting the journal line. */
export function earlyoomReason(line: string): string {
  return `killed by earlyoom (low memory), not a test failure; retry when memory is free. Journal: ${line}`;
}

/** Where Unity on Linux keeps this project's PlayerPrefs (editor and player alike):
 *  ~/.config/unity3d/<companyName>/<productName>, from ProjectSettings.asset. Every clone
 *  of a game shares it, so concurrent runs would read and overwrite each other's settings. */
export function playerPrefsDir(home: string, projectSettingsText: string): string | null {
  const field = (k: string): string | null => {
    const m = new RegExp(`^\\s*${k}:\\s*(.+?)\\s*$`, 'm').exec(projectSettingsText);
    const v = m?.[1]?.replace(/^['"]|['"]$/g, '').trim();
    return v && !/[/\\]|^\.\.?$/.test(v) ? v : null;
  };
  const company = field('companyName');
  const product = field('productName');
  return company && product ? join(home, '.config', 'unity3d', company, product) : null;
}

/** Unity's per-user folders that must stay writable inside the sandbox. ~/.cache/Unity is the
 *  package manager's cache (UPM): read-only there, a run cannot resolve its packages. */
export function unityUserDirs(home: string, narrowCache: boolean): string[] {
  return [
    join(home, '.config', 'unity3d'),
    join(home, '.local', 'share', 'unity3d'),
    narrowCache ? join(home, '.cache', 'unity3d') : join(home, '.cache'),
    ...(narrowCache ? [join(home, '.cache', 'Unity')] : [])
  ];
}

/** The bwrap argv: the whole filesystem read-only, the GPU nodes and X socket passed in,
 *  and only the project, the results folder and Unity's user dirs writable. */
export function bwrapArgv(o: {
  project: string;
  resultsDir: string;
  userDirs: string[];
  gpuNodes: string[];
  /** The private display's socket, /tmp/.X11-unix/X<n>; never the whole directory. */
  x11Socket: string | null;
  /** A network namespace of its own, so :0's abstract socket (@/tmp/.X11-unix/X0) is out of reach. */
  unshareNet: boolean;
  /** Sound-server sockets to cover. A read-only bind still lets Unity connect to them,
   *  so the game's music would play on the user's speakers. */
  audioSockets?: string[];
  /** Sound-server socket folders (PulseAudio's) to cover with an empty tmpfs. */
  audioDirs?: string[];
  /** Folders laid over a user-dir path for this run only, after the user dirs are bound. */
  overlays?: Array<{ src: string; dst: string; ro?: boolean }>;
  /** Folders covered last, so no bind shows them again: the command runs code an agent wrote, and / is readable.
   *  Each must exist, since bwrap cannot make one under a read-only /. */
  hiddenDirs: string[];
  command: string[];
}): string[] {
  return [
    '--ro-bind', '/', '/',
    '--dev', '/dev',
    ...o.gpuNodes.flatMap((d) => ['--dev-bind', d, d]),
    '--proc', '/proc',
    '--tmpfs', '/tmp',
    '--setenv', 'TMPDIR', '/tmp',
    ...(o.audioDirs ?? []).flatMap((d) => ['--tmpfs', d]),
    ...(o.audioSockets ?? []).flatMap((s) => ['--ro-bind', '/dev/null', s]),
    ...(o.x11Socket ? ['--bind', o.x11Socket, o.x11Socket] : []),
    '--bind', o.project, o.project,
    '--bind', o.resultsDir, o.resultsDir,
    ...o.userDirs.flatMap((d) => ['--bind', d, d]),
    ...(o.overlays ?? []).flatMap((m) => [m.ro ? '--ro-bind' : '--bind', m.src, m.dst]),
    ...o.hiddenDirs.flatMap((d) => ['--tmpfs', d]),
    '--unshare-pid',
    ...(o.unshareNet ? ['--unshare-net'] : []),
    // No --die-with-parent: a run outlives a Camp restart and the next broker adopts it (card 2417).
    '--',
    ...o.command
  ];
}

/** The Unity argv the harness always builds. -force-vulkan is not optional: on a private
 *  display GL falls back to llvmpipe, Vulkan reaches the real GPU. */
export function unityCommand(editor: string, project: string, logPath: string, method: string | undefined, extra: string[]): string[] {
  return [
    editor,
    '-batchmode',
    '-force-vulkan',
    '-projectPath', project,
    '-logFile', logPath,
    ...(method ? ['-executeMethod', method] : []),
    ...extra
  ];
}

/** Unity's environment: the harness env, the request's env, then the private display. The
 *  user's X cookie and any Wayland socket are dropped so only display :n is offered. */
export function unityEnv(base: NodeJS.ProcessEnv, requested: Record<string, string>, display: number, outDir: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) if (typeof v === 'string') env[k] = v;
  Object.assign(env, requested);
  delete env.XAUTHORITY;
  delete env.WAYLAND_DISPLAY;
  // Belt and braces with the covered sockets: point both sound clients at nothing.
  env.PULSE_SERVER = 'unix:/nonexistent';
  env.PIPEWIRE_REMOTE = '/nonexistent';
  env.DISPLAY = `:${display}`;
  env.MD_UNITY_OUT = outDir;
  // Games that honour this flag send no telemetry while this is set; a request cannot unset it.
  env.LBS_NO_TELEMETRY = '1';
  return env;
}

/** The helper's first line: "DISPLAY <n> <server pid>" or "ERROR <reason>". Display 0 is
 *  refused even if a server reported it: that is the user's screen. */
export function parseDisplayLine(line: string): { ok: true; display: number; serverPid: number } | { ok: false; reason: string } {
  const t = line.trim();
  const m = /^DISPLAY (\d+) (\d+)$/.exec(t);
  if (m) {
    const display = Number(m[1]);
    if (display === 0) return { ok: false, reason: 'the private display came up as :0' };
    return { ok: true, display, serverPid: Number(m[2]) };
  }
  if (t.startsWith('ERROR ')) return { ok: false, reason: t.slice(6) };
  return { ok: false, reason: t ? `unexpected output from the display helper: ${t.slice(0, 200)}` : 'the display helper exited without starting a display' };
}

/** Entries a Unity notice's outputs line names before it says how many more (card 2395): a frame
 *  dump used to put thousands of names into one inbox message (90-256 KB). */
export const UNITY_NOTICE_OUTPUTS_SHOWN = 20;

/** The notice's outputs line, '' when there are none. Up to UNITY_NOTICE_OUTPUTS_SHOWN outputs are named
 *  as before; past that, top-level files are named, each folder of several files becomes
 *  `name/ (N files)`, and the line points at result.json, which still lists every file. */
export function unityOutputsLine(dir: string, outputs: readonly string[], resultPath: string): string {
  if (!outputs.length) return '';
  if (outputs.length <= UNITY_NOTICE_OUTPUTS_SHOWN) return `Outputs (${dir}): ${outputs.join(', ')}`;
  const folders = new Map<string, string[]>();
  const order: Array<{ file: string } | { folder: string }> = [];
  for (const o of outputs) {
    const slash = o.indexOf('/');
    if (slash < 0) { order.push({ file: o }); continue; }
    const top = o.slice(0, slash);
    const list = folders.get(top);
    if (list) { list.push(o); continue; }
    folders.set(top, [o]);
    order.push({ folder: top });
  }
  const named = order.map((e) => {
    if ('file' in e) return e.file;
    const list = folders.get(e.folder) ?? [];
    return list.length === 1 ? list[0] : `${e.folder}/ (${list.length} files)`;
  });
  const more = named.length - UNITY_NOTICE_OUTPUTS_SHOWN;
  return `Outputs (${dir}, ${outputs.length} files; the full list is "outputs" in ${resultPath}): `
    + named.slice(0, UNITY_NOTICE_OUTPUTS_SHOWN).join(', ') + (more > 0 ? `, and ${more} more` : '');
}

/** How many distinct compile errors a failure reason names. */
const COMPILE_ERRORS_NAMED = 3;
const COMPILE_ERROR = /^(\S[^\r\n(]*\.cs)\((\d+),(\d+)\): error (CS\d{4}): (.*)$/gm;

export interface UnityLogProblem { reason: string; environment: boolean }

/** Unity's exit code when its test run finished with failing tests. Such a log belongs to the
 *  tests, so an early line in it is not the cause of the failure. */
export const UNITY_TESTS_FAILED_EXIT = 2;
/** A package resolve that Unity reports as fatal: the header, then one line per package. */
const PACKAGE_RESOLVE_HEADER = /An error occurred while resolving packages|Failed to resolve packages/;
const PACKAGE_UNREACHABLE = /^\s*([a-z][\w-]*(?:\.[\w-]+)+)(?: \(dependency\))?: Cannot connect to '([^']+)' \(error code: ([A-Z0-9_]+)\)/m;

/** The first fatal cause in a Unity log as one line, or null. Compile errors come first, since
 *  a run that compiled resolved its packages. Then the package cache is not writable, the
 *  package registry is out of reach, no licence. The cache and registry causes are sandbox
 *  causes (environment); a retry cannot pass them. "Network is unreachable" is not a cause on
 *  its own: Unity logs it on runs that succeed. A run that exited with failing tests is never
 *  classified, since its log's early lines are not its failure. */
export function unityLogProblem(log: string, exitCode: number | null = null): UnityLogProblem | null {
  if (exitCode === UNITY_TESTS_FAILED_EXIT) return null;
  const errors = new Map<string, string>();
  for (const m of log.matchAll(COMPILE_ERROR)) {
    if (m[1].startsWith('Library/PackageCache/')) continue; // editor-only package noise; the run still passes with it
    const key = `${m[1]}:${m[2]} error ${m[4]}`;
    if (!errors.has(key)) errors.set(key, `${key}: ${m[5]}`);
  }
  if (errors.size > 0) {
    const named = [...errors.values()].slice(0, COMPILE_ERRORS_NAMED);
    return { environment: false, reason: `compile errors: ${errors.size} total; first: ${named.join('; ')}` };
  }
  // A package resolve that hits a read-only file system on Unity's package database (a upm folder, under ~/.cache/Unity or elsewhere) is the sandbox cache.
  const cache = /Cache is unavailable: cannot write to cache directory \[([^\]]+)\]|EROFS: read-only file system, access '([^']*\/\.cache\/Unity\/[^']*)'|Failed to resolve packages: EROFS[^\n]*?\baccess '?([^\s']*\/upm\/[^\s']*)/.exec(log);
  if (cache) {
    return { environment: true, reason: `package cache not writable: ${cache[1] ?? cache[2] ?? cache[3]}; packages cannot resolve in the sandbox` };
  }
  const registry = PACKAGE_RESOLVE_HEADER.test(log) ? PACKAGE_UNREACHABLE.exec(log) : null;
  if (registry) {
    return { environment: true, reason: `package registry unreachable: cannot connect to ${registry[2]} (${registry[3]}) while resolving ${registry[1]}; the sandbox has no network, so packages must come from the package cache` };
  }
  if (/No valid (?:Unity )?(?:Editor )?licen[sc]e/i.test(log)) {
    return { environment: false, reason: 'licence failure: Unity found no valid licence for this run' };
  }
  return null;
}
