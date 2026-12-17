'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const rmTree = require('../test-support/rm-tree.cjs');
const checker = () => require('../tools/camp-weekly-model-check.cjs');

const catalog = {
  providers: {
    claude: [{ id: 'claude-opus' }, { id: 'claude-opus[1m]' }],
    codex: [{}, { id: 'gpt-current' }, { id: 'gpt-other' }],
    antigravity: [{ id: 'Gemini Pro (High)' }],
  },
  retired: { codex: { 'gpt-retired': 'gpt-current' } },
};
const listings = {
  claude: [{ id: 'claude-opus' }],
  codex: [{ id: 'gpt-current' }, { id: 'gpt-other' }, { id: 'gpt-retired' }],
  antigravity: [{ id: 'gemini-pro-high', label: 'Gemini Pro (High)' }],
};
const run = (snapshot, listModels, today = '2026-11-30') => checker().checkModels({
  catalog, state: snapshot, today, listModels,
});

test('an unchanged provider listing produces no report and advances the last clean check date', async () => {
  const first = await run({}, provider => listings[provider]);
  const next = await run(first.state, provider => listings[provider], '2026-12-07');
  assert.deepEqual(first.changes, {});
  assert.deepEqual(next.changes, {});
  assert.deepEqual(next.failures, {});
  assert.equal(next.state.retiredChecked, '2026-12-07');
});

test('a newly listed ID, provider removal and unavailable catalog selection are reported', async () => {
  const first = await run({}, provider => listings[provider]);
  const changed = { ...listings, codex: [{ id: 'gpt-new' }, { id: 'gpt-current' }] };
  const next = await run(first.state, provider => changed[provider]);
  assert.deepEqual(next.changes.codex, {
    newIds: ['gpt-new'],
    goneIds: ['gpt-other', 'gpt-retired'],
    unavailableCatalogIds: ['gpt-other'],
  });
  const repeat = await run(next.state, provider => changed[provider], '2026-12-07');
  assert.deepEqual(repeat.changes, {});
});

test('an older ID recorded once in the catalog retired map is never reported as new', async () => {
  const oldClaude = { ...listings, claude: [{ id: 'claude-opus' }, { id: 'claude-opus-old' }] };
  const withRetired = { ...catalog, retired: { ...catalog.retired, claude: { 'claude-opus-old': 'claude-opus' } } };
  const runWith = (snapshot, list, today = '2026-11-30') => checker().checkModels({ catalog: withRetired, state: snapshot, today, listModels: provider => list[provider] });
  const first = await runWith({}, oldClaude);
  assert.equal(first.changes.claude, undefined);
  const without = await runWith(first.state, listings, '2026-12-07');
  const back = await runWith(without.state, oldClaude, '2026-12-14');
  assert.equal(back.changes.claude, undefined);
});

test('failed and empty listings preserve the previous provider snapshot and clean date', async () => {
  const first = await run({}, provider => listings[provider]);
  const next = await run(first.state, provider => {
    if (provider === 'claude') throw new Error('authentication failed');
    if (provider === 'antigravity') return [];
    return [...listings.codex, { id: 'gpt-new' }];
  }, '2026-12-07');
  assert.match(next.failures.claude, /authentication failed/);
  assert.match(next.failures.antigravity, /empty|no models/i);
  assert.equal(next.state.retiredChecked, '2026-11-30');
  assert.deepEqual(next.changes.codex.newIds, ['gpt-new']);
  assert.equal(next.changes.claude, undefined);
  assert.equal(next.changes.antigravity, undefined);

  const recovered = await run(next.state, provider => provider === 'claude'
    ? [{ id: 'claude-new' }]
    : provider === 'codex' ? [...listings.codex, { id: 'gpt-new' }] : listings[provider],
  '2026-12-14');
  assert.deepEqual(recovered.changes.claude.goneIds, ['claude-opus']);
  assert.equal(recovered.state.retiredChecked, '2026-12-14');
});

test('Claude SDK initialization resolves aliases and keeps concrete model IDs', () => {
  assert.deepEqual(checker().parseClaudeModels([
    { value: 'default', resolvedModel: 'claude-opus' },
    { value: 'opus', resolvedModel: 'claude-opus' },
    { value: 'claude-fable[1m]', resolvedModel: 'claude-fable' },
  ]).map(row => row.id).sort(), ['claude-fable', 'claude-opus']);
});

test('Antigravity TSV keeps both the slug and display name and rejects malformed rows', () => {
  assert.deepEqual(checker().parseAgyModels('gemini-pro-high\tGemini Pro (High)\r\nclaude-opus\tClaude Opus\r\n'), [
    { id: 'gemini-pro-high', label: 'Gemini Pro (High)' },
    { id: 'claude-opus', label: 'Claude Opus' },
  ]);
  assert.throws(() => checker().parseAgyModels('garbled provider output'), /invalid/i);
});

test('CLI planning queues only newer versions and preserves metadata failures', async () => {
  const result = await checker().planCliUpdates({
    installedVersion: provider => ({ claude: '2.1.332', codex: '0.99.0', antigravity: '1.5.20' })[provider],
    publishedVersion: provider => {
      if (provider === 'antigravity') throw new Error('release metadata unavailable');
      return ({ claude: '2.1.331', codex: '0.100.0' })[provider];
    },
  });
  assert.deepEqual(result.updates, [{ provider: 'codex', from: '0.99.0', to: '0.100.0' }]);
  assert.match(result.failures.antigravity, /release metadata unavailable/);
});

function timerFixture(t) {
  const root = fs.mkdtempSync(join(tmpdir(), 'camp-model-check-'));
  t.after(() => rmTree(root));
  const outbox = join(root, 'agents', 'chief', 'outbox');
  const stateDir = join(root, 'model-state');
  fs.mkdirSync(outbox, { recursive: true });
  fs.writeFileSync(join(root, 'registry.json'), JSON.stringify({ godId: 'chief' }));
  const options = {
    mode: 'scan', root, stateDir, catalog, now: new Date('2026-11-30T13:00:00Z'),
    list: provider => listings[provider],
    installed: () => '1.0.0',
    published: () => '1.0.0',
    install: () => assert.fail('an installer was called outside restart'),
  };
  return {
    root,
    run: overrides => checker().runWeekly({ ...options, ...overrides }),
    messages: () => fs.readdirSync(outbox).map(file => JSON.parse(fs.readFileSync(join(outbox, file)))),
    state: () => JSON.parse(fs.readFileSync(join(stateDir, 'state.json'))),
    archive: text => fs.writeFileSync(join(root, 'tasks-archive.jsonl'), text),
  };
}

test('a quiet timer scan files nothing and writes the clean date outside the catalog', async t => {
  const timer = timerFixture(t);
  await timer.run();
  assert.deepEqual(timer.messages(), []);
  assert.equal(timer.state().retiredChecked, '2026-11-30');
});

test('the timer queues a restart now and the watchdog applies it with one combined card', async t => {
  const timer = timerFixture(t);
  await timer.run({
    published: provider => provider === 'codex' ? '1.1.0' : '1.0.0',
    list: provider => {
      if (provider === 'antigravity') throw new Error('sign in to Antigravity');
      return provider === 'codex' ? [...listings.codex, { id: 'new-codex-model' }] : listings[provider];
    },
  });
  assert.deepEqual(timer.messages(), [{ to: 'harness', act: 'restart-camp', body: { when: 'now' } }]);
  const applied = [];
  const install = update => { applied.push(update); return update; };
  await timer.run({ mode: 'apply', install });
  await timer.run({ mode: 'apply', install });
  assert.deepEqual(applied, [{ provider: 'codex', from: '1.0.0', to: '1.1.0' }]);
  const cards = timer.messages().filter(m => m.act === 'task-create');
  assert.equal(cards.length, 1);
  assert.equal(cards[0].body.assignee, 'chief');
  assert.match(cards[0].body.description, /new-codex-model/);
  assert.match(cards[0].body.description, /1\.0\.0 → 1\.1\.0/);
  assert.match(cards[0].body.description, /sign in to Antigravity/);
  assert.equal(timer.state().retiredChecked, undefined);
});

test('a refused weekly restart is sent again on the next scan until boot applies it', async t => {
  const timer = timerFixture(t);
  const outbox = join(timer.root, 'agents', 'chief', 'outbox');
  const published = provider => provider === 'codex' ? '1.1.0' : '1.0.0';
  const restarts = () => fs.readdirSync(outbox).filter(file => file.endsWith('.json'));
  const file = () => { const sent = join(outbox, '.sent'); fs.mkdirSync(sent, { recursive: true });
    for (const f of restarts()) fs.renameSync(join(outbox, f), join(sent, f)); };
  await timer.run({ published });
  assert.deepEqual(restarts(), ['camp-weekly-cli-restart-2026-11-30.json']);
  await timer.run({ published, now: new Date('2026-12-01T13:00:00Z') });
  assert.equal(restarts().length, 1, 'an unfiled restart is not duplicated');
  file();
  await timer.run({ published, now: new Date('2026-12-01T13:00:00Z') });
  assert.equal(restarts().length, 1, 'the refused restart is sent again under a fresh id');
  assert.deepEqual(restarts(), ['camp-weekly-cli-restart-2026-11-30-2.json']);
  assert.deepEqual(JSON.parse(fs.readFileSync(join(outbox, restarts()[0]))), { to: 'harness', act: 'restart-camp', body: { when: 'now' } });
  file();
  const applied = [];
  await timer.run({ mode: 'apply', install: update => { applied.push(update); return update; } });
  assert.deepEqual(applied, [{ provider: 'codex', from: '1.0.0', to: '1.1.0' }]);
  for (const f of restarts()) fs.renameSync(join(outbox, f), join(outbox, '.sent', f));
  await timer.run({ published, now: new Date('2026-12-02T13:00:00Z') });
  assert.deepEqual(restarts(), [], 'no restart after the update applied');
});

test('an installer failure is reported and preserves the previous clean date', async t => {
  const timer = timerFixture(t);
  await timer.run();
  await timer.run({
    now: new Date('2026-12-07T13:00:00Z'),
    published: provider => provider === 'codex' ? '1.1.0' : '1.0.0',
  });
  await timer.run({
    mode: 'apply',
    install: () => { throw new Error('installer returned exit 1'); },
  });
  const cards = timer.messages().filter(m => m.act === 'task-create');
  assert.equal(cards.length, 1);
  assert.match(cards[0].body.description, /installer returned exit 1/);
  assert.equal(timer.state().retiredChecked, '2026-11-30');
});

test('card 5368: a weekly card already moved to tasks-archive.jsonl blocks a second task-create', async t => {
  const scenario = async timer => {
    await timer.run({ published: provider => provider === 'codex' ? '1.1.0' : '1.0.0' });
    await timer.run({ mode: 'apply', install: update => update });
    return timer.messages().filter(m => m.act === 'task-create');
  };
  const [first] = await scenario(timerFixture(t));
  assert.ok(first, 'precondition: the scenario files a card');
  const timer = timerFixture(t);
  t.diagnostic('weekly card id ' + first.body.id);
  timer.archive(JSON.stringify({ ...first.body, status: 'done', archivedAt: '2026-12-01T00:00:00.000Z' }) + '\n');
  assert.deepEqual(await scenario(timer), []);
});
