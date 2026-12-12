'use strict';

// A card reassigned to a new worker keeps the former assignee's branch in its fields. The new worker's done naming
// its own <worker>/<card id> branch merges that branch; a done naming a branch of another card is still refused (card 4940).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { handleHarnessFfMerge } = loadTs('src/main/harnessFfMerge.ts');

const CARD = 'task-reassigned-4940';
const WORKER = 'grookey-test';
const roster = [{ id: WORKER, name: 'Grookey' }, { id: 'squirtle-old', name: 'Squirtle' }];
const TESTS_LINE = 'SpiderTests verbatim: Passed!  - Failed:     0, Passed:    31, Skipped:     0, Total:    31, Duration: 75 ms';

const git = (...args) => {
  const r = spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr || r.stdout}`);
  return r.stdout.trim();
};

function makeGT(t, branches) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'reassign-4940-'));
  t.after(() => rmTree(tmp));
  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(repo);
  git('init', '-q', '-b', 'master', repo);
  fs.writeFileSync(path.join(repo, 'base.txt'), 'base');
  git('-C', repo, 'add', 'base.txt');
  git('-C', repo, 'commit', '-qm', 'base');
  for (const b of branches) {
    const wt = path.join(tmp, b.replace(/\//g, '-'));
    git('-C', repo, 'worktree', 'add', '-q', '-b', b, wt, 'master');
    fs.writeFileSync(path.join(wt, `${b.replace(/\//g, '-')}.txt`), b);
    git('-C', wt, 'add', '.');
    git('-C', wt, 'commit', '-qm', b);
  }
  return repo;
}

const card = (over = {}) => ({
  id: CARD, title: 'WWR: reassigned', project: 'WWR', assignee: WORKER, status: 'doing', kind: 'code', brief: 'fix it', dependsOn: [], ...over
});
const done = (body) => ({ act: 'done', to: 'boss', subject: `${CARD} done`, body: `${body}\n${TESTS_LINE}` });
const run = (repo, body, c) => handleHarnessFfMerge(WORKER, done(body), [c], { repos: { GT: repo, HoHo: '' } }, roster);

test('a stale branch field naming the former assignee does not outrank the new assignee\'s own branch', (t) => {
  const repo = makeGT(t, [`grookey/${CARD}`, 'squirtle/old-work']);
  const out = run(repo, `Done. Branch grookey/${CARD}.`, card({ branch: 'squirtle/old-work', reviewPassed: { branch: 'squirtle/old-work' } }));
  assert.ok(out);
  assert.equal(out.branch, `grookey/${CARD}`, JSON.stringify(out));
  assert.ok(!out.refused, JSON.stringify(out));
});

test('a done naming another card\'s branch of the sender is still refused', (t) => {
  const repo = makeGT(t, [`grookey/${CARD}`, 'grookey/other-card']);
  const out = run(repo, 'Done. Branch grookey/other-card.', card());
  assert.ok(out);
  assert.equal(out.refused, true, JSON.stringify(out));
  assert.match(out.reason, /grookey\/other-card/);
});
