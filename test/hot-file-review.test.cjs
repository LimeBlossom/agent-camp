'use strict';

// Weekly hot file check (card camp-weekly-hot-file-check): the ranking, the pick, the saved state and the read-only review card.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { memoryHive } = require('../test-support/memory-hive.cjs');
require('../test-support/fixture-identity.cjs');

// Loaded per test so each path fails on its own while the module is missing.
const hot = () => loadTs('src/main/hotFileReview.ts');
const { finishCard } = loadTs('src/main/workerTools.ts');
const { poolWorkError, queuedPoolCard } = loadTs('src/shared/poolCard.ts');
const { asyncGit } = loadTs('src/main/gateConflict.ts');
const { recordStart } = loadTs('src/main/readOnlyCheckouts.ts');
const { HiveManager } = loadTs('src/main/hive.ts');

const at = (y, m, d) => new Date(y, m - 1, d, 10, 0, 0).getTime();
// Mondays after the 2026-12-23 seed date; NINE_WEEKS is past the 8 week rest.
const WEEK1 = at(2027, 1, 11);
const WEEK2 = at(2027, 1, 18);
const NINE_WEEKS = at(2027, 3, 15);
const FIXED = '2027-01-05';
const HOT = 'src/main/hot.ts';

function tmp(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => rmTree(dir));
  return dir;
}

function git(cwd, args, date) {
  const env = date ? { ...process.env, GIT_AUTHOR_DATE: date + 'T12:00:00', GIT_COMMITTER_DATE: date + 'T12:00:00' } : process.env;
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env });
  if (r.status !== 0) throw new Error('git ' + args.join(' ') + ' failed: ' + (r.stderr || r.stdout));
  return r.stdout.trim();
}

let edits = 0;
function commit(repo, files, subject, date = FIXED) {
  for (const f of files) {
    fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true });
    fs.appendFileSync(path.join(repo, f), 'edit ' + ++edits + '\n');
  }
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', subject], date);
}
const fixes = (repo, file, n, date, word = 'fix') => {
  for (let i = 0; i < n; i++) commit(repo, [file], word + ': ' + path.basename(file) + ' ' + ++edits, date);
};

function makeRepo(t, branch) {
  const repo = tmp(t, 'hot-repo-');
  git(repo, ['init', '-q', '-b', branch]);
  commit(repo, ['README.md'], 'base', '2026-11-01');
  return repo;
}

function memoryLedger() {
  const ledger = {
    cards: [],
    archive: {},
    tasks: () => ({ tasks: ledger.cards }),
    addTask: (card, refused) => {
      if (ledger.cards.some((c) => c.id === card.id)) { refused?.('a card with id ' + card.id + ' already exists'); return false; }
      ledger.cards.push(structuredClone(card));
      return true;
    },
    archivedCard: (id) => ledger.archive[id]
  };
  return ledger;
}

/** One Camp repo (and optionally a WWR one), a ledger, a state file and recorded informs. */
function rig(t, opts = {}) {
  const camp = makeRepo(t, 'lime/local');
  const statePath = path.join(tmp(t, 'hot-state-'), 'hot-file-review.json');
  const ledger = memoryLedger();
  const informs = [];
  const logs = [];
  const gitCalls = [];
  const r = {
    camp, statePath, ledger, informs, logs, gitCalls,
    settings: opts.settings,
    repos: [{ project: 'PokeCamp', path: camp, ref: 'refs/heads/lime/local' }],
    git: (cwd, args, input) => { gitCalls.push(args); return asyncGit(cwd, args, input); },
    fs: {
      read: (p) => fs.readFileSync(p, 'utf8'),
      write: (p, data) => fs.writeFileSync(p, data),
      rename: (from, to) => fs.renameSync(from, to)
    },
    hive: ledger,
    run: (now) => hot().runHotFileReview({
      now: () => now, settings: r.settings, repos: r.repos, git: r.git, statePath: r.statePath, fs: r.fs, hive: r.hive,
      informBoss: (subject, body) => informs.push({ subject, body }),
      log: (row) => logs.push(row)
    }),
    state: (project = 'PokeCamp') => JSON.parse(fs.readFileSync(statePath, 'utf8')).projects[project],
    files: () => ledger.cards.map((c) => c.hotFile.file).sort()
  };
  return r;
}

/** n files with six fixes each, most fixes first: src/main/f1.ts, f2.ts, ... */
function hotFiles(repo, n) {
  const files = [];
  for (let i = 1; i <= n; i++) {
    const file = 'src/main/f' + i + '.ts';
    fixes(repo, file, 5 + n - i);
    files.push(file);
  }
  return files;
}

const finishedReview = (card, when) => ({ ...card, status: 'done', hotFile: { ...card.hotFile, reportedAt: new Date(when).toISOString() } });

test('first beat records the slot and the seed and files nothing', async (t) => {
  const r = rig(t);
  fixes(r.camp, HOT, 8, '2026-12-01');
  await r.run(WEEK1);
  assert.equal(r.ledger.cards.length, 0);
  assert.ok(r.state().lastSlot);
  assert.equal(Object.keys(r.state().reviewed).length, 27);
  assert.ok(Object.keys(r.state().reviewed).every((f) => /^src\/.*\.(ts|tsx|cjs|js)$/.test(f)));
});

test('the seed holds the 23 WWR files reviewed on 2026-12-23', async (t) => {
  const r = rig(t);
  const wwr = makeRepo(t, 'master');
  r.repos.push({ project: 'WWR', path: wwr, ref: 'refs/heads/master' });
  await r.run(WEEK1);
  const names = Object.keys(r.state('WWR').reviewed);
  assert.equal(names.length, 23);
  assert.ok(names.every((f) => /^(Core|Assets\/_Project\/Scripts)\/.*\.cs$/.test(f)));
});

test('a corrupt state file is set aside and logged, a new one written', async (t) => {
  const r = rig(t);
  fs.writeFileSync(r.statePath, '{not json');
  await r.run(WEEK1);
  const aside = fs.readdirSync(path.dirname(r.statePath)).filter((f) => /^hot-file-review\.corrupt-\d+\.json$/.test(f));
  assert.equal(aside.length, 1);
  assert.ok(r.logs.length > 0);
  assert.ok(r.state().lastSlot);
});

test('a read error leaves the file untouched and the next beat retries', async (t) => {
  const r = rig(t);
  fixes(r.camp, HOT, 6);
  const before = JSON.stringify({ projects: {} });
  fs.writeFileSync(r.statePath, before);
  const read = r.fs.read;
  r.fs.read = () => { throw Object.assign(new Error('EIO'), { code: 'EIO' }); };
  await r.run(WEEK1);
  assert.equal(fs.readFileSync(r.statePath, 'utf8'), before);
  assert.equal(r.ledger.cards.length, 0);
  r.fs.read = read;
  await r.run(WEEK1);
  assert.deepEqual(r.files(), [HOT]);
});

test('a slot already run files nothing, and a missed slot runs once', async (t) => {
  const r = rig(t);
  await r.run(WEEK1);
  const first = r.state().lastSlot;
  fixes(r.camp, HOT, 6, '2027-01-12');
  const calls = r.gitCalls.length;
  await r.run(WEEK1 + 3600_000);
  assert.equal(r.ledger.cards.length, 0);
  assert.equal(r.gitCalls.length, calls);
  // Camp was closed for three due days.
  await r.run(at(2027, 2, 3));
  assert.deepEqual(r.files(), [HOT]);
  assert.notEqual(r.state().lastSlot, first);
  await r.run(at(2027, 2, 4));
  assert.equal(r.ledger.cards.length, 1);
});

test('a changed day does not run a project twice in one week', async (t) => {
  const r = rig(t);
  await r.run(WEEK1);
  const first = r.state().lastSlot;
  fixes(r.camp, HOT, 6, '2027-01-12');
  // Monday's run is done; Wednesday 2027-01-13 is now the due day.
  r.settings = { day: 3 };
  const calls = r.gitCalls.length;
  await r.run(at(2027, 1, 13));
  assert.equal(r.gitCalls.length, calls);
  assert.equal(r.state().lastSlot, first);
  await r.run(at(2027, 1, 20));
  assert.deepEqual(r.files(), [HOT]);
});

test('disabled review calls no git and files no card', async (t) => {
  const r = rig(t, { settings: { enabled: false } });
  fixes(r.camp, HOT, 6);
  await r.run(WEEK1);
  assert.equal(r.gitCalls.length, 0);
  assert.equal(r.ledger.cards.length, 0);
});

test('a bad setting falls back to its own default', () => {
  const { normalizeHotFileReview } = hot();
  const defaults = { enabled: true, day: 1, lookbackMonths: 4, perProject: 3, minFixCommits: 5, restWeeks: 8 };
  assert.deepEqual(normalizeHotFileReview(undefined), defaults);
  assert.deepEqual(normalizeHotFileReview({ enabled: 'no', day: 9, lookbackMonths: 0, perProject: -1, minFixCommits: 2.5, restWeeks: 'x' }), defaults);
  assert.deepEqual(normalizeHotFileReview({ perProject: 1, day: 'x' }), { ...defaults, perProject: 1 });
  assert.deepEqual(normalizeHotFileReview({ enabled: false, day: 5 }), { ...defaults, enabled: false, day: 5 });
});

test('the ranking counts fixes and applies every skip rule', async (t) => {
  const r = rig(t);
  const wwr = makeRepo(t, 'master');
  r.repos.push({ project: 'WWR', path: wwr, ref: 'refs/heads/master' });
  r.settings = { minFixCommits: 30 };
  fixes(r.camp, HOT, 2, '2026-12-10');
  const words = ['fix', 'bug', 'crash', 'wrong', 'stuck', 'regress', 'missing', 'leak', 'race', 'hang', 'no longer'];
  for (const word of words) fixes(r.camp, HOT, 1, FIXED, word);
  commit(r.camp, [HOT], 'add a debug trace and a fixture prefix');
  const skipped = ['src/tests/a.ts', 'src/a.test.ts', 'src/types.d.ts', 'src/Editor/a.ts', 'src/Generated/a.ts', 'src/docs/a.ts', 'src/a.ts.meta', 'scripts/a.cjs'];
  commit(r.camp, skipped, 'fix: skipped paths');
  commit(r.camp, [HOT, ...Array.from({ length: 40 }, (_, i) => 'src/wide/w' + i + '.ts')], 'fix: wide sweep');
  commit(wwr, ['Core/Rules.cs', 'Assets/_Project/Scripts/Claw.cs', 'Assets/Other/Skip.cs', 'Assets/_Project/Scripts/Editor/Tool.cs', 'Assets/_Project/Scripts/Claw.cs.meta'], 'fix: claws');
  await r.run(WEEK1);
  const ranked = r.state().ranking;
  assert.deepEqual(ranked.map((e) => e.file), [HOT]);
  assert.equal(ranked[0].fixes, words.length);
  assert.equal(ranked[0].commits, words.length + 3);
  assert.deepEqual(r.state('WWR').ranking.map((e) => e.file).sort(), ['Assets/_Project/Scripts/Claw.cs', 'Core/Rules.cs']);
});

test('only a C# Test or Tests suffix or a tests folder is a test file', async (t) => {
  const r = rig(t, { settings: { minFixCommits: 30 } });
  const wwr = makeRepo(t, 'master');
  r.repos.push({ project: 'WWR', path: wwr, ref: 'refs/heads/master' });
  const source = ['Core/Contest.cs', 'Core/Latest.cs', 'Core/Greatests.cs', 'Core/TestRig.cs'];
  const tests = ['Core/ClawTest.cs', 'Core/RulesTests.cs', 'Core/Tests/Helper.cs', 'Core/tests/Other.cs'];
  commit(wwr, [...source, ...tests], 'fix: claws');
  await r.run(WEEK1);
  assert.deepEqual(r.state('WWR').ranking.map((e) => e.file).sort(), [...source].sort());
});

test('a deleted file is not ranked', async (t) => {
  const r = rig(t);
  fixes(r.camp, HOT, 6);
  git(r.camp, ['rm', '-q', HOT]);
  git(r.camp, ['commit', '-q', '-m', 'remove'], FIXED);
  await r.run(WEEK1);
  assert.deepEqual(r.state().ranking, []);
  assert.equal(r.ledger.cards.length, 0);
});

test('when nothing passes, the run files no card and advances the slot', async (t) => {
  const r = rig(t);
  fixes(r.camp, HOT, 4);
  await r.run(WEEK1);
  assert.equal(r.ledger.cards.length, 0);
  assert.ok(r.state().lastSlot);
});

test('only the top files are filed as read-only cards with their history, and the filed card is claimable by the pool', async (t) => {
  const r = rig(t);
  const files = hotFiles(r.camp, 4);
  commit(r.camp, [files[0], 'src/shared/partner.ts'], 'fix: partner drift');
  await r.run(WEEK1);
  assert.deepEqual(r.files(), files.slice(0, 3));
  const card = r.ledger.cards.find((c) => c.hotFile.file === files[0]);
  assert.match(card.id, /^hot-file-\d{8}-/);
  assert.equal(card.title, 'Hot file review: ' + files[0]);
  assert.deepEqual(
    [card.project, card.assignment, card.status, card.priority, card.tests, card.merge, card.kind],
    ['PokeCamp', 'pool', 'todo', 'low', false, false, 'research']);
  assert.match(card.description, /refs\/heads\/lime\/local/);
  assert.match(card.description, /fix: partner drift/);
  assert.match(card.description, /src\/shared\/partner\.ts/);
  assert.match(card.description, /file:line/);
  assert.equal(poolWorkError(card), undefined);
  assert.equal(queuedPoolCard(card), true);
});

test('an open card blocks a second card, by hotFile or by the path in its text', async (t) => {
  const r = rig(t);
  const files = hotFiles(r.camp, 3);
  r.ledger.cards.push(
    { id: 'a', title: 'other', status: 'doing', hotFile: { file: files[0] } },
    { id: 'b', title: 'Split ' + files[1], status: 'todo' },
    { id: 'c', title: 'done long ago', description: files[2], status: 'done' });
  await r.run(WEEK1);
  assert.deepEqual(r.ledger.cards.slice(3).map((c) => c.hotFile.file), [files[2]]);
});

test('never reviewed files ignore fixes before the seed date', async (t) => {
  const r = rig(t);
  fixes(r.camp, HOT, 6, '2026-12-01');
  fixes(r.camp, HOT, 4);
  await r.run(WEEK1);
  assert.equal(r.ledger.cards.length, 0);
  assert.equal(r.state().ranking[0].fixes, 4);
});

test('done with a report: the file is reviewed as of filing and rests; a resting file is not picked despite new fixes; new fixes after the rest period pick the file again', async (t) => {
  const r = rig(t);
  fixes(r.camp, HOT, 6);
  await r.run(WEEK1);
  r.ledger.cards[0] = finishedReview(r.ledger.cards[0], WEEK1);
  fixes(r.camp, HOT, 6, '2027-01-12');
  await r.run(WEEK2);
  assert.equal(r.state().reviewed[HOT], WEEK1);
  assert.equal(r.ledger.cards.length, 1, 'a resting file is not picked despite new fixes');
  await r.run(NINE_WEEKS);
  assert.equal(r.ledger.cards.length, 2, 'new fixes after the rest period pick the file again');
});

test('old fixes before the last review do not pick a file', async (t) => {
  const r = rig(t);
  fixes(r.camp, HOT, 6);
  await r.run(WEEK1);
  r.ledger.cards[0] = finishedReview(r.ledger.cards[0], WEEK1);
  await r.run(WEEK2);
  await r.run(NINE_WEEKS);
  assert.equal(r.ledger.cards.length, 1);
});

test('the archived card still stamps reviewed', async (t) => {
  const r = rig(t);
  fixes(r.camp, HOT, 6);
  await r.run(WEEK1);
  const card = r.ledger.cards.pop();
  r.ledger.archive[card.id] = finishedReview(card, WEEK1);
  await r.run(WEEK2);
  assert.equal(r.state().reviewed[HOT], WEEK1);
  assert.equal(r.ledger.cards.length, 0);
});

async function dropped(t, drop) {
  const r = rig(t);
  fixes(r.camp, HOT, 6);
  await r.run(WEEK1);
  const first = r.ledger.cards[0].id;
  drop(r.ledger);
  await r.run(WEEK2);
  assert.equal(r.state().reviewed[HOT], undefined);
  assert.ok(r.ledger.cards.some((c) => c.id !== first && c.hotFile.file === HOT && c.status === 'todo'));
}

test('filed card done without a report: the file gets no stamp and can be picked again', (t) => dropped(t, (ledger) => { ledger.cards[0].status = 'done'; }));

test('filed card deleted: the file gets no stamp and can be picked again', (t) => dropped(t, (ledger) => { ledger.cards.length = 0; }));

test('after a failed plan write no card is filed, also on every retry, and the Boss is told once', async (t) => {
  const r = rig(t);
  fixes(r.camp, HOT, 6);
  r.fs.write = () => { throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }); };
  await r.run(WEEK1);
  await r.run(WEEK1 + 3600_000);
  assert.equal(r.ledger.cards.length, 0);
  assert.equal(r.informs.length, 1);
  await r.run(WEEK2);
  assert.equal(r.informs.length, 2);
});

/** Lets the plan be written, then fails every later write. */
function failAfterFirstWrite(r) {
  const write = r.fs.write;
  let n = 0;
  r.fs.write = (p, data) => { if (n++) throw new Error('crash'); write(p, data); };
  return () => { r.fs.write = write; };
}

test('after a failed final write the rerun picks and files no further files and records the planned cards in filed', async (t) => {
  const r = rig(t);
  const files = hotFiles(r.camp, 6);
  const heal = failAfterFirstWrite(r);
  await r.run(WEEK1);
  assert.equal(r.ledger.cards.length, 3);
  heal();
  await r.run(WEEK1 + 3600_000);
  assert.deepEqual(r.files(), files.slice(0, 3));
  assert.deepEqual(Object.keys(r.state().filed).sort(), files.slice(0, 3));
});

test('after a crash with some cards added, only the missing planned cards are added', async (t) => {
  const r = rig(t);
  const files = hotFiles(r.camp, 4);
  const add = r.ledger.addTask;
  r.hive = { ...r.ledger, addTask: (card, refused) => (r.ledger.cards.length ? (refused?.('ledger write failed'), false) : add(card, refused)) };
  await r.run(WEEK1);
  assert.equal(r.ledger.cards.length, 1);
  r.hive = r.ledger;
  fixes(r.camp, files[3], 20, '2027-01-11');
  await r.run(WEEK1 + 3600_000);
  assert.deepEqual(r.files(), files.slice(0, 3));
});

test('a refused add keeps lastSlot and plan, stamps nothing, and succeeds on retry', async (t) => {
  const r = rig(t);
  fixes(r.camp, HOT, 6);
  r.hive = { ...r.ledger, addTask: (card, refused) => { refused?.('ledger write failed'); return false; } };
  await r.run(WEEK1);
  assert.equal(r.state().lastSlot, undefined);
  assert.equal(r.state().reviewed[HOT], undefined);
  assert.equal(r.state().plan.picks[0].file, HOT);
  r.hive = r.ledger;
  await r.run(WEEK1 + 3600_000);
  assert.deepEqual(r.files(), [HOT]);
  assert.ok(r.state().lastSlot);
});

test('when an add returns true without writing the card the slot is not advanced', async (t) => {
  const r = rig(t);
  fixes(r.camp, HOT, 6);
  r.hive = { ...r.ledger, addTask: () => true };
  await r.run(WEEK1);
  assert.equal(r.state().lastSlot, undefined);
});

test('a plan from an older slot: it is closed out and only one new batch is filed', async (t) => {
  const r = rig(t);
  hotFiles(r.camp, 6);
  const heal = failAfterFirstWrite(r);
  await r.run(WEEK1);
  heal();
  await r.run(WEEK2);
  assert.equal(r.ledger.cards.length, 6);
  assert.equal(new Set(r.files()).size, 6);
  assert.equal(Object.keys(r.state().filed).length, 6);
});

async function alreadyOurs(t, archived) {
  const r = rig(t);
  fixes(r.camp, HOT, 6);
  const heal = failAfterFirstWrite(r);
  await r.run(WEEK1);
  heal();
  if (archived) { const card = r.ledger.cards.pop(); r.ledger.archive[card.id] = card; }
  const live = r.ledger.cards.length;
  await r.run(WEEK1 + 3600_000);
  assert.equal(r.ledger.cards.length, live);
  assert.ok(r.state().lastSlot);
  assert.ok(r.state().filed[HOT]);
}

test('a planned id already ours on the ledger is counted as filed and the slot advances', (t) => alreadyOurs(t, false));

test('a planned id already ours in the archive is counted as filed and the slot advances', (t) => alreadyOurs(t, true));

test('id held by another card: the pick is dropped, Boss informed, slot advances', async (t) => {
  const probe = rig(t);
  fixes(probe.camp, HOT, 6);
  await probe.run(WEEK1);
  const r = rig(t);
  fixes(r.camp, HOT, 6);
  r.ledger.cards.push({ id: probe.ledger.cards[0].id, title: 'unrelated', status: 'done' });
  await r.run(WEEK1);
  assert.equal(r.ledger.cards.length, 1);
  assert.equal(r.informs.length, 1);
  assert.ok(r.state().lastSlot);
  assert.equal(r.state().filed[HOT], undefined);
});

test('git fails for one repo: the other project files; the failed one retries; one Boss inform per slot, across restarts', async (t) => {
  const r = rig(t);
  fixes(r.camp, HOT, 6);
  r.repos.push({ project: 'WWR', path: path.join(r.camp, 'no-such-repo'), ref: 'refs/heads/master' });
  await r.run(WEEK1);
  // A new process: only the state file carries what was already said.
  await r.run(WEEK1 + 3600_000);
  assert.deepEqual(r.files(), [HOT]);
  assert.equal(r.informs.length, 1);
  assert.equal(r.state('WWR').lastSlot, undefined);
  assert.ok(r.state('WWR').failSlot);
  r.repos[1].path = makeRepo(t, 'master');
  await r.run(WEEK1 + 7200_000);
  assert.ok(r.state('WWR').lastSlot);
});

test('only the async git seam is used', async (t) => {
  const r = rig(t);
  fixes(r.camp, HOT, 6);
  r.git = async () => ({ status: 1, stdout: '', stderr: 'seam only' });
  await r.run(WEEK1);
  assert.equal(r.ledger.cards.length, 0);
  assert.doesNotMatch(fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'hotFileReview.ts'), 'utf8'), /execSync|execFileSync|spawnSync/);
});

test('Camp arms the hot file beat at boot', () => {
  const boot = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'mainBoot.ts'), 'utf8');
  assert.match(boot, /setInterval\(runHotFileReviewBeat,/);
});

// Closing the review card: the router, then finish_card.

async function hiveWithCard() {
  const mh = memoryHive();
  const { hive, home } = mh;
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  await hive.ensureAgent({ id: 'r1', name: 'Reviewer', provider: 'claude', cwd: home, role: 'Code Reviewer' });
  hive.stopRouter?.();
  hive.writeTasks([{ id: 'card-1', title: 'Hot file review: ' + HOT, assignee: 'w1', status: 'doing', kind: 'research', project: 'PokeCamp', hotFile: { file: HOT }, dependsOn: [], createdAt: '2027-01-11T00:00:00.000Z' }]);
  const agents = path.join(home, 'hive', 'agents');
  const send = (agent, name, msg) => {
    mh.store.mkdirp(path.join(agents, agent, 'outbox', '.sent'));
    mh.store.writeText(path.join(agents, agent, 'outbox', name), JSON.stringify(msg));
    if (msg.to !== 'harness') hive.drainOutboxes(agents);
  };
  const card = () => hive.ledgerTasks().find((c) => c.id === 'card-1');
  return { mh, hive, send, card };
}

test('a finish_card done on a hot file card closes with no merge and no review and sets reportedAt', async () => {
  const h = await hiveWithCard();
  h.send('w1', 'done-card-1.json', { to: 'boss', act: 'done', cardId: 'card-1', noRepo: true, subject: 'card-1 done', body: 'report' });
  assert.equal(h.card().merge, false);
  assert.ok(h.card().hotFile.reportedAt);
  assert.equal(h.hive.ledgerTasks().length, 1, 'no review card');
});

test('a Boss close of an unworked hot file card sets no reportedAt and stamps nothing', async (t) => {
  const h = await hiveWithCard();
  h.send('god', 'patch-card-1.json', { to: 'harness', act: 'task-patch', body: { id: 'card-1', status: 'done', tokens: { net: 'same', adds: 'none', removes: 'none', payer: 'worker', reason: 'none' } } });
  await h.hive.routeOnce();
  assert.equal(h.card().status, 'done');
  assert.equal(h.card().hotFile.reportedAt, undefined);
  const r = rig(t);
  r.hive = h.hive;
  fs.writeFileSync(r.statePath, JSON.stringify({ projects: { PokeCamp: { ranking: [], reviewed: {}, filed: { [HOT]: { cardId: 'card-1', at: WEEK1 } } } } }));
  await r.run(WEEK2);
  assert.equal(r.state().reviewed[HOT], undefined);
});

test('hotFile survives a reload and the card still closes', async (t) => {
  const h = await hiveWithCard();
  const reloaded = new HiveManager(() => h.mh.home);
  reloaded.setStore(h.mh.store);
  assert.deepEqual(reloaded.ledgerTasks().find((c) => c.id === 'card-1').hotFile, { file: HOT });
  const r = rig(t);
  r.hive = reloaded;
  fixes(r.camp, HOT, 6);
  await r.run(WEEK1);
  assert.equal(reloaded.ledgerTasks().length, 1, 'the reloaded card still covers its file');
  // The same fields read back from disk by finish_card.
  const res = await (await closeRig(t)).finish();
  assert.ok(!res.isError, res.content[0].text);
});

const AGENT = 'oshawott-test';
const CARD = 'hot-file-20270111-hot';
const fast = { timeoutMs: 1500, pollMs: 5, graceMs: 50 };

/** A finish_card rig: a worktree off lime/local, and a stand-in harness that applies patches. */
async function closeRig(t) {
  const root = tmp(t, 'hot-close-');
  const save = (start) => fs.writeFileSync(path.join(root, 'tasks.json'), JSON.stringify({ tasks: [{ id: CARD, assignee: AGENT, status: 'doing', project: 'PokeCamp', kind: 'research', hotFile: { file: HOT, start } }] }));
  const outbox = path.join(root, 'agents', AGENT, 'outbox');
  fs.mkdirSync(path.join(outbox, '.receipts'), { recursive: true });
  fs.mkdirSync(path.join(root, 'agents', AGENT, 'inbox'), { recursive: true });
  const repo = makeRepo(t, 'lime/local');
  git(repo, ['checkout', '-q', '-b', AGENT + '/' + CARD]);
  fs.writeFileSync(path.join(root, 'projects.json'), JSON.stringify([{ name: 'PokeCamp', repo }]));
  // What the harness records as the card's session starts.
  save(await recordStart(repo, repo, CARD, undefined));
  const timer = setInterval(() => {
    for (const f of fs.readdirSync(outbox).filter((n) => n.includes('patch-'))) {
      const payload = JSON.parse(fs.readFileSync(path.join(outbox, f), 'utf8'));
      fs.unlinkSync(path.join(outbox, f));
      fs.writeFileSync(path.join(outbox, '.receipts', payload.receiptId + '.json'), JSON.stringify({ outcome: 'applied', id: payload.body.id, card: payload.body }));
    }
  }, 5);
  t.after(() => clearInterval(timer));
  const done = () => fs.readdirSync(outbox).filter((f) => f.includes('done-')).map((f) => JSON.parse(fs.readFileSync(path.join(outbox, f), 'utf8')));
  const finish = (extra) => finishCard({ cardId: CARD, brief: 'b', summary: 's', ...extra }, { hiveRoot: root, agentId: AGENT, cwd: repo }, fast);
  return { repo, done, finish };
}

test('a hot file card finishes from a clean git cwd with a no-repo done', async (t) => {
  const r = await closeRig(t);
  const res = await r.finish();
  assert.ok(!res.isError, res.content[0].text);
  assert.equal(r.done()[0].noRepo, true);
});

async function refusedDirty(t, change) {
  const r = await closeRig(t);
  change(r.repo);
  const res = await r.finish();
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /this card is read-only; move the change to a bug card/);
  assert.equal(r.done().length, 0);
}

test('finish_card on a hot file card with an uncommitted edit is refused and the card stays open', (t) =>
  refusedDirty(t, (repo) => fs.writeFileSync(path.join(repo, 'README.md'), 'edited\n')));

test('finish_card on a hot file card with a commit ahead of the ref is refused and the card stays open', (t) =>
  refusedDirty(t, (repo) => commit(repo, ['src/main/x.ts'], 'fix: sneaked in')));

test('finish_card refuses paths and uncovered on a hot file card', async (t) => {
  const r = await closeRig(t);
  for (const extra of [{ paths: ['README.md'] }, { uncovered: [] }]) {
    const res = await r.finish(extra);
    assert.equal(res.isError, true);
    assert.match(res.content[0].text, /read-only/);
  }
  assert.equal(r.done().length, 0);
});
