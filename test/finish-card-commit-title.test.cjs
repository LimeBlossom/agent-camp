'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { finishCard } = loadTs('src/main/workerTools.ts');
require('../test-support/fixture-identity.cjs');
const git = (cwd, ...args) => spawnSync('git', args, { cwd, encoding: 'utf8' });
const CARD = 'task-20261219000000-title';
const AGENT = 'tepig-test';
const fast = { timeoutMs: 1500, pollMs: 5, graceMs: 50 };
const LONG = 'x'.repeat(71);
const onPc = (root) => ({ testsReady: { branch: 'pc/card', worktree: path.join(root, 'pc'), head: 'x' } });

function repo(dir, branch, text) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', branch);
  fs.writeFileSync(path.join(dir, 'a.txt'), text);
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', text);
}

function rig(t, card) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-wt-'));
  t.after(() => rmTree(root));
  fs.writeFileSync(path.join(root, 'tasks.json'), JSON.stringify({ tasks: [{ id: CARD, assignee: AGENT, status: 'doing', ...card(root) }] }));
  const outbox = path.join(root, 'agents', AGENT, 'outbox');
  fs.mkdirSync(path.join(outbox, '.receipts'), { recursive: true });
  fs.mkdirSync(path.join(root, 'agents', AGENT, 'inbox'), { recursive: true });
  repo(path.join(root, 'gt'), 'gt/other', 'gt\n');
  repo(path.join(root, 'pc'), 'pc/card', 'pc\n');
  const seen = [];
  const timer = setInterval(() => {
    for (const f of fs.readdirSync(outbox).filter((n) => n.includes('patch-'))) {
      const p = path.join(outbox, f);
      const payload = JSON.parse(fs.readFileSync(p, 'utf8'));
      fs.unlinkSync(p);
      seen.push(payload);
      fs.writeFileSync(path.join(outbox, '.receipts', payload.receiptId + '.json'), JSON.stringify({ outcome: 'applied', id: payload.body.id, card: payload.body }));
    }
  }, 5);
  t.after(() => clearInterval(timer));
  return { root, seen, ctx: { hiveRoot: root, agentId: AGENT, cwd: path.join(root, 'gt') } };
}


function dirty(r) {
  fs.writeFileSync(path.join(r.root, 'pc', 'b.txt'), 'b\n');
}
const lastSubject = (r) => git(path.join(r.root, 'pc'), 'log', '-1', '--format=%s').stdout.trim();

test('a summary longer than a commit title is refused when it would be the commit message', async (t) => {
  const r = rig(t, onPc);
  dirty(r);
  const res = await finishCard({ cardId: CARD, brief: 'b', summary: LONG, paths: ['b.txt'] }, r.ctx, fast);
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /commit title is 71 characters/);
  assert.equal(r.seen.length, 0);
  assert.equal(lastSubject(r), 'pc');
});

test('a long commitMessage title is refused too', async (t) => {
  const r = rig(t, onPc);
  dirty(r);
  const res = await finishCard({ cardId: CARD, brief: 'b', summary: 's', paths: ['b.txt'], commitMessage: LONG + '\n\n- bullet' }, r.ctx, fast);
  assert.equal(res.isError, true);
  assert.equal(r.seen.length, 0);
});

test('a short commitMessage commits under a long summary', async (t) => {
  const r = rig(t, onPc);
  dirty(r);
  const res = await finishCard({ cardId: CARD, brief: 'b', summary: LONG, paths: ['b.txt'], commitMessage: 'Add b\n\n- one bullet' }, r.ctx, fast);
  assert.ok(!res.isError, res.content[0].text);
  assert.equal(lastSubject(r), 'Add b');
});

test('a long summary is fine when nothing is committed', async (t) => {
  const r = rig(t, onPc);
  const res = await finishCard({ cardId: CARD, brief: 'b', summary: LONG, uncovered: [] }, r.ctx, fast);
  assert.ok(!res.isError, res.content[0].text);
});

test('an AI co-author line in commitMessage is left out of the commit, the rest is kept', async (t) => {
  const r = rig(t, onPc);
  dirty(r);
  const msg = 'Add b\n\n- one bullet\n- two bullet\n\nCo-authored-by: Claude <noreply@anthropic.com>';
  const res = await finishCard({ cardId: CARD, brief: 'b', summary: 'Add b', paths: ['b.txt'], commitMessage: msg }, r.ctx, fast);
  assert.ok(!res.isError, res.content[0].text);
  const body = git(path.join(r.root, 'pc'), 'log', '-1', '--format=%B').stdout;
  assert.equal(body.trim(), `Add b\n\n- one bullet\n- two bullet\n\n(card ${CARD})`);
  assert.doesNotMatch(body, /co-authored-by/i);
});

test('a person co-author line in commitMessage stays in the commit', async (t) => {
  const r = rig(t, onPc);
  dirty(r);
  const msg = 'Add b\n\n- one bullet\n\nCo-authored-by: Jane Doe <jane@example.com>';
  const res = await finishCard({ cardId: CARD, brief: 'b', summary: 'Add b', paths: ['b.txt'], commitMessage: msg }, r.ctx, fast);
  assert.ok(!res.isError, res.content[0].text);
  const body = git(path.join(r.root, 'pc'), 'log', '-1', '--format=%B').stdout;
  assert.match(body, /Co-authored-by: Jane Doe <jane@example.com>/);
});

test('a commitMessage that does not name the card gets a "(card <id>)" last line, title unchanged', async (t) => {
  const r = rig(t, onPc);
  dirty(r);
  const res = await finishCard({ cardId: CARD, brief: 'b', summary: 's', paths: ['b.txt'], commitMessage: 'Add b\n\n- one bullet' }, r.ctx, fast);
  assert.ok(!res.isError, res.content[0].text);
  const body = git(path.join(r.root, 'pc'), 'log', '-1', '--format=%B').stdout;
  assert.equal(body.trim(), `Add b\n\n- one bullet\n\n(card ${CARD})`);
  assert.equal(lastSubject(r), 'Add b');
});

test('a commitMessage that already names the card is committed unchanged', async (t) => {
  const r = rig(t, onPc);
  dirty(r);
  const msg = `Add b\n\n- one bullet\n\n(card ${CARD})`;
  const res = await finishCard({ cardId: CARD, brief: 'b', summary: 's', paths: ['b.txt'], commitMessage: msg }, r.ctx, fast);
  assert.ok(!res.isError, res.content[0].text);
  const body = git(path.join(r.root, 'pc'), 'log', '-1', '--format=%B').stdout;
  assert.equal(body.trim(), msg);
});

test('the summary fallback commits with the "(card <id>)" line too', async (t) => {
  const r = rig(t, onPc);
  dirty(r);
  const res = await finishCard({ cardId: CARD, brief: 'b', summary: 'Add b', paths: ['b.txt'] }, r.ctx, fast);
  assert.ok(!res.isError, res.content[0].text);
  const body = git(path.join(r.root, 'pc'), 'log', '-1', '--format=%B').stdout;
  assert.equal(body.trim(), `Add b\n\n(card ${CARD})`);
  assert.equal(lastSubject(r), 'Add b');
});

test('with both an AI and a person co-author line, only the AI line is dropped', async (t) => {
  const r = rig(t, onPc);
  dirty(r);
  const msg = 'Add b\n\n- one bullet\n\nCo-authored-by: Claude <noreply@anthropic.com>\nCo-authored-by: Jane Doe <jane@example.com>';
  const res = await finishCard({ cardId: CARD, brief: 'b', summary: 'Add b', paths: ['b.txt'], commitMessage: msg }, r.ctx, fast);
  assert.ok(!res.isError, res.content[0].text);
  const body = git(path.join(r.root, 'pc'), 'log', '-1', '--format=%B').stdout;
  assert.match(body, /Co-authored-by: Jane Doe <jane@example.com>/);
  assert.doesNotMatch(body, /noreply@anthropic\.com/);
});

test('an AI co-author line on top does not leave a blank title that slips past the length check', async (t) => {
  const r = rig(t, onPc);
  dirty(r);
  const commitMessage = 'Co-Authored-By: Claude <noreply@anthropic.com>\n\n' + LONG;
  const res = await finishCard({ cardId: CARD, brief: 'b', summary: 's', commitMessage, paths: ['b.txt'] }, r.ctx, fast);
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /commit title is 71 characters/);
  assert.equal(lastSubject(r), 'pc');
});

for (const field of ['commitMessage', 'summary']) {
  test(`a ${field} that is only an AI co-author line is refused by name, before any write`, async (t) => {
    const r = rig(t, onPc);
    dirty(r);
    const args = { cardId: CARD, brief: 'b', summary: 's', paths: ['b.txt'], [field]: 'Co-Authored-By: Claude <noreply@anthropic.com>' };
    const res = await finishCard(args, r.ctx, fast);
    assert.equal(res.isError, true);
    assert.match(res.content[0].text, new RegExp(field + ' holds only an AI co-author line'));
    assert.equal(r.seen.length, 0);
    assert.equal(lastSubject(r), 'pc');
  });
}

// The commit's trailer block, as git reads it (not the message text).
const trailerLines = (r) => git(path.join(r.root, 'pc'), 'log', '-1', '--format=%(trailers)').stdout;
const bodyOf = (r) => git(path.join(r.root, 'pc'), 'log', '-1', '--format=%B').stdout;

test('a person Co-authored-by line stays a git trailer, with the card line in its own paragraph above it', async (t) => {
  const r = rig(t, onPc);
  dirty(r);
  const msg = 'Add b\n\n- one bullet\n\nCo-authored-by: Jane Doe <jane@example.com>';
  const res = await finishCard({ cardId: CARD, brief: 'b', summary: 'Add b', paths: ['b.txt'], commitMessage: msg }, r.ctx, fast);
  assert.ok(!res.isError, res.content[0].text);
  assert.match(trailerLines(r), /Co-authored-by: Jane Doe <jane@example\.com>/);
  assert.equal(bodyOf(r).trim(), `Add b\n\n- one bullet\n\n(card ${CARD})\n\nCo-authored-by: Jane Doe <jane@example.com>`);
  assert.equal(lastSubject(r), 'Add b');
});

test('a Signed-off-by line stays a git trailer when the card line is added', async (t) => {
  const r = rig(t, onPc);
  dirty(r);
  const msg = 'Add b\n\n- one bullet\n\nSigned-off-by: Jane Doe <jane@example.com>';
  const res = await finishCard({ cardId: CARD, brief: 'b', summary: 'Add b', paths: ['b.txt'], commitMessage: msg }, r.ctx, fast);
  assert.ok(!res.isError, res.content[0].text);
  assert.match(trailerLines(r), /Signed-off-by: Jane Doe <jane@example\.com>/);
  assert.match(bodyOf(r), new RegExp(`\\(card ${CARD}\\)`));
  assert.equal(lastSubject(r), 'Add b');
});

test('with an AI and a person co-author line, the AI line is gone and the person stays a trailer', async (t) => {
  const r = rig(t, onPc);
  dirty(r);
  const msg = 'Add b\n\n- one bullet\n\nCo-authored-by: Claude <noreply@anthropic.com>\nCo-authored-by: Jane Doe <jane@example.com>';
  const res = await finishCard({ cardId: CARD, brief: 'b', summary: 'Add b', paths: ['b.txt'], commitMessage: msg }, r.ctx, fast);
  assert.ok(!res.isError, res.content[0].text);
  assert.match(trailerLines(r), /Co-authored-by: Jane Doe <jane@example\.com>/);
  assert.doesNotMatch(trailerLines(r), /anthropic/);
  assert.doesNotMatch(bodyOf(r), /anthropic/);
  assert.match(bodyOf(r), new RegExp(`\\(card ${CARD}\\)`));
  assert.equal(lastSubject(r), 'Add b');
});

test('a title followed only by a trailer block keeps its title first and the trailer intact', async (t) => {
  const r = rig(t, onPc);
  dirty(r);
  const msg = 'Add b\n\nSigned-off-by: Jane Doe <jane@example.com>';
  const res = await finishCard({ cardId: CARD, brief: 'b', summary: 'Add b', paths: ['b.txt'], commitMessage: msg }, r.ctx, fast);
  assert.ok(!res.isError, res.content[0].text);
  assert.equal(lastSubject(r), 'Add b');
  assert.match(trailerLines(r), /Signed-off-by: Jane Doe <jane@example\.com>/);
  assert.match(bodyOf(r), new RegExp(`\\(card ${CARD}\\)`));
});

test('a trailer block after a --- line still counts, so the card line goes above it', async (t) => {
  const r = rig(t, onPc);
  dirty(r);
  const msg = 'Add b\n\n- one bullet\n\n---\n\nCo-authored-by: Jane Doe <jane@example.com>';
  const res = await finishCard({ cardId: CARD, brief: 'b', summary: 'Add b', paths: ['b.txt'], commitMessage: msg }, r.ctx, fast);
  assert.ok(!res.isError, res.content[0].text);
  assert.match(trailerLines(r), /Co-authored-by: Jane Doe <jane@example\.com>/);
  assert.match(bodyOf(r), new RegExp(`\\(card ${CARD}\\)`));
  assert.equal(lastSubject(r), 'Add b');
});

test('the git path keeps an earlier result in the notes', async (t) => {
  const report = '## Report\nline two: measured 4 limits\nline three';
  const r = rig(t, (root) => ({ ...onPc(root), result: report }));
  const res = await finishCard({ cardId: CARD, brief: 'b', summary: 'one line' }, r.ctx, fast);
  assert.ok(!res.isError, res.content[0].text);
  assert.equal(r.seen[0].body.result, 'one line');
  const card = { id: CARD, assignee: AGENT, status: 'doing', result: report };
  const plan = loadTs('src/main/taskPatch.ts').planTaskMessage({ act: 'task-patch', sender: AGENT, isBoss: false, now: '2026-12-21T00:00:00.000Z', tasks: [card], body: { ...r.seen[0].body, brief: 'b', testsReady: undefined } });
  assert.equal(plan.ok, true, plan.reason);
  assert.ok(plan.patch.notes.includes(report));
});
