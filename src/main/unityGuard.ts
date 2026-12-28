/**
 * PreToolUse deny for an agent's shell command that would start Unity, directly or through a shell script it runs.
 * The jail's covers (jailUnity.ts) stop any launch, but only in a jail; this reaches every agent whose shell calls
 * pass Camp's hook server. It reads commands and shell scripts only: a launch from a Python or Node program is not seen.
 */
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, resolve } from 'node:path';
import { KEYWORDS, SHELLS, WRAPPERS, isAssignment, parseShell, type Word } from './agentGuard';
import { UNITY_PROJECT_PLACEHOLDER, unityRefusalText } from './jailUnity';

/** The guard id hooks.ts logs on a denial. */
export const UNITY_GUARD_ID = 'unity-shell';

export interface UnityGuardContext {
  cwd: string | null;
  home: string;
  /** The variables the agent's shell was spawned with. */
  env: Record<string, string>;
}

interface Launch { project: string | null }

/** The directories a command may run in, the likeliest first. */
type Dirs = Array<string | null>;

/** Scripts run by scripts are followed this deep. */
const MAX_SCRIPT_DEPTH = 4;
/** A larger file is not a hand-written script. */
const MAX_SCRIPT_BYTES = 256 * 1024;

const BATCHMODE = /^-batchmode$/i;
const BATCHMODE_IN_VALUE = /(^|[\s=])-batchmode(\s|$)/i;
const PROJECT_PATH = /^-projectpath$/i;
const SHELL_SHEBANG = /^#!.*\b(ba|z|da|k)?sh\b/;
/** Commands, besides shells and paths, that run what their arguments name. */
const LAUNCHERS = new Set(['source', '.', 'eval', 'xargs', 'export']);
/** More directories than a command line plausibly moves between. */
const MAX_DIRS = 8;
const RUNNERS = new Set([...WRAPPERS, 'env', 'timeout', 'setsid', 'xvfb-run']);
/** Each runner's flags that take the next word as their value: the short letters, then the long names. */
const VALUE_FLAGS = new Map<string, { short: string; long: string[] }>([
  ['sudo', { short: 'ugpCDhrtTUR', long: ['--user', '--group', '--prompt', '--close-from', '--chdir', '--host', '--role', '--type', '--command-timeout', '--other-user', '--chroot'] }],
  ['env', { short: 'uCSa', long: ['--unset', '--chdir', '--split-string', '--argv0'] }],
  ['timeout', { short: 'sk', long: ['--signal', '--kill-after'] }],
  ['nice', { short: 'n', long: ['--adjustment'] }],
  ['ionice', { short: 'cnpPu', long: ['--class', '--classdata', '--pid', '--pgid', '--uid'] }],
  ['stdbuf', { short: 'ioe', long: ['--input', '--output', '--error'] }],
  ['time', { short: 'of', long: ['--output', '--format'] }],
  ['exec', { short: 'a', long: [] }],
  ['xvfb-run', { short: 'nsefpw', long: ['--server-num', '--server-args', '--error-file', '--auth-file', '--xauth-protocol', '--wait'] }]
]);
/** A runner's operand that is not a flag: a number or a duration. */
const NUMBER_OPERAND = /^\d+(\.\d+)?[smhd]?$/;
/** Commands that take -batchmode as text to print, find or compare. */
const TEXT_COMMANDS = new Set(['echo', 'printf', 'grep', 'egrep', 'rg', 'pgrep', 'pkill', 'sed', 'awk', 'git', 'test', '[', '[[', 'case']);

function pathOf(w: Word | undefined, cwd: string | null): string | null {
  if (!w || w.unresolved || !w.text) return null;
  if (isAbsolute(w.text)) return w.text;
  return cwd ? resolve(cwd, w.text) : null;
}

/** The value flag in `text`: its name, and the value when it is attached (`-uVAR`, `--unset=VAR`). */
function valueFlag(runner: string, text: string): { name: string; attached: string | null } | null {
  const flags = VALUE_FLAGS.get(runner);
  if (!flags) return null;
  if (text.startsWith('--')) {
    const [name, ...rest] = text.split('=');
    return flags.long.includes(name) ? { name, attached: rest.length ? rest.join('=') : null } : null;
  }
  // Short flags bundle (`-Eu user`): the first letter that takes a value ends the bundle.
  const at = [...text].findIndex((c, i) => i > 0 && flags.short.includes(c));
  return at < 0 ? null : { name: `-${text[at]}`, attached: text.slice(at + 1) || null };
}

interface Reading { words: Word[]; chdir: Word[] }

/** The segment from each word that may be its command, with the directory changes its runners make: assignments,
 *  keywords and runners such as `timeout -s KILL 600` are dropped. An operand the guard cannot evaluate
 *  (`sudo $FLAG bash`, `nohup "$UNITY"`) may be the command or come before it, so both readings are returned. */
function commandWords(segment: Word[]): Reading[] {
  const rest = [...segment];
  const chdir: Word[] = [];
  const readings: Reading[] = [];
  while (rest.length) {
    if (isAssignment(rest[0]) || KEYWORDS.has(rest[0].text)) { rest.shift(); continue; }
    const runner = basename(rest[0].text);
    if (!RUNNERS.has(runner)) break;
    rest.shift();
    // timeout's first operand is its duration, never the command, however it is spelled.
    let needsDuration = runner === 'timeout';
    while (rest.length) {
      const word = rest[0];
      const { text } = word;
      if (!text.startsWith('-')) {
        if (needsDuration) needsDuration = false;
        else if (word.unresolved) readings.push({ words: [...rest], chdir: [...chdir] });
        else if (!NUMBER_OPERAND.test(text)) break;
        rest.shift();
        continue;
      }
      rest.shift();
      // `command -v Unity` only looks the name up.
      if (runner === 'command' && /^-[a-zA-Z]*[vV]/.test(text)) return readings;
      const flag = valueFlag(runner, text);
      if (!flag) continue;
      const value = flag.attached === null ? rest.shift() : { ...word, text: flag.attached };
      if (!value) break;
      if (runner === 'env' && (flag.name === '-S' || flag.name === '--split-string')) {
        // The value is itself the start of the command.
        rest.unshift(...value.text.split(/\s+/).filter(Boolean).map((part) => ({ ...value, text: part })));
      } else if ((runner === 'env' && (flag.name === '-C' || flag.name === '--chdir'))
        || (runner === 'sudo' && (flag.name === '-D' || flag.name === '--chdir'))) {
        chdir.push(value);
      }
    }
  }
  if (rest.length) readings.push({ words: rest, chdir });
  return readings;
}

/** The directories a command may run in after moving to `target`, newest first. The earlier ones stay: a move inside
 *  `( )` ends with it, and a target the guard cannot evaluate may be the directory already in force. */
function movedTo(dirs: Dirs, target: Word): Dirs {
  const moved = dirs.map((d) => pathOf(target, d)).filter((d) => d !== null);
  return [...new Set([...moved, ...dirs])].slice(0, MAX_DIRS);
}

/** Whether a command could run a program that takes its arguments from a variable. */
function mayRun(words: Word[]): boolean {
  const [cmd] = words;
  const name = basename(cmd.text);
  return cmd.unresolved || cmd.text.includes('/') || SHELLS.has(name) || LAUNCHERS.has(name) || /^unity/i.test(name);
}

/** Whether -batchmode kept in a variable could reach a program: false for `P="Unity -batchmode"; pgrep -f "$P"`.
 *  A script with no command of its own only sets the variable for whoever sourced it. */
function mayPassOn(script: string, ctx: UnityGuardContext): boolean {
  const commandsOf = (text: string): Word[][] => {
    const { segments, subs } = parseShell(text, ctx.home, ctx.env);
    return [...segments.flatMap((s) => commandWords(s).map((r) => r.words)), ...subs.flatMap(commandsOf)];
  };
  const commands = commandsOf(script);
  return !commands.length || commands.some(mayRun);
}

/** `bash -n` reads a script and runs none of it. A -n after the script is the script's own. */
function onlyChecksSyntax(args: Word[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const { text } = args[i];
    if (/^-[a-zA-Z]*n[a-zA-Z]*$/.test(text)) return true;
    if (/^[-+][a-zA-Z]*[oO]$/.test(text)) {
      if (args[++i]?.text === 'noexec') return true;
    } else if (!text.startsWith('-')) return false;
  }
  return false;
}

/** Unity by name, or -batchmode handed to a program the parser cannot name ("$UNITY"). Words that open with a flag
 *  are the contents of an argument array, which a later command passes on. */
function startsUnity(words: Word[]): boolean {
  const name = basename(words[0].text);
  if (TEXT_COMMANDS.has(name)) return false;
  if (name === 'Unity') return true;
  const at = words.findIndex((w) => BATCHMODE.test(w.text));
  if (at < 0) return false;
  const before = words.slice(0, at);
  return before.some((w) => w.unresolved || /^unity/i.test(basename(w.text))) || before.every((w) => w.text.startsWith('-'));
}

/** A shell script's real path and text, or null when it is missing, too large or not a shell script. */
function readScript(file: string, needsShebang: boolean): { real: string; text: string } | null {
  try {
    const real = realpathSync(file);
    const st = statSync(real);
    if (!st.isFile() || st.size > MAX_SCRIPT_BYTES) return null;
    const text = readFileSync(real, 'utf8');
    return text.includes('\0') || (needsShebang && !SHELL_SHEBANG.test(text)) ? null : { real, text };
  } catch { return null; }
}

function findLaunch(script: string, startDirs: Dirs, ctx: UnityGuardContext, open: string[]): Launch | null {
  const { segments, subs } = parseShell(script, ctx.home, ctx.env);
  for (const sub of subs) {
    const hit = findLaunch(sub, startDirs, ctx, open);
    if (hit) return hit;
  }
  let dirs = startDirs;
  const inFile = (w: Word | undefined, from: Dirs, needsShebang: boolean): Launch | null => {
    for (const dir of from) {
      const file = pathOf(w, dir);
      const s = file === null ? null : readScript(file, needsShebang);
      if (!s || open.includes(s.real) || open.length >= MAX_SCRIPT_DEPTH) continue;
      const hit = findLaunch(s.text, from, ctx, [...open, s.real]);
      if (hit) return hit;
    }
    return null;
  };
  let passedOn: boolean | undefined;
  for (const segment of segments) {
    if (segment.some((w) => isAssignment(w) && BATCHMODE_IN_VALUE.test(w.text)) && (passedOn ??= mayPassOn(script, ctx))) {
      return { project: null };
    }
    for (const { words, chdir } of commandWords(segment)) {
      const from = chdir.reduce(movedTo, dirs);
      const [cmd, ...args] = words;
      const name = basename(cmd.text);
      if (name === 'cd') {
        const target = args.find((a) => !a.text.startsWith('-')) ?? { ...cmd, text: ctx.home };
        const running = open.at(-1);
        // `cd "$(dirname "$0")/.."`: a script moves relative to where it lives.
        if (target.unresolved && running) dirs = [...new Set([...dirs, dirname(running), dirname(dirname(running))])];
        else dirs = movedTo(dirs, target);
        continue;
      }
      if (startsUnity(words)) {
        const at = words.findIndex((w) => PROJECT_PATH.test(w.text));
        return { project: at < 0 ? null : pathOf(words[at + 1], from[0]) };
      }
      let hit: Launch | null = null;
      if (SHELLS.has(name)) {
        if (onlyChecksSyntax(args)) continue;
        const c = args.findIndex((a) => /^-[a-z]*c[a-z]*$/.test(a.text));
        const inline = c < 0 ? undefined : args[c + 1];
        if (inline && !inline.unresolved) hit = findLaunch(inline.text, from, ctx, open);
        // Every operand is tried: `-o pipefail` puts a word ahead of the script, and a -c after it is the script's own.
        for (const a of args) if (!hit && a !== inline && !a.text.startsWith('-')) hit = inFile(a, from, false);
      } else if (name === 'source' || cmd.text === '.') hit = inFile(args[0], from, false);
      else if (cmd.text.includes('/')) hit = inFile(cmd, from, true);
      if (hit) return hit;
    }
  }
  return null;
}

/** The deny reason for a shell command that would start Unity, or null when it may run. */
export function unityGuardDeny(command: string, ctx: UnityGuardContext): string | null {
  const hit = findLaunch(command, [ctx.cwd], ctx, []);
  return hit ? `Denied by Camp: ${unityRefusalText(hit.project ?? UNITY_PROJECT_PLACEHOLDER, ctx.env.AGENT_DIR ?? '$AGENT_DIR')}` : null;
}
