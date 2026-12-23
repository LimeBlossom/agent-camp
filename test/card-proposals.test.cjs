'use strict';

const HARM = require('../test-support/camp-harm.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const {
  CARD_PROPOSALS_DIR,
  PROPOSE_MCP_TOOLS,
  writeProposal,
  reviseProposal,
  getProposeMcpTools,
  drainProposals,
  handleProposeMcpCall
} = loadTs('src/main/cardProposals.ts');

function tmpHive() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-card-proposals-'));
  return { dir, hiveRoot: path.join(dir, 'hive') };
}

const valid = { title: 'Hot-reload the camp hooks', description: 'Edits need a restart today.', project: 'PokeCamp', ...HARM, when: 'now' };

test('writeProposal writes one JSON file into card-proposals with the source session folder', () => {
  const { dir, hiveRoot } = tmpHive();
  try {
    fs.mkdirSync(hiveRoot, { recursive: true });
    const res = writeProposal(hiveRoot, { ...valid, priority: 'high' }, '/media/user/Programming/Vault');
    assert.equal(res.ok, true);
    assert.equal(path.dirname(res.path), path.join(hiveRoot, CARD_PROPOSALS_DIR));
    const saved = JSON.parse(fs.readFileSync(res.path, 'utf8'));
    assert.equal(saved.title, valid.title);
    assert.equal(saved.project, 'PokeCamp');
    assert.equal(saved.priority, 'high');
    assert.equal(saved.source, '/media/user/Programming/Vault');
    assert.ok(saved.proposedAt);
  } finally { rmTree(dir); }
});

test('writeProposal refuses a missing title, a missing description or an unknown project', () => {
  const { dir, hiveRoot } = tmpHive();
  try {
    assert.match(writeProposal(hiveRoot, { ...valid, title: ' ' }, '/x').error, /title/i);
    assert.match(writeProposal(hiveRoot, { ...valid, description: '' }, '/x').error, /description/i);
    assert.match(writeProposal(hiveRoot, { ...valid, project: 'Nope' }, '/x').error, /project/i);
    assert.equal(fs.existsSync(path.join(hiveRoot, CARD_PROPOSALS_DIR)), false);
  } finally { rmTree(dir); }
});

test('writeProposal refuses when the hive root does not exist, so a proposal never lands nowhere', () => {
  const { dir } = tmpHive();
  try {
    assert.match(writeProposal(path.join(dir, 'missing'), valid, '/x').error, /hive/i);
  } finally { rmTree(dir); }
});

test('drainProposals delivers each proposal to the Boss once and moves it to .done', () => {
  const { dir, hiveRoot } = tmpHive();
  try {
    fs.mkdirSync(hiveRoot, { recursive: true });
    writeProposal(hiveRoot, valid, '/src/a');
    writeProposal(hiveRoot, { ...valid, title: 'Second' }, '/src/b');
    const sent = [];
    assert.equal(drainProposals(hiveRoot, (m) => sent.push(m)), 2);
    assert.equal(sent.length, 2);
    assert.equal(sent[0].to, 'boss');
    assert.equal(sent[0].act, 'propose');
    assert.match(sent[0].subject, /Hot-reload the camp hooks/);
    assert.match(sent[0].body, /PokeCamp/);
    assert.match(sent[0].body, /\/src\/a/);
    assert.match(sent[0].body, /create_card/);
    assert.equal(drainProposals(hiveRoot, (m) => sent.push(m)), 0, 'a drained proposal is not sent again');
    assert.equal(fs.readdirSync(path.join(hiveRoot, CARD_PROPOSALS_DIR, '.done')).length, 2);
  } finally { rmTree(dir); }
});

test('drainProposals moves an unreadable proposal to .failed instead of sending it', () => {
  const { dir, hiveRoot } = tmpHive();
  try {
    const pdir = path.join(hiveRoot, CARD_PROPOSALS_DIR);
    fs.mkdirSync(pdir, { recursive: true });
    fs.writeFileSync(path.join(pdir, 'broken.json'), '{not json');
    const sent = [];
    assert.equal(drainProposals(hiveRoot, (m) => sent.push(m)), 0);
    assert.equal(sent.length, 0);
    assert.deepEqual(fs.readdirSync(path.join(pdir, '.failed')), ['broken.json']);
  } finally { rmTree(dir); }
});

test('drainProposals leaves the file in place when delivery throws, so it retries next tick', () => {
  const { dir, hiveRoot } = tmpHive();
  try {
    fs.mkdirSync(hiveRoot, { recursive: true });
    writeProposal(hiveRoot, valid, '/src/a');
    assert.equal(drainProposals(hiveRoot, () => { throw new Error('boss offline'); }), 0);
    assert.equal(fs.readdirSync(path.join(hiveRoot, CARD_PROPOSALS_DIR)).filter((f) => f.endsWith('.json')).length, 1);
  } finally { rmTree(dir); }
});

test('the propose MCP never exposes create_card', () => {
  assert.equal(PROPOSE_MCP_TOOLS.some((t) => t.name === 'create_card'), false);
  const { dir, hiveRoot } = tmpHive();
  try {
    fs.mkdirSync(hiveRoot, { recursive: true });
    const ok = handleProposeMcpCall('propose_card', valid, { hiveRoot, cwd: '/src/a' });
    assert.equal(ok.isError, undefined);
    const bad = handleProposeMcpCall('create_card', valid, { hiveRoot, cwd: '/src/a' });
    assert.equal(bad.isError, true);
  } finally { rmTree(dir); }
});

const { createCard } = loadTs('src/main/campTools.ts');
const { planTaskMessage } = loadTs('src/main/taskPatch.ts');
const { planPoolClaim } = loadTs('src/main/poolAssignment.ts');

/** A proposal file written before propose_card dropped "backlog": the harness still reads it, and still refuses to shelve from it. */
function writeLegacyBacklog(hiveRoot, args, source, now) {
  const res = writeProposal(hiveRoot, { ...args, when: 'now' }, source, now);
  const p = JSON.parse(fs.readFileSync(res.path, 'utf8'));
  fs.writeFileSync(res.path, JSON.stringify({ ...p, when: 'backlog' }));
  return res;
}

test('propose_card has no backlog timing: the schema has no when, and a backlog proposal is refused with no file written', () => {
  const schema = PROPOSE_MCP_TOOLS.find((t) => t.name === 'propose_card').inputSchema;
  assert.equal(schema.required.includes('when'), false);
  assert.equal(schema.properties.when, undefined);
  assert.doesNotMatch(JSON.stringify(schema), /backlog/i);
  const { dir, hiveRoot } = tmpHive();
  try {
    fs.mkdirSync(hiveRoot, { recursive: true });
    assert.match(writeProposal(hiveRoot, { ...valid, when: 'backlog' }, '/x').error, /only Lime puts a card in the Backlog/);
    assert.match(writeProposal(hiveRoot, { ...valid, when: 'later' }, '/x').error, /\bwhen\b/);
    assert.equal(fs.existsSync(path.join(hiveRoot, CARD_PROPOSALS_DIR)), false);
    const res = handleProposeMcpCall('propose_card', { ...valid, when: 'backlog' }, { hiveRoot, cwd: '/x' });
    assert.equal(res.isError, true);
    assert.equal(fs.existsSync(path.join(hiveRoot, CARD_PROPOSALS_DIR)), false);
    const { when: _w, ...noWhen } = valid;
    const ok = writeProposal(hiveRoot, noWhen, '/x');
    assert.equal(ok.ok, true, ok.error);
    assert.equal(JSON.parse(fs.readFileSync(ok.path, 'utf8')).when, 'now');
  } finally { rmTree(dir); }
});

function draftFrom(when) {
  const { dir, hiveRoot } = tmpHive();
  fs.mkdirSync(hiveRoot, { recursive: true });
  if (when === 'backlog') writeLegacyBacklog(hiveRoot, valid, '/src/a');
  else writeProposal(hiveRoot, { ...valid, when }, '/src/a');
  const sent = [];
  drainProposals(hiveRoot, (m) => sent.push(m));
  const file = fs.readdirSync(path.join(hiveRoot, CARD_PROPOSALS_DIR, '.done'))[0];
  const outboxDir = path.join(dir, 'outbox');
  fs.mkdirSync(outboxDir, { recursive: true });
  const made = createCard({ hiveRoot, title: 'T', project: 'PokeCamp', ...HARM, assignment: 'pool', kind: 'code', fromProposal: file, outboxDir });
  return { dir, sent, made, file };
}
const planned = (made) => planTaskMessage({ act: 'task-create', isBoss: true, sender: 'boss', body: made.createPayload.body, tasks: [], now: '2026-12-05T10:00:00Z', knownAgentIds: [] });

test('the Boss mail names the proposal file and never says the harness shelves it', () => {
  const { dir, sent, file } = draftFrom('backlog');
  try {
    assert.doesNotMatch(sent[0].body, /Timing|shelve|Backlog/i);
    assert.ok(sent[0].body.includes(file));
  } finally { rmTree(dir); }
});

test('a backlog proposal mail carries its file as the typed proposalFile field, and create_card takes that field alone', () => {
  const { dir, hiveRoot } = tmpHive();
  try {
    fs.mkdirSync(hiveRoot, { recursive: true });
    writeLegacyBacklog(hiveRoot, valid, '/src/a');
    const sent = [];
    drainProposals(hiveRoot, (m) => sent.push(m));
    const onDisk = fs.readdirSync(path.join(hiveRoot, CARD_PROPOSALS_DIR, '.done'));
    assert.equal(onDisk.length, 1);
    assert.ok(onDisk[0].endsWith('.json'));
    assert.equal(sent[0].proposalFile, onDisk[0], 'the typed field must be the real proposal file name, with .json');
    assert.ok(sent[0].body.includes(onDisk[0]), 'the body names the same file as the typed field');
    const outboxDir = path.join(dir, 'outbox');
    fs.mkdirSync(outboxDir, { recursive: true });
    const made = createCard({ hiveRoot, title: valid.title, project: 'PokeCamp', ...HARM, assignment: 'pool', kind: 'code', fromProposal: sent[0].proposalFile, outboxDir });
    assert.equal(made.ok, false, 'the Boss cannot shelve at create: Lime owns the Backlog');
    assert.match(made.error, /only Lime shelves/);
  } finally { rmTree(dir); }
});

test('a backlog proposal is refused at create, so no unshelved-by-Lime card appears', () => {
  const { dir, made } = draftFrom('backlog');
  try {
    assert.equal(made.ok, false);
    assert.match(made.error, /only Lime shelves/);
  } finally { rmTree(dir); }
});

test('a now proposal makes a card without backloggedAt', () => {
  const { dir, made } = draftFrom('now');
  try {
    const plan = planned(made);
    assert.equal(plan.ok, true, plan.reason);
    assert.equal(plan.card.backloggedAt, undefined);
    assert.equal(plan.card.status, 'todo');
  } finally { rmTree(dir); }
});

// A Boss create_card that forgot fromProposal: a backlog proposal's title must not become a now card.
const DAY_MS = 24 * 60 * 60 * 1000;
const OLD_DRAIN_MS = 3 * DAY_MS;

function bossCreateTitled(dir, hiveRoot, title) {
  const outboxDir = path.join(dir, 'outbox');
  fs.mkdirSync(outboxDir, { recursive: true });
  return createCard({ hiveRoot, title, project: 'PokeCamp', ...HARM, assignment: 'pool', kind: 'code', outboxDir });
}

test('create_card with the title of an undrained backlog proposal is refused, naming its file', () => {
  const { dir, hiveRoot } = tmpHive();
  try {
    fs.mkdirSync(hiveRoot, { recursive: true });
    const file = path.basename(writeLegacyBacklog(hiveRoot, valid, '/src/a').path);
    const made = bossCreateTitled(dir, hiveRoot, valid.title);
    assert.equal(made.ok, false);
    assert.ok(made.error.includes(file), made.error);
    assert.match(made.error, /only Lime shelves/);
    assert.doesNotMatch(made.error, /to shelve this card/);
    assert.equal(made.outboxPath, undefined);
  } finally { rmTree(dir); }
});

test('create_card with the title of a backlog proposal drained within the last day is refused', () => {
  const { dir, hiveRoot } = tmpHive();
  try {
    fs.mkdirSync(hiveRoot, { recursive: true });
    writeLegacyBacklog(hiveRoot, valid, '/src/a');
    drainProposals(hiveRoot, () => {});
    const file = fs.readdirSync(path.join(hiveRoot, CARD_PROPOSALS_DIR, '.done'))[0];
    const made = bossCreateTitled(dir, hiveRoot, valid.title);
    assert.equal(made.ok, false);
    assert.ok(made.error.includes(file), made.error);
  } finally { rmTree(dir); }
});

test('a backlog proposal drained long ago no longer blocks a create with its title', () => {
  const { dir, hiveRoot } = tmpHive();
  try {
    fs.mkdirSync(hiveRoot, { recursive: true });
    writeLegacyBacklog(hiveRoot, valid, '/src/a', new Date(Date.now() - OLD_DRAIN_MS));
    drainProposals(hiveRoot, () => {});
    const made = bossCreateTitled(dir, hiveRoot, valid.title);
    assert.equal(made.ok, true, made.error);
    assert.equal(made.createPayload.body.backloggedAt, undefined);
  } finally { rmTree(dir); }
});

// Card 2227: a create repeating an open proposal's title is linked to it, so the card keeps its origin.
test('a now proposal with the same title links the create to its file (card 2227: Camp keeps the origin)', () => {
  const { dir, hiveRoot } = tmpHive();
  try {
    fs.mkdirSync(hiveRoot, { recursive: true });
    const file = path.basename(writeProposal(hiveRoot, { ...valid, when: 'now' }, '/src/a').path);
    const made = bossCreateTitled(dir, hiveRoot, valid.title);
    assert.equal(made.ok, true, made.error);
    assert.equal(made.createPayload.body.origin.proposal, file);
  } finally { rmTree(dir); }
});

test('the title match ignores case and spacing, and a different title is not refused', () => {
  const { dir, hiveRoot } = tmpHive();
  try {
    fs.mkdirSync(hiveRoot, { recursive: true });
    writeLegacyBacklog(hiveRoot, valid, '/src/a');
    assert.equal(bossCreateTitled(dir, hiveRoot, '  hot-reload   the CAMP hooks ').ok, false);
    assert.equal(bossCreateTitled(dir, hiveRoot, 'Hot-reload the camp hooks later').ok, true);
  } finally { rmTree(dir); }
});

test('create_card with fromProposal and no hive root is refused, and the cwd is never read as the hive', () => {
  const saved = process.env.HIVE_ROOT;
  delete process.env.HIVE_ROOT;
  const { dir } = tmpHive();
  try {
    const made = createCard({ title: 'T', project: 'PokeCamp', ...HARM, assignment: 'pool', fromProposal: 'anything.json', outboxDir: dir });
    assert.equal(made.ok, false);
    assert.match(made.error, /hive root/i);
  } finally {
    if (saved !== undefined) process.env.HIVE_ROOT = saved;
    rmTree(dir);
  }
});

test('a proposal queued with no valid when is read as now: its card is not shelved', () => {
  const { dir, hiveRoot } = tmpHive();
  try {
    const pdir = path.join(hiveRoot, CARD_PROPOSALS_DIR);
    fs.mkdirSync(pdir, { recursive: true });
    fs.writeFileSync(path.join(pdir, 'old.json'), JSON.stringify({ title: 'Pre-timing proposal', description: 'd', project: 'PokeCamp', ...HARM, source: '/x', proposedAt: '2026-12-01T00:00:00.000Z' }));
    const made = bossCreateTitled(dir, hiveRoot, 'Pre-timing proposal');
    assert.equal(made.ok, true, made.error);
    const withFile = createCard({ hiveRoot, title: 'Pre-timing proposal', project: 'PokeCamp', ...HARM, assignment: 'pool', kind: 'code', fromProposal: 'old.json', outboxDir: path.join(dir, 'outbox') });
    assert.equal(withFile.ok, true, withFile.error);
    assert.equal(withFile.createPayload.body.backloggedAt, undefined);
    assert.equal(withFile.createPayload.body.status, undefined);
  } finally { rmTree(dir); }
});

test('an unknown fromProposal is refused', () => {
  const { dir, hiveRoot } = tmpHive();
  try {
    fs.mkdirSync(hiveRoot, { recursive: true });
    assert.match(createCard({ hiveRoot, title: 'T', project: 'PokeCamp', ...HARM, assignment: 'pool', fromProposal: 'nope.json', outboxDir: dir }).error, /proposal/);
  } finally { rmTree(dir); }
});

function mailFor(extra) {
  const { dir, hiveRoot } = tmpHive();
  try {
    const pdir = path.join(hiveRoot, CARD_PROPOSALS_DIR);
    fs.mkdirSync(pdir, { recursive: true });
    fs.writeFileSync(path.join(pdir, 'p.json'), JSON.stringify({ title: 'Mail check', description: 'd', project: 'PokeCamp', ...HARM, source: '/x', proposedAt: '2026-12-01T00:00:00.000Z', ...extra }));
    const sent = [];
    drainProposals(hiveRoot, (m) => sent.push(m));
    return sent[0].body;
  } finally { rmTree(dir); }
}

test('the Boss mail has no Timing line for a proposal with no when, and the rest of the mail renders', () => {
  for (const extra of [{}, { when: '' }, { when: null }]) {
    const body = mailFor(extra);
    assert.doesNotMatch(body, /Timing/);
    assert.match(body, /^Project: PokeCamp$/m);
  }
});

test('the Boss mail has no Timing line for a when that is neither now nor backlog', () => {
  const body = mailFor({ when: 'later' });
  assert.doesNotMatch(body, /Timing/);
  assert.doesNotMatch(body, /later/);
});

test('the Boss mail has no Timing line for now or an old backlog proposal', () => {
  for (const when of ['now', 'backlog']) assert.doesNotMatch(mailFor({ when }), /Timing|shelve/i);
});

test('a fromProposal create never sets backloggedAt: a shelve on it without a Lime quote is refused', () => {
  const { dir, made } = draftFrom('now');
  try {
    assert.equal(made.ok, true, made.error);
    assert.equal(made.createPayload.body.backloggedAt, undefined);
    const body = { ...made.createPayload.body, backloggedAt: '2026-12-05T10:00:00Z', backlogQuote: 'backlog it' };
    const plan = planTaskMessage({ act: 'task-create', isBoss: true, sender: 'boss', body, tasks: [], now: '2026-12-05T10:00:00Z', knownAgentIds: [] });
    assert.equal(plan.ok, false);
    assert.match(plan.reason, /only Lime shelves/);
  } finally { rmTree(dir); }
});

const queuedNames = (hiveRoot) => fs.readdirSync(path.join(hiveRoot, CARD_PROPOSALS_DIR)).filter((f) => !f.startsWith('.'));

test('reviseProposal rewrites a queued proposal in place, and the Boss is mailed the revised text once', () => {
  const { dir, hiveRoot } = tmpHive();
  try {
    fs.mkdirSync(hiveRoot, { recursive: true });
    const made = writeProposal(hiveRoot, { ...valid, priority: 'high' }, '/src/a', new Date('2026-12-19T08:00:00Z'));
    const res = reviseProposal(hiveRoot, { proposal: made.path, description: 'Edits need a restart today. The Fall line is gone.' }, new Date('2026-12-19T09:00:00Z'));
    assert.equal(res.ok, true);
    assert.equal(res.path, made.path, 'the file keeps its name, so its place in the queue');
    const saved = JSON.parse(fs.readFileSync(made.path, 'utf8'));
    assert.equal(saved.description, 'Edits need a restart today. The Fall line is gone.');
    assert.equal(saved.title, valid.title);
    assert.equal(saved.project, 'PokeCamp');
    assert.equal(saved.priority, 'high');
    assert.equal(saved.source, '/src/a');
    assert.equal(saved.proposedAt, '2026-12-19T08:00:00.000Z');
    assert.equal(saved.revisedAt, '2026-12-19T09:00:00.000Z');
    assert.deepEqual(queuedNames(hiveRoot), [path.basename(made.path)], 'no working file is left beside it');
    const sent = [];
    assert.equal(drainProposals(hiveRoot, (m) => sent.push(m)), 1);
    assert.match(sent[0].body, /The Fall line is gone/);
  } finally { rmTree(dir); }
});

test('reviseProposal takes the bare file name and changes title, project and priority', () => {
  const { dir, hiveRoot } = tmpHive();
  try {
    fs.mkdirSync(hiveRoot, { recursive: true });
    const made = writeProposal(hiveRoot, { ...valid, priority: 'high' }, '/src/a');
    const res = reviseProposal(hiveRoot, { proposal: path.basename(made.path), title: 'Reload hooks live', project: 'WWR', priority: 'low' });
    assert.equal(res.ok, true);
    const saved = JSON.parse(fs.readFileSync(made.path, 'utf8'));
    assert.deepEqual([saved.title, saved.project, saved.priority, saved.description], ['Reload hooks live', 'WWR', 'low', valid.description]);
  } finally { rmTree(dir); }
});

test('reviseProposal refuses a proposal the Boss already has and leaves the sent copy alone', () => {
  const { dir, hiveRoot } = tmpHive();
  try {
    fs.mkdirSync(hiveRoot, { recursive: true });
    const made = writeProposal(hiveRoot, valid, '/src/a');
    drainProposals(hiveRoot, () => {});
    const sentCopy = path.join(hiveRoot, CARD_PROPOSALS_DIR, '.done', path.basename(made.path));
    const before = fs.readFileSync(sentCopy, 'utf8');
    const res = reviseProposal(hiveRoot, { proposal: made.path, description: 'too late' });
    assert.equal(res.ok, false);
    assert.match(res.error, /already/i);
    assert.match(res.error, /propose_card/);
    assert.equal(fs.readFileSync(sentCopy, 'utf8'), before);
    assert.deepEqual(queuedNames(hiveRoot), []);
  } finally { rmTree(dir); }
});

test('reviseProposal refuses a bad change and leaves the queued proposal as it was', () => {
  const { dir, hiveRoot } = tmpHive();
  try {
    fs.mkdirSync(hiveRoot, { recursive: true });
    const made = writeProposal(hiveRoot, valid, '/src/a');
    const before = fs.readFileSync(made.path, 'utf8');
    const name = path.basename(made.path);
    assert.match(reviseProposal(hiveRoot, { proposal: name }).error, /at least one/i);
    assert.match(reviseProposal(hiveRoot, { proposal: name, title: ' ' }).error, /title/i);
    assert.match(reviseProposal(hiveRoot, { proposal: name, description: '' }).error, /description/i);
    assert.match(reviseProposal(hiveRoot, { proposal: name, project: 'Nope' }).error, /project/i);
    assert.match(reviseProposal(hiveRoot, { description: 'x' }).error, /proposal/i);
    assert.equal(fs.readFileSync(made.path, 'utf8'), before);
    assert.deepEqual(queuedNames(hiveRoot), [name]);
  } finally { rmTree(dir); }
});

test('reviseProposal only reaches files in card-proposals: a path elsewhere in the hive is not touched', () => {
  const { dir, hiveRoot } = tmpHive();
  try {
    fs.mkdirSync(path.join(hiveRoot, CARD_PROPOSALS_DIR), { recursive: true });
    const ledger = path.join(hiveRoot, 'tasks.json');
    fs.writeFileSync(ledger, '{"tasks":[]}');
    const res = reviseProposal(hiveRoot, { proposal: ledger, title: 'x' });
    assert.equal(res.ok, false);
    assert.match(res.error, /no queued proposal/i);
    assert.equal(fs.readFileSync(ledger, 'utf8'), '{"tasks":[]}');
    assert.match(reviseProposal(hiveRoot, { proposal: '.done', title: 'x' }).error, /proposal/i);
  } finally { rmTree(dir); }
});

test('reviseProposal puts an unreadable queued file back for the drain to set aside', () => {
  const { dir, hiveRoot } = tmpHive();
  try {
    const pdir = path.join(hiveRoot, CARD_PROPOSALS_DIR);
    fs.mkdirSync(pdir, { recursive: true });
    fs.writeFileSync(path.join(pdir, 'broken.json'), '{not json');
    assert.equal(reviseProposal(hiveRoot, { proposal: 'broken.json', title: 'x' }).ok, false);
    assert.deepEqual(queuedNames(hiveRoot), ['broken.json']);
  } finally { rmTree(dir); }
});

test('revise_proposal is a camp-propose tool whose project enum follows the hive, and the call revises the file', () => {
  const { dir, hiveRoot } = tmpHive();
  try {
    fs.mkdirSync(hiveRoot, { recursive: true });
    const tool = getProposeMcpTools(hiveRoot).find((t) => t.name === 'revise_proposal');
    assert.deepEqual(tool.inputSchema.required, ['proposal']);
    assert.deepEqual(tool.inputSchema.properties.project.enum, getProposeMcpTools(hiveRoot).find((t) => t.name === 'propose_card').inputSchema.properties.project.enum);
    assert.equal(tool.inputSchema.properties.when, undefined);
    const made = writeProposal(hiveRoot, valid, '/src/a');
    const out = handleProposeMcpCall('revise_proposal', { proposal: made.path, title: 'Reload hooks live' }, { hiveRoot, cwd: '/src/a' });
    assert.notEqual(out.isError, true);
    assert.match(out.content[0].text, /Revised/);
    assert.equal(JSON.parse(fs.readFileSync(made.path, 'utf8')).title, 'Reload hooks live');
    const late = handleProposeMcpCall('revise_proposal', { proposal: 'nope.json', title: 'x' }, { hiveRoot, cwd: '/src/a' });
    assert.equal(late.isError, true);
  } finally { rmTree(dir); }
});

test('reviseProposal picks up a proposal a dead revise left held', () => {
  const { dir, hiveRoot } = tmpHive();
  try {
    fs.mkdirSync(hiveRoot, { recursive: true });
    const file = writeProposal(hiveRoot, valid, '/tmp/x').path;
    fs.renameSync(file, file + '.revising');
    const r = reviseProposal(hiveRoot, { proposal: file, description: 'new text' });
    assert.equal(r.ok, true, r.error);
    assert.deepEqual(queuedNames(hiveRoot), [path.basename(file)]);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).description, 'new text');
  } finally {
    rmTree(dir);
  }
});
