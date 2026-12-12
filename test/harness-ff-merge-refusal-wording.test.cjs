'use strict';

// The decline a worker gets on its card says why its done-merge was refused and what to do
// for that reason: "rebuild on top of master" only when master really moved. Card 2478: the
// decline is a card move (todo, text in the notes), never mail into the worker's session.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');

const git = (...args) => {
  const r = spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr || r.stdout}`);
  return r.stdout.trim();
};

const commit = (dir, rel, text) => {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
  git('-C', dir, 'add', rel);
  git('-C', dir, 'commit', '-qm', rel);
};

const GREEN = 'SpiderTests verbatim: Passed!  - Failed:     0, Passed:    31, Skipped:     0, Total:    31';

async function declineMail(t, { prepare, testText }) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-refusal-wording-'));
  t.after(() => rmTree(home));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'md-refusal-repos-'));
  t.after(() => rmTree(tmp));
  const mainRepo = path.join(tmp, 'main-repo');
  const wt = path.join(tmp, 'worktree');
  // Card 3987: HoHo (target main) keeps worker-test-line gating; a GT done now queues Camp's suite instead.
  git('init', '-q', '-b', 'main', mainRepo);
  commit(mainRepo, 'base.txt', 'base');
  git('-C', mainRepo, 'worktree', 'add', '-q', '-b', 'worker/feature-1', wt, 'main');
  commit(wt, 'src/feature.txt', 'feature work');
  if (prepare) prepare(mainRepo);

  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  hive.setFfMergeDeps({ repos: { GT: '', HoHo: mainRepo } });
  hive.writeTasks([{ id: 'wwr-task-9', title: 'HoHo work', assignee: 'w1', status: 'doing', project: 'HoHo', brief: 'HoHo work', branch: 'worker/feature-1', steps: [{ title: 'work', kind: 'code' }] }]);

  fs.writeFileSync(
    path.join(home, 'hive', 'agents', 'w1', 'outbox', 'done.json'),
    JSON.stringify({ to: 'boss', act: 'done', subject: 'wwr-task-9 done', body: `Branch worker/feature-1 (worktree ${wt})\n${testText}` })
  );
  await hive.routeSettled();

  assert.equal(hive.inbox('w1').length, 0, 'the worker is not mailed');
  const card = hive.tasks().tasks.find((x) => x.id === 'wwr-task-9');
  assert.equal(card.status, 'todo', 'the card goes back to the worker');
  const notes = String(card.notes ?? '');
  return { mail: { subject: notes, body: notes }, mainRepo };
}

const noRebuild = (mail) => {
  const text = `${mail.subject}\n${mail.body}`;
  assert.doesNotMatch(text, /rebuild/i, 'a refusal master did not cause must not ask for a rebuild');
  assert.doesNotMatch(text, /fast-forward/i, 'a refusal master did not cause must not blame the fast-forward');
};

test('gate 3, no test line: mail names the accepted formats and never asks for a rebuild', async (t) => {
  const { mail } = await declineMail(t, { testText: 'All good, tests are green.' });
  noRebuild(mail);
  assert.match(mail.body, /verbatim test result line/i);
  assert.match(mail.body, /<test-run/);
  assert.match(mail.body, /# pass N/);
  assert.match(mail.body, /# fail 0/);
  assert.match(mail.body, /start a line/i, 'node summary lines must each start a line');
  assert.match(mail.subject, /test result line/i);
});

test('gate 3, red run: mail says the tests failed and never asks for a rebuild', async (t) => {
  const { mail } = await declineMail(t, { testText: 'Final run:\n# pass 3\n# fail 2' });
  noRebuild(mail);
  assert.match(`${mail.subject}\n${mail.body}`, /tests failed/i);
  assert.match(mail.body, /# fail 2/, 'the mail quotes the failing line it read');
});

test('gate 2, dirty main tree: mail names the dirty files, never asks the worker to rebuild', async (t) => {
  const { mail } = await declineMail(t, {
    testText: GREEN,
    prepare: (mainRepo) => {
      fs.mkdirSync(path.join(mainRepo, 'src'), { recursive: true });
      fs.writeFileSync(path.join(mainRepo, 'src', 'feature.txt'), 'uncommitted edit in the main tree');
    }
  });
  noRebuild(mail);
  assert.match(mail.body, /src\/feature\.txt/);
  assert.match(mail.body, /uncommitted/i);
});

test('gate 1, master moved: mail still asks for a rebuild on top of the target', async (t) => {
  const { mail } = await declineMail(t, {
    testText: GREEN,
    prepare: (mainRepo) => commit(mainRepo, 'diverged.txt', 'diverged')
  });
  assert.match(mail.subject, /rebuild on top of main and report again/i);
  assert.match(mail.body, /could not be fast-forward merged.*rebuild on top of main and report again/i);
});
