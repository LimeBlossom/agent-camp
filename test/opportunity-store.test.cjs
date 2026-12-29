'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { opportunityTick, readOpportunities, changeOpportunityNow, queuedChanges, findOpportunity } = loadTs('src/main/opportunityStore.ts');
const { saveOpportunity } = loadTs('src/main/opportunityTool.ts');
const { runAlerts, commandSender } = loadTs('src/main/opportunityAlertRunner.ts');
const { localDay } = loadTs('src/shared/opportunities.ts');

const inDays = (n) => { const d = new Date(); d.setDate(d.getDate() + n); return localDay(d); };

function hive(cards = []) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'opportunities-'));
  const setCards = (tasks) => fs.writeFileSync(path.join(root, 'tasks.json'), JSON.stringify({ tasks }));
  setCards(cards);
  const mail = [];
  const log = [];
  const deps = { tasks: () => JSON.parse(fs.readFileSync(path.join(root, 'tasks.json'), 'utf8')), log: (e) => log.push(e), mailBoss: (m) => mail.push(m) };
  return { root, setCards, mail, log, deps, done: () => rmTree(root) };
}

test('a tool call is queued, applied by the tick, and its Camp step without a card is mailed once', () => {
  const h = hive();
  try {
    const r = saveOpportunity(h.root, { title: 'Show', closes: inDays(60), steps: [{ title: 'Kit', owner: 'camp', due: inDays(40) }] }, 'outside');
    assert.equal(r.ok, true, r.text);
    assert.equal(readOpportunities(h.root).opportunities.length, 0, 'the caller never writes the state itself');
    opportunityTick(h.root, h.deps);
    opportunityTick(h.root, h.deps);
    const s = readOpportunities(h.root);
    assert.equal(s.opportunities[0].title, 'Show');
    assert.ok(r.text.includes(s.opportunities[0].id) && r.text.includes(s.steps[0].id), 'the caller got the ids that were stored');
    assert.equal(h.mail.length, 1);
    assert.match(h.mail[0].body, /no card/);
    assert.deepEqual(h.log.map((e) => e.kind), ['opportunity']);
  } finally { h.done(); }
});

test('a second call sees the first while both still wait', () => {
  const h = hive();
  try {
    const args = { title: 'Show', closes: inDays(60) };
    assert.equal(saveOpportunity(h.root, args, 'a').ok, true);
    assert.match(saveOpportunity(h.root, args, 'b').text, /already tracked/);
  } finally { h.done(); }
});

test('an unknown closing date is saved with its target day, and the entry is found while it still waits', () => {
  const h = hive();
  try {
    const r = saveOpportunity(h.root, { title: 'Snow', closes: 'unknown', decideBy: inDays(9) }, 'a');
    assert.equal(r.ok, true, r.text);
    assert.ok(r.text.includes(`no known closing date, decide by ${inDays(9)} (Camp's target)`), r.text);
    const id = queuedChanges(h.root)[0].queued.change.id;
    assert.equal(readOpportunities(h.root).opportunities.length, 0);
    assert.equal(findOpportunity(h.root, id).title, 'Snow');
    assert.equal(findOpportunity(h.root, 'nope'), undefined);
    opportunityTick(h.root, h.deps);
    assert.equal(findOpportunity(h.root, id).decideBy, inDays(9));
  } finally { h.done(); }
});

test('mail that fails applies nothing twice and is tried again', () => {
  const h = hive();
  try {
    saveOpportunity(h.root, { title: 'Show', closes: inDays(60), steps: [{ title: 'Kit', owner: 'camp' }] }, 'a');
    assert.throws(() => opportunityTick(h.root, { ...h.deps, mailBoss: () => { throw new Error('down'); } }));
    opportunityTick(h.root, h.deps);
    assert.equal(readOpportunities(h.root).opportunities.length, 1);
    assert.equal(h.mail.length, 1);
  } finally { h.done(); }
});

test('an unreadable queue file is set aside and reported', () => {
  const h = hive();
  try {
    fs.mkdirSync(path.join(h.root, 'opportunity-changes'));
    fs.writeFileSync(path.join(h.root, 'opportunity-changes', '1.json'), '{');
    opportunityTick(h.root, h.deps);
    assert.ok(fs.existsSync(path.join(h.root, 'opportunity-changes', '.failed', '1.json')));
    assert.match(h.mail[0].subject, /not applied/);
  } finally { h.done(); }
});

test('a closed card finishes its step for good', () => {
  const h = hive([{ id: 'c1', title: 'Page', status: 'todo', assignee: 'w' }]);
  try {
    const r = changeOpportunityNow(h.root, { title: 'Show', closes: inDays(60), steps: [{ title: 'Page', owner: 'camp', cardId: 'c1' }] }, 'human', h.deps);
    assert.equal(r.ok, true, r.error);
    h.setCards([{ id: 'c1', title: 'Page', status: 'done' }]);
    opportunityTick(h.root, h.deps);
    h.setCards([]);
    opportunityTick(h.root, h.deps);
    assert.ok(readOpportunities(h.root).steps[0].doneAt);
    assert.equal(h.mail.length, 0);
  } finally { h.done(); }
});

test('an empty submitted is refused from save_opportunity and saved from the app', () => {
  const h = hive();
  try {
    changeOpportunityNow(h.root, { title: 'Show', closes: inDays(60) }, 'human', h.deps);
    const { id } = readOpportunities(h.root).opportunities[0];
    const agent = saveOpportunity(h.root, { id, submitted: '' }, 'god');
    assert.equal(agent.ok, false);
    assert.match(agent.text, /proof/);
    opportunityTick(h.root, h.deps);
    assert.equal(readOpportunities(h.root).opportunities[0].outcome, undefined, 'a refused call is never queued');
    const human = changeOpportunityNow(h.root, { id, submitted: '' }, 'human', h.deps);
    assert.equal(human.ok, true, human.error);
    assert.equal(readOpportunities(h.root).opportunities[0].outcome.kind, 'submitted');
  } finally { h.done(); }
});

test('the runner alerts once, retries a failed send, and says when it cannot read the hive', () => {
  const h = hive();
  try {
    changeOpportunityNow(h.root, { title: 'Show', closes: inDays(5), steps: [{ title: 'Sign', owner: 'human', due: inDays(1) }] }, 'human', h.deps);
    const settings = { hiveRoot: h.root, stateFile: path.join(h.root, 'sent.json'), command: ['true', '{message}'] };
    const sent = [];
    assert.throws(() => runAlerts(settings, () => { throw new Error('offline'); }));
    assert.equal(runAlerts(settings, (m) => sent.push(m)), 2);
    assert.equal(runAlerts(settings, (m) => sent.push(m)), 0);
    assert.equal(sent.length, 1);
    assert.match(sent[0], /Yours, due tomorrow: Sign/);
    fs.writeFileSync(path.join(h.root, 'opportunities.json'), '{');
    assert.equal(runAlerts(settings, (m) => sent.push(m)), 1);
    assert.match(sent[1], /Cannot check them/);
    fs.rmSync(path.join(h.root, 'opportunities.json'));
    assert.equal(runAlerts({ ...settings }, (m) => sent.push(m)), 0, 'one unreadable alert a day');
  } finally { h.done(); }
});

test('the message reaches the command as one argument, unexpanded', () => {
  const h = hive();
  try {
    const out = path.join(h.root, 'out.txt');
    commandSender([process.execPath, '-e', 'require("fs").writeFileSync(process.argv[1], process.argv[2])', out, '{message}'])('a $(b) "c"\nd');
    assert.equal(fs.readFileSync(out, 'utf8'), 'a $(b) "c"\nd');
  } finally { h.done(); }
});
