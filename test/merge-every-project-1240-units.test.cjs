'use strict';

// Card 1240: every projects.json project with a repo merges, not only GT/HoHo/Camp. Unit tests: the kind resolver,
// mergeProjects, targetBranch, and each caller that has to see a derived kind (review, done gates, pool, auto-merge,
// dismiss-ask).

require('../test-support/fixture-identity.cjs');
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

for (const key of ['GT_REPO_PATH', 'HOHO_REPO_PATH', 'CAMP_REPO_PATH', 'MD_WORKSPACE_ROOT']) delete process.env[key];

const wp = loadTs('src/main/workspacePaths.ts');
const ff = loadTs('src/main/harnessFfMerge.ts');
const { looseEnds } = loadTs('src/main/dismissAsk.ts');
const { HiveManager } = loadTs('src/main/hive.ts');

const git = (...args) => {
  const r = spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error('git ' + args.join(' ') + ' failed: ' + (r.stderr || r.stdout));
  return r.stdout.trim();
};
const commit = (dir, rel, text, msg) => {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
  git('-C', dir, 'add', rel);
  git('-C', dir, 'commit', '-qm', msg || rel);
};
const tempDir = (t, prefix) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => rmTree(dir));
  return dir;
};
const writeProjects = (hiveRoot, entries) => {
  fs.mkdirSync(hiveRoot, { recursive: true });
  fs.writeFileSync(path.join(hiveRoot, 'projects.json'), JSON.stringify(entries, null, 2));
};
const sameMembers = (a, b) => assert.deepEqual([...a].sort(), [...b].sort());

const REPOS = { GT: '/r/gt', HoHo: '/r/hoho', Camp: '/r/camp', ChillSeekersDemake: '/r/demake' };
const DEMAKE = 'ChillSeekersDemake';

// ─── T1: resolveRepoKind ─────────────────────────────────────────────────────

test('T1 a card of a registered project resolves to that project key when the repo map holds it', () => {
  assert.equal(ff.resolveRepoKind({ project: DEMAKE }, '', null, REPOS), DEMAKE);
  assert.equal(ff.resolveRepoKind({ project: DEMAKE }, 'GT lock, wwr-gear-3c', 'piplup/demake-1', REPOS), DEMAKE);
});

test('T1 without the repo map a derived project is still null (byte-identical to before)', () => {
  assert.equal(ff.resolveRepoKind({ project: DEMAKE }, ''), null);
  assert.equal(ff.resolveRepoKind({ project: DEMAKE }, '', null), null);
  assert.equal(ff.resolveRepoKind({ project: DEMAKE }, 'GT wwr-1'), null);
});

test('T1 legacy aliases and the claude-config fence are unchanged with the repo map passed', () => {
  assert.equal(ff.resolveRepoKind({ project: 'WWR' }, '', null, REPOS), 'GT');
  assert.equal(ff.resolveRepoKind({ project: 'GravityTactics' }, '', null, REPOS), 'GT');
  assert.equal(ff.resolveRepoKind({ project: 'HoverboardHostile' }, '', null, REPOS), 'HoHo');
  assert.equal(ff.resolveRepoKind({ project: 'PokeCamp' }, 'GT lock', null, REPOS), 'Camp');
  assert.equal(ff.resolveRepoKind({ project: 'munder-difflin' }, '', null, REPOS), 'Camp');
  const fence = ['~/.claude/settings.json'];
  assert.equal(ff.resolveRepoKind({ project: 'PokeCamp', fence }, '', null, REPOS), null);
  assert.equal(ff.resolveRepoKind({ project: DEMAKE, fence }, '', null, REPOS), null, 'a fence card never gets a derived kind');
});

test('T1 a project missing from the repo map stays null, and never falls to text heuristics', () => {
  assert.equal(ff.resolveRepoKind({ project: 'Unregistered' }, 'Fixed enemy in GT Whenever We Rise', null, REPOS), null);
  assert.equal(ff.resolveRepoKind({ project: 'ChillSeekers' }, 'Fixed enemy in GT Whenever We Rise', null, REPOS), null);
});

test('T1 the split of the target test: ChillSeekers with GT text is null unregistered, its own key registered, never GT', () => {
  const text = 'Fixed enemy in GT Whenever We Rise';
  assert.equal(ff.resolveRepoKind({ project: 'ChillSeekers' }, text), null);
  const kind = ff.resolveRepoKind({ project: 'ChillSeekers' }, text, null, { ...REPOS, ChillSeekers: '/r/cs' });
  assert.equal(kind, 'ChillSeekers');
  assert.notEqual(kind, 'GT');
});

test('T1c an unscoped card keeps the text fallback and never reaches a derived kind from text alone', () => {
  assert.equal(ff.resolveRepoKind({ title: 'tidy the GT notes' }, 'GT notes tidied', null, REPOS), 'GT');
  assert.equal(ff.resolveRepoKind({ title: 'tidy HoHo' }, 'hoho-3', null, REPOS), 'HoHo');
  assert.equal(ff.resolveRepoKind({ title: 'ChillSeekersDemake fix' }, 'ChillSeekersDemake work, piplup/demake-1', 'piplup/demake-1', REPOS), null);
});

test('T1d card.project is matched to the repo key by norm (case, spaces, dashes)', () => {
  assert.equal(ff.resolveRepoKind({ project: 'chill-seekers demake' }, '', null, REPOS), DEMAKE);
  assert.equal(ff.resolveRepoKind({ project: 'CHILLSEEKERSDEMAKE' }, '', null, REPOS), DEMAKE);
});

// ─── T2: mergeProjects ───────────────────────────────────────────────────────

const FIXTURE = [
  { name: 'WWR', repo: '/repos/gt', base: 'master' },
  { name: 'HoverboardHostile', repo: '/repos/hoho', base: 'main' },
  { name: 'PokeCamp', repo: '/repos/camp', base: 'lime/local' },
  { name: DEMAKE, repo: '/repos/demake', base: 'main' },
  { name: 'Studio', repo: null }
];

test('T2 mergeProjects keys legacy kinds and derived project names, with each base; null repos are absent', (t) => {
  const hiveRoot = path.join(tempDir(t, 'md-1240-hive-'), 'hive');
  writeProjects(hiveRoot, FIXTURE);
  assert.equal(typeof wp.mergeProjects, 'function', 'workspacePaths exports mergeProjects');
  const m = wp.mergeProjects(hiveRoot);
  assert.deepEqual(m.repos, { GT: '/repos/gt', HoHo: '/repos/hoho', Camp: '/repos/camp', [DEMAKE]: '/repos/demake' });
  assert.equal(m.bases.GT, 'master');
  assert.equal(m.bases.HoHo, 'main');
  assert.equal(m.bases.Camp, 'lime/local');
  assert.equal(m.bases[DEMAKE], 'main');
  assert.ok(!('Studio' in m.repos));
  assert.deepEqual(m.problems, []);
});

test('T2 mergeRepos still returns exactly the three legacy keys', (t) => {
  const hiveRoot = path.join(tempDir(t, 'md-1240-hive-'), 'hive');
  writeProjects(hiveRoot, FIXTURE);
  assert.deepEqual(wp.mergeRepos(hiveRoot), { GT: '/repos/gt', HoHo: '/repos/hoho', Camp: '/repos/camp' });
});

test('T2 mergeProjects with no hive or no projects.json has no repos', (t) => {
  assert.equal(typeof wp.mergeProjects, 'function');
  const none = wp.mergeProjects(null);
  assert.equal(Object.keys(none.repos).filter((k) => none.repos[k]).length, 0);
  const empty = wp.mergeProjects(path.join(tempDir(t, 'md-1240-hive-'), 'hive'));
  assert.equal(Object.keys(empty.repos).filter((k) => empty.repos[k]).length, 0);
});

test('T2 an entry with no base string gets no base key', (t) => {
  const hiveRoot = path.join(tempDir(t, 'md-1240-hive-'), 'hive');
  writeProjects(hiveRoot, [{ name: 'WWR', repo: '/repos/gt', base: 'master' }, { name: DEMAKE, repo: '/repos/demake' }]);
  const m = wp.mergeProjects(hiveRoot);
  assert.equal(m.repos[DEMAKE], '/repos/demake');
  assert.ok(!m.bases[DEMAKE], 'no base in projects.json means no base here');
});

// ─── T1e / T1f / T1g: refused entries ────────────────────────────────────────

test('T1e non-legacy entries named like a legacy kind or alias are refused; legacy routing unchanged', (t) => {
  const hiveRoot = path.join(tempDir(t, 'md-1240-hive-'), 'hive');
  writeProjects(hiveRoot, [
    { name: 'WWR', repo: '/repos/gt', base: 'master' },
    { name: 'PokeCamp', repo: '/repos/camp', base: 'lime/local' },
    { name: 'GT', repo: '/repos/other-gt', base: 'main' },
    { name: 'camp', repo: '/repos/other-camp', base: 'main' },
    { name: 'WheneverWeRise', repo: '/repos/other-wwr', base: 'main' },
    { name: DEMAKE, repo: '/repos/demake', base: 'main' }
  ]);
  const m = wp.mergeProjects(hiveRoot);
  assert.equal(m.repos.GT, '/repos/gt', 'the legacy entry keeps its repo');
  assert.equal(m.repos.Camp, '/repos/camp');
  assert.equal(m.bases.GT, 'master');
  for (const repo of ['/repos/other-gt', '/repos/other-camp', '/repos/other-wwr']) assert.ok(!Object.values(m.repos).includes(repo), repo + ' is refused');
  assert.ok(!('camp' in m.repos) && !('WheneverWeRise' in m.repos));
  assert.equal(m.repos[DEMAKE], '/repos/demake');
  const problems = m.problems.join('\n');
  for (const name of ['GT', 'camp', 'WheneverWeRise']) assert.ok(problems.includes(name), 'problems name ' + name + ': ' + problems);
  // the refused names resolve through the legacy aliases exactly as before
  assert.equal(ff.resolveRepoKind({ project: 'GT' }, '', null, m.repos), 'GT');
  assert.equal(ff.resolveRepoKind({ project: 'camp' }, '', null, m.repos), 'Camp');
});

test('T1f two entries with the same normalised name are both refused and named in problems', (t) => {
  const hiveRoot = path.join(tempDir(t, 'md-1240-hive-'), 'hive');
  writeProjects(hiveRoot, [
    { name: 'WWR', repo: '/repos/gt', base: 'master' },
    { name: 'Dup One', repo: '/repos/dup-a', base: 'main' },
    { name: 'dup-one', repo: '/repos/dup-b', base: 'main' },
    { name: DEMAKE, repo: '/repos/demake', base: 'main' }
  ]);
  const m = wp.mergeProjects(hiveRoot);
  assert.ok(!('Dup One' in m.repos) && !('dup-one' in m.repos), 'neither duplicate is a key');
  assert.ok(!('Dup One' in m.bases) && !('dup-one' in m.bases));
  assert.equal(m.repos[DEMAKE], '/repos/demake', 'an unrelated entry is unaffected');
  const problems = m.problems.join('\n');
  assert.match(problems, /Dup One/);
  assert.match(problems, /dup-one/);
  assert.equal(ff.resolveRepoKind({ project: 'Dup One' }, '', null, m.repos), null, 'a card on a refused project gets no kind');
  assert.equal(ff.resolveRepoKind({ project: 'dup-one' }, 'GT wwr-1', null, m.repos), null);
});

test('T1g a derived entry sharing the legacy repo path is refused; a derived pair sharing a path are both refused', (t) => {
  const hiveRoot = path.join(tempDir(t, 'md-1240-hive-'), 'hive');
  writeProjects(hiveRoot, [
    { name: 'WWR', repo: '/repos/gt', base: 'master' },
    { name: 'Shadow', repo: '/repos/gt', base: 'main' },
    { name: 'PairA', repo: '/repos/pair', base: 'main' },
    { name: 'PairB', repo: '/repos/pair', base: 'main' },
    { name: DEMAKE, repo: '/repos/demake', base: 'main' }
  ]);
  const m = wp.mergeProjects(hiveRoot);
  assert.equal(m.repos.GT, '/repos/gt', 'legacy keeps its repo');
  for (const k of ['Shadow', 'PairA', 'PairB']) assert.ok(!(k in m.repos) && !(k in m.bases), k + ' is refused');
  assert.equal(m.repos[DEMAKE], '/repos/demake');
  const problems = m.problems.join('\n');
  for (const k of ['Shadow', 'PairA', 'PairB']) assert.ok(problems.includes(k), 'problems name ' + k);
  assert.equal(ff.resolveRepoKind({ project: 'Shadow' }, '', null, m.repos), null, 'never merged into the other project repo');
  assert.equal(ff.resolveRepoKind({ project: 'PairA' }, '', null, m.repos), null);
});

// ─── T3: targetBranch ────────────────────────────────────────────────────────

test('T3 targetBranch reads the project base, falls back to the legacy branch, and has none for a derived kind with no base', () => {
  assert.equal(ff.targetBranch(DEMAKE, { [DEMAKE]: 'main' }), 'main');
  assert.equal(ff.targetBranch(DEMAKE, { [DEMAKE]: 'trunk' }), 'trunk');
  assert.equal(ff.targetBranch('GT'), 'master');
  assert.equal(ff.targetBranch('HoHo'), 'main');
  assert.equal(ff.targetBranch('Camp'), 'lime/local');
  assert.equal(ff.targetBranch('GT', {}), 'master');
  assert.equal(ff.targetBranch('Camp', { Camp: 'other' }), 'other', 'a given base outranks the legacy branch');
  assert.ok(!ff.targetBranch(DEMAKE), 'a derived kind with no base has none');
  assert.ok(!ff.targetBranch(DEMAKE, { GT: 'master' }), 'no base for the kind in the map');
});

// ─── Floors for the per-caller tests ─────────────────────────────────────────

const CARD_ID = 'task-20261213-demake1';
const BRANCH = 'piplup/' + CARD_ID;

/** A ChillSeekersDemake repo on main with BRANCH one commit ahead, a merged old branch and a commit naming the card. */
function demakeRepo(t) {
  const tmp = tempDir(t, 'md-1240-repo-');
  const repo = path.join(tmp, 'demake');
  git('init', '-q', '-b', 'main', repo);
  commit(repo, 'base.txt', 'base');
  commit(repo, 'landed.txt', 'landed', CARD_ID + ': landed work');
  const landed = git('-C', repo, 'rev-parse', 'HEAD');
  git('-C', repo, 'branch', BRANCH + '-old', 'main');
  git('-C', repo, 'branch', BRANCH, 'main');
  const wt = path.join(tmp, 'wt');
  git('-C', repo, 'worktree', 'add', '-q', wt, BRANCH);
  commit(wt, 'src/feature.txt', 'feature', CARD_ID + ': feature');
  const gt = path.join(tmp, 'gt');
  git('init', '-q', '-b', 'master', gt);
  commit(gt, 'gt.txt', 'gt');
  return { tmp, repo, wt, landed, tip: git('-C', wt, 'rev-parse', 'HEAD'), gt };
}

async function hiveOver(t, entries) {
  const home = tempDir(t, 'md-1240-home-');
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'piplup', name: 'Piplup', provider: 'claude', cwd: home });
  writeProjects(hive.root(), entries);
  return { home, hive };
}

const demakeCard = (over = {}) => ({
  id: CARD_ID, title: 'Demake: add feature', assignee: 'piplup', status: 'doing', project: DEMAKE, branch: BRANCH, kind: 'code',
  steps: [{ title: 'work', kind: 'code' }], brief: 'b', description: 'd', notes: '', result: '', dependsOn: [], createdAt: '2026-12-13T09:00:00Z', ...over
});
const logRows = async (hive) => {
  await hive.flushWrites();
  const f = path.join(hive.root(), 'log.jsonl');
  return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
};

// ─── T1b: hiveReview ─────────────────────────────────────────────────────────

test('T1b reviewMergeInfo gives a derived-kind card its repo, branch, head and base target (not an empty "no code" review)', async (t) => {
  const { repo, tip, gt } = demakeRepo(t);
  const { hive } = await hiveOver(t, [{ name: 'WWR', repo: gt, base: 'master' }, { name: DEMAKE, repo, base: 'main' }]);
  const card = demakeCard();
  hive.writeTasks([card]);
  const info = hive.reviewMergeInfo(card, { from: 'piplup', subject: CARD_ID + ' done', body: 'Branch: ' + BRANCH });
  assert.equal(info.repo, repo);
  assert.equal(info.branch, BRANCH);
  assert.equal(info.target, 'main');
  assert.equal(info.head, tip);
});

test('T1b doneNamesUnmergedBranch finds the unmerged branch of a derived-kind card against its base, and none once merged', async (t) => {
  const { repo, tip, gt } = demakeRepo(t);
  const { hive } = await hiveOver(t, [{ name: 'WWR', repo: gt, base: 'master' }, { name: DEMAKE, repo, base: 'main' }]);
  const card = demakeCard();
  hive.writeTasks([card]);
  const rc = { id: 'review-1', kind: 'review', status: 'doing', review: { done: { from: 'piplup', subject: CARD_ID + ' done', body: 'Branch: ' + BRANCH } } };
  assert.deepEqual(hive.doneNamesUnmergedBranch(card, rc), { repo, branch: BRANCH, head: tip, target: 'main' });
  const merged = { ...rc, review: { done: { from: 'piplup', subject: CARD_ID + ' done', body: 'Branch: ' + BRANCH + '-old' } } };
  assert.equal(hive.doneNamesUnmergedBranch(card, merged), undefined, 'a branch already on main is not unmerged');
});

test('T1b a card on a refused project gets no review merge info (never the other project repo)', async (t) => {
  const { repo, gt } = demakeRepo(t);
  const { hive } = await hiveOver(t, [{ name: 'WWR', repo: gt, base: 'master' }, { name: 'Shadow', repo: gt, base: 'main' }, { name: DEMAKE, repo, base: 'main' }]);
  const card = demakeCard({ project: 'Shadow', branch: 'piplup/nope' });
  hive.writeTasks([card]);
  const info = hive.reviewMergeInfo(card, { from: 'piplup', subject: 'x', body: 'Branch: piplup/nope' });
  assert.notEqual(info.repo, gt);
  assert.equal(info.branch, undefined);
});

const landedDone = (sha) => ({ from: 'piplup', to: 'boss', act: 'done', cardId: CARD_ID, subject: CARD_ID + ' done', body: 'landed at ' + sha });

describe(`T1h demake card, done "landed at <sha>", sha on demake main and commit names card -> merge:false + done-landed log; sha not on main -> card unchanged; refused entry -> unchanged`, () => {
// ─── T1h: hiveDoneGates.markLandedDone ───────────────────────────────────────


test('T1h a derived-kind card whose done says landed at a sha on its base naming the card gets merge:false and a done-landed row', async (t) => {
  const { repo, landed, gt } = demakeRepo(t);
  const { hive } = await hiveOver(t, [{ name: 'WWR', repo: gt, base: 'master' }, { name: DEMAKE, repo, base: 'main' }]);
  hive.writeTasks([demakeCard()]);
  hive.markLandedDone(landedDone(landed.slice(0, 12)), Date.now());
  const after = hive.readLedger().find((c) => c.id === CARD_ID);
  assert.equal(after.merge, false);
  assert.ok((await logRows(hive)).some((r) => r.kind === 'done-landed' && r.id === CARD_ID));
});

test('T1h a sha that is not on the derived base changes nothing', async (t) => {
  const { repo, tip, gt } = demakeRepo(t);
  const { hive } = await hiveOver(t, [{ name: 'WWR', repo: gt, base: 'master' }, { name: DEMAKE, repo, base: 'main' }]);
  hive.writeTasks([demakeCard()]);
  hive.markLandedDone(landedDone(tip.slice(0, 12)), Date.now());
  assert.notEqual(hive.readLedger().find((c) => c.id === CARD_ID).merge, false);
  assert.ok(!(await logRows(hive)).some((r) => r.kind === 'done-landed'));
});

test('T1h a card on a refused project is left unchanged', async (t) => {
  const { repo, landed, gt } = demakeRepo(t);
  const { hive } = await hiveOver(t, [{ name: 'WWR', repo: gt, base: 'master' }, { name: 'Shadow', repo, base: 'main' }, { name: 'Shadow2', repo, base: 'main' }]);
  hive.writeTasks([demakeCard({ project: 'Shadow' })]);
  hive.markLandedDone(landedDone(landed.slice(0, 12)), Date.now());
  assert.notEqual(hive.readLedger().find((c) => c.id === CARD_ID).merge, false);
});
});

describe(`T1i demake card -> {demake repo, 'main'} from live projects.json; refused entry -> falls back to reviewPassed repo/target, never another project's repo (superseded by Boss 12:25 CST: refuses, never the stale repo)`, () => {
// ─── T1i: hivePool.passedReviewTarget ────────────────────────────────────────

test('T1i passedReviewTarget gives a derived-kind card the live projects.json repo and base', async (t) => {
  const { repo, gt } = demakeRepo(t);
  const { hive } = await hiveOver(t, [{ name: 'WWR', repo: gt, base: 'master' }, { name: DEMAKE, repo, base: 'main' }]);
  const card = demakeCard({ reviewPassed: { repo: '/old/repo', branch: BRANCH, target: 'old-target', head: 'a'.repeat(40) } });
  assert.deepEqual(hive.passedReviewTarget(card), { repo, target: 'main' });
});

test('T1i a legacy card still gets its legacy repo and target (pinned deps)', async (t) => {
  const { repo, gt } = demakeRepo(t);
  const { hive } = await hiveOver(t, [{ name: 'WWR', repo: gt, base: 'master' }, { name: DEMAKE, repo, base: 'main' }]);
  hive.setFfMergeDeps({ repos: { GT: gt, HoHo: '', Camp: '' } });
  assert.deepEqual(hive.passedReviewTarget(demakeCard({ project: 'WWR' })), { repo: gt, target: 'master' });
});

test('T1i a card on a refused project never falls back to the stored reviewPassed repo or target', async (t) => {
  const { repo, gt } = demakeRepo(t);
  const { hive } = await hiveOver(t, [{ name: 'WWR', repo: gt, base: 'master' }, { name: 'Shadow', repo: gt, base: 'main' }, { name: DEMAKE, repo, base: 'main' }]);
  const card = demakeCard({ project: 'Shadow', reviewPassed: { repo: '/reviewed/repo', branch: BRANCH, target: 'reviewed-target', head: 'a'.repeat(40) } });
  const r = hive.passedReviewTarget(card);
  assert.ok(!r || !r.target, 'refuses: no target, got ' + JSON.stringify(r));
  assert.notEqual(r && r.repo, '/reviewed/repo', 'never the stale repo');
  assert.notEqual(r && r.repo, gt, 'never another project repo');
});

test('T1i an entry whose repo was edited after review is not answered with the stale reviewPassed repo', async (t) => {
  const { repo, gt } = demakeRepo(t);
  const { hive } = await hiveOver(t, [{ name: 'WWR', repo: gt, base: 'master' }, { name: DEMAKE, repo, base: 'main' }]);
  const card = demakeCard({ reviewPassed: { repo: '/old/repo', branch: BRANCH, target: 'main', head: 'a'.repeat(40) } });
  const r = hive.passedReviewTarget(card);
  assert.notEqual(r && r.repo, '/old/repo');
  assert.ok(!r || !r.repo || r.repo === repo, 're-derived from live config or refused: ' + JSON.stringify(r));
});

test('T1i an entry whose base was edited after review is not answered with the stale reviewPassed target', async (t) => {
  const { repo, gt } = demakeRepo(t);
  const { hive } = await hiveOver(t, [{ name: 'WWR', repo: gt, base: 'master' }, { name: DEMAKE, repo, base: 'trunk' }]);
  const card = demakeCard({ reviewPassed: { repo, branch: BRANCH, target: 'main', head: 'a'.repeat(40) } });
  const r = hive.passedReviewTarget(card);
  assert.ok(!r || r.target !== 'main', 'not the stale target: ' + JSON.stringify(r));
  assert.ok(!r || !r.target || r.target === 'trunk', 're-derived or refused: ' + JSON.stringify(r));
});

test('T1i an entry removed after review is not answered with the stale reviewPassed repo or target', async (t) => {
  const { repo, gt } = demakeRepo(t);
  const { hive } = await hiveOver(t, [{ name: 'WWR', repo: gt, base: 'master' }]);
  const card = demakeCard({ reviewPassed: { repo, branch: BRANCH, target: 'main', head: 'a'.repeat(40) } });
  const r = hive.passedReviewTarget(card);
  assert.ok(!r || (!r.target && r.repo !== repo), 'refuses: ' + JSON.stringify(r));
});
});

// ─── T1m: a derived entry with a repo and no base ────────────────────────────

const noBase = (repo, gt) => [{ name: 'WWR', repo: gt, base: 'master' }, { name: DEMAKE, repo }];

test('T1m markLandedDone leaves a card on a base-less entry unchanged', async (t) => {
  const { repo, landed, gt } = demakeRepo(t);
  const { hive } = await hiveOver(t, noBase(repo, gt));
  hive.writeTasks([demakeCard()]);
  hive.markLandedDone(landedDone(landed.slice(0, 12)), Date.now());
  assert.notEqual(hive.readLedger().find((c) => c.id === CARD_ID).merge, false);
  assert.ok(!(await logRows(hive)).some((r) => r.kind === 'done-landed'));
});

test('T1m passedReviewTarget refuses a base-less entry: no target, no guessed branch, no stale repo', async (t) => {
  const { repo, gt } = demakeRepo(t);
  const { hive } = await hiveOver(t, noBase(repo, gt));
  const card = demakeCard({ reviewPassed: { repo: '/reviewed/repo', branch: BRANCH, target: 'reviewed-target', head: 'a'.repeat(40) } });
  const r = hive.passedReviewTarget(card);
  assert.ok(!r || !r.target, 'no target: ' + JSON.stringify(r));
  assert.notEqual(r && r.repo, '/reviewed/repo');
});

test('T1m triageSmallDone returns a reason naming the missing base and does not run triage', async (t) => {
  const { repo, gt } = demakeRepo(t);
  const { hive } = await hiveOver(t, noBase(repo, gt));
  const lead = demakeCard();
  hive.writeTasks([lead]);
  const msg = { from: 'piplup', to: 'boss', act: 'done', cardId: CARD_ID, subject: CARD_ID + ' done', body: 'Branch: ' + BRANCH };
  const out = await hive.triageSmallDone(msg, lead, [lead]);
  assert.match(String(out), /base/i);
  assert.ok(!(await logRows(hive)).some((r) => r.kind === 'small-triage'), 'triage did not run');
});

test('T1m looseEnds never reports a branch merged against a guessed base for a base-less entry', (t) => {
  const { repo, gt } = demakeRepo(t);
  const hiveRoot = path.join(tempDir(t, 'md-1240-hive-'), 'hive');
  writeProjects(hiveRoot, noBase(repo, gt));
  const ends = looseEnds({ id: CARD_ID }, { hiveRoot });
  assert.ok(!ends.branches.some((b) => b.repo === repo && b.merged === true), JSON.stringify(ends.branches));
});

describe(`T1j demake small-batch lead -> repo resolves, target main, triage runs; refused entry -> returns 'the repo of the batch could not be resolved'`, () => {
// ─── T1j: hiveAutoMerge.triageSmallDone ──────────────────────────────────────

test('T1j a derived-kind small-batch lead resolves its repo, so triage runs instead of "could not be resolved"', async (t) => {
  const { repo, gt } = demakeRepo(t);
  const { hive } = await hiveOver(t, [{ name: 'WWR', repo: gt, base: 'master' }, { name: DEMAKE, repo, base: 'main' }]);
  const lead = demakeCard();
  hive.writeTasks([lead]);
  const msg = { from: 'piplup', to: 'boss', act: 'done', cardId: CARD_ID, subject: CARD_ID + ' done', body: 'Branch: ' + BRANCH };
  let out;
  try { out = await hive.triageSmallDone(msg, lead, [lead]); } catch (e) { out = 'threw after resolving: ' + e.message; }
  assert.doesNotMatch(String(out), /repo of the batch could not be resolved/);
});

test('T1j a lead on a refused project returns the repo-could-not-be-resolved reason', async (t) => {
  const { repo, gt } = demakeRepo(t);
  const { hive } = await hiveOver(t, [{ name: 'WWR', repo: gt, base: 'master' }, { name: 'Shadow', repo: gt, base: 'main' }, { name: DEMAKE, repo, base: 'main' }]);
  const lead = demakeCard({ project: 'Shadow' });
  hive.writeTasks([lead]);
  const msg = { from: 'piplup', to: 'boss', act: 'done', cardId: CARD_ID, subject: CARD_ID + ' done', body: 'Branch: ' + BRANCH };
  assert.match(String(await hive.triageSmallDone(msg, lead, [lead])), /repo of the batch could not be resolved/);
});
});

describe(`T1k demake card with unmerged demake branch -> branches has {demake repo, branch, merged:false} checked against main; T1l refused entries (named 'GT', duplicate norm name, path shared with legacy GT) -> refused repo not scanned under the derived name, legacy GT repo listed once under GT, no duplicate rows`, () => {
// ─── T1k / T1l: dismissAsk.looseEnds ─────────────────────────────────────────

test('T1k looseEnds lists a derived-kind card branch against the project base, merged or not', (t) => {
  const { repo, tip, gt } = demakeRepo(t);
  const hiveRoot = path.join(tempDir(t, 'md-1240-hive-'), 'hive');
  writeProjects(hiveRoot, [{ name: 'WWR', repo: gt, base: 'master' }, { name: DEMAKE, repo, base: 'main' }]);
  const ends = looseEnds({ id: CARD_ID }, { hiveRoot });
  const rows = ends.branches.map((b) => [b.repo, b.branch, b.merged]);
  sameMembers(rows.map(String), [[repo, BRANCH, false], [repo, BRANCH + '-old', true]].map(String));
  assert.ok(tip);
});

test('T1l refused entries are not scanned under a derived name; the legacy repo is listed once, with no duplicate rows', (t) => {
  const { repo, gt } = demakeRepo(t);
  git('-C', gt, 'branch', 'w1/' + CARD_ID, 'master');
  const hiveRoot = path.join(tempDir(t, 'md-1240-hive-'), 'hive');
  writeProjects(hiveRoot, [
    { name: 'WWR', repo: gt, base: 'master' },
    { name: 'GT', repo: repo, base: 'main' },
    { name: 'Shadow', repo: gt, base: 'main' },
    { name: 'Dup One', repo, base: 'main' },
    { name: 'dup-one', repo, base: 'main' },
    { name: DEMAKE, repo, base: 'main' }
  ]);
  const ends = looseEnds({ id: CARD_ID }, { hiveRoot });
  const rows = ends.branches.map((b) => b.repo + '|' + b.branch);
  assert.equal(new Set(rows).size, rows.length, 'no duplicate rows: ' + rows.join(', '));
  assert.equal(rows.filter((r) => r === gt + '|w1/' + CARD_ID).length, 1, 'the legacy GT repo is listed once');
  assert.ok(rows.includes(repo + '|' + BRANCH), 'the valid derived project is still scanned');
});
});

