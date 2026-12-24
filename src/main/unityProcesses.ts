/** The Unity editors running on this machine, read from /proc. */
import { basename, join } from 'node:path';
import { disk } from './unityBrokerOs';
import type { UnityProcessSeen } from './unityHeavy';

/** A Unity editor's comm: "Unity" when started directly, "unityhub-unity-" (the 15-char cut
 *  of unityhub-unity-editor-<version>) when Unity Hub opened it. */
export function isUnityComm(comm: string): boolean {
  return comm === 'Unity' || comm.startsWith('unityhub-unity');
}

/** False when the process runs another binary under a Unity name, as the scripts in Camp's own Unity tests do.
 *  An unreadable link counts as Unity. */
function isUnityBinary(procDir: string): boolean {
  try { return isUnityComm(basename(disk.realpathSync(join(procDir, 'exe')))); } catch { return true; }
}

/** Running Unity editors, direct or Hub-launched, and the real -projectPath each was given. */
export function listUnityProcesses(procRoot = '/proc'): UnityProcessSeen[] {
  const out: UnityProcessSeen[] = [];
  let entries: string[] = [];
  try { entries = disk.readdirSync(procRoot); } catch { return out; }
  for (const e of entries) {
    if (!/^\d+$/.test(e)) continue;
    try {
      if (!isUnityComm(disk.readFileSync(join(procRoot, e, 'comm'), 'utf8').trim())) continue;
      if (!isUnityBinary(join(procRoot, e))) continue;
      const argv = disk.readFileSync(join(procRoot, e, 'cmdline'), 'utf8').split('\0');
      // An exiting process keeps its name but has no arguments left; it holds no slot.
      if (!argv[0]) continue;
      const i = argv.findIndex((a) => a.toLowerCase() === '-projectpath');
      // An editor's asset import workers are Unity processes of their own, not instances.
      if (argv.some((a) => a.startsWith('AssetImportWorker'))) continue;
      let projectPath = i >= 0 ? argv[i + 1] : undefined;
      if (projectPath) { try { projectPath = disk.realpathSync(projectPath); } catch { /* keep as given */ } }
      const runs = argv.some((a) => a === '-executeMethod' || a === '-testPlatform');
      out.push({ pid: Number(e), projectPath, ...(runs ? { argv } : {}) });
    } catch { /* process exited mid-scan */ }
  }
  return out;
}
