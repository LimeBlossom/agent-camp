import { lstatSync, readlinkSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';

/** True for an untracked entry that is a symlink to an absolute path outside the worktree: a paid-pack
 *  mount (card 1209). GT's gitignore patterns end in a slash and match folders only, so git lists each
 *  link as untracked. Real files, folders and links into the worktree stay dirty. */
export function isMountLink(dir: string, rel: string): boolean {
  try {
    const p = join(dir, rel.replace(/\/+$/, ''));
    if (!lstatSync(p).isSymbolicLink()) return false;
    const t = readlinkSync(p);
    if (!isAbsolute(t)) return false;
    const r = relative(dir, t);
    return r === '..' || r.startsWith('..' + sep) || isAbsolute(r);
  } catch { return false; }
}

/** Undo git's C-quoting of a path in non -z output (spaces, non-ASCII: "Dr\303\251amteck"). */
export function unquotePath(s: string): string {
  if (!(s.length >= 2 && s.startsWith('"') && s.endsWith('"'))) return s;
  const out: number[] = [];
  const esc: Record<string, number> = { n: 10, t: 9, r: 13, a: 7, b: 8, f: 12, v: 11, '"': 34, '\\': 92 };
  const b = s.slice(1, -1);
  const cs = [...b];
  for (let i = 0; i < cs.length; i++) {
    const c = cs[i];
    if (c !== '\\') { out.push(...Buffer.from(c)); continue; }
    const n = cs[++i];
    if (/^[0-7]$/.test(n)) { out.push(parseInt(cs.slice(i, i + 3).join(''), 8)); i += 2; }
    else if (esc[n] !== undefined) out.push(esc[n]);
    else out.push(...Buffer.from(n));
  }
  return Buffer.from(out).toString('utf8');
}

/** Porcelain rows (`git status --porcelain`, one per line) without the untracked mount links. */
export function withoutMountLinks(dir: string, rows: string[]): string[] {
  return rows.filter((l) => !(l.startsWith('?? ') && isMountLink(dir, unquotePath(l.slice(3)))));
}
