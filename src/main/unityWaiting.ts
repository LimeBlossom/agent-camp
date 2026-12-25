import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { expandTilde } from './fs';

const missing = (e: unknown): boolean => (e as NodeJS.ErrnoException)?.code === 'ENOENT';

/** The absolute path a request's `project` names: a relative one is below its agent's folder. The broker and the
 *  scratch clean-up both resolve through here, so they agree on which project a request is for. */
export function requestProjectPath(project: string, cwd: string): string {
  const p = expandTilde(project.trim());
  return isAbsolute(p) ? p : resolve(expandTilde(cwd), p);
}

/** The project of every Unity request queued or claimed, agents' and merge gate's; null when one could not be read,
 *  or is relative to an agent whose folder is not in `agents`.
 *  A queued run counts on its project's Library, however long the queue has left that project untouched. */
export function waitingUnityProjects(hiveRoot: string, agents: Array<{ id: string; cwd?: string }>): string[] | null {
  const projects: string[] = [];
  try {
    const agentsDir = join(hiveRoot, 'agents');
    // The merge gate's paths are not relative to any agent; the broker resolves them from Camp's own folder.
    const queues: Array<{ queue: string; cwd?: string }> = [{ queue: join(hiveRoot, 'unity-preflight', 'requests'), cwd: '.' }];
    if (existsSync(agentsDir)) {
      queues.push(...readdirSync(agentsDir).map((id) => ({ queue: join(agentsDir, id, 'unity-requests'), cwd: agents.find((a) => a.id === id)?.cwd })));
    }
    for (const { queue, cwd } of queues) {
      // .running last: a request claimed meanwhile has moved there.
      for (const dir of [queue, join(queue, '.running')]) {
        let files: string[];
        try { files = readdirSync(dir).filter((f) => f.endsWith('.json')); } catch (e) {
          if (missing(e) || (e as NodeJS.ErrnoException).code === 'ENOTDIR') continue;
          return null;
        }
        for (const f of files) {
          let text: string;
          try { text = readFileSync(join(dir, f), 'utf8'); } catch (e) { if (missing(e)) continue; return null; }
          const project = (JSON.parse(text) as { project?: unknown } | null)?.project;
          if (typeof project !== 'string' || !project.trim()) continue;
          if (!cwd && !isAbsolute(expandTilde(project.trim()))) return null;
          projects.push(requestProjectPath(project, cwd ?? ''));
        }
      }
    }
  } catch { return null; }
  return projects;
}
