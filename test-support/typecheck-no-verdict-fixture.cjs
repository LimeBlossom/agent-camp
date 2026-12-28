'use strict';

// Shared fixture of the test/typecheck-no-verdict*.test.cjs integration files, split so that no file's summed run time
// nears the Camp gate's --test-timeout, which node applies to a whole file.
require('./fixture-identity.cjs');

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('./load-ts.cjs');
const rmTree = require('./rm-tree.cjs');
const { until } = require('./wait.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { setTimingsConfigReader } = loadTs('src/main/timings.ts');

const CARD = 'wt-card';
const BRANCH = 'w1/wt-card';
const NO_VERDICT = 'done-held-typecheck-no-verdict';
/** The shortest typecheck timeout the config accepts. */
const SHORT_TIMEOUT_MS = 1000;
const DEFAULT_TRIES = 3;
/** A hung check ends itself this long after it starts, as a type error, so code that never stops it fails and does not hang. */
const HANG_ENDS_MS = 60_000;

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
const put = (dir, rel, text) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), text); };

/** A stand-in for tsc that does what the mode file outside the repo says, so the same head can end differently on a
 *  re-run. `kill` takes down its whole process group, which the harness made for this run alone. */
const checker = (modeFile, runsFile) => `
const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(runsFile)}, 'run\\n');
const mode = fs.readFileSync(${JSON.stringify(modeFile)}, 'utf8');
if (mode === 'kill') process.kill(0, 'SIGKILL');
if (mode === 'hang') setTimeout(() => process.exit(2), ${HANG_ENDS_MS});
if (mode === 'missing') process.exit(127);
if (mode === 'error') { console.error('src/b.ts: TS2322 stand-in'); process.exit(2); }
`;

async function floor(t, mode, card = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'md-tc-no-verdict-'));
  t.after(() => rmTree(root));
  t.after(() => setTimingsConfigReader(null));
  const [home, repo, wt] = ['home', 'repo', 'wt'].map((d) => path.join(root, d));
  const modeFile = path.join(root, 'mode');
  const runsFile = path.join(root, 'runs');
  const setMode = (m) => fs.writeFileSync(modeFile, m);
  setMode(mode);
  fs.mkdirSync(home);
  git(root, 'init', '-q', '-b', 'main', repo);
  put(repo, '.gitignore', 'node_modules\n');
  put(repo, 'node_modules/typescript/index.js', 'module.exports = {};');
  put(repo, 'check-types.cjs', checker(modeFile, runsFile));
  put(repo, 'package.json', JSON.stringify({ name: 'x', scripts: { typecheck: 'node check-types.cjs' } }));
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'base');
  git(repo, 'worktree', 'add', '-q', '-b', BRANCH, wt, 'main');
  put(wt, 'src/b.ts', 'export const b = 1;');
  git(wt, 'add', '.');
  git(wt, 'commit', '-qm', 'work');
  const head = git(wt, 'rev-parse', 'HEAD');

  let hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  hive.writeTasks([{
    id: CARD, title: 'T', assignee: 'w1', status: 'doing', project: 'WWR', dependsOn: [], createdAt: '2026-12-06T00:00:00Z', brief: 'did it', notes: '',
    branch: BRANCH, testsReady: { branch: BRANCH, worktree: wt, head, then: 'handoff', uncovered: 'none', declaredAt: '2026-12-06T03:00:00.000Z' }, ...card
  }]);
  const outbox = path.join(home, 'hive', 'agents', 'w1', 'outbox');
  const send = async (name) => {
    fs.writeFileSync(path.join(outbox, name), JSON.stringify({ act: 'done', to: 'boss', subject: `${CARD} done`, body: `Implemented ${CARD}`, cardId: CARD }));
    await hive.routeSettled();
  };
  const rows = (kind) => hive.logTail(500).filter((r) => r.kind === kind && r.id === CARD);
  const runs = () => fs.readFileSync(runsFile, 'utf8').split('\n').filter(Boolean).length;
  const outboxEmpty = () => fs.readdirSync(outbox).filter((f) => f.endsWith('.json')).length === 0;
  const bossMail = () => hive.inbox('god-1').filter((m) => /gave no verdict/.test(m.subject));
  const patchCard = (fields) => hive.writeTasks(hive.tasks().tasks.map((c) => c.id === CARD ? { ...c, ...fields } : c));
  const commitMore = () => {
    put(wt, 'src/c.ts', 'export const c = 2;');
    git(wt, 'add', '.');
    git(wt, 'commit', '-qm', 'more');
    return git(wt, 'rev-parse', 'HEAD');
  };
  const workerMail = () => hive.inbox('w1').map((m) => m.subject);
  const f = { hive, home, wt, head, setMode, send, rows, runs, outboxEmpty, bossMail, patchCard, commitMore, workerMail };
  // The only way to restart: a manager's queued log rows are invisible to any other until they reach disk.
  f.restart = async () => {
    await hive.flushWrites();
    f.hive = hive = new HiveManager(() => home);
  };
  return f;
}

const heldOn = (hive) => { hive.loadPieceHeldDones(); return hive.pieceHeldDones.get(CARD); };
/** Ends the wait between tries by moving its recorded end into the past. */
function endWait(hive) {
  heldOn(hive).nextAt = new Date(0).toISOString();
  hive.savePieceHeldDones();
}
const routeUntil = (hive, cond) => until(async () => { await hive.routeSettled(); return cond(); });

function assertHeldWithNoBlame(f) {
  assert.deepEqual(f.rows('done-refused-typecheck'), [], 'no type-error refusal');
  assert.deepEqual(f.hive.inbox('w1').map((m) => m.subject), [], 'the worker is told to fix nothing');
  assert.equal(heldOn(f.hive)?.piece, 'typecheckRun');
  assert.ok(f.outboxEmpty(), 'held, not routed');
}

module.exports = {
  CARD, NO_VERDICT, SHORT_TIMEOUT_MS, DEFAULT_TRIES, git, put, floor, heldOn, endWait, routeUntil, assertHeldWithNoBlame,
  setTimingsConfigReader, loadTs, rmTree
};
