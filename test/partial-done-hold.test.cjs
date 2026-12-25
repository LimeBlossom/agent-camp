'use strict';

require('../test-support/fixture-identity.cjs');

/** Card task-20261206174310-2107: a done with typed partial / needsBossDecision is held for Boss review instead of auto-merged. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const filedDigest = require('../test-support/boss-digest.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { handleHarnessFfMerge } = loadTs('src/main/harnessFfMerge.ts');

function initRepo(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const g = (...a) => {
    const r = spawnSync('git', ['-C', dir, ...a], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  g('init', '-q', '-b', 'master');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'base\n');
  g('add', '-A');
  g('commit', '-q', '-m', 'base');
  const base = g('rev-parse', 'HEAD');
  g('checkout', '-q', '-b', 'worker-1/c1');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'slice\n');
  g('add', '-A');
  g('commit', '-q', '-m', 'slice');
  const head = g('rev-parse', 'HEAD');
  g('checkout', '-q', 'master');
  return { dir, base, head, tip: () => g('rev-parse', 'master') };
}

async function setupHive(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-partial-done-'));
  const repo = initRepo('partial-done-gt-');
  t.after(() => { rmTree(home); rmTree(repo.dir); });
  const hive = new HiveManager(() => home);
  // Card 3987: a WWR merge waits on Camp's suite; stub it green.
  hive.gtSuiteRunner = async () => ({ ok: true, line: 'wwr gate green' });
  hive.setFfMergeDeps({ repos: { GT: repo.dir, HoHo: '', Camp: '' } });
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'worker-1', name: 'Grookey', provider: 'claude', cwd: home });
  hive.writeTasks([{
    id: 'c1',
    title: 'Partial slice test',
    project: 'WWR',
    assignee: 'worker-1',
    status: 'doing',
    steps: [{ title: 'implement', kind: 'code' }],
    branch: 'worker-1/c1',
    brief: 'slice ready',
    dependsOn: [],
    createdAt: '2026-12-06T00:00:00Z'
  }]);
  const root = path.join(home, 'hive');
  const send = async (agent, msg) => {
    fs.writeFileSync(
      path.join(root, 'agents', agent, 'outbox', `${Math.random().toString(36).slice(2)}.json`),
      JSON.stringify(msg),
      'utf8'
    );
    const n = await hive.routeSettled();
    await hive.campSuiteQueue;
    await hive.routeSettled();
    await hive.flushWrites();
    return n;
  };
  return { hive, repo, send };
}

const GREEN_BODY = 'Slice ready on worker-1/c1.\n10 passed, 0 failed';

test('a done with partial: true is not auto-merged and sends the Boss a decision mail', async (t) => {
  const { hive, repo, send } = await setupHive(t);
  await send('worker-1', {
    to: 'god-1',
    act: 'done',
    cardId: 'c1',
    partial: true,
    subject: 'c1: partial slice',
    body: GREEN_BODY
  });
  assert.equal(repo.tip(), repo.base, 'master must not advance on partial: true');
  const bossInbox = hive.inbox('god-1');
  assert.equal(bossInbox.filter((m) => m.act === 'done').length, 1, 'Boss still receives the done');
  const decisionMail = bossInbox.find((m) => m.from === 'harness' && /Boss decision needed/i.test(m.subject));
  assert.ok(decisionMail, 'Boss receives a decision mail from harness');
  assert.match(decisionMail.body, /partial/i);
  const card = hive.tasks().tasks.find((c) => c.id === 'c1');
  assert.ok(card?.review, 'the card waits on Boss review (blocked is derived from the wait)');
});

test('a done with needsBossDecision {q} is not auto-merged and includes the question in the Boss mail', async (t) => {
  const { hive, repo, send } = await setupHive(t);
  const q = 'Merge this slice, or ask for the full design?';
  await send('worker-1', {
    to: 'god-1',
    act: 'done',
    cardId: 'c1',
    needsBossDecision: { q },
    subject: 'c1: slice needs ruling',
    body: GREEN_BODY
  });
  assert.equal(repo.tip(), repo.base, 'master must not advance when needsBossDecision is set');
  const decisionMail = hive.inbox('god-1').find((m) => m.from === 'harness' && /Boss decision needed/i.test(m.subject));
  assert.ok(decisionMail, 'Boss receives a decision mail from harness');
  assert.ok(decisionMail.body.includes(q), 'decision mail carries the question');
});

test('a plain done (even with partial/decision words in prose body) still auto-merges', async (t) => {
  const { hive, repo, send } = await setupHive(t);
  await send('worker-1', {
    to: 'god-1',
    act: 'done',
    cardId: 'c1',
    subject: 'c1: complete',
    body: `${GREEN_BODY}\nNote: earlier draft was partial; Boss decision needed was resolved.`
  });
  assert.equal(repo.tip(), repo.head, 'plain done without typed partial/needsBossDecision still auto-merges');
  // Card 2396: a close waiting on the worker's paperwork makes the notice a digest line, filed in inbox/.done.
  const autoMerged = [...hive.inbox('god-1'), ...filedDigest(hive, 'god-1')].find((m) => m.from === 'harness' && /auto-merged/i.test(m.subject));
  assert.ok(autoMerged, 'Boss receives auto-merged notice');
});

test('handleHarnessFfMerge skips Camp suite and merge on partial: true, but allows Boss closing merge', (t) => {
  const cards = [{
    id: 'camp-1',
    status: 'blocked',
    assignee: 'w1',
    project: 'PokeCamp',
    branch: 'w1/camp-1',
    tokens: { net: 'same', adds: 'none', removes: 'none', payer: 'worker', reason: 'test' }
  }];
  // The git stub answers every call; the folder only has to exist, since a merge repo missing from disk is a config error.
  const campRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'md-partial-camp-'));
  t.after(() => rmTree(campRepo));
  const deps = {
    repos: { GT: '', HoHo: '', Camp: campRepo },
    git: (_cwd, args) => {
      if (args[0] === 'rev-parse' && args.includes('refs/heads/w1/camp-1^{commit}')) return { status: 0, stdout: 'a'.repeat(40) + '\n', stderr: '' };
      if (args[0] === 'merge-base' && args[1] === '--is-ancestor') return { status: 1, stdout: '', stderr: '' };
      if (args[0] === 'merge-base' && args[2] === 'refs/heads/w1/camp-1') return { status: 0, stdout: 'b'.repeat(40) + '\n', stderr: '' };
      if (args[0] === 'show') return { status: 128, stdout: '', stderr: '' };
      if (args[0] === 'branch') return { status: 0, stdout: '* lime/local\n', stderr: '' };
      if (args[0] === 'rev-parse') return { status: 0, stdout: 'b'.repeat(40) + '\n', stderr: '' };
      return { status: 0, stdout: '', stderr: '' };
    }
  };
  const held = handleHarnessFfMerge('w1', { act: 'done', to: 'boss', cardId: 'camp-1', partial: true, subject: 'camp-1 partial', body: 'ok' }, cards, deps, undefined, false);
  assert.equal(held?.ok, false);
  assert.equal(held?.skipped, true);
  assert.equal(held?.reviewGate, true);
  assert.equal('pendingSuite' in (held ?? {}), false, 'partial done must not queue Camp suite');
  const onClose = handleHarnessFfMerge('w1', { act: 'done', to: 'boss', cardId: 'camp-1', partial: true, subject: 'camp-1 partial', body: 'ok' }, cards, deps, undefined, true);
  assert.equal('pendingSuite' in (onClose ?? {}), true, 'Boss close still proceeds past partialHold');
});

test('PARTIAL_HOLD_CLAIM and MERGE_FALSE_CLAIM name the fields that keep a branch unmerged', async (t) => {
  const { PARTIAL_HOLD_CLAIM, MERGE_FALSE_CLAIM } = loadTs('src/main/harnessFfMerge.ts');
  const partialField = JSON.parse('{' + PARTIAL_HOLD_CLAIM.match(/"partial":true/)[0] + '}');
  const askField = JSON.parse('{' + PARTIAL_HOLD_CLAIM.match(/"needsBossDecision":\{[^}]*\}/)[0] + '}');
  for (const field of [partialField, askField]) {
    const f = await setupHive(t);
    await f.send('worker-1', { to: 'god-1', act: 'done', cardId: 'c1', subject: 'c1', body: GREEN_BODY, ...field });
    assert.equal(f.repo.tip(), f.repo.base, JSON.stringify(field));
  }
  assert.match(MERGE_FALSE_CLAIM, /merge: false.* on the done patch skips auto-merge/);
  const f = await setupHive(t);
  await f.send('god-1', { to: 'harness', act: 'task-patch', body: { id: 'c1', status: 'done', merge: false, result: 'dropped' } });
  assert.equal(f.hive.tasks().tasks.find((c) => c.id === 'c1').status, 'done');
  assert.equal(f.repo.tip(), f.repo.base);
});

// The Boss texts say a merge failure reaches the Boss only when "the worker cannot fix" it.
test('a merge that fails its suite goes back to the worker, not to the Boss', async (t) => {
  const f = await setupHive(t);
  f.hive.gtSuiteRunner = async () => ({ ok: false, reason: 'RelicTests.Stacks failed', failing: ['RelicTests.Stacks'] });
  await f.send('worker-1', { to: 'god-1', act: 'done', cardId: 'c1', subject: 'c1', body: GREEN_BODY });
  await f.hive.campSuiteQueue;
  await f.hive.routeSettled();
  const card = f.hive.tasks().tasks.find((c) => c.id === 'c1');
  assert.equal(f.repo.tip(), f.repo.base, 'nothing merged');
  assert.match(JSON.stringify([card, f.hive.inbox('worker-1')]), /RelicTests\.Stacks failed/, 'the worker side holds the reason');
  assert.equal(card.status, 'todo');
  assert.deepEqual(f.hive.inbox('god-1').filter((m) => m.from === 'harness').map((m) => m.subject), []);
});
