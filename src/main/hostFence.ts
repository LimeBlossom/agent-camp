/**
 * The host fence: what an agent with no jail plan still runs behind. It gets the host as it is,
 * except the places that hold sockets which hand out control of the machine: /run (libvirt, only
 * libvirtBroker.ts in main talks to the VM; Docker and its kin; the system and session bus; systemd,
 * which runs any command outside the fence) and the incus and lxd folders.
 *
 * A private mount namespace puts an empty folder over each, then binds back the few entries of /run
 * an agent needs, then a second user namespace holds the command, so it has no right to lift a
 * cover. The cover sits on a folder, never on a socket: a socket the host recreates or creates later
 * stays behind it. bwrap is only the fallback: its AppArmor profile denies a child every capability,
 * so no sandbox of the agent's own (the Claude helper's run mode, Codex) could start inside it.
 */
import { existsSync, mkdirSync, readdirSync, realpathSync, statSync, type Dirent } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { basename, dirname, join, relative } from 'node:path';

const UNSHARE = '/usr/bin/unshare';
const BWRAP = '/usr/bin/bwrap';
const RUN = '/run';

/** Folders that stay put while the sockets in them come and go. /var/run is a link to /run. */
export function hostControlDirs(): string[] {
  return [RUN, '/var/lib/incus', '/var/lib/lxd', '/var/snap/lxd/common/lxd'];
}

/** What an agent keeps from under /run: udev's device list, the file behind resolv.conf, the usage
 *  files Camp's limits reader parses, the display, and the ssh agent. */
export function runKeep(env: NodeJS.ProcessEnv = process.env, uid = process.getuid?.() ?? 0): string[] {
  const user = env.XDG_RUNTIME_DIR || `${RUN}/user/${uid}`;
  const usage = join(user, 'cc-usage');
  try { if (existsSync(user)) mkdirSync(usage, { recursive: true }); } catch { /* not kept */ }
  let resolv: string | undefined;
  try { resolv = dirname(realpathSync('/etc/resolv.conf')); } catch { /* no resolver file */ }
  const wayland = env.WAYLAND_DISPLAY && join(user, env.WAYLAND_DISPLAY);
  return [`${RUN}/udev`, resolv, usage, wayland, env.XAUTHORITY, env.SSH_AUTH_SOCK].filter((p): p is string => !!p);
}

export interface Cover { dir: string; keep: string[] }

/** The folders present now, resolved, each with the entries to bind back, named from the folder. */
export function presentCovers(dirs = hostControlDirs(), keep = runKeep()): Cover[] {
  const real = (p: string) => {
    try { return realpathSync(p); } catch { return undefined; /* not on this host, or closed to this user too */ }
  };
  const kept = keep.map(real).filter((p): p is string => !!p).sort();
  return [...new Set(dirs.map(real))].filter((d): d is string => !!d && statSync(d).isDirectory()).map((dir) => ({
    dir,
    keep: [...new Set(kept.map((p) => relative(dir, p)))].filter((r) => !!r && !r.startsWith('..'))
  }));
}

/** True when a fenced command does not see `path`. Both are taken as written: a caller that must name a path inside
 *  the fence (a bwrap mount target) asks first. */
export function fenceHides(path: string): boolean {
  return presentCovers().some((c) => {
    const rel = relative(c.dir, path);
    return !rel.startsWith('..') && !c.keep.some((k) => !relative(k, rel).startsWith('..'));
  });
}

// $1 counts the folders that follow, each as: folder, count, the entries to bind back. The command
// comes after them. fd 3 holds the folder from before the cover, so an entry can still be bound.
const COVER = 'n=$1; uid=$2; shift 2; while [ "$n" -gt 0 ]; do ' +
  'd=$1; k=$2; shift 2; [ "$k" -eq 0 ] || exec 3<"$d" || exit 126; ' +
  '/usr/bin/mount -t tmpfs -o mode=0755 tmpfs "$d" || exit 126; ' +
  'while [ "$k" -gt 0 ]; do s=/proc/self/fd/3/$1; t=$d/$1; ' +
  'if [ -d "$s" ]; then /usr/bin/mkdir -p "$t"; else /usr/bin/mkdir -p "${t%/*}" && : > "$t"; fi && ' +
  '/usr/bin/mount --no-canonicalize --rbind "$s" "$t" || exit 126; shift; k=$((k-1)); done; ' +
  'exec 3<&-; ' +
  `if [ "$d" = ${RUN} ]; then /usr/bin/mkdir -p "$d/user/$uid" && /usr/bin/chmod 0700 "$d/user/$uid" && /usr/bin/mkdir -m 1777 "$d/lock" || exit 126; fi; ` +
  'n=$((n-1)); done; ';

let unshareWorks: boolean | undefined;
function canUnshare(): boolean {
  return unshareWorks ??= spawnSync(UNSHARE, ['--user', '--map-root-user', '--mount', '/bin/true']).status === 0;
}

let bwrapWorks: boolean | undefined;
function canBwrap(): boolean {
  return bwrapWorks ??= spawnSync(BWRAP, ['--dev-bind', '/', '/', '--tmpfs', '/tmp', '/bin/true']).status === 0;
}

/** Where Claude Code makes its session sockets. Inside a jail only this session's are there; on the
 *  host they are other sessions', so this is skipped by the check below and never kept by a fence. */
function claudeSocks(uid: number): string {
  const dir = join(process.env.XDG_RUNTIME_DIR || `${RUN}/user/${uid}`, 'cc-socks');
  try { return realpathSync(dir); } catch { return dir; /* no session has made one */ }
}

/** True when this process can see a socket under `dir` that is not under a skipped entry. */
function holdsSocket(dir: string, skip: Set<string>): boolean {
  let entries: Dirent[];
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return false; /* closed to this user */ }
  return entries.some((e) => {
    const p = join(dir, e.name);
    return !skip.has(p) && (e.isSocket() || (e.isDirectory() && holdsSocket(p, skip)));
  });
}

/** Rewrite (file, args) to run behind the fence; unchanged on a host with none of the folders, and
 *  inside a sandbox that already hides their sockets and cannot start another (a hive jail: Camp's own
 *  tests run there). That is read from what is in the folders, never from an environment variable.
 *  Otherwise it fences, or the command fails to start. An empty folder is covered too: a service can make its
 *  socket while the command runs. The options are for tests. */
export function fenceHost(file: string, args: string[], o: { hide?: string[]; keep?: string[]; unshare?: boolean; bwrap?: boolean } = {}): { file: string; args: string[] } {
  if (process.platform !== 'linux') return { file, args };
  const covers = presentCovers(o.hide, o.keep);
  if (!covers.length) return { file, args };
  const uid = process.getuid!();
  const unshare = o.unshare ?? canUnshare();
  if (!unshare && !(o.bwrap ?? canBwrap()) && !covers.some((c) => holdsSocket(c.dir, new Set([claudeSocks(uid), ...c.keep.map((k) => join(c.dir, k))])))) return { file, args };
  if (unshare) {
    const script = COVER + `exec ${UNSHARE} --user --map-user=${uid} --map-group=${process.getgid!()} -- "$@"`;
    return {
      file: UNSHARE,
      // slave: a mount made on the host later (a remounted AppImage) still shows inside.
      args: ['--user', '--map-root-user', '--mount', '--propagation', 'slave', '--', '/bin/sh', '-c', script, 'camp-fence',
        String(covers.length), String(uid), ...covers.flatMap((c) => [c.dir, String(c.keep.length), ...c.keep]), file, ...args]
    };
  }
  if (!existsSync(BWRAP)) throw new Error('cannot keep the agent off the host control sockets: unshare cannot make a user namespace here and bwrap is missing');
  const hidden = covers.flatMap((c) => [
    '--tmpfs', c.dir,
    ...c.keep.flatMap((k) => ['--bind', join(c.dir, k), join(c.dir, k)]),
    ...(c.dir === RUN ? ['--perms', '0700', '--dir', `${RUN}/user/${uid}`, '--perms', '1777', '--dir', `${RUN}/lock`] : [])
  ]);
  // A bwrap inside this one could not start, so a command that is bwrap already (a Unity run) takes the covers
  // itself, straight after it binds the root and before its own mounts.
  const root = basename(file) === 'bwrap' ? args.findIndex((a, i) => /^--(ro-|dev-)?bind$/.test(a) && args[i + 1] === '/' && args[i + 2] === '/') : -1;
  if (root >= 0) return { file, args: [...args.slice(0, root + 3), ...hidden, ...args.slice(root + 3)] };
  return { file: BWRAP, args: ['--dev-bind', '/', '/', ...hidden, '--die-with-parent', '--', file, ...args] };
}
