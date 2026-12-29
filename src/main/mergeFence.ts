import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { cardBase } from './cardRange';
import { normalizeClaudeConfigFence } from './claudeConfigFence';

/** Card fence and merge fence check, split out of campTools.ts (line ceiling). */
export function isFence(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((g) => typeof g === 'string' && g.trim().length > 0);
}

/** Glob to RegExp: `**` crosses directories, `*` and `?` stay inside one path segment. */
function globToRegExp(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        i++;
        if (glob[i + 1] === '/') { i++; re += '(?:.*/)?'; } else re += '.*';
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

export function fenceFromCard(hiveRoot: string, cardId: string): string[] | undefined {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(hiveRoot, 'tasks.json'), 'utf8')) as { tasks?: Array<{ id?: string; fence?: unknown }> };
    const card = raw.tasks?.find((t) => t.id === cardId);
    return isFence(card?.fence) ? card.fence : undefined;
  } catch {
    return undefined;
  }
}

/** Paths the incoming commits change past `target` and its upstream (renames and copies count both names) that match no fence glob. */
export function pathsOutsideFence(repo: string, target: string, fence: string[], incoming: string): { paths: string[] } | { error: string } {
  let failure = '';
  const base = cardBase(repo, `refs/heads/${target}`, incoming, (cwd, args) => {
    const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
    if (r.status !== 0) failure = r.stderr || r.stdout;
    return r;
  });
  if (!base) return { error: `git diff for fence check failed: ${failure || `no merge base with ${target}`}` };
  const diff = spawnSync('git', ['-C', repo, 'diff', '--name-status', '-M', '-z', base, incoming], { encoding: 'utf8' });
  if (diff.status !== 0) return { error: `git diff for fence check failed: ${diff.stderr || diff.stdout}` };
  const fields = diff.stdout.split('\0');
  const changed: string[] = [];
  for (let i = 0; i < fields.length && fields[i]; i++) {
    const take = /^[RC]/.test(fields[i]) ? 2 : 1;
    changed.push(...fields.slice(i + 1, i + 1 + take));
    i += take;
  }
  return { paths: outsideFence(repo, fence, [...new Set(changed)]) };
}

/** The paths of `repo` that match no glob of the card's fence. */
export function outsideFence(repo: string, fence: readonly string[], paths: readonly string[]): string[] {
  const globs = normalizeClaudeConfigFence(fence, repo).map((g) => globToRegExp(g.trim()));
  return paths.filter((p) => !globs.some((g) => g.test(p)));
}
