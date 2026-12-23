'use strict';
// A new PokeCamp code card states the harm that earns it, on every path that makes one.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const HARM = require('../test-support/camp-harm.cjs');

const { handleCampMcpCall, dispatchTask } = loadTs('src/main/campTools.ts');
const { planTaskMessage } = loadTs('src/main/taskPatch.ts');
const { writeProposal, reviseProposal } = loadTs('src/main/cardProposals.ts');
const { HiveManager } = loadTs('src/main/hive.ts');
const { reviewReportError, parseReviewReport } = loadTs('src/shared/reviewReport.ts');

const NEEDS_HARM = /needs harm .* and harmEvidence/;

function tmpRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'md-card-bar-'));
  t.after(() => rmTree(root));
  return root;
}
const call = (root, tool, args) => {
  const res = handleCampMcpCall(tool, args, { hiveRoot: root, agentId: 'boss', outboxDir: root });
  return { isError: !!res.isError, text: res.content[0].text };
};
const plan = (body, sender = 'boss') => planTaskMessage({ act: 'task-create', body, tasks: [], sender, isBoss: sender === 'boss', now: 'now' });

test('create_card: a PokeCamp code card with no harm, a bad harm or thin evidence is refused and writes nothing', (t) => {
  const root = tmpRoot(t);
  const card = { id: 'c', title: 'Tidy the loader', project: 'PokeCamp', assignee: 'w1' };
  for (const extra of [{}, { kind: 'code' }, { harm: HARM.harm }, { harmEvidence: HARM.harmEvidence }]) {
    const res = call(root, 'create_card', { ...card, ...extra });
    assert.equal(res.isError, true, JSON.stringify(extra));
    assert.match(res.text, NEEDS_HARM);
  }
  assert.match(call(root, 'create_card', { ...card, ...HARM, harm: 'untidy' }).text, /harm must be one of/);
  assert.match(call(root, 'create_card', { ...card, ...HARM, harmEvidence: 'yes' }).text, /at least 20 characters/);
  assert.deepEqual(fs.readdirSync(root), []);
});

test('create_card: harm reaches the ledger; other projects and other kinds need none', (t) => {
  const root = tmpRoot(t);
  const made = call(root, 'create_card', { id: 'c', title: 'Fix it', project: 'PokeCamp', assignee: 'w1', ...HARM });
  assert.equal(made.isError, false, made.text);
  const planned = plan(JSON.parse(made.text).createPayload.body);
  assert.equal(planned.ok, true, planned.reason);
  assert.equal(planned.card.harm, HARM.harm);
  assert.equal(planned.card.harmEvidence, HARM.harmEvidence);
  for (const ok of [{ project: 'WWR' }, { project: 'PokeCamp', kind: 'research' }]) {
    const res = call(root, 'create_card', { id: 'd', title: 'Fix it', assignee: 'w1', ...ok });
    assert.equal(res.isError, false, res.text);
  }
});

test('dispatch: a new PokeCamp card written inline meets the same bar', (t) => {
  const root = tmpRoot(t);
  fs.writeFileSync(path.join(root, 'projects.json'), JSON.stringify([{ name: 'PokeCamp', repo: root }]));
  const go = (extra) => dispatchTask({ card: { id: 'c', title: 'Tidy', project: 'PokeCamp', ...extra }, assignee: 'w1', contract: 'OBJECTIVE: tidy', hiveRoot: root, outboxDir: root });
  assert.match(go({}).error, NEEDS_HARM);
  const made = go(HARM);
  assert.equal(made.ok, true, made.error);
  assert.equal(made.actions[0].payload.body.harm, HARM.harm);
});

test('a hand-written task-create meets the same bar; the harness and Lime are not held to it', () => {
  const body = { id: 'c', title: 'Tidy', project: 'PokeCamp' };
  assert.match(plan(body).reason, NEEDS_HARM);
  assert.equal(plan({ ...body, ...HARM }).ok, true);
  for (const sender of ['harness', 'human']) assert.doesNotMatch(plan(body, sender).reason ?? '', NEEDS_HARM);
});

test('propose_card: a PokeCamp proposal needs harm unless it reports on a card that exists', (t) => {
  const root = tmpRoot(t);
  const p = { title: 'Tidy the loader', description: 'D', project: 'PokeCamp' };
  assert.match(writeProposal(root, p, '/s').error, NEEDS_HARM);
  assert.equal(fs.existsSync(path.join(root, 'card-proposals')), false);
  assert.equal(writeProposal(root, { ...p, title: 'Update c12: the loader is done' }, '/s').ok, true);
  assert.equal(writeProposal(root, { ...p, project: 'WWR' }, '/s').ok, true);
  const made = writeProposal(root, { ...p, ...HARM }, '/s');
  assert.equal(JSON.parse(fs.readFileSync(made.path, 'utf8')).harm, HARM.harm);
});

test('revise_proposal cannot move a proposal under the bar, and leaves it queued', (t) => {
  const root = tmpRoot(t);
  const made = writeProposal(root, { title: 'T', description: 'D', project: 'WWR' }, '/s');
  assert.match(reviseProposal(root, { proposal: made.path, project: 'PokeCamp' }).error, NEEDS_HARM);
  assert.equal(JSON.parse(fs.readFileSync(made.path, 'utf8')).project, 'WWR');
  assert.equal(reviseProposal(root, { proposal: made.path, project: 'PokeCamp', ...HARM }).ok, true);
});

test('a card made from a proposal inherits its harm', (t) => {
  const root = tmpRoot(t);
  writeProposal(root, { title: 'Fix the loader', description: 'D', project: 'PokeCamp', ...HARM }, '/s');
  const res = call(root, 'create_card', { id: 'c', title: 'Fix the loader', project: 'PokeCamp', assignee: 'w1' });
  assert.equal(res.isError, false, res.text);
  assert.equal(JSON.parse(res.text).createPayload.body.harm, HARM.harm);
});

test('a PokeCamp review leftover with no harm goes on the reviewed card once; one with harm becomes a card', async (t) => {
  const home = tmpRoot(t);
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  const base = { title: 'Source', status: 'doing', kind: 'code', dependsOn: [], createdAt: '2026-12-01T00:00:00Z' };
  hive.writeTasks([{ ...base, id: 'camp', project: 'PokeCamp' }, { ...base, id: 'game', project: 'WWR' }]);
  const find = (id) => hive.tasks().tasks.find((x) => x.id === id);
  const small = { title: 'Small thing', scenario: 'input X gives Y today' };
  const big = { title: 'Big thing', scenario: 'input Z loses the file', ...HARM };
  for (let round = 0; round < 2; round++) {
    const ids = hive.fileReviewLeftovers(find('camp'), [small, big]);
    assert.equal(ids.length, 1);
    assert.equal(find(ids[0]).title, 'Big thing');
    assert.equal(find(ids[0]).harm, HARM.harm);
  }
  assert.equal(String(find('camp').notes).split('Small thing').length - 1, 1);
  assert.equal(hive.fileReviewLeftovers(find('game'), [small]).length, 1);
});

test('the review report keeps a leftover harm and refuses a wrong one', () => {
  const report = (l) => ({ card: 'c', head: 'a'.repeat(40), verdict: 'accept', fixes: [], escalate: false,
    coverage: [{ step: 1, evidence: 'x' }], tokens: { net: 'same', adds: 'none', removes: 'none', payer: 'none', reason: 'none' }, leftovers: [l], reviewVerdicts: {} });
  const l = { title: 'A', scenario: 'B' };
  assert.match(reviewReportError(report({ ...l, ...HARM, harm: 'untidy' }), { steps: 1 }), /leftover "A": harm must be one of/);
  assert.deepEqual(parseReviewReport({ review: report({ ...l, ...HARM }) }, { steps: 1 }).report.leftovers, [{ ...l, ...HARM }]);
});
