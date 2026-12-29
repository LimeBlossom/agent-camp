'use strict';

// A card's engine pin on a step that cannot run it was dropped in silence: a hard card with no steps starts on
// its automatic tests step (kind code), whose walk holds strong models only, so a Fable pin never applied.
// Setting such a pin is refused with what would make it work, and a pin a later step cannot use mails the Boss once.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { indexSource } = require('../test-support/main-source.cjs');

const { planTaskMessage } = loadTs('src/main/taskPatch.ts');
const { stepEngineBlock } = loadTs('src/main/cardEngineGate.ts');
const { createAgentPicker } = loadTs('src/main/agentPick.ts');
const { HiveManager } = loadTs('src/main/hive.ts');
const { cardWalkFields, resolveAgentWalk } = loadTs('src/shared/modelTiers.ts');

const NOW_ISO = '2026-12-23T12:00:00Z';
const NOW = Date.parse(NOW_ISO);
const FABLE = { provider: 'claude', model: 'claude-fable-5-2' };
const OPUS = { provider: 'claude', model: 'claude-opus-5-5' };
const SOL = { provider: 'codex', model: 'gpt-6.2-sol' };
const SONNET = { provider: 'claude', model: 'claude-sonnet-5-6' };
const HAIKU = { provider: 'claude', model: 'claude-haiku-5-5' };
const TIERS = { top: [FABLE], strong: [OPUS, SOL], medium: [SONNET], light: [HAIKU] };
const PIN = 'claude/claude-fable-5-2';
const QUOTE = 'Use Fable for this one.';
const VISUAL = { title: 'look', kind: 'visual-judgment' };
const CODE = { title: 'implement', kind: 'code' };
const TESTS_READY = { then: 'implement' };

const card = (extra = {}) => ({ id: 'c1', title: 'A card', kind: 'code', difficulty: 'hard', status: 'todo', assignee: 'w1', dependsOn: [], ...extra });

function plan(over, { exclusion, cfg = {}, act = 'task-patch', stored = card() } = {}) {
  return planTaskMessage({
    act, sender: 'boss', isBoss: true, now: NOW_ISO,
    tasks: act === 'task-create' ? [] : [stored],
    cardEngineBlock: (c, engine) => stepEngineBlock(c, engine, {
      cfg: { modelTiers: TIERS, ...cfg }, nowMs: NOW,
      ...(exclusion && c.assignee ? { exclusion } : {})
    }),
    body: { id: 'c1', ...over }
  });
}
const pin = (over = {}, opts) => plan({ engine: PIN, engineQuote: QUOTE, ...over }, opts);

test('a Fable pin on a hard card with no steps is refused, naming the step, its kind and what would make it work', () => {
  const p = pin();
  assert.equal(p.ok, false);
  assert.match(p.reason, /claude\/claude-fable-5-2 refused/);
  assert.match(p.reason, /step 1\/2 tests \(code\)/);
  assert.match(p.reason, /kind code, difficulty hard/);
  assert.match(p.reason, /visual-judgment step/);
  assert.match(p.reason, /difficulty normal/);
  assert.doesNotMatch(p.reason, /once step/, 'the later code step is hard too, so it is not offered');
});

test('a new card that sets the same pin is refused the same way', () => {
  const { id: _id, status: _status, dependsOn: _deps, assignee: _assignee, ...fields } = card();
  const p = pin(fields, { act: 'task-create' });
  assert.equal(p.ok, false);
  assert.match(p.reason, /refused: c1 is on step 1\/2 tests \(code\)/);
  assert.match(p.reason, /visual-judgment step/);
});

test('the changes the refusal offers make the pin work, in the same edit', () => {
  const visual = pin({ steps: [VISUAL, CODE] });
  assert.equal(visual.ok, true, visual.reason);
  assert.equal(visual.patch.engine, PIN);
  const normal = pin({ difficulty: 'normal' });
  assert.equal(normal.ok, true, normal.reason);
  assert.equal(normal.patch.engine, PIN);
});

test('a strong pin on the hard step is still accepted', () => {
  const p = pin({ engine: 'codex/gpt-6.2-sol' });
  assert.equal(p.ok, true, p.reason);
});

test('a later step that can run the pin is named', () => {
  const p = pin({}, { stored: card({ steps: [{ ...CODE, difficulty: 'hard' }, VISUAL] }) });
  assert.equal(p.ok, false);
  assert.match(p.reason, /set it once step 2\/2 look \(visual-judgment\) is current/);
  assert.doesNotMatch(p.reason, /difficulty normal/, 'an art card always runs its art and code steps hard');
});

test('a card with no kind still gets the visual-judgment remedy', () => {
  const p = pin({}, { stored: card({ kind: undefined, testsReady: TESTS_READY }) });
  assert.equal(p.ok, false);
  assert.match(p.reason, /step 2\/2 work/);
  assert.match(p.reason, /kind not set/);
  assert.match(p.reason, /visual-judgment step/);
});

test('a pin the worker itself cannot run is refused with that reason and points at another worker', () => {
  const exclusion = (e) => (e.provider === 'codex' ? 'codex is not installed' : null);
  const p = pin({ engine: 'codex/gpt-6.2-sol' }, { exclusion, stored: card({ difficulty: 'normal' }) });
  assert.equal(p.ok, false);
  assert.match(p.reason, /codex is not installed/);
  assert.match(p.reason, /give the card to a worker that can run codex\/gpt-6\.2-sol/);
});

test('an engine reserved for other kinds is refused with the reservation', () => {
  const reservations = [{ ...SOL, kinds: ['image-making'], until: '2027-06-01T00:00:00Z' }];
  const p = pin({ engine: 'codex/gpt-6.2-sol' }, { cfg: { reservations } });
  assert.equal(p.ok, false);
  assert.match(p.reason, /reserved until 2027-06-01 for image-making/);
});

test('an edit that does not set the engine is not refused for a pin already on the card', () => {
  const stored = card({ engine: PIN });
  const p = plan({ notesAppend: 'a note' }, { stored });
  assert.equal(p.ok, true, p.reason);
  const cleared = plan({ engine: null }, { stored });
  assert.equal(cleared.ok, true, cleared.reason);
});

function picker(first) {
  const s = { card: first, mails: [], readings: {} };
  const p = createAgentPicker({
    now: () => NOW,
    nextCard: () => s.card,
    walk: (_id, _step, c, req) => {
      const { step, difficulty, escalation } = cardWalkFields(c);
      return resolveAgentWalk({ tiers: TIERS, agentTier: 'strong', isGod: req.isGod, nowMs: NOW, difficulty: req.isGod ? undefined : difficulty, escalation, kind: step?.kind });
    },
    pin: () => null,
    usable: () => true,
    readings: () => s.readings,
    candidateOf: (_id, e) => ({ engine: e.model, label: e.model }),
    ledger: () => {},
    reportPin: (id, text) => s.mails.push({ id, text })
  });
  const choose = (current, over = {}) => p.choose({ agentId: 'w1', isGod: false, current, ...over });
  return { s, choose };
}

test('a step change that makes the pin ineligible mails the Boss once, naming the pin, the step and the pick', () => {
  const { s, choose } = picker(card({ engine: PIN, steps: [VISUAL, CODE] }));
  assert.deepEqual(choose().entry, FABLE);
  assert.equal(s.mails.length, 0, 'the pin ran, so there is nothing to report');

  s.card = { ...s.card, stepsDone: [{ step: 1 }] };
  assert.deepEqual(choose(FABLE).entry, OPUS);
  assert.equal(s.mails.length, 1);
  const [mail] = s.mails;
  assert.equal(mail.id, 'w1');
  assert.match(mail.text, /c1 is pinned to claude\/claude-fable-5-2/);
  assert.match(mail.text, /step 2\/2 implement \(code\)/);
  assert.match(mail.text, /picked claude\/claude-opus-5-5 instead/);

  // SONNET as the current engine defeats the kept pick, so this is a second real pick of the same step.
  assert.equal(choose(SONNET).kept, false);
  assert.equal(s.mails.length, 1, 'the same step mails once');
});

test('a second card with the same pin mails for that card too', () => {
  const { s, choose } = picker(card({ engine: PIN, steps: [VISUAL, CODE], stepsDone: [{ step: 1 }] }));
  assert.deepEqual(choose(SONNET).entry, OPUS);
  s.card = { ...s.card, id: 'c2' };
  assert.deepEqual(choose(OPUS).entry, OPUS);
  assert.equal(s.mails.length, 2);
  assert.match(s.mails[1].text, /c2 is pinned to claude\/claude-fable-5-2/);
  assert.match(s.mails[1].text, /picked claude\/claude-opus-5-5 instead/);
  assert.equal(choose(OPUS).kept, true);
  assert.equal(s.mails.length, 2, 'the same card mails once');
});

test('a headless wake (report: false) mails too, since it is the only pick that worker makes', () => {
  const { s, choose } = picker(card({ engine: PIN }));
  choose(undefined, { report: false });
  assert.equal(s.mails.length, 1);
});

test('a pin set aside for quota alone sends no mail', () => {
  const { s, choose } = picker(card({ engine: 'claude/claude-opus-5-5' }));
  s.readings = { [OPUS.model]: { percent: 100, roomAtMs: NOW + 60_000 } };
  assert.equal(choose().entry, null, 'a spent card engine is waited for');
  assert.equal(s.mails.length, 0);
});

test('the Boss is not mailed about a pin on a card it only holds', () => {
  const { s, choose } = picker(card({ engine: PIN }));
  choose(OPUS, { isGod: true });
  assert.equal(s.mails.length, 0);
});

test('HiveManager hands the check to the planner, so the Boss reads the refusal and the card is unchanged', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-engine-gate-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'boss', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  hive.setCardEngineBlock((c, engine) => stepEngineBlock(c, engine, { cfg: { modelTiers: TIERS }, nowMs: NOW }));
  hive.writeTasks([card()]);

  const preview = hive.previewTaskMessage('boss', 'task-patch', { id: 'c1', engine: PIN, engineQuote: QUOTE });
  assert.equal(preview.ok, false);
  assert.match(preview.reason, /step 1\/2 tests \(code\)/);
  assert.equal(hive.tasks().tasks.find((x) => x.id === 'c1').engine, undefined);
});

test('raising a pinned card to hard is refused, and a card already past its pin can still be edited', () => {
  const normal = card({ difficulty: 'normal', engine: PIN });
  const raised = plan({ difficulty: 'hard' }, { stored: normal });
  assert.equal(raised.ok, false);
  assert.match(raised.reason, /claude\/claude-fable-5-2 refused/);
  assert.equal(plan({ difficulty: 'hard' }, { stored: card({ engine: PIN }) }).ok, true);
});

test('a Sonnet pin on a writing step is refused with the writing ruling', () => {
  const p = pin({ engine: 'claude/claude-sonnet-5-6' }, { stored: card({ difficulty: 'normal', kind: 'writing' }) });
  assert.equal(p.ok, false);
  assert.match(p.reason, /writing/);
});

test('main wires the check with the live config and the worker\'s own limits', () => {
  const src = indexSource();
  const at = src.indexOf('hive.setCardEngineBlock(');
  assert.ok(at >= 0, 'main never sets the check, so no pin would be refused');
  assert.match(src.slice(at, at + 700), /stepEngineBlock\(card, engine, \{ cfg: readConfig\(\)[\s\S]*?exclusionFor\(worker, false\)/);
});

const AGY = 'antigravity/gemini-3.8-pro';

test('a set engine runs on a hard art step though no tier lists it, as the pick walk has it', () => {
  const art = card({ kind: 'image-making', steps: [{ title: 'draw', kind: 'image-making' }] });
  const p = plan({ engine: AGY, engineQuote: 'Use Gemini for this one.' }, { stored: art });
  assert.equal(p.ok, true, p.reason);
});

test('an image-only engine set on a code step is refused, as the pick would skip it', () => {
  const code = card({ difficulty: 'normal', steps: [CODE] });
  const p = plan({ engine: AGY, engineQuote: 'Use Gemini for this one.' }, { stored: code, cfg: { imageOnlyProviders: ['antigravity'] } });
  assert.equal(p.ok, false);
  assert.match(p.reason, /antigravity is set to image-making work only/);
});
