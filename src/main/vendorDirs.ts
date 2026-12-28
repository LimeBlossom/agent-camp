import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { PROJECTS_FILE, cleanVendorDirs } from './projects';
import { removeTreeSync } from './removeTree';

export interface VendorSeed { seeded: string[]; skipped: Array<{ dir: string; why: string }> }

const GIT_TIMEOUT_MS = 15000;
const COPY_TIMEOUT_MS = 600000;

/** Every file under `root` as "relative path:size" lines, sorted; a missing root is null. */
function listing(root: string): string[] | null {
  if (!fs.existsSync(root)) return null;
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else out.push(path.relative(root, p) + ':' + (e.isFile() ? fs.statSync(p).size : -1));
    }
  };
  walk(root);
  return out.sort();
}

function ignoredByGit(repo: string, dir: string): boolean {
  try {
    execFileSync('git', ['-C', repo, 'check-ignore', '-q', '--', dir + '/'], { stdio: 'pipe', timeout: GIT_TIMEOUT_MS });
    return true;
  } catch { return false; }
}

/** Copies each gitignored vendor folder of the main checkout `repo` into `worktree` (real files, not links),
 *  redoing one whose file list or sizes differ. Only a folder git ignores is copied, so nothing
 *  seeded can show up as a change to commit. Never throws. */
export function seedVendorDirs(repo: string, worktree: string, dirs: readonly string[] | undefined): VendorSeed {
  const res: VendorSeed = { seeded: [], skipped: [] };
  if (!dirs?.length) return res;
  let same = false;
  try { same = fs.realpathSync(repo) === fs.realpathSync(worktree); } catch { same = repo === worktree; }
  if (same) return res;
  for (const dir of dirs) {
    try {
      if (cleanVendorDirs([dir]).length !== 1) { res.skipped.push({ dir, why: 'leaves the repo' }); continue; }
      const src = path.join(repo, dir);
      const want = listing(src);
      if (!want) { res.skipped.push({ dir, why: 'absent from the main checkout' }); continue; }
      if (!ignoredByGit(repo, dir)) { res.skipped.push({ dir, why: 'not ignored by git' }); continue; }
      const dst = path.join(worktree, dir);
      const have = listing(dst);
      if (have && have.length === want.length && have.every((l, i) => l === want[i])) continue;
      removeTreeSync(dst);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      execFileSync('cp', ['-a', '--reflink=auto', src, dst], { stdio: 'pipe', timeout: COPY_TIMEOUT_MS });
      res.seeded.push(dir);
    } catch (e) {
      res.skipped.push({ dir, why: (e as Error).message });
    }
  }
  return res;
}

function realOrSame(p: string): string {
  try { return fs.realpathSync(p); } catch { return p; }
}

/** projects.json entries as {repo, vendorDirs}; empty when the file is unreadable. */
function listed(hiveRoot: string): Array<{ repo: string; vendorDirs: string[] }> {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(path.join(hiveRoot, PROJECTS_FILE), 'utf8'));
    if (!Array.isArray(parsed)) return [];
    const out: Array<{ repo: string; vendorDirs: string[] }> = [];
    for (const e of parsed) {
      if (!e || typeof e !== 'object' || typeof e.repo !== 'string') continue;
      out.push({ repo: realOrSame(e.repo), vendorDirs: cleanVendorDirs(e.vendorDirs) });
    }
    return out;
  } catch { return []; }
}

/** The vendorDirs projects.json declares for `repo` (a main checkout), or undefined. */
export function vendorDirsForRepo(hiveRoot: string, repo: string): string[] | undefined {
  const want = realOrSame(repo);
  const hit = listed(hiveRoot).find((e) => e.repo === want && e.vendorDirs.length);
  return hit?.vendorDirs;
}

/** For the Unity broker: the main checkout of `project` (a worktree or the checkout) and its vendorDirs, or null. */
export function vendorAssetsForProject(hiveRoot: string, project: string): { source: string; folders: string[] } | null {
  try {
    const common = execFileSync('git', ['-C', project, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8', stdio: 'pipe', timeout: GIT_TIMEOUT_MS }).trim();
    const main = realOrSame(path.dirname(common));
    const hit = listed(hiveRoot).find((e) => e.repo === main && e.vendorDirs.length);
    return hit ? { source: hit.repo, folders: hit.vendorDirs } : null;
  } catch { return null; }
}
