'use strict';

// camp-step-difficulty (Lime 2026-11-30): difficulty belongs on a step, not only on the
// whole card. camp-card-keyed-context is hard, but its first step is a simple test spawn
// and research; every step ran at the card's difficulty, so the easy steps also went to
// the top model. A step's own difficulty picks its session's model and effort, the card's
// is the fallback, and an escalation raises only the step it was sent on.

const HARM = require('../test-support/camp-harm.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { indexSource } = require('../test-support/main-source.cjs');

const steps = () => loadTs('src/shared/cardSteps.ts');
const tiers = () => loadTs('src/shared/modelTiers.ts');
const { pickAgentEntry } = loadTs('src/main/tierPick.ts');
const { planTaskMessage, taskCardHowToBoss } = loadTs('src/main/taskPatch.ts');

const NOW = Date.parse('2026-11-30T12:00:00Z');
const ISO = '2026-11-30T12:00:00Z';
const FABLE = { provider: 'claude', model: 'claude-fable-5-2' };
const OPUS = { provider: 'claude', model: 'claude-opus-5-5' };
const SONNET = { provider: 'claude', model: 'claude-sonnet-5-6' };
const HAIKU = { provider: 'claude', model: 'claude-haiku-5-5' };
const LISTS = { top: [FABLE], strong: [OPUS], medium: [SONNET], light: [HAIKU] };
const HEAD = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const READY = { branch: 'charmander/red', worktree: '/tmp/wt', head: HEAD, then: 'implement', uncovered: [], declaredAt: ISO };
const BASE = { dependsOn: [], createdAt: '2026-11-30T00:00:00Z' };
const cand = (e) => ({ engine: e.model, label: `${e.provider}/${e.model}` });
const done = (step, title) => ({ step, title, kind: 'code', summary: 'ok', by: 'w1', at: ISO });

// The keyed-context shape: an easy tests step on a hard card, then the hard implement step.
const KEYED = [{ title: 'tests', kind: 'code', difficulty: 'easy' }, { title: 'implement', kind: 'code' }];
const THREE = [{ title: 'tests', kind: 'code' }, { title: 'implement', kind: 'code' }, { title: 'review', kind: 'code' }];

/** The fresh-start walk and pick for `card`, through the one place that reads a card's
 *  difficulty, escalation and kind for its current step. */
function pickFor(card, agentTier = 'medium') {
  const { cardWalkFields, resolveAgentWalk } = tiers();
  const f = cardWalkFields(card);
  const walk = resolveAgentWalk({ tiers: LISTS, agentTier, nowMs: NOW, difficulty: f.difficulty, escalation: f.escalation, kind: f.step?.kind });
  return { fields: f, walk, pick: pickAgentEntry({ walk, candidateOf: cand, readings: {}, nowMs: NOW }) };
}

// 1. CardStep carries an optional difficulty, validated like kind.

test('a step may carry difficulty easy, normal or hard, and cardSteps keeps it', () => {
  const { stepsError, cardSteps } = steps();
  for (const d of ['easy', 'normal', 'hard']) {
    assert.equal(stepsError([{ title: 'tests', kind: 'code', difficulty: d }, { title: 'x', kind: 'code' }]), undefined, d);
  }
  assert.deepEqual(cardSteps({ steps: KEYED }), KEYED);
});

test('an invalid step difficulty is refused, naming the step and the allowed values', () => {
  const { stepsError } = steps();
  for (const bad of ['extreme', 'Hard', 3, null, '']) {
    const err = stepsError([{ title: 'tests', kind: 'code' }, { title: 'x', kind: 'code', difficulty: bad }]);
    assert.ok(err, `refused ${JSON.stringify(bad)}`);
    assert.match(err, /steps\[1\]/);
    assert.match(err, /easy, normal, hard/);
  }
  assert.match(stepsError([{ title: 'x', kind: 'code', model: 'x' }]), /title, kind, difficulty and effort/);
});

// 2. The current step's difficulty picks the model; the card's is the fallback.

test("the current step's difficulty is its own when set, else the card's", () => {
  const { currentStep } = steps();
  const card = { difficulty: 'hard', steps: KEYED };
  assert.equal(currentStep(card).difficulty, 'easy');
  assert.equal(currentStep({ ...card, testsReady: READY }).difficulty, 'hard', 'implement has none: the card\'s');
  assert.equal(currentStep({ steps: KEYED, testsReady: READY }).difficulty, undefined, 'neither set: none');
  assert.equal(currentStep({ difficulty: 'easy', kind: 'code' }).difficulty, 'easy', 'default steps take the card\'s');
});

test('a step difficulty picks its model: the easy tests step of a hard card walks light, the implement step strong', () => {
  const card = { id: 'k', difficulty: 'hard', steps: KEYED };
  const one = pickFor(card);
  assert.equal(one.fields.difficulty, 'easy');
  assert.deepEqual(one.pick.entry, HAIKU);
  const two = pickFor({ ...card, testsReady: READY });
  assert.equal(two.fields.difficulty, 'hard');
  assert.deepEqual(two.pick.entry, OPUS);
});

test('a hard step on a normal card walks strong; the normal steps keep the agent tier', () => {
  const card = { id: 'n', difficulty: 'normal', steps: [{ title: 'tests', kind: 'code' }, { title: 'implement', kind: 'code', difficulty: 'hard' }] };
  assert.deepEqual(pickFor(card).pick.entry, SONNET);
  assert.deepEqual(pickFor({ ...card, testsReady: READY }).pick.entry, OPUS);
});

test('with no step difficulty every step runs at the card difficulty, unchanged', () => {
  for (const [difficulty, entry] of [['hard', OPUS], ['easy', HAIKU], ['normal', SONNET], [undefined, SONNET]]) {
    const card = { id: 'c', kind: 'code', ...(difficulty ? { difficulty } : {}) };
    assert.equal(pickFor(card).fields.difficulty, difficulty);
    assert.deepEqual(pickFor(card).pick.entry, entry, `${difficulty} step 1`);
    assert.deepEqual(pickFor({ ...card, testsReady: READY }).pick.entry, entry, `${difficulty} step 2`);
  }
});

test('a step close re-picks for the next step: the session pick is not kept across a difficulty change', () => {
  const { createAgentPicker } = loadTs('src/main/agentPick.ts');
  const { cardWalkFields, resolveAgentWalk } = tiers();
  const s = { cards: [{ id: 'k', status: 'doing', assignee: 'w1', difficulty: 'hard', steps: KEYED }], ledger: [] };
  const p = createAgentPicker({
    now: () => NOW,
    nextCard: () => s.cards[0],
    walk: (_id, _step, card) => {
      const f = cardWalkFields(card);
      return resolveAgentWalk({ tiers: LISTS, agentTier: 'medium', nowMs: NOW, difficulty: f.difficulty, escalation: f.escalation, kind: f.step?.kind });
    },
    pin: () => null,
    usable: () => true,
    readings: () => ({}),
    candidateOf: (_id, e) => cand(e),
    ledger: (row) => s.ledger.push(row),
    reportPin: () => {}
  });
  assert.deepEqual(p.choose({ agentId: 'w1', isGod: false, current: SONNET }).entry, HAIKU);
  s.cards = [{ ...s.cards[0], testsReady: READY }];
  const next = p.choose({ agentId: 'w1', isGod: false, current: HAIKU });
  assert.equal(next.kept, false, 'same kind, different difficulty: walk again');
  assert.deepEqual(next.entry, OPUS);
});

test('the live fresh-start walk and effort read the step difficulty through cardWalkFields', () => {
  const src = indexSource();
  assert.match(src, /cardWalkFields\(/, 'index.ts derives difficulty and escalation from the current step');
  assert.doesNotMatch(src, /isDifficulty\(next\?\.difficulty\)/, "the card's raw difficulty no longer picks the session");
});

// 3. An escalation raises only the step it was sent on.

async function floor(t, card) {
  const { HiveManager } = loadTs('src/main/hive.ts');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-step-difficulty-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  hive.setLiveAgentSource(() => []);
  hive.setModelTiersSource(() => LISTS);
  let current = SONNET;
  hive.setCurrentEntrySource((id) => (id === 'w1' ? current : undefined));
  hive.writeTasks([{ id: 'c', title: 'Card', assignee: 'w1', status: 'blocked', ...BASE, ...card }]);
  const get = () => hive.tasks().tasks.find((x) => x.id === 'c');
  let n = 0;
  const send = (agent, msg) => {
    fs.writeFileSync(path.join(home, 'hive', 'agents', agent, 'outbox', `m${n++}.json`), JSON.stringify(msg), 'utf8');
    return hive.routeOnce();
  };
  const setCard = (patch) => hive.writeTasks([{ ...get(), ...patch }]);
  return { card: get, send, setCard, runOn: (e) => { current = e; } };
}

const rework = (escalate) => ({ to: 'w1', act: 'request', subject: 'rework', body: 'again', rework: 'c', escalate });

test('an escalation records the step it was sent on and raises only that step', async (t) => {
  const { card, send, setCard, runOn } = await floor(t, { difficulty: 'hard', steps: THREE, testsReady: READY });
  runOn(OPUS);
  send('god-1', rework({ reason: 'wrong approach on implement' }));
  assert.equal(card().escalation.step, 2);
  assert.equal(card().escalation.tier, 'top');
  const at2 = pickFor(card());
  assert.deepEqual(at2.pick.entry, FABLE, 'the escalated step walks top first');
  assert.match(at2.pick.reason, /escalated to top/);
  setCard({ stepsDone: [done(2, 'implement')] });
  const { cardEscalation } = tiers();
  assert.equal(cardEscalation(card()), undefined, 'the next step is not escalated');
  const at3 = pickFor(card());
  assert.equal(at3.walk.escalated, undefined);
  assert.equal(at3.walk.tiers.includes('top'), false);
  assert.deepEqual(at3.pick.entry, OPUS, 'step 3 is back on the hard start');
});

test('a hard step on a normal card can escalate; its worker self-escalation is accepted', async (t) => {
  const steps2 = [{ title: 'tests', kind: 'code' }, { title: 'implement', kind: 'code', difficulty: 'hard' }];
  const { card, send } = await floor(t, { difficulty: 'normal', steps: steps2, testsReady: READY, status: 'doing' });
  send('w1', { to: 'harness', act: 'task-patch', body: { id: 'c', escalate: { reason: 'beyond me' } } });
  assert.equal(card().escalation?.step, 2, 'escalation recorded on step 2');
  assert.equal(card().escalation.tier, 'strong');
  assert.deepEqual(pickFor(card()).pick.entry, OPUS);
});

test('an easy step on a hard card can self-escalate', async (t) => {
  const { card, send } = await floor(t, { difficulty: 'hard', steps: KEYED, status: 'doing' });
  send('w1', { to: 'harness', act: 'task-patch', body: { id: 'c', escalate: { reason: 'beyond me' } } });
  assert.equal(card().escalation?.step, 1);
  assert.deepEqual(pickFor(card()).pick.entry, OPUS);
});

test('an escalation stored without a step has expired, and one on the current step still applies', () => {
  const { cardEscalation } = tiers();
  const legacy = { difficulty: 'hard', steps: THREE, testsReady: READY, stepsDone: [done(2, 'implement')], escalation: { reason: 'old', by: 'god', at: 'x', source: 'send-back', tier: 'top' } };
  assert.equal(cardEscalation(legacy), undefined);
  assert.notDeepEqual(pickFor(legacy).pick.entry, FABLE);
  const current = { ...legacy, escalation: { ...legacy.escalation, step: 3 } };
  assert.equal(cardEscalation(current)?.detail, 'old');
  assert.deepEqual(pickFor(current).pick.entry, FABLE);
});

// 4. Tools, patches, prompt text and the card view.

test('create_card and patch_card accept steps[].difficulty and refuse an invalid one', () => {
  const { createCard, patchCard, CAMP_MCP_TOOLS } = loadTs('src/main/campTools.ts');
  const writeFileFn = () => {};
  const made = createCard({ title: 'T', assignee: 'charmander-mv1d931e', project: 'PokeCamp', ...HARM, kind: 'code', difficulty: 'hard', steps: KEYED, outboxDir: '/o', writeFileFn });
  assert.equal(made.ok, true, made.error);
  assert.deepEqual(made.createPayload.body.steps, KEYED);
  const patched = patchCard({ id: 'c1', steps: KEYED, outboxDir: '/o', writeFileFn });
  assert.equal(patched.ok, true, patched.error);
  assert.deepEqual(patched.patchPayload.body.steps, KEYED);
  const bad = patchCard({ id: 'c1', steps: [{ title: 'x', kind: 'code', difficulty: 'brutal' }], outboxDir: '/o', writeFileFn });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /difficulty/);
  for (const name of ['create_card', 'patch_card']) {
    const schema = CAMP_MCP_TOOLS.find((x) => x.name === name).inputSchema.properties.steps;
    assert.deepEqual(schema.items.properties.difficulty?.enum, ['easy', 'normal', 'hard'], `${name} steps take difficulty`);
    assert.match(schema.description, /difficulty/);
  }
});

test('the harness accepts a step difficulty on task-create and task-patch from the Boss', () => {
  const boss = (act, body, tasks) => planTaskMessage({ act, sender: 'god', isBoss: true, tasks, now: ISO, body, headOnBranch: () => HEAD });
  const made = boss('task-create', { id: 'n', title: 'N', kind: 'code', difficulty: 'hard', steps: KEYED }, []);
  assert.equal(made.ok, true, made.reason);
  assert.deepEqual(made.card.steps, KEYED);
  const card = { id: 'c1', title: 'T', status: 'doing', assignee: 'w1', ...BASE };
  const patched = boss('task-patch', { id: 'c1', steps: KEYED }, [card]);
  assert.equal(patched.ok, true, patched.reason);
  assert.deepEqual(patched.patch.steps, KEYED);
  const bad = boss('task-patch', { id: 'c1', steps: [{ title: 'x', kind: 'code', difficulty: 'brutal' }] }, [card]);
  assert.equal(bad.ok, false);
});

test('the Boss prompt texts that describe steps mention a step difficulty', async (t) => {
  assert.match(taskCardHowToBoss('/o'), /steps \([^)]*difficulty/);
  const { HiveManager } = loadTs('src/main/hive.ts');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-step-difficulty-proto-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  const proto = fs.readFileSync(path.join(home, 'hive', 'PROTOCOL-BOSS.md'), 'utf8');
  const section = proto.slice(proto.indexOf('**Set `difficulty`'), proto.indexOf('**Set `kind`'));
  assert.match(section, /step/, 'the difficulty guide says a step can carry its own');
  assert.match(section, /on every card you create\*\*, by your own judgment/);
  assert.doesNotMatch(section, /Start cards at|raise one only|clearly not normal/, 'no standing offset on the Boss\'s difficulty');
});

test("the step view carries a step's difficulty only when it differs from the card's", () => {
  const { stepsView } = steps();
  const v = stepsView({ difficulty: 'hard', steps: [...KEYED, { title: 'review', kind: 'code', difficulty: 'hard' }] });
  assert.deepEqual(v.map((s) => s.difficulty), ['easy', undefined, undefined]);
  const src = fs.readFileSync(path.join(__dirname, '..', 'src/renderer/src/components/TasksKanban.tsx'), 'utf8');
  assert.match(src, /st\.difficulty/, 'the card detail renders the step difficulty');
});
