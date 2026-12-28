'use strict';

// Card 2183: the harness derives the Token cost from the merge diff and stores card.tokens itself. A worker supplies
// payer+reason only when the diff changes wake, mail or nudge code; the Boss close reuses card.tokens.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { renderableRepo, bossPromptGrows } = require('../test-support/renderable-repo.cjs');
const { hiveSource } = require('../test-support/main-source.cjs');

const { deriveDoneTokens, deriveDiffTokens, WAKE_CALL_NAMES } = loadTs('src/main/harnessFfMerge.ts');
const { tokensError } = loadTs('src/shared/closeFields.ts');
const { closeFieldsReason } = loadTs('src/main/taskPatch.ts');
const { HiveManager } = loadTs('src/main/hive.ts');
const { startPromptText } = loadTs('src/shared/dormantWake.ts');

/** A renderable repo (card 2200) whose branch worker/camp-1 appends `text` to `rel` (a new file when it is absent). */
function repoWith(t, rel, text) {
  return renderableRepo(t, { [rel]: (old) => old + text });
}

const camp = (over = {}) => ({ id: 'camp-1', title: 'T', assignee: 'w1', status: 'doing', project: 'PokeCamp', brief: 'b', branch: 'worker/camp-1', steps: [{ title: 'work', kind: 'code' }], ...over });
const done = () => ({ act: 'done', to: 'boss', subject: 'camp-1 done', body: 'sha abc' });

test('a diff with no prompt text and no wake code derives a valid net same', (t) => {
  const { repo } = repoWith(t, 'tests/red.txt', 'failing tests');
  const d = deriveDiffTokens(repo, 'lime/local', 'worker/camp-1');
  assert.equal(tokensError(d), undefined);
  assert.equal(d.net, 'same');
});

test('a diff that touches wake, mail or nudge code derives nothing: the worker supplies payer and reason', (t) => {
  for (const rel of ['src/main/nudgeTimer.ts', 'src/shared/dormantWake.ts', 'src/main/mailRouter.ts']) {
    const { repo } = repoWith(t, rel, 'export const x = 1;\n');
    assert.equal(deriveDiffTokens(repo, 'lime/local', 'worker/camp-1'), undefined, rel);
  }
});

test('deriveDoneTokens resolves the done card and its branch', (t) => {
  const { repo, deps } = repoWith(t, 'tests/red.txt', 'x');
  const roster = [{ id: 'w1', name: 'Worker' }];
  assert.equal(deriveDoneTokens('w1', done(), [camp()], deps, roster, []).net, 'same');
  assert.equal(deriveDoneTokens('w1', { ...done(), subject: 'camp-2 done' }, [camp({ id: 'camp-2', branch: 'nope/none' })], deps, roster, []), undefined, 'no branch to measure');
  assert.equal(deriveDoneTokens('w1', done(), [camp({ project: 'WWR' })], deps, roster, []), undefined, 'not PokeCamp');
  void repo;
});

/** A done whose prompts are not rendered yet waits in the outbox while the render runs off the main thread (card lovaz2). */
async function routeUntilSettled(hive) {
  for (let i = 0; i < 600; i++) {
    hive.routeOnce();
    if (hive.tasks().tasks.find((x) => x.id === 'camp-1')?.tokens) return;
    await new Promise((r) => setTimeout(r, 100));
  }
}

async function hiveWith(t, deps) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-derive-tokens-hive-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  hive.setFfMergeDeps(deps);
  hive.writeTasks([camp()]);
  const post = (name, msg) => fs.writeFileSync(path.join(home, 'hive', 'agents', 'w1', 'outbox', name), JSON.stringify(msg));
  return { hive, post };
}

test('through the outbox: a done with no tokens field and no prompt text is accepted and card.tokens is derived', async (t) => {
  const { deps } = repoWith(t, 'tests/red.txt', 'x');
  const { hive, post } = await hiveWith(t, deps);
  post('a-done.json', done());
  await routeUntilSettled(hive);
  const c = hive.tasks().tasks.find((x) => x.id === 'camp-1');
  assert.equal(tokensError(c.tokens), undefined, 'the harness stored tokens');
  assert.equal(c.tokens.net, 'same');
  assert.ok(!hive.logTail(100).some((e) => e.kind === 'done-refused-tokens'), 'not refused for tokens');
  assert.equal(hive.inbox('w1').length, 0, 'no refusal mailed back to the worker');
});

test('through the outbox: prompt text growth derives net higher and holds for approval as today', async (t) => {
  const { deps } = renderableRepo(t, bossPromptGrows);
  const { hive, post } = await hiveWith(t, deps);
  post('a-done.json', done());
  await routeUntilSettled(hive);
  const c = hive.tasks().tasks.find((x) => x.id === 'camp-1');
  assert.equal(c.tokens.net, 'higher');
  assert.equal(c.approvalRequired, true);
  assert.equal(c.netHigherHeld, true);
});

test('through the outbox: a diff that changes wake code is still refused until the worker sends payer and reason', async (t) => {
  const { deps } = repoWith(t, 'src/main/nudgeTimer.ts', 'export const x = 1;\n');
  const { hive, post } = await hiveWith(t, deps);
  post('a-done.json', done());
  hive.routeOnce();
  assert.ok(hive.logTail(100).some((e) => e.kind === 'done-refused-tokens' && /payer/.test(e.reason)));
});

test('a Boss close with no tokens arg succeeds on a card the harness derived tokens for', () => {
  const derived = { net: 'same', adds: 'nothing', removes: 'nothing', payer: 'worker', reason: 'derived from the merge diff' };
  const card = camp({ tokens: derived, status: 'doing', steps: [{ title: 'w', kind: 'code' }] });
  const reason = closeFieldsReason(card, { id: 'camp-1', status: 'done' }, [card], () => false);
  assert.ok(!reason || !/tokens/i.test(reason), String(reason));
});

test('neither the worker start prompt nor the Boss prompt tells anyone to retype the tokens field', () => {
  const text = startPromptText({ isGod: false, memoryPath: '/h/a/memory.md', archivePath: '/h/a/memory-archive.md', memoryChars: 10, myTasksPath: '/h/a/my-tasks.md', tasksPath: '/h/tasks.json', inboxDir: '/h/a/inbox', messages: [], tasks: [{ id: 'c1', title: 'T', status: 'doing', project: 'PokeCamp' }] });
  assert.ok(!/Send the same figures as a typed field/.test(text), 'worker start prompt');
  assert.match(text, /payer and reason/);
  const hiveSrc = hiveSource();
  assert.ok(!/add a the typed tokens field/.test(hiveSrc), 'Boss prompt');
});

test('a diff that adds a startFreshIfFree( call in poolAssignment.ts is not derived', (t) => {
  const { repo } = repoWith(t, 'src/main/poolAssignment.ts', 'export function f(h) {\n  h.startFreshIfFree(a, b);\n}\n');
  assert.equal(deriveDiffTokens(repo, 'lime/local', 'worker/camp-1'), undefined);
});

test('a diff that adds a startFreshIfFree( call in poolAssignment.ts is refused for tokens through the outbox', async (t) => {
  const { deps } = repoWith(t, 'src/main/poolAssignment.ts', 'export function f(h) {\n  h.startFreshIfFree(a, b);\n}\n');
  const { hive, post } = await hiveWith(t, deps);
  post('a-done.json', done());
  hive.routeOnce();
  assert.ok(hive.logTail(100).some((e) => e.kind === 'done-refused-tokens' && /payer/.test(e.reason)));
});

test('a diff that only changes a comment in hive.ts still derives', (t) => {
  const { repo } = repoWith(t, 'src/main/hive.ts', '// startFresh( is called when a card starts\n/** deliver( mails it */\nexport const x = 1;\n');
  const d = deriveDiffTokens(repo, 'lime/local', 'worker/camp-1');
  assert.equal(tokensError(d), undefined);
  assert.equal(d.net, 'same');
});

test('every name in WAKE_CALL_NAMES still exists as a function or method in src', () => {
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : /\.tsx?$/.test(e.name) ? [path.join(d, e.name)] : []));
  const src = walk(path.join(__dirname, '..', 'src')).map((p) => fs.readFileSync(p, 'utf8')).join('\n');
  for (const name of WAKE_CALL_NAMES) {
    const def = new RegExp('(function\\s+' + name + '\\s*[(<]|^\\s+(?:private |public |protected |async |static )*' + name + '\\s*\\([^)]*\\)[^;\\n]*\\{)', 'm');
    assert.match(src, def, name + ' no longer exists in src: update WAKE_CALL_NAMES');
  }
});


test('deriveDoneTokens measures against the live Camp base from projects.json, not the legacy lime/local', (t) => {
  const { repo, deps } = repoWith(t, 'tests/red.txt', 'x');
  const roster = [{ id: 'w1', name: 'Worker' }];
  require('node:child_process').spawnSync('git', ['-C', repo, 'branch', '-m', 'lime/local', 'custom/base']);
  assert.equal(deriveDoneTokens('w1', done(), [camp()], { ...deps, bases: { Camp: 'custom/base' } }, roster, []).net, 'same');
  assert.equal(deriveDoneTokens('w1', done(), [camp()], deps, roster, []), undefined, 'the legacy base no longer exists');
});
