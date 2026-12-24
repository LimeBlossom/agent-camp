'use strict';

/**
 * Live 2026-12-23 19:15 (tepig): the model was picked for a normal card, the launch took two minutes, a Unity
 * result moved a hard card to the front, and the launch was refused against that card. The hard-model floor
 * judges the card the launch is for: the model pick's card, then the card its start prompt named.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { liftFunctions } = require('../test-support/index-chunks.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { cardWalkFields, HARD_MODEL_WAIT } = loadTs('src/shared/modelTiers.ts');

const card = (id, difficulty, status, minute) => ({
  id, title: id, status, assignee: 'cha', difficulty, project: 'Studio',
  priority: difficulty === 'hard' ? 'high' : 'normal', createdAt: `2026-12-07T0${minute}:00:00Z`
});

/** A worker with a hard card, blocked on its run, and a normal card to work meanwhile. */
function floor(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-launch-card-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const hive = new HiveManager(() => home);
  hive.ensureHive();
  const root = path.join(home, 'hive');
  fs.writeFileSync(path.join(root, 'projects.json'), JSON.stringify([{ name: 'Studio', repo: null }]));
  const cards = (hard, normal = 'todo') => fs.writeFileSync(path.join(root, 'tasks.json'), JSON.stringify({ tasks: [
    card('hard-run', 'hard', hard, 0), card('camp-chrome', 'normal', normal, 1)
  ] }));
  cards('blocked');
  const fns = liftFunctions(['hardLaunchError', 'cardDifficulty', 'sessionCard'], {
    hive,
    cardWalkFields,
    HARD_MODEL_WAIT,
    isGodAgent: () => false,
    spawnModelArg: (_provider, args) => args[1],
    agentWalk: () => ({}),
    hardStepEntry: (_walk, current) => (current.model === 'claude-opus-5-5' ? current : undefined),
    hardStepEntryHasRoom: () => true,
    engineReadings: () => ({}),
    exhaustedEngines: () => ({}),
    isExhausted: () => false,
    candidateFor: (e) => ({ engine: e.model }),
    entryLabel: (e) => e.model
  });
  const refusal = () => fns.hardLaunchError({ id: 'pty-cha', args: ['--model', 'claude-sonnet-5-6'], hive: { id: 'cha' } }, 'claude');
  /** What the model pick does before the launch. */
  const pick = () => hive.notePickedCard('cha', hive.sessionCard('cha')?.id);
  const prompt = () => hive.ensureAgent({ id: 'cha', name: 'Cha', provider: 'claude', cwd: os.tmpdir() });
  return { hive, cards, pick, prompt, refusal };
}

test('a hard card moving in front after the model pick does not refuse the picked launch', (t) => {
  const f = floor(t);
  f.pick();
  f.cards('todo');
  assert.equal(f.refusal(), undefined);
});

test('a hard card moving in front after the start prompt does not refuse that launch', async (t) => {
  const f = floor(t);
  f.pick();
  await f.prompt();
  assert.equal(f.hive.sessionCardOf('cha'), 'camp-chrome', 'precondition: the prompt named the normal card');
  f.cards('todo');
  assert.equal(f.refusal(), undefined);
});

test('a launch with no pick still holds the floor of the first open card', (t) => {
  const f = floor(t);
  f.cards('todo');
  assert.match(f.refusal() ?? '', /hard/i);
});

test('a pick made for the hard card holds its floor', (t) => {
  const f = floor(t);
  f.cards('todo');
  f.pick();
  assert.match(f.refusal() ?? '', /hard/i);
});

test('a new pick outranks the card of an earlier session', async (t) => {
  const f = floor(t);
  f.pick();
  await f.prompt();
  f.cards('todo', 'done');
  f.pick();
  assert.match(f.refusal() ?? '', /hard/i);
});
