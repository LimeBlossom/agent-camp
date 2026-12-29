'use strict';

// Card 4946: patch_my_card ruleCheck, the assignee's word that the recorded rules a merge was held on still hold.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const rmTree = require('../test-support/rm-tree.cjs');
const loadTs = require('../test-support/load-ts.cjs');
const { RULE, OTHER_RULE } = require('../test-support/rule-check-fixture.cjs');

const { planTaskMessage } = loadTs('src/main/taskPatch.ts');
const { patchMyCard } = loadTs('src/main/workerTools.ts');
const { ruleHoldAnswered } = loadTs('src/main/ruleCheck.ts');

const entry = (path) => ({ path, ruleBlob: 'a'.repeat(40), idents: ['ScoreWindPush'], diffDigest: 'd'.repeat(40) });
const HOLD = { entries: [entry(RULE), entry(OTHER_RULE)], head: 'e'.repeat(40), repo: '/r', branch: 'a/c1' };
const card = (extra = {}) => ({ id: 'c1', title: 'T', status: 'doing', assignee: 'a', project: 'PokeCamp', brief: 'b', dependsOn: [], ruleHold: HOLD, ...extra });
const patch = (c, body, sender = 'a', isBoss = false) => planTaskMessage({ act: 'task-patch', body: { id: c.id, ...body }, sender, isBoss, tasks: [c], now: '2026-12-13T10:00:00Z' });
const evidence = { notesAppend: 'ScoreWindPush stays on: rule line 12 still true' };

test('the assignee confirms held rules; the harness stamps what was held, not what the worker typed', () => {
  const p = patch(card(), { ruleCheck: [RULE], ...evidence });
  assert.equal(p.ok, true, p.reason);
  assert.deepEqual(p.patch.ruleChecks, [{ ...entry(RULE), assignee: 'a' }]);
  assert.equal('ruleCheck' in p.patch, false, 'the raw field is not stored');
});

test('confirming one of two rules leaves the hold; confirming the second answers it', () => {
  const one = { ...card(), ruleChecks: patch(card(), { ruleCheck: [RULE], ...evidence }).patch.ruleChecks };
  assert.equal(ruleHoldAnswered(one), false);
  const both = { ...one, ruleChecks: patch(one, { ruleCheck: [OTHER_RULE], ...evidence }).patch.ruleChecks };
  assert.equal(both.ruleChecks.length, 2);
  assert.equal(ruleHoldAnswered(both), true);
  assert.equal(ruleHoldAnswered({ ...both, ruleHold: { ...HOLD, wikilink: true } }), false, 'a dead link needs a commit');
});

test('confirming a rule again replaces its earlier entry', () => {
  const c = card({ ruleChecks: [{ ...entry(RULE), diffDigest: '0'.repeat(40), assignee: 'a' }] });
  assert.deepEqual(patch(c, { ruleCheck: [RULE], ...evidence }).patch.ruleChecks, [{ ...entry(RULE), assignee: 'a' }]);
});

for (const [name, c, body, sender, isBoss, why] of [
  ['no evidence', card(), { ruleCheck: [RULE] }, 'a', false, /notesAppend/],
  ['blank evidence', card(), { ruleCheck: [RULE], notesAppend: '  ' }, 'a', false, /notesAppend/],
  ['a rule that is not held', card(), { ruleCheck: [RULE, '.claude/rules/nope.md'], ...evidence }, 'a', false, /held on/],
  ['an empty list', card(), { ruleCheck: [], ...evidence }, 'a', false, /held on/],
  ['a string', card(), { ruleCheck: RULE, ...evidence }, 'a', false, /held on/],
  ['no hold on the card', card({ ruleHold: undefined }), { ruleCheck: [RULE], ...evidence }, 'a', false, /nothing to confirm/],
  ['another worker', card(), { ruleCheck: [RULE], ...evidence }, 'b', false, /not assigned to you/],
  ['the Boss', card(), { ruleCheck: [RULE], ...evidence }, 'god', true, /ruleCheck/]
]) {
  test('ruleCheck is refused whole: ' + name, () => {
    const p = patch(c, body, sender, isBoss);
    assert.equal(p.ok, false, JSON.stringify(p.patch));
    assert.match(p.reason, why);
  });
}

test('a worker cannot write the stored fields', () => {
  for (const body of [{ ruleChecks: [] }, { ruleHold: null }]) assert.equal(patch(card(), body).ok, false, JSON.stringify(body));
});

// A hand-off to review releases the assignee (card 3523): the worker the card was released from still answers its hold.
const released = (extra = {}) => card({ status: 'todo', assignee: '', releasedBy: 'a', ...extra });

test('the worker a held card was released from confirms its rules, and patches nothing else', () => {
  const p = patch(released(), { ruleCheck: [RULE, OTHER_RULE], ...evidence });
  assert.equal(p.ok, true, p.reason);
  assert.ok(p.patch.ruleChecks.every((c) => c.assignee === 'a'));
  assert.equal(ruleHoldAnswered(released({ ruleChecks: p.patch.ruleChecks })), true);
  for (const [c, body, sender] of [
    [released(), { ruleCheck: [RULE], ...evidence, brief: 'x' }, 'a'],
    [released(), { notesAppend: 'x' }, 'a'],
    [released(), { ruleCheck: [RULE], ...evidence }, 'b'],
    [released({ ruleHold: undefined }), { ruleCheck: [RULE], ...evidence }, 'a'],
    [released({ assignee: 'b' }), { ruleCheck: [RULE], ...evidence }, 'a']
  ]) assert.match(patch(c, body, sender).reason ?? '', /not assigned to you/, JSON.stringify(body));
});

test('patch_my_card queues that confirmation, and refuses other fields on the released card', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'md-rule-patch-'));
  t.after(() => rmTree(root));
  fs.writeFileSync(path.join(root, 'tasks.json'), JSON.stringify({ tasks: [released()] }));
  const outboxDir = path.join(root, 'agents', 'a', 'outbox');
  fs.mkdirSync(outboxDir, { recursive: true });
  const call = (args) => patchMyCard({ id: 'c1', ...args }, { hiveRoot: root, agentId: 'a', outboxDir }, { timeoutMs: 50, pollMs: 5, graceMs: 5 });
  const sent = () => fs.readdirSync(outboxDir).filter((f) => f.includes('patch-')).length;
  assert.match((await call({ brief: 'x' })).content[0].text, /not you/);
  assert.equal(sent(), 0);
  assert.doesNotMatch((await call({ ruleCheck: [RULE], ...evidence })).content[0].text, /not you/);
});
