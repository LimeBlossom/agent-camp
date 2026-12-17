'use strict';

/** Card loz5j6: a worker taking over a card moves the card's branch with it (sixth review case of camp-approved-merge-archived-worker). */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');

async function setup(t, card) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-takeover-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'charmander-mv1d931e', name: 'Charmander', provider: 'claude', cwd: home });
  await hive.ensureAgent({ id: 'grookey-abc123', name: 'Grookey', provider: 'claude', cwd: home });
  hive.writeTasks([{
    id: 'c', title: 'Card', assignee: 'charmander-mv1d931e', status: 'blocked', project: 'PokeCamp', steps: [{ title: 'work', kind: 'code' }],
    dependsOn: [], createdAt: '2026-11-12T00:00:00Z', brief: 'b', ...card
  }]);
  return { hive, get: () => hive.tasks().tasks.find((x) => x.id === 'c') };
}

test('a takeover drops a branch typed in the previous worker namespace', async (t) => {
  const { hive, get } = await setup(t, { branch: 'charmander/c', resolvedBranch: 'charmander/c-r2' });
  assert.ok(hive.patchTask('c', { assignee: 'grookey-abc123', status: 'todo' }));
  assert.equal(get().assignee, 'grookey-abc123');
  assert.equal(get().branch, undefined);
  assert.equal(get().resolvedBranch, undefined);
});

test('a takeover drops approveAction.branch and testsReady.branch in the previous worker namespace', async (t) => {
  const { hive, get } = await setup(t, { approveAction: { branch: 'charmander/c', head: 'abc' }, testsReady: { branch: 'charmander/c', head: 'def' } });
  assert.ok(hive.patchTask('c', { assignee: 'grookey-abc123', status: 'todo' }));
  assert.equal(get().approveAction.branch, undefined);
  assert.equal(get().approveAction.head, 'abc');
  assert.equal(get().testsReady.branch, undefined);
  const k = await setup(t, { approveAction: { branch: 'lime/shared', head: 'abc' } });
  assert.ok(k.hive.patchTask('c', { assignee: 'grookey-abc123' }));
  assert.equal(k.get().approveAction.branch, 'lime/shared');
});

test('a takeover keeps a branch outside the previous worker namespace, and one the patch sets', async (t) => {
  const a = await setup(t, { branch: 'lime/shared-work' });
  assert.ok(a.hive.patchTask('c', { assignee: 'grookey-abc123' }));
  assert.equal(a.get().branch, 'lime/shared-work');
  const b = await setup(t, { branch: 'charmander/c' });
  assert.ok(b.hive.patchTask('c', { assignee: 'grookey-abc123', branch: 'grookey/c' }));
  assert.equal(b.get().branch, 'grookey/c');
});

// Review of loz5j6: the new worker's branch is neither <worker>/<card id> nor typed on the card. The merge must not fall
// back to the previous worker's branch (it exists in the repo); it finds nothing, and the done is refused for it.
test('a takeover onto an unconventional, untyped branch resolves no merge branch', async (t) => {
  const { typedMergeBranch } = loadTs('src/main/harnessFfMerge.ts');
  const { hive, get } = await setup(t, { branch: 'charmander/c', resolvedBranch: 'charmander/c' });
  assert.ok(hive.patchTask('c', { assignee: 'grookey-abc123', status: 'todo' }));
  const roster = [{ id: 'grookey-abc123', name: 'Grookey' }];
  const existing = new Set(['charmander/c', 'scratch/odd-name']);
  const gitCmd = (_repo, args) => {
    const ref = args.find((a) => a.startsWith('refs/heads/'))?.slice('refs/heads/'.length)
      ?? args.find((a) => existing.has(String(a).replace(/\^\{commit\}$/, '')));
    return { status: ref && existing.has(String(ref).replace(/\^\{commit\}$/, '')) ? 0 : 1, stdout: 'abc\n', stderr: '' };
  };
  assert.equal(typedMergeBranch('/repo', get(), 'grookey-abc123', roster, gitCmd), null);
  const typed = { ...get(), branch: 'scratch/odd-name' };
  assert.equal(typedMergeBranch('/repo', typed, 'grookey-abc123', roster, gitCmd), 'scratch/odd-name');
});

test('an edit that keeps the assignee keeps the branch', async (t) => {
  const { hive, get } = await setup(t, { branch: 'charmander/c' });
  assert.ok(hive.patchTask('c', { notes: 'n', assignee: 'charmander-mv1d931e' }));
  assert.equal(get().branch, 'charmander/c');
});


test('a takeover from an assignee absent from the registry clears via the id-suffix fallback', async (t) => {
  const { hive, get } = await setup(t, { assignee: 'squirtle-zzz999', branch: 'squirtle/c', resolvedBranch: 'squirtle/c-r2' });
  assert.ok(hive.patchTask('c', { assignee: 'grookey-abc123' }));
  assert.equal(get().branch, undefined);
  assert.equal(get().resolvedBranch, undefined);
});
