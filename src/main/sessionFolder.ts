/**
 * A session's folder can vanish under it (card camp-live-session-worktree-deleted). process.cwd() then throws or
 * names a new path, so the servers keep the folder they were launched in and check it on each call.
 */

import { existsSync } from 'node:fs';

/** The folder this server was launched in; '' when it is already unreadable. */
export function launchFolder(): string {
  try { return process.cwd(); } catch { return ''; }
}

/** Why a call that needs the session folder cannot run, or undefined. */
export function sessionFolderGone(folder: string): string | undefined {
  if (folder && existsSync(folder)) return undefined;
  return `your session folder ${folder || '(unreadable)'} is gone: it was removed or moved while this session ran, so nothing was done. Tell the Boss with inform; a fresh session gets a new folder.`;
}
