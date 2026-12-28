'use strict';

// Card 778 asked Lime "Backlog this investigation, or research it now?". He reads asks on the board, not the card,
// and could not tell what it was about. An ask that names nothing is refused on every way in.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const HARM = require('../test-support/camp-harm.cjs');

const { undefinedSubjectError } = loadTs('src/shared/askSubject.ts');
const { askLime, createCard, patchCard } = loadTs('src/main/campTools.ts');
const { planTaskMessage } = loadTs('src/main/taskPatch.ts');

const NOW = '2026-12-23T18:00:00Z';
const ASK_778 = '**Backlog this investigation, or research it now?**';
const NAMED = "**Research moving the game's text into translation files now, or backlog it?**";
const card = () => ({ id: 'c1', title: 'T', assignee: 'w1', status: 'doing', project: 'PokeCamp', dependsOn: [], createdAt: NOW });

test('an opener that only points at the card is refused, and the reason quotes it', () => {
  assert.match(undefinedSubjectError(ASK_778) ?? '', /"Backlog this investigation, or research it now\?"[\s\S]*name the thing in plain words/);
  for (const q of [
    '**Ship it?**',
    '**Keep it?** The teal version is attached.',
    '**Merge this card?**',
    '**Should we do this work now?**',
    '**Approve the above?**',
    '**Approve the proposal?**',
    "**Isn't this done?**",
    "**It's ready. Ship it?**",
    '**Isn’t this done?**',
    '**Is that OK, or should they wait?**',
    '**Raise it to 80?**',
    '**Raise it to 500?**',
    '**Merge #646 now, or hold it?**',
    "**Can't we ship it?**",
    "**Won't we need it?**",
    '**Won’t we need it?**',
    "**Shan't we keep it?**",
    "**Ain't that done?**",
    '**We cannot keep it, drop it?**',
    'Backlog this investigation, or research it now?'
  ]) assert.ok(undefinedSubjectError(q), q);
});

test('asks that name their subject pass', () => {
  for (const q of [
    NAMED,
    "**Ship 'Moonrise' now, or hold it?**",
    '**Ship 1.0 now, or hold it?**',
    '**Ship ‘Moonrise’ now, or hold it?**',
    "**Ship 'Next Up' now, or hold it?**",
    "**Ship '2048' now, or hold it?**",
    "**Keep 'Moonrise Bay' as it is?**",
    '**Ship the new title screen?**',
    '**Ship the new title screen, or hold it?**',
    '**Title screen: ship it?**',
    '**The title screen is done. Ship it?**',
    '**Merge it? Token cost: higher.** Say good.',
    '**Merge `grookey/festival-form-fix`?**',
    '**Merge the branch?**',
    '**Do these pulse colors look right?**',
    '**Keep the Unity-wait change? It adds 178 characters.**',
    '**Should Charmander fix the guard?** Yes or no.',
    '**Which Wrenchwattle: Astra or Charmander?**',
    '**Which look?**',
    '**Pick one**\n- **A.** red\n- **B.** blue',
    '**Approve?**',
    '**この変更を適用しますか?**'
  ]) assert.equal(undefinedSubjectError(q), null, q);
});

test('every question on the sample board passes', () => {
  const board = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'ui-screenshots', '2422', 'tasks-fixture.json'), 'utf8'));
  const asks = board.tasks.flatMap((t) => t.humanQA ?? []).map((e) => e.q);
  assert.ok(asks.length > 0, 'the fixture has questions');
  assert.deepEqual(asks.filter((q) => undefinedSubjectError(q)), []);
});

const plan = (act, body, sender = 'god') => planTaskMessage({ act, body, sender, isBoss: true, tasks: [card()], now: NOW });
/** Every way in for a question. */
const PATHS = {
  ask_lime: (h, q) => askLime({ hiveRoot: h.root, agentId: 'god', cardId: 'c1', kind: 'decision', questionMd: q, answers: 'yes_no', outboxDir: h.out }),
  'create_card question_md': (h, q) => createCard({ hiveRoot: h.root, title: 'Text', project: 'PokeCamp', assignee: 'w1', ...HARM, questionMd: q, answers: 'yes_no', outboxDir: h.out }),
  'patch_card humanQAAppend': (h, q) => patchCard({ hiveRoot: h.root, id: 'c1', humanQAAppend: { q, answers: 'yes_no' }, outboxDir: h.out }),
  'outbox task-patch': (_h, q) => plan('task-patch', { id: 'c1', humanQAAppend: { q, answers: 'yes_no' } }),
  'outbox task-create': (_h, q) => plan('task-create', { title: 'Text', project: 'PokeCamp', ...HARM, humanQAAppend: { q, answers: 'yes_no' } })
};

for (const [name, send] of Object.entries(PATHS)) {
  test(`${name}: card 778's question is refused, the same question with its subject named goes through`, (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-subject-'));
    t.after(() => rmTree(root));
    fs.writeFileSync(path.join(root, 'tasks.json'), JSON.stringify({ tasks: [card()] }));
    const h = { root, out: path.join(root, 'out') };
    fs.mkdirSync(h.out);

    const refused = send(h, ASK_778);
    assert.equal(refused.ok, false);
    assert.match(refused.error ?? refused.reason, /never says what it is about/);
    assert.deepEqual(fs.readdirSync(h.out), [], 'nothing was sent');

    const sent = send(h, NAMED);
    assert.equal(sent.ok, true, sent.error ?? sent.reason);
  });
}

test("a result and the harness's own asks are not checked", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-subject-result-'));
  t.after(() => rmTree(root));
  const result = askLime({ hiveRoot: root, agentId: 'god', cardId: 'c1', kind: 'result', label: 'check', questionMd: '**This is done.**', outboxDir: root });
  assert.equal(result.ok, true, result.error);
  const own = plan('task-patch', { id: 'c1', humanQAAppend: { q: ASK_778, answers: 'yes_no' } }, 'harness');
  assert.equal(own.ok, true, own.reason);
});
