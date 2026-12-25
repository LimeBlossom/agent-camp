'use strict';

/**
 * backlog-20261205024044-kbps: an ASK ME card whose question carries an approved-merge action
 * (approveAction, set by ask_lime on_approve) gets a Merge button on the desktop board and the
 * phone. One press records the same answer as typing "good" through the same path. Cards without
 * a merge action get no button, and the free-text box stays for change requests.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { mount, makeStore, fakeHive, cthOver, flush } = require('../test-support/open-ask-answer-harness.cjs');

const { MERGE_ANSWER, hasMergeAction, draftAfterSend } = loadTs('src/shared/mergeAsk.ts');
const { answerAsk } = loadTs('src/shared/answerAsk.ts');
const { phoneSnapshot } = loadTs('src/main/phone.ts');
const { PHONE_PAGE } = loadTs('src/main/phonePage.ts');

const read = (file) => fs.readFileSync(path.resolve(__dirname, '..', file), 'utf8');

const ASKED = '2026-12-05T01:00:00Z';
const Q_MERGE = 'Merge the branch? Reply **good** to merge `bulbasaur/x` @ `abc1234`.';
const Q_PLAIN = 'Which colour for the header?';

const mergeCard = {
  id: 'merge-card', title: 'Merge card', status: 'blocked', assignee: 'bulbasaur-muek49ok',
  humanQA: [{ q: Q_MERGE, askedAt: ASKED }],
  approveAction: { type: 'merge', repo: '/r', worktree: '/w', branch: 'bulbasaur/x', target: 'main', head: 'abc1234', q: Q_MERGE, askedAt: ASKED }
};
const plainCard = {
  id: 'plain-card', title: 'Plain card', status: 'blocked', assignee: 'bulbasaur-muek49ok',
  humanQA: [{ q: Q_PLAIN, askedAt: ASKED }]
};

function asksFor(tasks) {
  const s = phoneSnapshot({
    token: () => 't', state: () => ({ agents: [], restorableAgents: [] }), tasks: () => ({ tasks }),
    patchTask: () => false, sendToGod: () => {}, enqueue: () => false, sdk: () => null
  }, 'build');
  return Object.fromEntries(s.asks.map((a) => [a.id, a]));
}

test('the merge answer is the word Lime types: good', () => {
  assert.equal(MERGE_ANSWER, 'good');
});

test('hasMergeAction is true only for the question the approved-merge action belongs to', () => {
  const open = { q: Q_MERGE, askedAt: ASKED };
  assert.equal(hasMergeAction(mergeCard, open), true);
  assert.equal(hasMergeAction(plainCard, { q: Q_PLAIN }), false, 'a card with no approveAction has no merge');
  assert.equal(hasMergeAction({ ...mergeCard, approveAction: null }, open), false, 'a spent (cleared) action has no merge');
  assert.equal(hasMergeAction(mergeCard, { q: 'a newer question' }), false, 'a different open question is not the merge');
  assert.equal(hasMergeAction({ approveAction: 'merge' }, open), false, 'a malformed action is not a merge');
  assert.equal(hasMergeAction(mergeCard, undefined), false);
});

test('a re-asked question with the same text does not show the stale Merge', () => {
  const reasked = { q: Q_MERGE, askedAt: '2026-12-05T02:00:00Z' };
  assert.equal(hasMergeAction(mergeCard, reasked), false, 'the action belongs to the first ask, not the re-ask');
  assert.equal(hasMergeAction(mergeCard, { q: Q_MERGE }), false, 'an open ask with no askedAt is not bound to the action');
});

test('Merge keeps a typed draft that is not the sent text; a sent draft is cleared', () => {
  assert.equal(draftAfterSend('half a sentence', MERGE_ANSWER), 'half a sentence', 'a typed reply survives a Merge press');
  assert.equal(draftAfterSend(MERGE_ANSWER, MERGE_ANSWER), '', 'a draft that was sent is cleared');
  assert.equal(draftAfterSend('', MERGE_ANSWER), '');
});

test('the phone ASK ME entry carries merge only for a card with a merge action', () => {
  const asks = asksFor([mergeCard, plainCard]);
  assert.equal(asks['merge-card'].merge, true);
  assert.equal('merge' in asks['plain-card'], false, 'no field when the card has no merge action');
});

test('the phone page draws a Merge button that sends good, and keeps the composer', () => {
  const start = PHONE_PAGE.indexOf('function askCard(q)');
  assert.ok(start > 0, 'askCard exists on the phone page');
  const end = PHONE_PAGE.indexOf('\n  function ', start + 1);
  const body = PHONE_PAGE.slice(start, end);
  assert.match(body, /if \(q\.merge\)/, 'the button is drawn only for a merge ask');
  assert.match(body, /api\('\/api\/answer', \{ taskId: q\.id, q: q\.q, text: 'good' \}\)/, 'the press posts the same answer as typing good');
  assert.match(body, /composer\('ans:' \+ q\.id \+ ':' \+ q\.q/, 'the free-text composer stays for change requests');
});

test('the desktop ASK ME board passes the merge flag and the answer box sends good through answerAsk', () => {
  const tab = read('src/renderer/src/components/AskMeTab.tsx');
  const answer = read('src/renderer/src/components/OpenAskAnswer.tsx');
  assert.match(tab, /<OpenAskAnswer\s+task=\{t\}\s+open=\{openQuestion\(t\)!\}\s+merge=\{hasMergeAction\(t, openQuestion\(t\)\)\}/);
  assert.match(answer, /merge\?: boolean/);
  assert.match(answer, /onClick=\{\(\) => void submit\(MERGE_ANSWER, true\)\}/, 'the Merge button submits the merge answer');
  const submitBody = answer.slice(answer.indexOf('const submit = async'), answer.indexOf('const send = '));
  assert.match(submitBody, /window\.cth\.hiveAnswerAsk\(/, 'submit, the one answer path, calls the hive:answerAsk handler');
  assert.match(read('src/main/answerAskIpc.ts'), /\bawait answerAsk\(/, 'which records through the shared answerAsk');
  assert.match(answer, /const send = \(\) => submit\(draft\)/, 'the typed send goes through submit');
  assert.match(answer, /onSend=\{\(\) => void send\(\)\}/, 'the send button and Ctrl+Enter go through send');
});

test('pressing Merge through the mounted answer box sends good on the shared answer path', async () => {
  const store = makeStore();
  const hive = fakeHive([mergeCard]);
  const { patches, routed: humanAnswers } = hive;
  const ui = mount(store, cthOver(hive));
  const open = mergeCard.humanQA[0];
  const props = { task: mergeCard, open, merge: true, onAnswered() {} };

  const tree = await ui.settle(props);
  ui.mergeOf(tree).props.onClick();
  await flush();
  await flush();

  assert.equal(patches.length, 1, 'one task patch');
  assert.equal(patches[0].id, 'merge-card');
  assert.equal(patches[0].patch.humanQA.at(-1).a, 'good', 'the stored answer is good');
  assert.deepEqual(humanAnswers, [{ id: 'merge-card', q: Q_MERGE, a: 'good' }]);
});

// ── review gaps (kbps rework from god) ──────────────────────────────────────

const { planTaskMessage } = loadTs('src/main/taskPatch.ts');
const { sendAndSettle } = loadTs('src/shared/mergeAsk.ts');

test('the real task-patch path (humanQAAppend plus approveAction) gives a Merge on the stored card, and a re-ask with the same text drops it', () => {
  const tasks = [{ id: 'c', title: 'Card', assignee: 'w1', status: 'doing', dependsOn: [] }];
  const action = { type: 'merge', repo: '/r/main', worktree: '/s/w1/wt', branch: 'w1/feature', target: 'lime/local', head: '0123456789abcdef0123456789abcdef01234567' };
  const first = planTaskMessage({ act: 'task-patch', sender: 'god-1', isBoss: true, tasks, now: ASKED, body: { id: 'c', humanQAAppend: { q: Q_MERGE }, approveAction: action } });
  assert.equal(first.ok, true, first.ok ? '' : first.reason);
  const stored = { ...tasks[0], ...first.patch };
  const open = stored.humanQA.at(-1);
  assert.equal(hasMergeAction(stored, open), true, 'the stored card carries the Merge for its own ask');

  const reask = planTaskMessage({ act: 'task-patch', sender: 'god-1', isBoss: true, tasks: [stored], now: '2026-12-05T02:00:00Z', body: { id: 'c', humanQAAppend: { q: Q_MERGE, answers: 'yes_no' } } });
  assert.equal(reask.ok, true, reask.ok ? '' : reask.reason);
  const again = { ...stored, ...reask.patch };
  assert.equal(hasMergeAction(again, again.humanQA.at(-1)), false, 'the same text asked again, with no merge action, shows no Merge');
});

test('a send settles the draft after it resolves: a reply typed during the send survives, the sent text is cleared', async () => {
  const store = { drafts: { c: MERGE_ANSWER } };
  const draft = { read: () => store.drafts.c ?? '', write: (d) => { store.drafts.c = d; } };
  let land;
  const inFlight = new Promise((resolve) => { land = resolve; });
  const pending = sendAndSettle(() => inFlight.then(() => ({ ok: true })), draft, MERGE_ANSWER);
  store.drafts.c = 'good, but also rename it'; // the user types while the answer is in flight
  land();
  assert.deepEqual(await pending, { ok: true });
  assert.equal(store.drafts.c, 'good, but also rename it', 'the typed reply is kept');

  const quiet = { drafts: { c: MERGE_ANSWER } };
  await sendAndSettle(async () => ({ ok: true }), { read: () => quiet.drafts.c, write: (d) => { quiet.drafts.c = d; } }, MERGE_ANSWER);
  assert.equal(quiet.drafts.c, '', 'the sent text is cleared when nothing else was typed');

  const failed = { drafts: { c: MERGE_ANSWER } };
  await sendAndSettle(async () => null, { read: () => failed.drafts.c, write: (d) => { failed.drafts.c = d; } }, MERGE_ANSWER);
  assert.equal(failed.drafts.c, MERGE_ANSWER, 'a send that saved nothing keeps the draft for a retry');
});

// ask-reply-survives.test.cjs runs the calls that keep a reply; these are the lines that make them happen in the app.
test('the app windows still call the start-up settle, share their drafts and draw the unsent list', () => {
  const src = (file) => read(`src/renderer/src/${file}`);
  assert.match(src('App.tsx'), /useEffect\(\(\) => \{[^}]*settleSendsAtStart\(useStore\.getState, window\.cth, hiveHost/);
  assert.match(src('desktop/mirror.ts'), /followAnswers\(useStore\.getState, window\.cth\)[\s\S]*followAnswers\(useStore\.getState, window\.cth\)/);
  assert.match(src('desktop/DesktopAskMe.tsx'), /useSharedAnswers\(\)/);
  assert.match(src('components/AskMeTab.tsx'), /<UnsentReplies tasks=\{tasks\} \/>/);
  assert.match(src('components/AskMeTab.tsx'), /<OlderAskAnswer /);
});
