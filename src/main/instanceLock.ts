import { existsSync, readlinkSync } from 'node:fs';
import { join } from 'node:path';

/** The live process that holds Camp's profile lock, when it is not this one. Two Camps started in the same seconds over a
 *  dead Camp's lock can both pass requestSingleInstanceLock; Chromium's link (host-pid) then names only one of them.
 *  An absent or unreadable link is no proof of a second Camp, so it gives undefined and Camp starts. */
export function otherInstance(
  profile: string, pid: number,
  readLink: (path: string) => string = readlinkSync, alive: (pid: number) => boolean = (p) => existsSync(`/proc/${p}`),
): number | undefined {
  let link: string;
  try { link = readLink(join(profile, 'SingletonLock')); } catch { return undefined; }
  const owner = Number(/-(\d+)$/.exec(link)?.[1]);
  return owner > 1 && owner !== pid && alive(owner) ? owner : undefined;
}
