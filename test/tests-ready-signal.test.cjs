'use strict';

/**
 * The "red tests committed" signal: a worker's task-patch carries
 * testsReady {branch, worktree, head, then?}. The head must exist on the branch.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { planTaskMessage } = loadTs('src/main/taskPatch.ts');

const HEAD = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const card = (extra = {}) => ({ id: 'c1', title: 'T', status: 'doing', assignee: 'charmander', dependsOn: [], ...extra });
const ready = (over = {}) => ({ branch: 'charmander/red', worktree: '/tmp/wt', head: HEAD.slice(0, 10), then: 'implement', uncovered: [], ...over });
const send = (testsReady, over = {}) => planTaskMessage({
  act: 'task-patch', sender: 'charmander', isBoss: false, tasks: [card()], now: '2026-11-12T10:00:00Z',
  body: { id: 'c1', testsReady }, headOnBranch: () => HEAD, ...over
});

test('a worker declares red tests committed; the card stores the full head and when', () => {
  const p = send(ready());
  assert.equal(p.ok, true, p.reason);
  assert.deepEqual(p.patch.testsReady, { branch: 'charmander/red', worktree: '/tmp/wt', head: HEAD, then: 'implement', uncovered: [], declaredAt: '2026-11-12T10:00:00Z' });
});

test('then is derived from the sender role, never chosen: an implementer always gets implement, a tests-only writer handoff (card 2172)', () => {
  const impl = send(ready({ then: 'handoff' }));
  assert.equal(impl.ok, true, impl.reason);
  assert.equal(impl.patch.testsReady.then, 'implement');
  assert.equal(impl.patch.review, undefined, 'an implementer checkpoint is not a Boss review wait');
  assert.deepEqual(impl.thenIgnored, { sent: 'handoff', kept: 'implement' });
  const writer = send(ready({ then: 'implement' }), { senderRole: 'Unit Test Developer' });
  assert.equal(writer.ok, true, writer.reason);
  assert.equal(writer.patch.testsReady.then, 'handoff');
  assert.deepEqual(writer.thenIgnored, { sent: 'implement', kept: 'handoff' });
  const silent = send(ready({ then: undefined }), { senderRole: 'Unit Test Developer' });
  assert.equal(silent.patch.testsReady.then, 'handoff');
  assert.equal(silent.thenIgnored, undefined);
  const agreeing = send(ready({ then: 'implement' }));
  assert.equal(agreeing.thenIgnored, undefined);
});

test('a head that is not on the branch is refused with the reason', () => {
  const p = send(ready(), { headOnBranch: () => null });
  assert.equal(p.ok, false);
  assert.match(p.reason, /testsReady head a1b2c3d4e5 is not a commit on charmander\/red/);
});

test('the head check is asked for the worktree, branch and head given', () => {
  const seen = [];
  send(ready(), { headOnBranch: (wt, br, h) => { seen.push([wt, br, h]); return HEAD; } });
  assert.deepEqual(seen, [['/tmp/wt', 'charmander/red', HEAD.slice(0, 10)]]);
});

test('malformed signals are refused before git is asked', () => {
  const never = () => { throw new Error('git must not be asked'); };
  for (const bad of [
    'text', null, ready({ branch: '' }), ready({ branch: '--x' }), ready({ worktree: 'rel/path' }),
    ready({ head: 'zzz' }), ready({ then: 'maybe' }), { ...ready(), extra: 1 }
  ]) {
    const p = send(bad, { headOnBranch: never });
    assert.equal(p.ok, false, JSON.stringify(bad));
    assert.match(p.reason, /testsReady/);
  }
});

test('only the assignee declares it, and the Boss may not create a card with one', () => {
  const other = planTaskMessage({ act: 'task-patch', sender: 'fuecoco', isBoss: false, tasks: [card()], now: 'x', body: { id: 'c1', testsReady: ready() }, headOnBranch: () => HEAD });
  assert.equal(other.ok, false);
  const created = planTaskMessage({ act: 'task-create', sender: 'god', isBoss: true, tasks: [], now: 'x', body: { id: 'n', title: 'N', testsReady: ready() }, headOnBranch: () => HEAD });
  assert.equal(created.ok, false);
  assert.match(created.reason, /testsReady/);
});

test('the how-to teaches workers the field', () => {
  const { taskPatchHowTo } = loadTs('src/main/taskPatch.ts');
  assert.match(taskPatchHowTo(), /testsReady/);
});

// ─── Proposal-step coverage: the handoff states what its tests leave out ────

test('testsReady must state the steps its tests do not cover, "none" included', () => {
  const never = () => { throw new Error('git must not be asked'); };
  for (const bad of [undefined, '', '   ', 7]) {
    const p = send(ready({ uncovered: bad }), { headOnBranch: never });
    assert.equal(p.ok, false, String(bad));
    assert.match(p.reason, /uncovered/);
  }
});

test('the stated uncovered steps are kept on the card as a list', () => {
  const p = send(ready({ uncovered: [{ step: 2, why: '  expiry alert and chip  ' }] }));
  assert.equal(p.ok, true, p.reason);
  assert.deepEqual(p.patch.testsReady.uncovered, [{ step: 2, why: 'expiry alert and chip' }]);
});

test('the worker how-to teaches the uncovered field', () => {
  const { taskPatchHowTo } = loadTs('src/main/taskPatch.ts');
  assert.match(taskPatchHowTo('/o'), /uncovered/);
});

const closeBy = (tasks, body, sender = 'god') => planTaskMessage({ act: 'task-patch', sender, isBoss: true, tasks, now: 'x', body: { id: 'c1', status: 'done', ...body } });
const withReady = (uncovered, extra = {}) => card({ testsReady: { branch: 'b', worktree: '/w', head: HEAD, then: 'handoff', uncovered, declaredAt: 'x' }, ...extra });

test('the Boss cannot close a card whose tests left steps uncovered, with no follow-up and no coverage line', () => {
  const p = closeBy([withReady('Step 2: reset UI')], { result: 'Merged ff-only' });
  assert.equal(p.ok, false);
  assert.match(p.reason, /uncovered/);
  assert.match(p.reason, /Step 2: reset UI/);
});

// Card 2409: a follow-up card alone no longer closes over an uncovered step; the step goes back to the worker,
// or the close names the follow-up in a typed coverage entry {step, card, outOfScope}.
const handedTo = (id) => ({ coverage: [{ step: 1, evidence: 'abc1234 test t1' }, { step: 2, card: id, outOfScope: 'reset UI lives in the renderer card, not this one' }] });

test('a follow-up card that depends on or names the card no longer closes it by itself (card 2409)', () => {
  const base = withReady('Step 2: reset UI');
  const dep = { id: 'f1', title: 'F', status: 'todo', dependsOn: ['c1'] };
  const named = { id: 'f2', title: 'F', status: 'todo', dependsOn: [], description: 'Follow-up of c1: reset UI' };
  assert.equal(closeBy([base, dep], {}).ok, false);
  assert.equal(closeBy([base, named], {}).ok, false);
  assert.equal(closeBy([base, dep], handedTo('f1')).ok, true);
  assert.equal(closeBy([base, named], handedTo('f2')).ok, true);
});

const SUFFIX_ID = 'task-20261205200718-1973';
const suffixBase = () => card({ id: SUFFIX_ID, testsReady: { branch: 'b', worktree: '/w', head: HEAD, then: 'handoff', uncovered: 'Step 2: reset UI', declaredAt: 'x' }, status: 'doing' });
const closeSuffix = (follow) => planTaskMessage({ act: 'task-patch', sender: 'god', isBoss: true, tasks: [suffixBase(), follow], now: 'x', body: { id: SUFFIX_ID, status: 'done', result: 'Merged ff-only', ...handedTo(follow.id) } });

test('a follow-up whose brief names the full card id counts as the visible follow-up', () => {
  const f = { id: 'f3', title: 'F', status: 'todo', dependsOn: [], brief: 'Follow-up of ' + SUFFIX_ID + ': reset UI' };
  assert.equal(closeSuffix(f).ok, true);
});

test('a follow-up whose related list names the card counts as the visible follow-up', () => {
  const f = { id: 'f4', title: 'F', status: 'todo', dependsOn: [], related: [SUFFIX_ID] };
  assert.equal(closeSuffix(f).ok, true);
});

test('a follow-up whose title or description names the card numeric suffix counts', () => {
  const byTitle = { id: 'f5', title: 'Follow-up of card 1973: reset UI', status: 'todo', dependsOn: [] };
  const byDesc = { id: 'f6', title: 'F', status: 'todo', dependsOn: [], description: 'Follow-up of card 1973: reset UI' };
  assert.equal(closeSuffix(byTitle).ok, true);
  assert.equal(closeSuffix(byDesc).ok, true);
});

test('a suffix inside a longer number, a suffix only in the brief, or another card id do not count', () => {
  const longer = { id: 'f7', title: 'F', status: 'todo', dependsOn: [], description: 'Follow-up of card 19730: reset UI' };
  const briefOnly = { id: 'f8', title: 'F', status: 'todo', dependsOn: [], brief: 'Follow-up of card 1973: reset UI' };
  const otherId = { id: 'f9', title: 'F', status: 'todo', dependsOn: [], description: 'Follow-up of task-20261205200718-1973x and task-20250101000000-1973' };
  assert.equal(closeSuffix(longer).ok, false);
  assert.equal(closeSuffix(briefOnly).ok, false);
  assert.equal(closeSuffix(otherId).ok, false);
});

test('closing is allowed when the Boss sends typed coverage for the original steps; a Coverage line no longer counts', () => {
  const base = withReady('Step 2: reset UI');
  const cov = [1, 2, 3].map((step) => ({ step, evidence: `abc123 test t${step}` }));
  assert.equal(closeBy([base], { coverage: cov }).ok, true);
  assert.equal(closeBy([base], { coverage: cov.slice(0, 1) }).ok, false);
  assert.equal(closeBy([base], { result: 'Coverage: 1 a; 2 b' }).ok, false);
});

test('"none" uncovered, cards without testsReady, and harness closes are not gated', () => {
  assert.equal(closeBy([withReady('none')], {}).ok, true);
  assert.equal(closeBy([withReady('None.')], {}).ok, true);
  assert.equal(closeBy([card()], {}).ok, true);
  assert.equal(closeBy([withReady('Step 2')], {}, 'harness').ok, true);
});

const tokens = { net: 'same', adds: 'one sentence per handoff', removes: 'nothing', payer: 'worker', reason: 'it replaces a separate review message' };

test('closing a PokeCamp card requires the typed tokens field in the closing patch', () => {
  const tasks = [withReady('none', { project: 'PokeCamp', result: 'Tokens: net: same' })];
  const p = closeBy(tasks, { result: 'Merged', notesAppend: 'Review mentioned Tokens: net: same because x' });
  assert.equal(p.ok, false);
  assert.match(p.reason, /typed tokens field/);
  assert.match(p.reason, /net/);
});

test('a PokeCamp closing patch accepts the typed tokens field', () => {
  const p = closeBy([card({ project: 'PokeCamp' })], { result: 'Merged', tokens });
  assert.equal(p.ok, true, p.reason);
  assert.equal(p.patch.status, 'done');
  assert.deepEqual(p.patch.tokens, tokens);
});

test('a dropped PokeCamp card can close without a token review', () => {
  const p = closeBy([card({ project: 'PokeCamp' })], { merge: false, result: 'Dropped' });
  assert.equal(p.ok, true, p.reason);
  assert.equal(p.patch.status, 'done');
});

test('a non-PokeCamp card can close without a token review', () => {
  const p = closeBy([card({ project: 'WWR' })], { result: 'Merged' });
  assert.equal(p.ok, true, p.reason);
  assert.equal(p.patch.status, 'done');
});

// Card 2441: the reviewer records Coverage, Tokens and verdicts; the Boss keeps the coverage field only for cards it closes itself.
test('the Boss closing instructions name the reviewer close-out, its exceptions and the coverage field', (t) => {
  const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
  const { HiveManager } = loadTs('src/main/hive.ts');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-coverage-'));
  const hive = new HiveManager(() => dir);
  t.after(async () => {
    try { await hive.flushCommits(); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  hive.ensureHive();
  const root = hive.root();
  const prompt = hive.injectedPrompt({ id: 'god', name: 'Boss', provider: 'claude', cwd: root, isGod: true }, path.join(root, 'agents', 'god'), root, false, false, undefined, '');
  assert.match(prompt, /REVIEW AND CLOSE:[\s\S]*reviewer agent/);
  assert.match(prompt, /needs_boss[\s\S]*third send-back/);
  assert.match(prompt, /REVIEW AND CLOSE:[\s\S]*PokeCamp[\s\S]*tokens/);
  const bossProto = fs.readFileSync(path.join(root, 'PROTOCOL-BOSS.md'), 'utf8');
  assert.match(bossProto, /## Closing a card/);
  assert.match(bossProto, /## Closing a card[\s\S]*typed `coverage` field/);
  assert.match(bossProto, /## Closing a card[\s\S]*tokens net higher/);
});
