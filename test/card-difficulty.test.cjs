'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');
const { indexSource } = require('../test-support/main-source.cjs');

const { hardestOpenDifficulty, engineOrderFor, isDifficulty } = loadTs('src/shared/difficulty.ts');
const { tierWalk } = loadTs('src/shared/modelTiers.ts');
const { DEFAULT_EFFORT, launchEffort, ledgerEffort } = loadTs('src/shared/effort.ts');
const { planTaskMessage } = loadTs('src/main/taskPatch.ts');
const { summarizeLedger } = loadTs('src/main/engineLedger.ts');

const card = (id, status, extra = {}) => ({ id, title: `T ${id}`, status, assignee: 'bulb', dependsOn: [], ...extra });

test('the hardest open card wins; done, blocked, unset and other agents\' cards do not count', () => {
  const tasks = [
    card('a', 'todo', { difficulty: 'easy' }),
    card('b', 'doing', { difficulty: 'normal' }),
    card('c', 'done', { difficulty: 'hard' }),
    card('d', 'blocked', { difficulty: 'hard' }),
    card('e', 'todo', { difficulty: 'hard', assignee: 'grookey' }),
    card('f', 'todo'),
    card('g', 'todo', { difficulty: 'bogus' })
  ];
  assert.equal(hardestOpenDifficulty(tasks, 'bulb'), 'normal');
  assert.equal(hardestOpenDifficulty([...tasks, card('h', 'todo', { difficulty: 'hard' })], 'bulb'), 'hard');
  assert.equal(hardestOpenDifficulty([card('f', 'todo')], 'bulb'), undefined, 'no field anywhere: picks as before');
});

test('spawn engines keep the request order; hard only sends weak engines to the back', () => {
  const engines = ['claude', 'codex', 'antigravity'];
  const isWeak = (e) => e === 'antigravity';
  assert.deepEqual(engineOrderFor(engines, 'hard', isWeak), ['claude', 'codex', 'antigravity']);
  assert.deepEqual(engineOrderFor(['antigravity', 'claude'], 'hard', isWeak), ['claude', 'antigravity']);
  assert.deepEqual(engineOrderFor(engines, 'easy'), engines);
  assert.deepEqual(engineOrderFor(engines, undefined), engines);
});

test('every Claude and Codex session launches at the given effort; agy carries it in its slug and passes none', () => {
  assert.equal(DEFAULT_EFFORT, 'high');
  assert.equal(launchEffort('claude', 'high'), 'high');
  assert.equal(launchEffort('codex', 'low'), 'low');
  assert.equal(launchEffort('antigravity', 'high'), undefined);
  assert.equal(ledgerEffort('claude', 'high'), 'high');
  assert.equal(ledgerEffort('codex', 'low'), 'low');
  assert.equal(ledgerEffort('antigravity', 'high'), 'default');
});

test('difficulty no longer maps to an effort', () => {
  assert.equal(loadTs('src/shared/difficulty.ts').difficultyEffort, undefined);
  assert.equal(loadTs('src/shared/difficulty.ts').DIFFICULTY_EFFORT, undefined);
});

test('the Boss may set or clear difficulty; a worker may not; a bad value is refused', () => {
  const tasks = [card('a', 'todo')];
  const boss = (body) => planTaskMessage({ act: 'task-patch', body, sender: 'god', isBoss: true, tasks, now: 'n' });
  assert.equal(boss({ id: 'a', difficulty: 'hard' }).patch.difficulty, 'hard');
  const cleared = boss({ id: 'a', difficulty: null });
  assert.ok(cleared.ok && 'difficulty' in cleared.patch && cleared.patch.difficulty === undefined);
  assert.match(boss({ id: 'a', difficulty: 'brutal' }).reason, /difficulty must be one of easy, normal, hard/);
  const worker = planTaskMessage({ act: 'task-patch', body: { id: 'a', difficulty: 'easy' }, sender: 'bulb', isBoss: false, tasks, now: 'n' });
  assert.equal(worker.ok, false);
  const created = planTaskMessage({ act: 'task-create', body: { id: 'n', title: 'x', difficulty: 'easy' }, sender: 'god', isBoss: true, tasks, now: 'n' });
  assert.equal(created.card.difficulty, 'easy');
  assert.equal(isDifficulty('normal'), true);
});

test('ledger summary splits rows by difficulty', () => {
  const text = [
    { ts: 1, kind: 'start', workerId: 'w1', provider: 'codex', chosenBy: 'ladder', difficulty: 'hard' },
    { ts: 2, kind: 'start', workerId: 'w2', provider: 'codex', chosenBy: 'ladder' }
  ].map((e) => JSON.stringify(e)).join('\n');
  assert.deepEqual(summarizeLedger(text).map((r) => r.engine).sort(), ['codex [ladder, hard]', 'codex [ladder]']);
});


test('fresh session difficulty follows the next card, including priority and doing order', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const ts = require('typescript');
  const vm = require('node:vm');
  const { openCards } = loadTs('src/main/todoNudge.ts');
  const source = indexSource();
  const fn = ['cardDifficulty(agentId: string): Difficulty | undefined', 'nextOpenCard(agentId: string): NudgeCard | undefined', 'sessionCard(agentId: string): NudgeCard | undefined']
    .map((sig) => source.match(new RegExp(`function ${sig.replace(/[()|]/g, '\\$&')} \\{[\\s\\S]*?\\n\\}`))[0]).join('\n');
  let ledger = [card('easy-first', 'todo', { priority: 'high', difficulty: 'easy' }), card('hard-later', 'todo', { priority: 'low', difficulty: 'hard' })];
  const { cardWalkFields } = loadTs('src/shared/modelTiers.ts');
  const { sessionCards } = loadTs('src/shared/dormantWake.ts');
  const ctx = { openCards, cardWalkFields, sessionCards, tasksOf: x => x, hive: { sessionCard: (id) => sessionCards(id, ledger, [])[0] } };
  vm.createContext(ctx);
  vm.runInContext(ts.transpileModule(fn, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, ctx);
  assert.equal(ctx.cardDifficulty('bulb'), 'easy');
  assert.deepEqual(tierWalk('strong', ctx.cardDifficulty('bulb')), ['light', 'medium', 'strong']);
  ledger[1].status = 'doing';
  assert.equal(ctx.cardDifficulty('bulb'), 'hard');
  ledger[1].status = 'done';
  delete ledger[0].difficulty;
  assert.equal(ctx.cardDifficulty('bulb'), undefined, 'later cards cannot override an unset current card');
});

test('the Boss on a hard card launches at the set effort and the ledger records what the launch used', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const ts = require('typescript');
  const vm = require('node:vm');
  const source = indexSource();
  const fn = source.match(/function spawnEffort\(id: string, provider: string\): EffortLevel \| undefined \{[\s\S]*?\n\}/)[0];
  const decl = "const spawnedEffort = new Map<string, string>();";
  assert.ok(source.includes(decl));
  const ctx = { launchEffort, ledgerEffort, effortFor: () => 'high', sessionCard: () => undefined };
  vm.createContext(ctx);
  vm.runInContext(ts.transpileModule(decl + '\n' + fn + '\nthis.spawnEffort = spawnEffort; this.spawnedEffort = spawnedEffort;', { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, ctx);
  assert.equal(ctx.spawnEffort('god', 'claude'), 'high');
  assert.equal(ctx.spawnedEffort.get('god'), 'high', 'a hard card used to record "default" while launching xhigh');
  assert.equal(ctx.spawnEffort('w1', 'antigravity'), undefined);
  assert.equal(ctx.spawnedEffort.get('w1'), 'default');
});
