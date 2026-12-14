import { readFileSync, readdirSync } from 'node:fs';

export interface LauncherProc { pid: number; ppid: number; args: string }

/** Camp AppImage launchers (current.AppImage or builds/PokeCamp-*) whose parent is init. */
const LAUNCHER = /pokecamp\/(current\.AppImage|builds\/)/;

export function findOrphanLaunchers(procs: LauncherProc[], selfPid: number): LauncherProc[] {
  return procs.filter((p) => p.ppid === 1 && p.pid !== selfPid && LAUNCHER.test(p.args));
}

export function readProcs(): LauncherProc[] {
  const out: LauncherProc[] = [];
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = readFileSync(`/proc/${name}/stat`, 'utf8');
      const ppid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
      const args = readFileSync(`/proc/${name}/cmdline`, 'utf8').split('\0').join(' ').trim();
      out.push({ pid: Number(name), ppid, args });
    } catch { /* process ended */ }
  }
  return out;
}

/** Startup check (card 1146): logs loudly when old launchers linger with ppid 1. */
export function checkOrphanLaunchers(log: (event: Record<string, unknown>) => void, procs: () => LauncherProc[] = readProcs, selfPid = process.pid): void {
  try {
    const orphans = findOrphanLaunchers(procs(), selfPid);
    if (orphans.length > 1) log({ kind: 'launcher-orphans-error', count: orphans.length, launchers: orphans.slice(0, 20).map((p) => ({ pid: p.pid, args: p.args.slice(0, 200) })) });
  } catch { /* diagnostic only */ }
}
