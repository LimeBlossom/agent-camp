'use strict';

require('../test-support/fixture-identity.cjs');

// Card 2186: a done refused for a missing piece (typed tokens, testsReady, a typechecking worktree) is held by the harness,
// the worker is mailed only the missing piece, and the done is replayed when the piece lands. One held done per card.

const { handledDones } = require('../test-support/done-mail.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');

Object.assign(process.env, { GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' });

const T_SAME = { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'worker', reason: 'no change in wakes' };
const RED_TEST = "const t = require('node:test'); const a = require('node:assert'); t('needs the fix', () => a.equal(require('../src/v.cjs')(), 2));\n";

async function floor(t, card) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-held-piece-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  // Card task-20261213-done-gate-tests-step: a done at the testsReady head waits for the checkpoint; settle it as the
  // real one does for a head that holds the fix (these commits carry tests and fix).
  hive.setTestsReadyObserver((_s, cardId) => hive.settleTestsCheckpoint(cardId, 'Checkpoint: head already holds the fix.', 'no-restart'));
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  hive.writeTasks([{ title: 'T', assignee: 'w1', status: 'doing', dependsOn: [], createdAt: '2026-12-06T00:00:00Z', brief: 'did it', notes: '', ...card }]);
  const outbox = path.join(home, 'hive', 'agents', 'w1', 'outbox');
  const send = (name, msg) => fs.writeFileSync(path.join(outbox, name), JSON.stringify(msg));
  const done = (id, extra = {}) => ({ act: 'done', to: 'boss', subject: id + ' done', body: 'Implemented ' + id, ...extra });
  const bossDones = () => handledDones(hive).filter((m) => m.from === 'w1' && m.act === 'done');
  const workerMail = () => hive.inbox('w1');
  return { hive, home, send, done, bossDones, workerMail };
}

test('a done without typed tokens is held, the worker is mailed only the tokens patch, and the tokens patch replays the done', async (t) => {
  const f = await floor(t, { id: 'camp-1', project: 'PokeCamp', steps: [{ title: 'work', kind: 'code' }] });
  f.send('a-done.json', f.done('camp-1'));
  f.hive.routeOnce();
  assert.equal(f.bossDones().length, 0, 'held, not routed');
  assert.equal(f.workerMail().length, 1);
  assert.match(f.workerMail()[0].body, /"tokens":/);
  assert.match(f.workerMail()[0].body, /held, not lost/);
  f.send('b-tokens.json', { to: 'harness', act: 'task-patch', body: { id: 'camp-1', tokens: T_SAME } });
  f.hive.routeOnce();
  assert.equal(f.bossDones().length, 1, 'the held done reaches the Boss with no second worker message');
  assert.equal(f.workerMail().length, 1, 'the worker is not mailed again');
});

test('a newer done for the card replaces the held one: one done reaches the Boss', async (t) => {
  const f = await floor(t, { id: 'camp-1', project: 'PokeCamp', steps: [{ title: 'work', kind: 'code' }] });
  f.send('a-done.json', f.done('camp-1'));
  f.hive.routeOnce();
  f.send('b-done.json', f.done('camp-1', { body: 'Implemented camp-1, second try' }));
  f.hive.routeOnce();
  f.send('c-tokens.json', { to: 'harness', act: 'task-patch', body: { id: 'camp-1', tokens: T_SAME } });
  f.hive.routeOnce();
  assert.equal(f.bossDones().length, 1, 'only the newest held done is replayed');
  assert.match(f.bossDones()[0].body, /second try/);
  assert.ok(f.hive.logTail(100).some((e) => e.kind === 'held-done-superseded' && e.id === 'camp-1'));
  const notes = String(f.hive.tasks().tasks.find((c) => c.id === 'camp-1').notes);
  assert.match(notes, /newer done from w1 replaced an earlier held done/, 'the card says a re-hold superseded the first');
});

test('a repeated hold on the same piece notes the card once, not per hold', async (t) => {
  const f = await floor(t, { id: 'camp-1', project: 'PokeCamp', steps: [{ title: 'work', kind: 'code' }] });
  for (const n of ['a', 'b', 'c']) {
    f.send(n + '-done.json', f.done('camp-1', { body: 'try ' + n }));
    f.hive.routeOnce();
  }
  const notes = String(f.hive.readLedger().find((c) => c.id === 'camp-1').notes).split('\n').filter((l) => /done held:/.test(l));
  assert.equal(notes.length, 1);
});

function redRepo(t, { withFix = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-held-piece-repo-'));
  t.after(() => rmTree(dir));
  const g = (...a) => { const r = spawnSync('git', ['-C', dir, ...a], { encoding: 'utf8' }); if (r.status !== 0) throw new Error(r.stderr); return r.stdout.trim(); };
  g('init', '-q', '-b', 'main'); fs.mkdirSync(path.join(dir, 'src')); fs.mkdirSync(path.join(dir, 'test'));
  fs.writeFileSync(path.join(dir, 'src/v.cjs'), 'module.exports = () => 1;\n');
  g('add', '-A'); g('commit', '-q', '-m', 'base');
  g('checkout', '-q', '-b', 'w1/code-1');
  fs.writeFileSync(path.join(dir, 'test/new.test.cjs'), RED_TEST);
  g('add', '-A'); g('commit', '-q', '-m', 'red tests');
  const head = g('rev-parse', 'HEAD');
  if (withFix) { fs.writeFileSync(path.join(dir, 'src/v.cjs'), 'module.exports = () => 2;\n'); g('add', '-A'); g('commit', '-q', '-m', 'fix'); }
  return { dir, branch: 'w1/code-1', head };
}

test('a done without testsReady is held; the testsReady patch replays it with no second worker message', async (t) => {
  // The head holds the fix: a done at a tests-only head is the tests step and is refused (done-at-tests-step-no-review).
  const r = redRepo(t, { withFix: true });
  const f = await floor(t, { id: 'code-1', kind: 'code' });
  f.send('a-done.json', f.done('code-1'));
  f.hive.routeOnce();
  assert.equal(f.bossDones().length, 0);
  assert.equal(f.workerMail().length, 1);
  assert.match(f.workerMail()[0].body, /testsReady/);
  assert.match(f.hive.cardRecord('code-1').notes, /done held: waiting on testsReady from w1; replays itself when it lands/);
  f.send('b-testsready.json', { to: 'harness', act: 'task-patch', body: { id: 'code-1', testsReady: { branch: r.branch, worktree: r.dir, head: r.head, then: 'implement', uncovered: [] } } });
  f.hive.routeOnce();
  await f.hive.redOnBaseSettled();
  await f.hive.routeSettled();
  assert.equal(f.bossDones().length, 1, 'the held done was processed');
  assert.match(f.hive.cardRecord('code-1').notes, /held done replayed: testsReady landed/);
  assert.deepEqual(f.workerMail().map((m) => m.subject), [f.workerMail()[0].subject], 'no second worker message');
});

const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-C', cwd, ...args], { encoding: 'utf8' }).trim();
const put = (dir, rel, text) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), text); };

test('a done whose worktree fails typecheck is held with the errors inline; a fixing commit replays it', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'md-held-typecheck-'));
  t.after(() => rmTree(root));
  const repo = path.join(root, 'repo');
  const wt = path.join(root, 'wt');
  git(root, 'init', '-q', '-b', 'main', repo);
  put(repo, '.gitignore', 'node_modules\n');
  put(repo, 'a.txt', 'a\n');
  put(repo, 'node_modules/typescript/index.js', 'module.exports = {};');
  put(repo, 'check-types.cjs', "const fs = require('node:fs'); if (fs.readFileSync('src/b.ts', 'utf8').includes('TYPE_ERROR')) { console.error('src/b.ts: TS2322 stand-in'); process.exit(2); }");
  put(repo, 'package.json', JSON.stringify({ name: 'x', scripts: { typecheck: 'node check-types.cjs' } }));
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'base');
  git(repo, 'worktree', 'add', '-q', '-b', 'w1/wt-card', wt, 'main');
  put(wt, 'src/b.ts', 'TYPE_ERROR');
  git(wt, 'add', '.');
  git(wt, 'commit', '-qm', 'red tests');
  const head = git(wt, 'rev-parse', 'HEAD');
  const f = await floor(t, { id: 'wt-card', project: 'WWR', branch: 'w1/wt-card', testsReady: { branch: 'w1/wt-card', worktree: wt, head, then: 'handoff', uncovered: 'none', declaredAt: '2026-12-06T03:00:00.000Z' } });
  f.send('a-done.json', f.done('wt-card', { cardId: 'wt-card' }));
  await f.hive.routeSettled();
  assert.equal(f.workerMail().length, 1);
  assert.match(f.workerMail()[0].body, /TS2322 stand-in/);
  assert.match(f.hive.cardRecord('wt-card').notes, /done held: waiting on a commit that typechecks from w1; replays itself when it lands/);
  assert.doesNotMatch(f.hive.cardRecord('wt-card').notes, /held done replayed/, 'no replay note while the typecheck still fails');
  await f.hive.routeSettled();
  assert.equal(f.hive.logTail(100).filter((e) => e.kind === 'held-done-piece-replayed').length, 0, 'still failing: not replayed');
  put(wt, 'src/b.ts', 'export const b = 1;');
  git(wt, 'add', '.');
  git(wt, 'commit', '-qm', 'fix types');
  await f.hive.routeSettled();
  assert.match(f.hive.cardRecord('wt-card').notes, /held done replayed: a commit that typechecks landed/);
  assert.equal(f.hive.logTail(100).filter((e) => e.kind === 'held-done-piece-replayed' && e.id === 'wt-card').length, 1, 'the typechecking commit replays the done');
  assert.equal(f.hive.logTail(100).filter((e) => e.kind === 'done-refused-typecheck').length, 1, 'refused once, not again');
  assert.equal(f.workerMail().length, 1, 'no second worker message');
});

// The same starvation as the symptom hold (task-20261221220909-642): a head read overtaken by a pass was never accepted.
test('a typecheck hold replays although every head read is overtaken by a pass', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'md-held-overtaken-'));
  t.after(() => rmTree(root));
  const repo = path.join(root, 'repo');
  const wt = path.join(root, 'wt');
  git(root, 'init', '-q', '-b', 'main', repo);
  put(repo, '.gitignore', 'node_modules\n');
  put(repo, 'a.txt', 'a\n');
  put(repo, 'node_modules/typescript/index.js', 'module.exports = {};');
  put(repo, 'check-types.cjs', "const fs = require('node:fs'); if (fs.readFileSync('src/b.ts', 'utf8').includes('TYPE_ERROR')) { console.error('src/b.ts: TS2322 stand-in'); process.exit(2); }");
  put(repo, 'package.json', JSON.stringify({ name: 'x', scripts: { typecheck: 'node check-types.cjs' } }));
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'base');
  git(repo, 'worktree', 'add', '-q', '-b', 'w1/wt-card', wt, 'main');
  put(wt, 'src/b.ts', 'TYPE_ERROR');
  git(wt, 'add', '.');
  git(wt, 'commit', '-qm', 'red tests');
  const head = git(wt, 'rev-parse', 'HEAD');
  const f = await floor(t, { id: 'wt-card', project: 'WWR', branch: 'w1/wt-card', testsReady: { branch: 'w1/wt-card', worktree: wt, head, then: 'handoff', uncovered: 'none', declaredAt: '2026-12-06T03:00:00.000Z' } });
  f.send('a-done.json', f.done('wt-card', { cardId: 'wt-card' }));
  await f.hive.routeSettled();
  assert.equal(f.workerMail().length, 1, 'held');
  put(wt, 'src/b.ts', 'export const b = 1;');
  git(wt, 'add', '.');
  git(wt, 'commit', '-qm', 'fix types');
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 1000 });
  const reads = f.hive.gitReads; const run = reads.run; const parked = [];
  reads.run = (...a) => new Promise((resolve) => parked.push(() => run(...a).then(resolve)));
  reads.now = () => Date.now();
  reads.settled = () => {};
  const pass = () => { t.mock.timers.tick(10); f.hive.routeOnce(); };
  const release = async () => { const open = reads.inFlight(); for (const go of parked.splice(0)) go(); await Promise.all([...open, ...f.hive.doneTypechecks.inFlight()]); };
  for (let i = 0; i < 6; i++) { pass(); pass(); await release(); }
  assert.equal(f.hive.logTail(Infinity).filter((e) => e.kind === 'held-done-piece-replayed' && e.id === 'wt-card').length, 1);
});

test('a held done survives a Camp restart and is replayed when its piece lands', async (t) => {
  const f = await floor(t, { id: 'camp-1', project: 'PokeCamp', steps: [{ title: 'work', kind: 'code' }] });
  f.send('a-done.json', f.done('camp-1'));
  f.hive.routeOnce();
  assert.equal(f.bossDones().length, 0, 'held, not routed');
  const restarted = new HiveManager(() => f.home);
  f.send('b-tokens.json', { to: 'harness', act: 'task-patch', body: { id: 'camp-1', tokens: T_SAME } });
  restarted.routeOnce();
  assert.equal(handledDones(restarted).filter((m) => m.from === 'w1' && m.act === 'done').length, 1, 'the restarted harness replays the held done');
  assert.equal(restarted.inbox('w1').length, 1, 'the worker is not mailed again');
});

test('a hold and its replay are written on the card, so the Boss sees the held done without a mail', async (t) => {
  const f = await floor(t, { id: 'camp-1', project: 'PokeCamp', steps: [{ title: 'work', kind: 'code' }] });
  f.send('a-done.json', f.done('camp-1'));
  f.hive.routeOnce();
  const notes = () => String(f.hive.ledgerTasks().find((c) => c.id === 'camp-1').notes ?? '');
  assert.match(notes(), /done held: waiting on typed tokens from w1/);
  assert.equal(f.hive.inbox('god-1').length, 0, 'no Boss mail: the note is the signal');
  f.send('b-tokens.json', { to: 'harness', act: 'task-patch', body: { id: 'camp-1', tokens: T_SAME } });
  f.hive.routeOnce();
  assert.match(notes(), /held done replayed: typed tokens landed/);
});
