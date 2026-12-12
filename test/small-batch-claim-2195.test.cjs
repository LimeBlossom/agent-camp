'use strict';
// Card task-20261207064927-2195: lane on create and the batch close. Card 2478 drops the batch claim:
// a small card is claimed alone and gets its own fresh session, like every card.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { planTaskMessage } = loadTs('src/main/taskPatch.ts');
const { planPoolClaim } = loadTs('src/main/poolAssignment.ts');
const { createCard } = loadTs('src/main/campTools.ts');
const { renderTaskView } = loadTs('src/main/taskViews.ts');

const NOW = Date.parse('2026-12-07T08:00:00Z');
const small = (id, extra = {}) => ({ id, title: id, status: 'todo', dependsOn: [], priority: 'high', createdAt: new Date(NOW - 60_000).toISOString(), project: 'PokeCamp', assignment: 'pool', kind: 'code', lane: 'small', tokens: { net: 'same', adds: 'none', removes: 'a session', payer: 'worker', reason: 'small' }, ...extra });
const worker = (id) => ({ id, dormant: true, restorable: true, role: 'Developer', kinds: ['code'], projects: ['PokeCamp'] });
const pilot = (workers) => ({ workers, nowMs: NOW });

function ledger(t, cards) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-small-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  assert.equal(hive.writeTasks(cards), true);
  const file = path.join(home, 'hive', 'tasks.json');
  return { hive, home, read: () => JSON.parse(fs.readFileSync(file, 'utf8')).tasks };
}

test('one pool pass with 3 small cards claims one card; the next worker claims the next one', (t) => {
  const { hive, read } = ledger(t, [small('a'), small('b'), small('c')]);
  const state = pilot([worker('ada'), worker('bea')]);
  const planned = planPoolClaim(read(), state);
  assert.equal(planned.assignee, 'ada');
  assert.equal(hive.claimPoolTask(planned.card, planned.assignee, state), true);
  const claimed = read();
  assert.deepEqual(claimed.map((c) => c.assignee), ['ada', undefined, undefined], 'one card per claim');
  assert.ok(claimed[0].claimId);
  assert.equal(claimed[1].claimId, undefined);
  const next = planPoolClaim(claimed, state);
  assert.equal(next.card.id, 'b', 'the second worker claims the next small card');
  assert.deepEqual(next.batch.map((c) => c.id), ['b']);
});

test('the session start lists only the claimed small card, with no batch rule to continue in the same session', (t) => {
  const { hive, read } = ledger(t, [small('a'), small('b'), small('c')]);
  const state = pilot([worker('ada')]);
  const planned = planPoolClaim(read(), state);
  hive.claimPoolTask(planned.card, 'ada', state);
  const view = renderTaskView({ tasks: read(), agentId: 'ada', isBoss: false, tasksPath: '/t', nowMs: NOW });
  assert.match(view, /`a` todo/);
  for (const id of ['b', 'c']) assert.doesNotMatch(view, new RegExp('`' + id + '` todo'));
  assert.doesNotMatch(view, /ONE commit per card/);
});

test('a claimed small card is a batch of one: no other card shares its claim', (t) => {
  const { hive, read } = ledger(t, [small('a'), small('b'), small('c'), small('other', { project: 'Other' })]);
  const state = pilot([worker('ada')]);
  const planned = planPoolClaim(read(), state);
  hive.claimPoolTask(planned.card, 'ada', state);
  const cards = read();
  const lead = cards.find((c) => c.id === 'a');
  assert.deepEqual(hive.smallBatchOf(lead, cards).map((c) => c.id), ['a']);
  const member = cards.find((c) => c.id === 'b');
  assert.equal(member.claimId, undefined, 'B stays in the pool unclaimed');
});

test('lane small is accepted and kept by task-create and by create_card; a bad lane is refused', (t) => {
  const made = planTaskMessage({ act: 'task-create', body: { title: 'x', project: 'PokeCamp', assignment: 'pool', kind: 'code', lane: 'small' }, tasks: [], sender: 'god', isBoss: true, now: '2026-12-07T08:00:00Z', knownAgentIds: new Set(['god']), bossId: 'god' });
  assert.equal(made.ok, true, made.reason);
  assert.equal(made.card.lane, 'small');
  const bad = planTaskMessage({ act: 'task-create', body: { title: 'x', project: 'PokeCamp', assignment: 'pool', kind: 'code', lane: 'huge' }, tasks: [], sender: 'god', isBoss: true, now: '2026-12-07T08:00:00Z', knownAgentIds: new Set(['god']), bossId: 'god' });
  assert.equal(bad.ok, false);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'md-lane-'));
  t.after(() => rmTree(root));
  const res = createCard({ hiveRoot: root, outboxDir: path.join(root, 'outbox'), title: 'x', project: 'PokeCamp', assignment: 'pool', lane: 'small' });
  assert.equal(res.ok, true, res.error);
  assert.equal(res.createPayload.body.lane, 'small');
  assert.equal(createCard({ hiveRoot: root, outboxDir: path.join(root, 'outbox'), title: 'x', project: 'PokeCamp', assignment: 'pool', lane: 'huge' }).ok, false);
});

test('a green batch merge closes every green card with no Boss mail; a higher net is held and mailed to the Boss', async (t) => {
  const cards = [small('a', { assignee: 'ada', claimId: 'k', status: 'doing' }), small('b', { assignee: 'ada', claimId: 'k', status: 'doing' }), small('c', { assignee: 'ada', claimId: 'k', status: 'doing', tokens: { net: 'higher', adds: 'x', removes: 'y', payer: 'worker', reason: 'z' } })];
  const { hive, read } = ledger(t, cards);
  const sent = [];
  hive.send = (m) => { sent.push(m); };
  hive.smallBatchGreen.set('a', ['a', 'b', 'c']); hive.smallBatchHead.set('a', 'f'.repeat(40));
  await hive.closeSmallAfterMerge('ada', 'god', read()[0], { repo: '/r', branch: 'ada/a', head: 'f'.repeat(40), target: 'lime/local' });
  const after = Object.fromEntries(read().map((c) => [c.id, c.status]));
  assert.deepEqual(after, { a: 'done', b: 'done', c: 'doing' });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, 'god');
  assert.match(sent[0].body, /c:/);
  const green = [small('x', { assignee: 'ada', status: 'doing' })];
  const g = ledger(t, green);
  const mail = [];
  g.hive.send = (m) => { mail.push(m); };
  g.hive.smallBatchGreen.set('x', ['x']); g.hive.smallBatchHead.set('x', 'f'.repeat(40));
  await g.hive.closeSmallAfterMerge('ada', 'god', g.read()[0], { repo: '/r', branch: 'ada/x', head: 'f'.repeat(40), target: 'lime/local' });
  assert.equal(g.read()[0].status, 'done');
  assert.equal(mail.length, 0, 'a green close sends the Boss nothing');
});

test('a batch with no triage verdict closes nothing and the Boss is told; an escalated member stays open', async (t) => {
  const untriaged = ledger(t, [small('a', { assignee: 'ada', status: 'doing' })]);
  const mail = [];
  untriaged.hive.send = (m) => { mail.push(m); };
  await untriaged.hive.closeSmallAfterMerge('ada', 'god', untriaged.read()[0], { repo: '/r', branch: 'ada/a', head: 'f'.repeat(40), target: 'lime/local' });
  assert.equal(untriaged.read()[0].status, 'doing', 'red on base was never checked, so the lead is not closed');
  assert.equal(mail.length, 1);
  assert.match(mail[0].body, /not triaged/);

  const escalated = ledger(t, [small('a', { assignee: 'ada', claimId: 'k', status: 'doing' }), { ...small('b', { assignee: 'ada', claimId: 'k', status: 'doing' }), lane: undefined }]);
  assert.deepEqual(escalated.hive.smallBatchOf(escalated.read()[0], escalated.read()).map((c) => c.id), ['a', 'b'], 'an escalated member is still triaged with its batch');
  const sent = [];
  escalated.hive.send = (m) => { sent.push(m); };
  escalated.hive.smallBatchGreen.set('a', ['a', 'b']); escalated.hive.smallBatchHead.set('a', 'f'.repeat(40));
  await escalated.hive.closeSmallAfterMerge('ada', 'god', escalated.read()[0], { repo: '/r', branch: 'ada/a', head: 'f'.repeat(40), target: 'lime/local' });
  assert.deepEqual(Object.fromEntries(escalated.read().map((c) => [c.id, c.status])), { a: 'done', b: 'doing' });
  assert.match(sent[0].body, /b: no longer in the small lane/);
});

test('a small claim is one card, and skips a card with an unknown need', (t) => {
  const { read } = ledger(t, [small('a'), small('b'), small('c')]);
  const one = planPoolClaim(read(), pilot([worker('ada')]));
  assert.deepEqual(one.batch.map((c) => c.id), ['a'], 'no batch');
  const odd = ledger(t, [small('a', { needs: ['teleport'] }), small('b')]);
  assert.deepEqual(planPoolClaim(odd.read(), pilot([worker('ada')])).batch.map((c) => c.id), ['b']);
});

test('triage runs the real flow on a batch branch: green card kept, red card dropped and sent back, verdict tied to the new head', async (t) => {
  const { execFileSync } = require('node:child_process');
  const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
  const git = (...a) => execFileSync('git', ['-C', repo, ...a], { encoding: 'utf8', env }).trim();
  const put = (f, text) => { fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true }); fs.writeFileSync(path.join(repo, f), text); };
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'md-triage-'));
  t.after(() => rmTree(repo));
  git('init', '-q', '-b', 'lime/local');
  put('a.js', 'module.exports = 1;\n'); put('b.js', 'module.exports = 1;\n');
  git('add', '.'); git('commit', '-q', '-m', 'base');
  git('checkout', '-q', '-b', 'batch');
  put('a.js', 'module.exports = 2;\n'); put('test/a.test.cjs', "require('node:assert').equal(require('../a.js'), 2);\n");
  git('add', '.'); git('commit', '-q', '-m', 'card-a: fix a');
  put('test/b.test.cjs', "require('node:assert').equal(require('../b.js'), 1);\n");
  git('add', '.'); git('commit', '-q', '-m', 'card-b: test b already passes');
  const { hive, read } = ledger(t, [small('card-a', { assignee: 'ada', claimId: 'k', status: 'doing', branch: 'batch' }), small('card-b', { assignee: 'ada', claimId: 'k', status: 'doing', branch: 'batch' })]);
  hive.ffMergeDeps = { repos: { Camp: repo } };
  const sent = [];
  hive.send = (m) => { sent.push(m); };
  const before = git('rev-parse', 'batch');
  const blocked = await hive.triageSmallDone({ from: 'ada' }, read()[0], read());
  assert.equal(blocked, null);
  assert.deepEqual(hive.smallBatchGreen.get('card-a'), ['card-a']);
  assert.notEqual(git('rev-parse', 'batch'), before, 'the red card commit was rebased out');
  assert.equal(hive.smallBatchHead.get('card-a'), git('rev-parse', 'batch'));
  assert.equal(git('log', '--format=%s', 'lime/local..batch'), 'card-a: fix a');
  // Card 2478: the red card goes back as a card move, not a mail.
  const red = read().find((c) => c.id === 'card-b');
  assert.equal(red.status, 'todo');
  assert.match(String(red.notes), /sent back/);
  assert.equal(sent.filter((m) => m.to === 'ada').length, 0, 'the worker is not mailed');
});

test('a batch member that needs approval, has an open ask or a net-higher hold is merged but not auto-closed', async (t) => {
  const cards = [small('a', { assignee: 'ada', status: 'doing' }), small('b', { assignee: 'ada', status: 'doing', approvalRequired: true }), small('c', { assignee: 'ada', status: 'doing', netHigherHeld: true }),
    small('d', { assignee: 'ada', status: 'doing', humanQA: [{ q: 'ok?', askedAt: '2026-12-07T07:00:00Z' }] })];
  const { hive, read } = ledger(t, cards);
  const sent = [];
  hive.send = (m) => { sent.push(m); };
  hive.smallBatchGreen.set('a', ['a', 'b', 'c', 'd']); hive.smallBatchHead.set('a', 'f'.repeat(40));
  await hive.closeSmallAfterMerge('ada', 'god', read()[0], { repo: '/r', branch: 'ada/a', head: 'f'.repeat(40), target: 'lime/local' });
  assert.deepEqual(Object.fromEntries(read().map((c) => [c.id, c.status])), { a: 'done', b: 'doing', c: 'doing', d: 'doing' });
  assert.match(sent[0].body, /b: .*approval/);
  assert.match(sent[0].body, /c: .*approval/);
  assert.match(sent[0].body, /d: .*approval/);
});

test('a triage verdict covers only the head it was made for: a later merge of another head closes nothing', async (t) => {
  const { hive, read } = ledger(t, [small('a', { assignee: 'ada', status: 'doing' })]);
  const sent = [];
  hive.send = (m) => { sent.push(m); };
  hive.smallBatchGreen.set('a', ['a']);
  hive.smallBatchHead.set('a', '1'.repeat(40));
  await hive.closeSmallAfterMerge('ada', 'god', read()[0], { repo: '/r', branch: 'ada/a', head: 'f'.repeat(40), target: 'lime/local' });
  assert.equal(read()[0].status, 'doing');
  assert.match(sent[0].body, /not triaged/);
});

test('a done whose lead was escalated out of the lane still starts triage for its small members', (t) => {
  const { hive } = ledger(t, [small('a', { assignee: 'ada', claimId: 'k', status: 'doing', lane: undefined }), small('b', { assignee: 'ada', claimId: 'k', status: 'doing' })]);
  let triaged = null;
  hive.triageSmallDone = async (msg, lead) => { triaged = lead.id; return null; };
  const msg = { from: 'ada', to: 'god', act: 'done', subject: 'a done', body: 'done a', id: 'm1', created_at: new Date(NOW).toISOString() };
  assert.equal(hive.smallTriageWait(msg, '/f1', NOW), true);
  assert.equal(triaged, 'a');
});

test('a null red-on-base verdict holds the batch: no card goes green, no commit is dropped, the card stays doing', async (t) => {
  const { execFileSync } = require('node:child_process');
  const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'md-triage-null-'));
  t.after(() => rmTree(repo));
  const git = (...a) => execFileSync('git', ['-C', repo, ...a], { encoding: 'utf8', env }).trim();
  git('init', '-q', '-b', 'lime/local');
  fs.writeFileSync(path.join(repo, 'a.js'), 'module.exports = 1;\n');
  git('add', '.'); git('commit', '-q', '-m', 'base');
  git('checkout', '-q', '-b', 'batch');
  // No JS test file in the commit, so the red-on-base check cannot run.
  fs.writeFileSync(path.join(repo, 'NOTES.md'), 'notes\n');
  git('add', '.'); git('commit', '-q', '-m', 'card-a: notes only');
  const { hive, read } = ledger(t, [small('card-a', { assignee: 'ada', claimId: 'k', status: 'doing', branch: 'batch' })]);
  hive.ffMergeDeps = { repos: { Camp: repo } };
  hive.send = () => {};
  const before = git('rev-parse', 'batch');
  const held = await hive.triageSmallDone({ from: 'ada' }, read()[0], read());
  assert.match(String(held), /could not run/);
  assert.match(String(held), /no commit was dropped/);
  assert.equal(hive.smallBatchGreen.has('card-a'), false);
  assert.equal(hive.smallBatchHead.has('card-a'), false);
  assert.equal(git('rev-parse', 'batch'), before, 'the commit is kept');
  assert.equal(read()[0].status, 'doing');
});

// Card low8lj: the requeue of a batch member that was never started keeps a list of notes a list.
test('triage sends an unstarted batch member back to the pool with its list notes kept and the requeue line appended', async (t) => {
  const { execFileSync } = require('node:child_process');
  const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'md-triage-unstarted-'));
  t.after(() => rmTree(repo));
  const git = (...a) => execFileSync('git', ['-C', repo, ...a], { encoding: 'utf8', env }).trim();
  const put = (f, text) => { fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true }); fs.writeFileSync(path.join(repo, f), text); };
  git('init', '-q', '-b', 'lime/local');
  put('a.js', 'module.exports = 1;\n');
  git('add', '.'); git('commit', '-q', '-m', 'base');
  git('checkout', '-q', '-b', 'batch');
  put('a.js', 'module.exports = 2;\n'); put('test/a.test.cjs', "require('node:assert').equal(require('../a.js'), 2);\n");
  git('add', '.'); git('commit', '-q', '-m', 'card-a: fix a');
  const members = { assignee: 'ada', claimId: 'k', status: 'doing', branch: 'batch' };
  const { hive, read } = ledger(t, [small('card-a', members), small('card-d', { ...members, assignment: 'manual', notes: ['first note', 'second note'] })]);
  hive.ffMergeDeps = { repos: { Camp: repo } };
  hive.send = () => {};
  const blocked = await hive.triageSmallDone({ from: 'ada' }, read()[0], read());
  assert.equal(blocked, null);
  const d = read().find((c) => c.id === 'card-d');
  assert.equal(d.status, 'todo');
  assert.ok(Array.isArray(d.notes), JSON.stringify(d.notes));
  assert.deepEqual(d.notes, ['first note', 'second note', 'small batch: not started before the batch done, back to the pool']);
});
