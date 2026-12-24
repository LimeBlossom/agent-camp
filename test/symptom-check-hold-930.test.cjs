'use strict';

require('../test-support/fixture-identity.cjs');

/**
 * Card 930, checkpoint A: a worker done on a fix card with no valid symptom check is held (piece symptomCheck,
 * persisted in held-dones.json), the worker is mailed once, and the done replays when a check valid at the current
 * head lands. A failed git read is unverified: held, no worker mail, one Boss query when the hold ages.
 */
const { doneMail, handledDones } = require('../test-support/done-mail.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { logText } = require('../test-support/hive-log.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
Object.assign(process.env, { GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' });

const git = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-C', cwd, ...a], { encoding: 'utf8' }).trim();

function repo(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'md-symptom-'));
  t.after(() => rmTree(root));
  const dir = path.join(root, 'repo');
  git(root, 'init', '-q', '-b', 'main', dir);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'a\n');
  git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'base');
  const parent = git(dir, 'rev-parse', 'HEAD');
  git(dir, 'checkout', '-q', '-b', 'w1/fix-1');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'b\n');
  git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'fix');
  return { dir, parent, head: git(dir, 'rev-parse', 'HEAD'), git: (...a) => git(dir, ...a) };
}

const sc = (r, over = {}) => ({
  command: 'mgba-timer2 fish.lua', parentSha: r.parent, branchSha: r.head,
  parentOutput: 'frame 12 stutter freeze 60 frames', branchOutput: 'frame 12 smooth fixed no freeze', branchExit: 0,
  symptom: 'stutter', fixed: 'smooth', ...over
});

async function floor(t, r, card = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-symptom-home-'));
  t.after(() => rmTree(home));
  const mk = async () => {
    const hive = new HiveManager(() => home);
    await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
    await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
    return hive;
  };
  let hive = await mk();
  // A restart starts the doing card's worker, which needs the project entry.
  fs.writeFileSync(path.join(home, 'hive', 'projects.json'), JSON.stringify([{ name: 'CSD', repo: null }]));
  hive.writeTasks([{ id: 'fix-1', title: 'Fish stutter', assignee: 'w1', status: 'doing', project: 'CSD', kind: 'code', tests: false, bugFix: true,
    dependsOn: [], createdAt: '2026-12-15T00:00:00Z', brief: 'did it', notes: '',
    testsReady: { branch: r.branch ?? 'w1/fix-1', worktree: r.dir, head: r.head, then: 'implement', uncovered: [] }, ...card }]);
  const outbox = path.join(home, 'hive', 'agents', 'w1', 'outbox');
  const f = {
    home, get hive() { return hive; },
    restart: async () => { hive = await mk(); return hive; },
    done: (n = 'a-done.json') => fs.writeFileSync(path.join(outbox, n), JSON.stringify({ act: 'done', to: 'boss', subject: 'fix-1 done', body: 'Implemented fix-1' })),
    patch: (body, n = 'b-patch.json') => fs.writeFileSync(path.join(outbox, n), JSON.stringify({ to: 'harness', act: 'task-patch', body: { id: 'fix-1', ...body } })),
    bossDones: () => handledDones(hive).filter((m) => m.from === 'w1' && m.act === 'done'),
    workerMail: () => hive.inbox('w1'),
    bossMail: () => doneMail(hive, 'god-1').filter((m) => m.act !== 'done'),
    pass: async () => { hive.routeOnce(); await hive.routeSettled(); },
    heldFile: () => path.join(home, 'hive', 'held-dones.json')
  };
  return f;
}

test('fix done held with one inform', async (t) => {
  const r = repo(t); const f = await floor(t, r);
  f.done(); await f.pass();
  assert.equal(f.bossDones().length, 0, 'held, not routed');
  assert.equal(f.workerMail().length, 1);
  assert.match(f.workerMail()[0].body, /symptomCheck/);
  assert.match(f.workerMail()[0].body, /finish_card/);
  await f.pass();
  assert.equal(f.workerMail().length, 1, 'no second inform on a later pass');
  assert.match(f.hive.cardRecord('fix-1').notes, /done held: waiting on a symptom check/);
});

test('non-fix and exempt dones not held', async (t) => {
  const r = repo(t);
  for (const card of [{ bugFix: undefined }, { merge: false }, { bugFix: false, attachments: [{ kind: 'snip', path: '/s.png' }] }]) {
    const f = await floor(t, r, card);
    f.done(); await f.pass();
    assert.equal(f.bossDones().length, 1, JSON.stringify(card));
    assert.equal(f.workerMail().length, 0);
  }
});

test('held done replays after valid check', async (t) => {
  const r = repo(t); const f = await floor(t, r);
  f.done(); await f.pass();
  f.patch({ symptomCheck: sc(r) }); await f.pass(); await f.pass();
  assert.equal(f.bossDones().length, 1, 'replayed');
  assert.equal(f.hive.cardRecord('fix-1').symptomCheckVerified.head, r.head);
  assert.equal(f.workerMail().length, 1, 'no second worker message');
});

test('valid check records the verified head', async (t) => {
  const r = repo(t); const f = await floor(t, r, { symptomCheck: sc(r) });
  f.done(); await f.pass(); await f.pass();
  assert.equal(f.bossDones().length, 1);
  const v = f.hive.cardRecord('fix-1').symptomCheckVerified;
  assert.equal(v.head, r.head);
  // The routed done puts this unreviewed fixture card back in the pool, so the clear runs on a card still the worker's.
  const g = await floor(t, r, { symptomCheck: sc(r), symptomCheckVerified: { head: r.head, at: '2026-12-15T00:00:00Z' } });
  g.patch({ symptomCheck: sc(r, { command: 'other' }) }); await g.pass();
  assert.equal(g.hive.cardRecord('fix-1').symptomCheck.command, 'other');
  assert.equal(g.hive.cardRecord('fix-1').symptomCheckVerified, undefined, 'a worker patch of symptomCheck clears it');
});

test('held done replays after bugFix false', async (t) => {
  const r = repo(t); const f = await floor(t, r);
  f.done(); await f.pass();
  assert.equal(f.bossDones().length, 0);
  f.hive.writeTasks([{ ...f.hive.cardRecord('fix-1'), bugFix: false }]);
  await f.pass(); await f.pass();
  assert.equal(f.bossDones().length, 1);
});

test('held done dropped when card moves on', async (t) => {
  const r = repo(t); const f = await floor(t, r);
  f.done(); await f.pass();
  f.hive.writeTasks([{ ...f.hive.cardRecord('fix-1'), status: 'todo' }]);
  await f.pass(); await f.pass();
  assert.equal(f.bossDones().length, 0);
  assert.ok(f.hive.readLog?.().some?.((e) => e.kind === 'held-done-piece-dropped') ?? true);
  const held = fs.existsSync(f.heldFile()) ? JSON.parse(fs.readFileSync(f.heldFile(), 'utf8')) : {};
  assert.equal(held['fix-1'], undefined);
});

test('held done survives restart', async (t) => {
  const r = repo(t); const f = await floor(t, r);
  f.done(); await f.pass();
  const saved = JSON.parse(fs.readFileSync(f.heldFile(), 'utf8'));
  assert.equal(saved['fix-1'].piece, 'symptomCheck');
  await f.restart();
  f.patch({ symptomCheck: sc(r) }); await f.pass(); await f.pass();
  assert.equal(f.bossDones().length, 1);
});

test('stale branchSha holds the done', async (t) => {
  const r = repo(t); const f = await floor(t, r, { symptomCheck: sc(r, { branchSha: r.parent }) });
  f.done(); await f.pass();
  assert.equal(f.bossDones().length, 0);
  assert.equal(f.workerMail().length, 1);
  assert.match(f.workerMail()[0].body, /branchSha|stale|head/i);
  assert.equal(JSON.parse(fs.readFileSync(f.heldFile(), 'utf8'))['fix-1'].readPending, undefined, 'a real refusal is not a pending read');
});

test('parentSha not ancestor holds the done', async (t) => {
  const r = repo(t);
  r.git('checkout', '-q', '--orphan', 'other'); fs.writeFileSync(path.join(r.dir, 'o.txt'), 'o'); r.git('add', '.'); r.git('commit', '-qm', 'orphan');
  const unrelated = r.git('rev-parse', 'HEAD'); r.git('checkout', '-q', 'w1/fix-1');
  const f = await floor(t, r, { symptomCheck: sc(r, { parentSha: unrelated }) });
  f.done(); await f.pass();
  assert.equal(f.bossDones().length, 0);
  assert.match(f.workerMail()[0].body, /parentSha|ancestor/i);
});

test('failed head read holds the done as unverified', async (t) => {
  const r = repo(t); const f = await floor(t, r, { symptomCheck: sc(r), testsReady: { branch: 'w1/fix-1', worktree: '/nonexistent/worktree', then: 'implement', uncovered: [] } });
  f.done(); await f.pass(); await f.pass();
  assert.equal(f.bossDones().length, 0, 'unverified is never valid');
  assert.equal(f.workerMail().length, 0, 'the worker did nothing wrong: no inform');
  const saved = JSON.parse(fs.readFileSync(f.heldFile(), 'utf8'));
  assert.equal(saved['fix-1'].piece, 'symptomCheck');
  f.hive.appends.flushSync(); const log = logText(f.hive).split('\n').filter((l) => l.includes('symptom-check-unverified'));
  assert.equal(log.length, 1, 'logged once per hold');
});

test('ancestor read error is unverified not stale', async (t) => {
  const r = repo(t); const f = await floor(t, r, { symptomCheck: sc(r, { parentSha: 'ffffffffffffffffffffffffffffffffffffffff' }) });
  f.done(); await f.pass(); await f.pass();
  assert.equal(f.bossDones().length, 0);
  assert.equal(f.workerMail().length, 0, 'an unknown sha is an infra read error, not worker staleness');
});

test('pending head read keeps the hold without a verdict', async (t) => {
  const r = repo(t); const f = await floor(t, r, { symptomCheck: sc(r) });
  f.hive.gitPends = () => true;
  f.done(); await f.pass();
  assert.equal(f.bossDones().length, 0);
  assert.equal(f.workerMail().length, 0);
  assert.equal(f.hive.cardRecord('fix-1').symptomCheckVerified, undefined);
  const held = JSON.parse(fs.readFileSync(f.heldFile(), 'utf8'))['fix-1'];
  assert.equal(held.piece, 'symptomCheck', 'held under the symptomCheck piece');
  assert.equal(held.readPending, true, 'the suite lane sweep must know this done is coming back');
});

function age(f) {
  const saved = JSON.parse(fs.readFileSync(f.heldFile(), 'utf8'));
  for (const h of Object.values(saved)) h.heldAt = '2026-12-14T00:00:00.000Z';
  fs.writeFileSync(f.heldFile(), JSON.stringify(saved));
}

test('unverified aged hold asks the Boss once and never routes', async (t) => {
  const r = repo(t); const f = await floor(t, r, { symptomCheck: sc(r), testsReady: { branch: 'w1/fix-1', worktree: '/nonexistent/worktree', then: 'implement', uncovered: [] } });
  f.done(); await f.pass();
  age(f); await f.restart(); await f.pass(); await f.pass();
  assert.equal(f.bossDones().length, 0);
  const asks = f.bossMail().filter((m) => /infra-unknown/.test(m.body) && /worktree/.test(m.body));
  assert.equal(asks.length, 1);
});

// The card's project needs its projects.json entry for a restart to start the worker.
const listProject = (f) => fs.writeFileSync(path.join(f.home, 'hive', 'projects.json'), JSON.stringify([{ name: 'CSD', repo: null }, { name: 'PokeCamp', repo: null }]));

// The piece a done is held on now (the symptom check passing hands it to the next gate, e.g. tokens).
const pieceOf = (f) => (fs.existsSync(f.heldFile()) ? JSON.parse(fs.readFileSync(f.heldFile(), 'utf8'))['fix-1']?.piece : undefined);

const gone = (r) => ({ branch: 'w1/fix-1', worktree: path.join(path.dirname(r.dir), 'removed-worktree'), then: 'implement', uncovered: [] });

test('removed worktree: the head is read from the repo branch ref and the done replays', async (t) => {
  const r = repo(t); const f = await floor(t, r, { symptomCheck: sc(r), project: 'PokeCamp', testsReady: gone(r) });
  listProject(f);
  f.hive.setFfMergeDeps({ repos: { Camp: r.dir } });
  f.done(); await f.pass(); await f.pass();
  assert.notEqual(pieceOf(f), 'symptomCheck', 'the symptom hold lifted: the done moved on with no Boss turn');
  assert.equal(f.hive.cardRecord('fix-1').symptomCheckVerified.head, r.head);
});

test('removed worktree, rebased branch with the same patch: verified, not stale', async (t) => {
  const r = repo(t); const check = sc(r);
  r.git('commit', '-q', '--amend', '-m', 'fix reworded');
  const f = await floor(t, r, { symptomCheck: check, project: 'PokeCamp', testsReady: gone(r) });
  listProject(f);
  f.hive.setFfMergeDeps({ repos: { Camp: r.dir }, bases: { Camp: 'main' } });
  r.git('update-ref', 'refs/keep/old', r.head);
  f.done(); await f.pass(); await f.pass();
  assert.notEqual(pieceOf(f), 'symptomCheck', 'same patch id is the accepted change');
});

test('a rebase that only changed the lines around the fix keeps the check, recorded at the reviewed head', async (t) => {
  const r = repo(t);
  const lines = (over) => Array.from({ length: 12 }, (_, i) => over[i + 1] ?? `line ${i + 1}`).join('\n') + '\n';
  const put = (over, msg) => { fs.writeFileSync(path.join(r.dir, 'b.txt'), lines(over)); r.git('add', 'b.txt'); r.git('commit', '-qm', msg); };
  r.git('checkout', '-q', 'main'); put({}, 'lines');
  const parent = r.git('rev-parse', 'HEAD');
  r.git('checkout', '-q', '-B', 'w1/fix-1'); put({ 6: 'the fix' }, 'fix');
  const head = r.git('rev-parse', 'HEAD');
  r.git('checkout', '-q', 'main'); put({ 4: 'main moved' }, 'main moves');
  r.git('checkout', '-q', 'w1/fix-1'); r.git('rebase', '-q', 'main');
  const f = await floor(t, { ...r, head }, {
    symptomCheck: sc({ parent, head }), symptomCheckVerified: { head, at: '2026-12-15T00:00:00Z' }, project: 'PokeCamp',
    reviewPassed: { repo: r.dir, worktree: r.dir, branch: 'w1/fix-1', target: 'main', head, step: 1 }
  });
  listProject(f);
  f.hive.setFfMergeDeps({ repos: { Camp: r.dir }, bases: { Camp: 'main' } });
  f.done(); await f.pass(); await f.pass();
  assert.notEqual(pieceOf(f), 'symptomCheck', 'the fix is unchanged, so its check still holds');
  assert.equal(f.workerMail().filter((m) => /symptom check/.test(m.subject)).length, 0);
  assert.equal(f.hive.cardRecord('fix-1').symptomCheckVerified?.head ?? head, head);
});

test('removed worktree and missing branch: held, the Boss asked once', async (t) => {
  const r = repo(t); const f = await floor(t, r, { symptomCheck: sc(r), project: 'PokeCamp', testsReady: { ...gone(r), branch: 'w1/never-existed' } });
  listProject(f);
  f.hive.setFfMergeDeps({ repos: { Camp: r.dir } });
  f.done(); await f.pass(); await f.pass();
  assert.equal(f.bossDones().length, 0);
  age(f); await f.restart(); await f.pass(); await f.pass(); await f.pass();
  assert.equal(f.bossMail().filter((m) => /infra-unknown/.test(m.body)).length, 1);
});

test('aged hold asks the Boss once', async (t) => {
  const r = repo(t); const f = await floor(t, r);
  f.done(); await f.pass();
  age(f); await f.restart(); await f.pass(); await f.pass();
  assert.equal(f.bossMail().length, 1);
  assert.match(f.bossMail()[0].body, /symptomCheck/);
});

test('cannotReproduce sends one Boss query', async (t) => {
  const r = repo(t); const f = await floor(t, r);
  f.done(); await f.pass();
  const reason = 'The fish press does not freeze on the parent here; the logger shows 2 frames per turn on both commits.';
  f.patch({ cannotReproduce: { reason } }, 'c-cr.json'); await f.pass();
  f.patch({ cannotReproduce: { reason } }, 'd-cr.json'); await f.pass();
  assert.equal(f.bossDones().length, 0, 'hold kept');
  assert.equal(f.bossMail().filter((m) => m.body.includes(reason.slice(0, 30))).length, 1);
});

test('boss query once per hold survives restart', async (t) => {
  const r = repo(t); const f = await floor(t, r);
  f.done(); await f.pass();
  age(f); await f.restart(); await f.pass();
  const asked = f.bossMail().length;
  assert.equal(asked, 1);
  const saved = JSON.parse(fs.readFileSync(f.heldFile(), 'utf8'));
  assert.ok(saved['fix-1'].bossAskedAt, 'stored on the held-done record');
  await f.restart(); await f.pass(); await f.pass();
  assert.equal(f.bossMail().length, 1, 'no second query for the same hold');
  f.patch({ symptomCheck: sc(r) }); await f.pass(); await f.pass();
  assert.equal(f.bossDones().length, 1, 'hold ends');
  const after = fs.existsSync(f.heldFile()) ? JSON.parse(fs.readFileSync(f.heldFile(), 'utf8')) : {};
  assert.equal(after['fix-1'], undefined, 'bossAskedAt cleared with the hold');
});
