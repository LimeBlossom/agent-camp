'use strict';

// Effort is one live Camp setting (default high) with card and step overrides (task-20261222151751-698,
// Lime 2026-12-22). It replaces the 2026-12-08 constant 'medium'.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

// Loaded inside each test, so a missing module fails that test by name instead of the whole file.
const effort = () => loadTs('src/main/effortSetting.ts');
const LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];
const NOW = '2026-12-22T12:00:00.000Z';

/** A running Camp's saved setting: the test changes `saved.effort` the way the settings UI does. */
function savedSetting(t, initial) {
  const saved = { effort: initial };
  effort().setEffortReader(() => saved.effort);
  t.after(() => effort().setEffortReader(() => undefined));
  return saved;
}

function campHome(t, cards = []) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'md-effort-'));
  const realHome = process.env.HOME;
  process.env.HOME = path.join(base, 'user');
  fs.mkdirSync(process.env.HOME, { recursive: true });
  t.after(() => { process.env.HOME = realHome; rmTree(base); });
  const { HiveManager } = loadTs('src/main/hive.ts');
  const home = path.join(base, 'harness');
  const hive = new HiveManager(() => home);
  hive.ensureHive();
  fs.writeFileSync(path.join(home, 'hive', 'projects.json'), JSON.stringify([{ name: 'MunderDifflin', repo: null }]));
  const tasksFile = path.join(home, 'hive', 'tasks.json');
  const setCards = (list) => fs.writeFileSync(tasksFile, JSON.stringify({ tasks: list }));
  setCards(cards);
  const claudeEffort = async (id) => {
    await hive.ensureAgent({ id, name: id, provider: 'claude', cwd: base }, {});
    return JSON.parse(fs.readFileSync(path.join(home, 'hive/agents', id, 'settings.json'), 'utf8')).effortLevel;
  };
  const codexEffort = (id) => {
    const codexHome = hive.installCodexHooks(path.join(home, 'hive/agents', id), id);
    return /^model_reasoning_effort = "([a-z]+)"$/m.exec(fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8'))[1];
  };
  return { hive, setCards, claudeEffort, codexEffort };
}

const card = (over = {}) => ({ id: 'c1', title: 'T', project: 'MunderDifflin', assignee: 'w1', status: 'doing', priority: 'normal', dependsOn: [], createdAt: NOW, ...over });

const settingsOf = (args) => JSON.parse(args[args.indexOf('--settings') + 1]);
const helperEffort = (level) => settingsOf(loadTs('src/main/claudeHelper.ts').claudeHelperArgv({ task: 't', model: 'm', mode: 'read', effort: level }).args).effortLevel;
const agyLaunch = (slug) => loadTs('src/shared/modelCatalogCheck.ts').atEffort('antigravity', slug, effort().settingEffort());

test('with no saved value, Claude, Codex, helper, inspection, hidden and agy launches carry high', async (t) => {
  savedSetting(t, undefined);
  const { claudeEffort, codexEffort } = campHome(t);
  assert.equal(effort().settingEffort(), 'high');
  assert.equal(await claudeEffort('w1'), 'high');
  assert.equal(codexEffort('w2'), 'high');
  assert.equal(helperEffort(undefined), 'high');
  assert.equal(settingsOf(loadTs('src/main/hiddenClaudeArgs.ts').hiddenClaudeArgs({ model: 'm', disallowedTools: [], addDirs: [] })).effortLevel, 'high');
  assert.ok(loadTs('src/main/codexHelperInspection.ts').codexInspectionConfig('/x/m.json').includes('model_reasoning_effort="high"'));
  assert.equal(agyLaunch('gemini-4-neon-medium'), 'gemini-4-neon-high');
});

test('a setting changed in a running Camp reaches the next launch of each kind', async (t) => {
  const saved = savedSetting(t, 'high');
  const { claudeEffort, codexEffort } = campHome(t);
  assert.equal(await claudeEffort('w1'), 'high');
  saved.effort = 'low';
  assert.equal(await claudeEffort('w1'), 'low');
  assert.equal(codexEffort('w2'), 'low');
  assert.equal(helperEffort(effort().settingEffort()), 'low');
  assert.equal(agyLaunch('gemini-4-neon-medium'), 'gemini-4-neon-low');
  const hidden = loadTs('src/main/hiddenClaudeArgs.ts').hiddenClaudeArgs({ model: 'm', disallowedTools: [], addDirs: [], effort: 'low' });
  assert.equal(settingsOf(hidden).effortLevel, 'low');
  assert.ok(loadTs('src/main/codexHelperInspection.ts').codexInspectionConfig('/x/m.json', 'low').includes('model_reasoning_effort="low"'));
});

test('an agy entry saved as -medium runs at the set effort and back again, and the saved slug is kept', (t) => {
  const saved = savedSetting(t, 'high');
  const { migrateModel } = loadTs('src/shared/modelCatalogCheck.ts');
  assert.equal(migrateModel('antigravity', 'gemini-4-neon-medium'), 'gemini-4-neon-medium', 'config reads must not rewrite the saved effort');
  assert.equal(migrateModel('antigravity', 'gemini-4-neon-high'), 'gemini-4-neon-high');
  assert.equal(agyLaunch('gemini-4-neon-medium'), 'gemini-4-neon-high');
  saved.effort = 'medium';
  assert.equal(agyLaunch('gemini-4-neon-medium'), 'gemini-4-neon-medium');
});

test('agy takes the highest catalog row at or below the set effort; a model with no effort rows is unchanged', () => {
  const { atEffort } = loadTs('src/shared/modelCatalogCheck.ts');
  assert.equal(atEffort('antigravity', 'gemini-4-neon-medium', 'max'), 'gemini-4-neon-xhigh');
  assert.equal(atEffort('antigravity', 'claude-sonnet-5-5-medium', 'xhigh'), 'claude-sonnet-5-5-high');
  assert.equal(atEffort('antigravity', 'gemini-pro-orchestrator-neon', 'high'), 'gemini-pro-orchestrator-neon');
  assert.equal(atEffort('claude', 'claude-opus-5-6', 'high'), 'claude-opus-5-6');
});

test('a refusal or a tier entry keyed by an agy slug still matches at another effort', () => {
  const { sameEntry } = loadTs('src/shared/modelEntry.ts');
  assert.ok(sameEntry({ provider: 'antigravity', model: 'gemini-4-neon-medium' }, { provider: 'antigravity', model: 'gemini-4-neon-high' }));
  assert.ok(!sameEntry({ provider: 'antigravity', model: 'gemini-4-neon-high' }, { provider: 'antigravity', model: 'gemini-4-hydrogen-high' }));
  const { AgyRefusalStore } = loadTs('src/main/agyRefusals.ts');
  const store = new AgyRefusalStore();
  const atMs = Date.parse(NOW);
  store.record({ agentId: 'w1', model: 'gemini-4-neon-high', errorId: 'e1', source: 'server', atMs, seenAtMs: atMs, resetAtMs: atMs + 60_000, message: '' });
  assert.ok(store.active('gemini-4-neon-medium', atMs));
  assert.ok(store.forAgent('w1', 'gemini-4-neon-medium', atMs));
  assert.equal(store.active('gemini-4-hydrogen-high', atMs), undefined);
});

test('an invalid saved value falls back to high and is logged', (t) => {
  savedSetting(t, 'turbo');
  const logged = [];
  t.mock.method(console, 'error', (...a) => logged.push(a.join(' ')));
  assert.equal(effort().settingEffort(), 'high');
  assert.match(logged.join('\n'), /turbo/);
});

test('step effort beats card effort beats the setting on Claude, Codex and agy, and clearing falls back', async (t) => {
  savedSetting(t, 'high');
  const { setCards, claudeEffort, codexEffort } = campHome(t);
  const steps = (stepEffort) => [{ title: 'work', kind: 'code', ...(stepEffort ? { effort: stepEffort } : {}) }];
  const cases = [
    [card({ effort: 'low', steps: steps('max'), tests: false }), 'max'],
    [card({ effort: 'low', steps: steps(), tests: false }), 'low'],
    [card({ steps: steps(), tests: false }), 'high']
  ];
  const { atEffort } = loadTs('src/shared/modelCatalogCheck.ts');
  for (const [c, want] of cases) {
    setCards([c]);
    assert.equal(await claudeEffort('w1'), want);
    assert.equal(codexEffort('w1'), want);
    assert.equal(effort().effortFor(c), want);
    assert.equal(atEffort('antigravity', 'gemini-4-hydrogen-medium', effort().effortFor(c)), `gemini-4-hydrogen-${want === 'max' ? 'xhigh' : want}`);
  }
});

test('an override applies only to sessions on its card', async (t) => {
  savedSetting(t, 'high');
  const first = card({ effort: 'low' });
  const next = card({ id: 'c2', status: 'todo' });
  const { setCards, claudeEffort } = campHome(t, [first, next]);
  assert.equal(await claudeEffort('w1'), 'low');
  assert.equal(await claudeEffort('reviewer'), 'high', 'a review of the card runs at the setting');
  setCards([{ ...first, status: 'done' }, next]);
  assert.equal(await claudeEffort('w1'), 'high', "the same agent's next card is back at the setting");
});

test('a session records the effort it launched with', () => {
  const { ledgerEffort, launchEffort } = loadTs('src/shared/effort.ts');
  assert.equal(launchEffort('claude', 'xhigh'), 'xhigh');
  assert.equal(launchEffort('antigravity', 'xhigh'), undefined);
  assert.equal(ledgerEffort('codex', 'low'), 'low');
  assert.equal(ledgerEffort('antigravity', 'max', 'gemini-4-neon-xhigh'), 'xhigh');
  assert.equal(ledgerEffort('antigravity', 'high', 'gemini-pro-orchestrator-neon'), 'default');
});

test('a headless agent-sdk wake carries the effort to its runner', () => {
  const { buildAgentSdkPayload } = loadTs('src/main/agentSdkWorker.ts');
  const req = { agentId: 'w1', wake: 'card', cwd: '/x', prompt: 'p', effort: 'xhigh' };
  assert.equal(buildAgentSdkPayload(req, { homeDir: '/h' }).effort, 'xhigh');
  const runner = fs.readFileSync(path.join(__dirname, '..', 'resources', 'agent-sdk-worker-runner.mjs'), 'utf8');
  assert.match(runner, /payload\.effort/);
});

const plan = (body, { isBoss = true, sender = isBoss ? 'god' : 'w1', cards = [card()] } = {}) =>
  loadTs('src/main/taskPatch.ts').planTaskMessage({ act: 'task-patch', sender, isBoss, tasks: cards, now: NOW, body: { id: 'c1', ...body } });

test('the Boss sets and clears a card effort with a reason; an unknown level is refused naming the levels', () => {
  const set = plan({ effort: 'xhigh', effortReason: 'Lime asked' });
  assert.equal(set.ok, true, set.reason);
  assert.equal(set.patch.effort, 'xhigh');
  const cleared = plan({ effort: null, effortReason: 'back to the setting' }, { cards: [card({ effort: 'xhigh' })] });
  assert.equal(cleared.ok, true, cleared.reason);
  assert.equal(cleared.patch.effort, undefined);
  assert.ok('effort' in cleared.patch);
  assert.match(plan({ effort: 'low' }).reason, /effortReason/);
  for (const body of [{ effort: 'turbo', effortReason: 'x' }, { steps: [{ title: 'work', kind: 'code', effort: 'turbo' }] }]) {
    const refused = plan(body);
    assert.equal(refused.ok, false);
    for (const level of LEVELS) assert.ok(refused.reason.includes(level), refused.reason);
  }
});

test('a worker cannot set effort on its own card, on the card or on a step', () => {
  for (const body of [{ effort: 'max', effortReason: 'x' }, { steps: [{ title: 'work', kind: 'code', effort: 'max' }] }]) {
    const refused = plan(body, { isBoss: false });
    assert.equal(refused.ok, false, JSON.stringify(body));
    assert.match(refused.reason, /effort/);
  }
});

test('Lime sets a card effort from the card with no reason', () => {
  const set = plan({ effort: 'low' }, { sender: 'human' });
  assert.equal(set.ok, true, set.reason);
  assert.equal(set.patch.effort, 'low');
});

test("the Boss changes the setting only with Lime's words, and old value, new value and quote are logged", () => {
  const { applySetEffort } = loadTs('src/shared/setEffort.ts');
  const saves = [];
  const rows = [];
  const deps = { current: () => 'high', save: (v) => saves.push(v), log: (r) => rows.push(r) };
  assert.equal(applySetEffort({ effort: 'low' }, deps).ok, false);
  const bad = applySetEffort({ effort: 'turbo', effortQuote: 'go faster' }, deps);
  assert.equal(bad.ok, false);
  for (const level of LEVELS) assert.ok(bad.error.includes(level), bad.error);
  assert.deepEqual(saves, []);
  assert.equal(applySetEffort({ effort: 'low', effortQuote: 'drop effort to low' }, deps).ok, true);
  assert.deepEqual(saves, ['low']);
  assert.equal(rows.length, 1);
  assert.deepEqual([rows[0].old, rows[0].new, rows[0].quote], ['high', 'low', 'drop effort to low']);
});

test('set_focus takes the effort setting and refuses it without a quote or from a worker', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'md-effort-tool-'));
  t.after(() => rmTree(root));
  fs.writeFileSync(path.join(root, 'registry.json'), JSON.stringify({ godId: 'god' }));
  const outboxDir = path.join(root, 'outbox');
  fs.mkdirSync(outboxDir);
  const { setFocus } = loadTs('src/main/campTools.ts');
  const call = (agentId, args) => setFocus({ hiveRoot: root, agentId, args, outboxDir });
  assert.equal(call('w1', { effort: 'low', effortQuote: 'q' }).ok, false);
  assert.match(call('god', { effort: 'low' }).error, /effortQuote/);
  assert.deepEqual(fs.readdirSync(outboxDir), []);
  const ok = call('god', { effort: 'low', effortQuote: 'drop effort to low' });
  assert.equal(ok.ok, true, ok.error);
  const [file] = fs.readdirSync(outboxDir);
  const msg = JSON.parse(fs.readFileSync(path.join(outboxDir, file), 'utf8'));
  assert.equal(msg.to, 'harness');
  assert.equal(msg.act, 'set-effort');
  assert.deepEqual(msg.body, { effort: 'low', effortQuote: 'drop effort to low' });
});

test('a max card launches the Claude PTY with --effort max; high does not', async (t) => {
  savedSetting(t, 'high');
  const { hive, setCards } = campHome(t, [card({ effort: 'max' })]);
  const r = await hive.ensureAgent({ id: 'w1', name: 'w1', provider: 'claude', cwd: process.env.HOME }, {});
  assert.equal(r.args[r.args.indexOf('--effort') + 1], 'max');
  setCards([card({ effort: 'low' })]);
  assert.equal((await hive.ensureAgent({ id: 'w1', name: 'w1', provider: 'claude', cwd: process.env.HOME }, {})).args.includes('--effort'), false);
});
