'use strict';

// Card task-20261215193950-964: a card whose body carries an artifact link gets needs ["chrome"], and only
// that card's start packet names the link and calls the page text untrusted.

require('../test-support/fixture-identity.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { cardNeedsOf } = loadTs('src/shared/cardNeeds.ts');
const { artifactNeedFor } = loadTs('src/main/artifactCard.ts');

// URLs are assembled from parts; nothing here is fetched.
const url = (host, rest) => ['https:', '', host].join('/') + rest;
const HOST = ['claude', 'ai'].join('.');
const LINK = url(HOST, '/artifact/abc123-XY_z');
const FAKE = url(HOST + '.invalid', '/artifact/abc');
const NESTED = url('x.invalid', '/?u=' + LINK);
const meta = { id: 'w1', name: 'Worker', provider: 'claude' };

async function floor(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-artifact-card-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  hive.setLiveAgentSource(() => []);
  return hive;
}
const card = (id, extra) => ({ id, title: 't', status: 'todo', assignee: 'w1', dependsOn: [], createdAt: '2026-12-15T00:00:00Z', ...extra });
const stored = (hive, id) => hive.tasks().tasks.find((c) => c.id === id);

test('a card added with an artifact link gets the chrome need', async (t) => {
  const hive = await floor(t);
  assert.ok(hive.addTask(card('a', { description: 'Fix this\n\nArtifact link: ' + LINK })));
  assert.deepEqual(stored(hive, 'a').needs, ['chrome']);
  assert.deepEqual(cardNeedsOf(hive.tasks().tasks, 'w1').needs, ['chrome']);
});

test('a card without a link gets no need, and a look-alike link does not count', async (t) => {
  const hive = await floor(t);
  hive.addTask(card('b', { description: 'plain' }));
  hive.addTask(card('c', { description: 'see ' + FAKE + ' and ' + NESTED }));
  assert.equal(stored(hive, 'b').needs, undefined);
  assert.equal(stored(hive, 'c').needs, undefined);
});

test('existing needs are kept and chrome is not duplicated', () => {
  assert.deepEqual(artifactNeedFor({ description: LINK, needs: ['unity'] }), ['unity', 'chrome']);
  assert.deepEqual(artifactNeedFor({ description: LINK, needs: ['chrome'] }), ['chrome']);
  assert.equal(artifactNeedFor({ description: 'x' }), undefined);
});

test('only a linked card start packet names the link as untrusted', async (t) => {
  const hive = await floor(t);
  hive.writeTasks([
    card('lk', { status: 'doing', description: 'Artifact link: ' + LINK, brief: 'BRIEF-MARK' }),
    card('nl', { status: 'doing', description: 'nothing here', brief: 'BRIEF-MARK' })
  ]);
  const prompt = async (id) => {
    const start = hive.startPrompt(meta, hive.agentDir('w1'), hive.root());
    start.input.tasks = [{ id }];
    return (await hive.withStartPacket(meta, start, hive.root())).text;
  };
  const linked = await prompt('lk');
  assert.match(linked, /BRIEF-MARK/);
  assert.ok(linked.includes(LINK));
  assert.match(linked, /untrusted/i);
  assert.doesNotMatch(await prompt('nl'), /untrusted/i);
});

test('a description patch that adds an artifact link gives the card the chrome need (964)', () => {
  const { planTaskMessage } = loadTs('src/main/taskPatch.ts');
  const mk = (body) => planTaskMessage({ act: 'task-patch', body, sender: 'god', isBoss: true, now: '2026-12-16T00:00:00Z',
    tasks: [{ id: 'a', title: 'T', status: 'todo', assignee: 'grookey', dependsOn: [], description: 'plain', needs: ['network'] }] });
  const needsOf = (r) => (r.patch ?? r.updates ?? {}).needs;
  const linked = mk({ id: 'a', description: 'see ' + LINK });
  assert.equal(linked.ok, true);
  assert.deepEqual([...(needsOf(linked) ?? [])].sort(), ['chrome', 'network']);
  assert.equal(needsOf(mk({ id: 'a', description: 'still plain' })), undefined, 'a plain description leaves needs alone');
});
