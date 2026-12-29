'use strict';

// Card task-20261222171533-713: a festival application was asked, answered and closed with no entry on the
// Opportunities page. Every way to put such a text in front of Lime now needs the entry's id, or why none applies.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const HARM = require('../test-support/camp-harm.cjs');

const { opportunityCue } = loadTs('src/shared/opportunityCue.ts');
const { hiveOpportunities, opportunityTagError, NO_OPPORTUNITY_MAX_CHARS } = loadTs('src/main/opportunityGate.ts');
const { saveOpportunity } = loadTs('src/main/opportunityTool.ts');
const { queuedChanges } = loadTs('src/main/opportunityStore.ts');
const { askLime, createCard, patchCard, handleCampMcpCall } = loadTs('src/main/campTools.ts');
const { planTaskMessage } = loadTs('src/main/taskPatch.ts');
const { HiveManager } = loadTs('src/main/hive.ts');

const NOW = '2026-12-22T21:00:00Z';
const ASK = '**Apply to the Snow Festival 2027?** The form is ready to send.';
const RESULT = '**Snow Festival 2027 application:** the form values are below.';
const REASON = 'the festival is only quoted as an example';
const card = () => ({ id: 'c1', title: 'T', assignee: 'w1', status: 'doing', project: 'PokeCamp', dependsOn: [], createdAt: NOW });

function tmpHive(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'opportunity-gate-'));
  t.after(() => rmTree(root));
  fs.writeFileSync(path.join(root, 'tasks.json'), JSON.stringify({ tasks: [card()] }));
  const out = path.join(root, 'out');
  fs.mkdirSync(out);
  return { root, out };
}
function track(root) {
  const r = saveOpportunity(root, { title: 'Snow Festival 2027', closes: 'unknown', decideBy: '2099-01-20' }, 'god');
  assert.equal(r.ok, true, r.text);
  return queuedChanges(root).at(-1).queued.change.id;
}

test('applications, entries, sign-ups, filings and renewals are recognized', () => {
  for (const text of [
    ASK, RESULT,
    '**Enter TurnBasedThursdayFest with the demo?**',
    '**Submit the game to the indie showcase?**',
    '**Sign up for the booth lottery?**',
    '**Renew the studio domain for two years?**',
    '**File the annual report now?**',
    'Grant application: the budget is done.',
    // Card task-20261222010651-603: the event is named only inside the form link.
    '**Look over the Doggos in Dungeon form and submit it yourself by January 5.**',
    '**Will you submit the form with the trailer added?**',
    '**Yes, sending the Rogue Bots application is blocked by the pending parts.**'
  ]) assert.ok(opportunityCue(text), text);
});

// Card task-20261222210816-729 send-back 1: each of these reached Lime with no entry.
test('programmes without an event word, split sentences and dotted domains are recognized', () => {
  for (const text of [
    '**Renew examplestudio.com? It expires January 3.**',
    '**Renew the pokecamp.dev domain for another year?**',
    '**The studio domain expires Friday. Renew it for $14?**',
    '**Your Apple Developer membership expires next week. Renew it?**',
    '**Apply to Day of the Devs with Whenever We Rise? It closes January 10.**',
    '**Want me to submit Hoverboard Hostile to IndieCade by January 10?**',
    '**Do you want to apply for Indie Fund?**',
    '**Enter Whenever We Rise in the IGF? Entries are $95.**',
    '**Should we submit to the IGF before it closes?**',
    '**Register for GDC 2027? Early pricing ends January 15.**',
    '**Sign us up for Meet to Match?**',
    '**PAX Rising showcase is open until January 15. Apply?**',
    '**Should I file the Texas franchise tax report?**',
    '**Your LLC annual report is due May 15. File it?**',
    '**Devcom Indie Award closes Friday.** Should we enter?'
  ]) assert.ok(opportunityCue(text), text);
});

test('ordinary asks are left alone', () => {
  for (const text of [
    '**Merge the branch?** It applies the fix to both screens.',
    '**Should pressing Enter submit the form?**',
    '**Apply the darker palette to every level?**',
    '**Keep the entry animation on the title screen?**',
    '**Add this file to the manifest?** Each entry is one asset.',
    '**Grant the worker network access to the package registry?**',
    '**Which naming convention for the submit button?**',
    '**Merge `grookey/festival-form-fix`?** The submit step passed.',
    '**Which cover?**\n\n![festival entry form](/x/a.png)',
    '**Does the new rule apply to Linux builds?**',
    '**The patch is ready. Apply?**',
    '**Should I apply the fix to Camp?**',
    '**Should I submit the change to the merge gate?**',
    '**Enter the code in the Steam window?**',
    '**Register the handler for OnEnable?**',
    '**Renew the worker session? Its token expired.**',
    '**The trademark symbol is clipped. File it as a card?**',
    '**Should I file a card for the tax screen?**'
  ]) assert.equal(opportunityCue(text), null, text);
});

/** Every way in: each sends `text` with the given tag fields and returns the error, or null when it went through. */
const PATHS = {
  'ask_lime decision': (h, tag) => askLime({ hiveRoot: h.root, agentId: 'god', cardId: 'c1', kind: 'decision', questionMd: ASK, answers: 'yes_no', outboxDir: h.out, ...tag }),
  'ask_lime result': (h, tag) => askLime({ hiveRoot: h.root, agentId: 'god', cardId: 'c1', kind: 'result', label: 'answer', questionMd: RESULT, outboxDir: h.out, ...tag }),
  'create_card question_md': (h, tag) => createCard({ hiveRoot: h.root, title: 'Snow', project: 'PokeCamp', assignee: 'w1', ...HARM, questionMd: ASK, answers: 'yes_no', outboxDir: h.out, ...tag }),
  'patch_card humanQAAppend': (h, tag) => patchCard({ hiveRoot: h.root, id: 'c1', humanQAAppend: { q: ASK, answers: 'yes_no', ...tag }, outboxDir: h.out }),
  'patch_card resultsAppend': (h, tag) => patchCard({ hiveRoot: h.root, id: 'c1', passthrough: { resultsAppend: { text: RESULT, label: 'answer', ...tag } }, outboxDir: h.out }),
  'outbox task-patch question': (h, tag) => plan(h, 'task-patch', { id: 'c1', humanQAAppend: { q: ASK, answers: 'yes_no', ...tag } }),
  'outbox task-patch result': (h, tag) => plan(h, 'task-patch', { id: 'c1', resultsAppend: { text: RESULT, label: 'answer', ...tag } }),
  'outbox task-create': (h, tag) => plan(h, 'task-create', { title: 'Snow', project: 'PokeCamp', ...HARM, humanQAAppend: { q: ASK, answers: 'yes_no', ...tag } })
};
const plan = (h, act, body, sender = 'god') => planTaskMessage({ act, body, sender, isBoss: true, tasks: [card()], now: NOW, findOpportunity: hiveOpportunities(h.root) });
const errorOf = (r) => (r.ok ? null : r.error ?? r.reason);

for (const [name, send] of Object.entries(PATHS)) {
  test(`${name}: refused without an opportunity, accepted with an open one or a reason`, (t) => {
    const h = tmpHive(t);
    const refused = errorOf(send(h, {}));
    assert.match(refused ?? '', /Call save_opportunity first/);
    assert.match(refused, /opportunity: "<the id it returns>"/);
    assert.match(refused, /noOpportunity: /);
    assert.deepEqual(fs.readdirSync(h.out), [], 'nothing was sent');

    assert.match(errorOf(send(h, { opportunity: 'made-up' })) ?? '', /unknown opportunity: made-up/);
    // Still waiting in the queue: the ask can follow save_opportunity at once.
    assert.equal(errorOf(send(h, { opportunity: track(h.root) })), null);
    assert.equal(errorOf(send(h, { noOpportunity: REASON })), null);
  });
}

test('an ended opportunity, both fields, and an empty or long reason are refused', (t) => {
  const h = tmpHive(t);
  const id = track(h.root);
  const find = hiveOpportunities(h.root);
  assert.equal(opportunityTagError(ASK, { opportunity: id }, find), null);
  assert.match(opportunityTagError(ASK, { opportunity: id, noOpportunity: REASON }, find), /not both/);
  assert.match(opportunityTagError(ASK, { noOpportunity: ' ' }, find), /why no opportunity applies/);
  assert.match(opportunityTagError(ASK, { noOpportunity: 'x'.repeat(NO_OPPORTUNITY_MAX_CHARS + 1) }, find), /why no opportunity applies/);
  assert.match(opportunityTagError(ASK, { opportunity: id }, undefined), /cannot check/);
  assert.equal(saveOpportunity(h.root, { id, submitted: 'mail 12' }, 'god').ok, true);
  assert.match(opportunityTagError(ASK, { opportunity: id }, find), /no longer open: it is submitted/);
});

test('an unreadable opportunities file refuses the ask instead of passing it', (t) => {
  const h = tmpHive(t);
  fs.writeFileSync(path.join(h.root, 'opportunities.json'), '{');
  assert.match(opportunityTagError(ASK, { opportunity: 'o1' }, hiveOpportunities(h.root)), /cannot check opportunity o1/);
});

test('the card keeps which opportunity the question and the result were about', (t) => {
  const h = tmpHive(t);
  const id = track(h.root);
  const asked = plan(h, 'task-patch', { id: 'c1', humanQAAppend: { q: ASK, answers: 'yes_no', opportunity: id } });
  assert.equal(asked.patch.humanQA[0].opportunity, id);
  const told = plan(h, 'task-patch', { id: 'c1', resultsAppend: { text: RESULT, label: 'answer', noOpportunity: REASON } });
  assert.equal(told.patch.results[0].noOpportunity, REASON);
});

test("the harness's own asks are not checked", (t) => {
  const h = tmpHive(t);
  assert.equal(errorOf(plan(h, 'task-patch', { id: 'c1', humanQAAppend: { q: ASK, answers: 'yes_no' } }, 'harness')), null);
});

test('the live hive hands the planner its opportunities', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'opportunity-gate-hive-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  hive.writeTasks([card()]);
  const preview = (tag) => hive.previewTaskMessage('god-1', 'task-patch', { id: 'c1', humanQAAppend: { q: ASK, answers: 'yes_no', ...tag } });
  assert.match(preview({}).reason ?? '', /Call save_opportunity first/);
  const found = preview({ opportunity: track(hive.root()) });
  assert.equal(found.ok, true, found.reason);
});

test('the camp tool arguments reach the check, so noOpportunity is not dropped on the way', (t) => {
  const h = tmpHive(t);
  const context = { hiveRoot: h.root, agentId: 'god', outboxDir: h.out };
  const call = (name, args) => handleCampMcpCall(name, args, context);
  for (const [name, args] of [
    ['ask_lime', { card_id: 'c1', kind: 'decision', question_md: ASK, answers: 'yes_no' }],
    ['create_card', { title: 'Snow', project: 'PokeCamp', assignee: 'w1', ...HARM, question_md: ASK, answers: 'yes_no' }]
  ]) {
    const refused = call(name, args);
    assert.match(refused.content[0].text, /save_opportunity first/, name);
    const passed = call(name, { ...args, noOpportunity: REASON });
    assert.doesNotMatch(passed.content[0].text, /save_opportunity/, name);
  }
});
