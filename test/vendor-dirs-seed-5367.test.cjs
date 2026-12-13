'use strict';

require('../test-support/fixture-identity.cjs');

/**
 * Card 5367: gitignored vendor plugins (GT Assets/Demigiant, a second repo's SDK folder) live only in
 * the main checkout, so worker worktrees fail to compile. projects.json lists them per repo as vendorDirs.
 * 1. projectEntry keeps vendorDirs; a path leaving the repo is dropped.
 * 2. seedVendorDirs copies each listed ignored folder from the main checkout into a worktree (real files,
 *    not links), redoes a partial copy, never copies a folder git does not ignore, and leaves git status clean.
 * 3. cardCloneRequest reads the repo's vendorDirs from projects.json; ensureCardClone seeds a new worktree
 *    and repairs a reused one.
 * 4. The Unity broker gets the same list: vendorAssetsForProject maps a worktree project to its main
 *    checkout's folders, and index.ts falls back to it when config names none.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { indexSource } = require('../test-support/main-source.cjs');

const { projectEntry } = loadTs('src/main/projects.ts');
const { ensureCardClone, cardCloneRequest, cloneFolder } = loadTs('src/main/cardClone.ts');
/** The module under test; a missing module fails each test on its own, not the whole file. */
function vendor() {
  return loadTs('src/main/vendorDirs.ts');
}

const git = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: 'pipe', encoding: 'utf8' }).trim();
const VENDOR = 'Assets/Demigiant';
const VENDOR_FILES = ['DOTween/DOTween.dll', 'DOTween/Editor/DOTweenEditor.dll', 'DOTween/readme.txt'];
const TRACKED = 'Assets/Scripts';

/** A main checkout with an ignored vendor folder holding VENDOR_FILES, and a tracked Assets/Scripts. */
function fixture(t) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'md-vendordirs-')));
  t.after(() => rmTree(tmp));
  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(path.join(repo, TRACKED), { recursive: true });
  git(repo, 'init', '-q', '-b', 'lime/local');
  fs.writeFileSync(path.join(repo, '.gitignore'), 'Library/\n[Aa]ssets/Demigiant/\n');
  fs.writeFileSync(path.join(repo, TRACKED, 'Game.cs'), 'class Game {}\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'Base');
  VENDOR_FILES.forEach((f, i) => {
    const p = path.join(repo, VENDOR, f);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, 'vendor payload ' + i + '\n'.repeat(i + 1));
  });
  const hiveRoot = path.join(tmp, 'hive');
  fs.mkdirSync(hiveRoot);
  fs.writeFileSync(path.join(hiveRoot, 'projects.json'), JSON.stringify([
    { name: 'GT', repo, base: 'lime/local', vendorDirs: [VENDOR] }
  ]));
  const scratch = path.join(tmp, 'scratch');
  const own = path.join(scratch, 'fx-1');
  fs.mkdirSync(own, { recursive: true });
  const worktree = (name) => {
    const dir = path.join(tmp, name);
    git(repo, 'worktree', 'add', '-q', '-b', 'b/' + name, dir, 'lime/local');
    return dir;
  };
  return { tmp, repo, hiveRoot, scratch, own, worktree };
}

function assertSeeded(dir, repo) {
  for (const f of VENDOR_FILES) {
    const p = path.join(dir, VENDOR, f);
    assert.ok(fs.existsSync(p), p + ' is seeded');
    assert.equal(fs.readFileSync(p, 'utf8'), fs.readFileSync(path.join(repo, VENDOR, f), 'utf8'), f + ' matches the main checkout');
  }
  assert.ok(!fs.lstatSync(path.join(dir, VENDOR)).isSymbolicLink(), 'the vendor folder is a copy, not a link into the main checkout');
  assert.equal(fs.statSync(path.join(dir, VENDOR, VENDOR_FILES[0])).nlink, 1, 'a seeded file shares no inode with the main checkout');
}

test('projectEntry keeps vendorDirs and drops a path that leaves the repo', (t) => {
  const { hiveRoot, repo } = fixture(t);
  fs.writeFileSync(path.join(hiveRoot, 'projects.json'), JSON.stringify([
    { name: 'GT', repo, base: 'lime/local', vendorDirs: [VENDOR, '../outside', '/abs/path', 7, 'Assets/OtherSdk'] }
  ]));
  const r = projectEntry(hiveRoot, 'GT');
  assert.ok(r.ok, JSON.stringify(r));
  assert.deepEqual(r.entry.vendorDirs, [VENDOR, 'Assets/OtherSdk']);
});

test('seedVendorDirs copies an ignored vendor folder into a new worktree and git status stays clean', (t) => {
  const { repo, worktree } = fixture(t);
  const wt = worktree('wt1');
  assert.ok(!fs.existsSync(path.join(wt, VENDOR)), 'precondition: git worktree add leaves the ignored folder out');
  const r = vendor().seedVendorDirs(repo, wt, [VENDOR]);
  assert.deepEqual(r.seeded, [VENDOR]);
  assertSeeded(wt, repo);
  assert.equal(git(wt, 'status', '--porcelain'), '', 'the seeded folder never shows as a change to commit');
  assert.deepEqual(vendor().seedVendorDirs(repo, wt, [VENDOR]).seeded, [], 'a complete copy is left alone');
});

test('seedVendorDirs redoes a partial copy: a missing file and a truncated one', (t) => {
  const { repo, worktree } = fixture(t);
  const wt = worktree('wt2');
  fs.mkdirSync(path.join(wt, VENDOR, 'DOTween'), { recursive: true });
  fs.writeFileSync(path.join(wt, VENDOR, VENDOR_FILES[2]), 'half');
  const r = vendor().seedVendorDirs(repo, wt, [VENDOR]);
  assert.deepEqual(r.seeded, [VENDOR], 'a folder that exists but is incomplete counts as unseeded');
  assertSeeded(wt, repo);
});

test('seedVendorDirs never copies a folder git does not ignore, nor one outside the repo', (t) => {
  const { repo, worktree } = fixture(t);
  const wt = worktree('wt3');
  fs.writeFileSync(path.join(repo, TRACKED, 'Local.cs'), 'class Local {}\n');
  const r = vendor().seedVendorDirs(repo, wt, [TRACKED, '../escape']);
  assert.deepEqual(r.seeded, []);
  assert.deepEqual(r.skipped.map((s) => s.dir).sort(), ['../escape', TRACKED].sort());
  assert.ok(!fs.existsSync(path.join(wt, TRACKED, 'Local.cs')), 'an untracked file in a tracked folder would be committed: never copied');
});

test('seedVendorDirs on the main checkout itself does nothing', (t) => {
  const { repo } = fixture(t);
  assert.deepEqual(vendor().seedVendorDirs(repo, repo, [VENDOR]).seeded, []);
});

test('cardCloneRequest reads vendorDirs from projects.json; ensureCardClone seeds a new worktree', async (t) => {
  const { repo, hiveRoot, own, scratch } = fixture(t);
  const req = cardCloneRequest({
    hiveRoot, repo, base: 'lime/local', own, scratchRoots: [scratch], cardId: 'task-1',
    dir: path.join(own, cloneFolder(repo, 'task-1')), branch: 'fx/task-1'
  });
  assert.deepEqual(req.vendorDirs, [VENDOR]);
  const got = await ensureCardClone(req);
  assert.ok('cwd' in got, JSON.stringify(got));
  assertSeeded(got.cwd, repo);
});

test('ensureCardClone repairs a partial vendor copy in a reused worktree', async (t) => {
  const { repo, hiveRoot, own, scratch } = fixture(t);
  const make = () => cardCloneRequest({
    hiveRoot, repo, base: 'lime/local', own, scratchRoots: [scratch], cardId: 'task-2',
    dir: path.join(own, cloneFolder(repo, 'task-2')), branch: 'fx/task-2'
  });
  const first = await ensureCardClone(make());
  assert.ok('cwd' in first, JSON.stringify(first));
  fs.rmSync(path.join(first.cwd, VENDOR, VENDOR_FILES[1]));
  const again = await ensureCardClone(make());
  assert.ok('cwd' in again, JSON.stringify(again));
  assert.equal(again.cwd, first.cwd, 'the worktree is reused');
  assertSeeded(again.cwd, repo);
});

test('vendorAssetsForProject gives the broker the main checkout and its vendorDirs for a worktree', (t) => {
  const { repo, hiveRoot, worktree, tmp } = fixture(t);
  const wt = worktree('wt4');
  assert.deepEqual(vendor().vendorAssetsForProject(hiveRoot, wt), { source: repo, folders: [VENDOR] });
  const stray = path.join(tmp, 'stray');
  fs.mkdirSync(stray);
  git(stray, 'init', '-q');
  assert.equal(vendor().vendorAssetsForProject(hiveRoot, stray), null, 'a repo projects.json does not list gets nothing');
});

test('index.ts gives the broker projects.json vendorDirs when config names no folders', () => {
  const src = indexSource();
  const line = src.split('\n').find((l) => /^\s*gitignoredAssets:/.test(l)) ?? '';
  assert.match(line, /vendorAssetsForProject\(/, 'the broker dep falls back to vendorAssetsForProject: ' + line.trim());
});
