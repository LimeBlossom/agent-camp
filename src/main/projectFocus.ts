import * as fs from 'node:fs';
import * as path from 'node:path';

export const PROJECT_FOCUS_FILE = 'project-focus.json';

/** The project whose cards the pool and the Boss pick first, or null for none. A missing, unreadable or empty file is no focus. */
export function readProjectFocus(hiveRoot: string): string | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(hiveRoot, PROJECT_FOCUS_FILE), 'utf8')) as { project?: unknown };
    return typeof parsed.project === 'string' && parsed.project.trim() ? parsed.project.trim() : null;
  } catch { return null; }
}

export type FocusCheck = { ok: true; project: string | null } | { ok: false; error: string };

/** A focus must be null (clear) or one of the valid project names. */
export function validateProjectFocus(project: unknown, valid: readonly string[]): FocusCheck {
  if (project === null || project === undefined || (typeof project === 'string' && !project.trim())) return { ok: true, project: null };
  if (typeof project !== 'string') return { ok: false, error: `project must be a string or null; valid projects: ${valid.join(', ')}` };
  const name = project.trim();
  const hit = valid.find((v) => v === name);
  return hit ? { ok: true, project: hit } : { ok: false, error: `Unknown project "${name}"; valid projects: ${valid.join(', ')}` };
}

/** Writes the focus; null removes the file. */
export function writeProjectFocus(hiveRoot: string, project: string | null, setBy: string): void {
  const file = path.join(hiveRoot, PROJECT_FOCUS_FILE);
  if (project === null) { fs.rmSync(file, { force: true }); return; }
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify({ project, setAt: new Date().toISOString(), setBy }, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
}

/** Moves cards of the focus project to the front, each group keeping its order. No focus returns the list as given. */
export function focusFirst<T extends { project?: unknown }>(cards: readonly T[], focus: string | null | undefined): T[] {
  if (!focus) return [...cards];
  return [...cards.filter((c) => c.project === focus), ...cards.filter((c) => c.project !== focus)];
}
