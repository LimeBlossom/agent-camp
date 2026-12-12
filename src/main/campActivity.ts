import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

type Activity = 'merge' | 'restart';

export function processIdentity(pid: number): string | undefined {
  if (process.platform !== 'linux') return undefined;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    if (fields[0] !== 'Z') return fields[19];
  } catch { /* no live process */ }
  return undefined;
}

/** Who holds each live marker of this activity: the agent that began it, else `pid N`.
 *  A marker is live while its process runs with the start identity written in it. */
export function campActivityHolders(root: string, activity: Activity): string[] {
  const dir = join(root, '.camp-activity');
  if (!existsSync(dir)) return [];
  const holders: string[] = [];
  for (const name of readdirSync(dir)) {
    const pid = Number(name.match(new RegExp(`^${activity}-(\\d+)$`))?.[1]);
    const started = Number.isInteger(pid) ? processIdentity(pid) : undefined;
    if (!started) continue;
    let text: string;
    try { text = readFileSync(join(dir, name), 'utf8'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; continue; }
    const [identity, by] = text.split('\n');
    if (identity === started) holders.push(by?.trim() || `pid ${pid}`);
  }
  return holders.sort();
}

export function campActivityInProgress(root: string, activity: Activity): boolean {
  return campActivityHolders(root, activity).length > 0;
}

/** Marks this process as running the activity; `by` names the agent it runs for. */
export function beginCampActivity(root: string, activity: Activity, by?: string): () => void {
  const started = processIdentity(process.pid);
  if (!started) return () => {};
  const dir = join(root, '.camp-activity');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const marker = join(dir, `${activity}-${process.pid}`);
  writeFileSync(marker, by ? `${started}\n${by}` : started, { mode: 0o600 });
  return () => {
    try { unlinkSync(marker); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  };
}

export function campBuildLocked(installDir: string): boolean {
  const lock = join(installDir, '.build.lock');
  if (!existsSync(lock)) return false;
  try {
    execFileSync('flock', ['-n', '-E', '75', lock, 'true'], { stdio: 'ignore', timeout: 2_000 });
    return false;
  } catch (error) {
    if ((error as { status?: number }).status === 75) return true;
    throw new Error('Could not check the Camp autobuild lock.', { cause: error });
  }
}
