'use strict';

// After the reviewer's accept: one ask to Lime, and only that answer moves claude-config main. The apply, commit and push
// are card 650's; these tests hold the order around them and what a death, a lock or a refused push leaves.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { configFloor, git, put, read, ID, AGENT, REVIEWER, RULE, HOOK } = require('../test-support/claude-config-floor.cjs');

const { CONFIG_PUSH_TRIES } = loadTs('src/main/claudeConfigApply.ts');
const V2 = { [RULE]: 'v2\n' };
const lock = (c, rel) => {
  const file = path.join(c.r.live, '.git', rel);
  fs.writeFileSync(file, '');
  return () => fs.rmSync(file);
};
const bossMails = (c, re) => c.f.inbox('god-1').filter((m) => re.test(`${m.subject}\n${m.body}`));

// ── The accept ──

test('claude-config accept: posts one ask to Lime and does not close or merge', async (t) => {
  const c = await configFloor(t);
  const e = await c.asked(V2);
  assert.ok(c.claude().accepted);
  assert.equal(e.answers, 'yes_no');
  assert.match(e.configChange.diff, /^\+v2$/m);
  assert.ok(!e.q.includes('+v2'), 'the question carries no diff line');
  assert.match(e.q, /`[^`\n]+`[^\n]*\+\d+ -\d+/, 'the question lists the files with their counts');
  assert.equal(c.card().status, 'blocked', 'an open ask blocks the card');
  assert.ok(!c.f.isDone());
  await c.sweep();
  assert.equal(c.asks().length, 1, 'a sweep asks nothing more');
  c.untouched();
});

test('claude-config accept: the accept and its ask are one card write', async (t) => {
  const c = await configFloor(t);
  await c.proposed(V2);
  const writes = c.recordWrites();
  await c.accept();
  assert.equal(c.openAsks().length, 1);
  assert.ok(writes.some((w) => w.claudeChange?.accepted));
  for (const w of writes) {
    assert.equal(!!w.claudeChange?.accepted, (w.humanQA ?? []).some((e) => e.configChange), 'accepted and asked are written together');
  }
});

test('claude-config accept: a write that fails leaves neither the accept nor the ask', async (t) => {
  const c = await configFloor(t);
  await c.proposed(V2);
  const write = c.f.hive.atomicWriteLedgerKeep;
  let refused = 0;
  c.f.hive.atomicWriteLedgerKeep = function (file, data) {
    if (data.tasks.some((x) => x.id === ID && x.claudeChange?.accepted)) { refused++; throw new Error('disk full'); }
    return write.call(this, file, data);
  };
  try { c.f.hive.reviewAccept(c.card(), c.f.openReview(), { ...c.f.accept(), head: c.claude().head }, REVIEWER); } catch { /* Camp dies here */ }
  assert.ok(refused > 0, 'the accept tried to write');
  await c.f.restart();
  assert.ok(!c.claude().accepted);
  assert.equal(c.asks().length, 0);
  await c.sweep();
  assert.equal(c.asks().length, 0, 'the sweep posts no ask for a change without an accept');
  c.untouched();
});

test('claude-config stale copy: refused at the accept', async (t) => {
  const c = await configFloor(t);
  await c.proposed(V2);
  put(c.r.live, RULE, 'theirs\n');
  const mails = c.mailCount(AGENT);
  await c.accept();
  c.failedOpen(mails);
  assert.ok(!c.claude().accepted);
  assert.equal(c.asks().length, 0);
  put(c.r.live, RULE, 'v1\n');
  await c.sweep();
  assert.ok(c.claude().failed);
  assert.equal(c.asks().length, 0);
  assert.equal(c.mailCount(AGENT), mails + 1);
  c.untouched();
});

// ── The approval ──

test('claude-config approval: applies, pushes and then closes the card', async (t) => {
  const c = await configFloor(t);
  await c.asked(V2);
  const writes = c.recordWrites();
  await c.answer('good');
  c.applied(V2);
  assert.equal(c.ask().configChange.state, 'pushed');
  assert.equal(c.cardRef(), '', 'the commit is on main, so its ref is gone');
  for (const w of writes) {
    const state = w.humanQA.find((e) => e.configChange).configChange.state;
    const landed = state === 'committed' || state === 'pushed';
    assert.equal(!!w.claudeChange.landed, landed, 'the landing and the commit are one write');
    assert.equal(w.status === 'done', landed, 'and so is the close');
  }
});

test('claude-config approval: an older head is refused', async (t) => {
  const c = await configFloor(t);
  await c.asked(V2);
  const h2 = await c.proposed({ [RULE]: 'v3\n' });
  // The answer was already on its way when the new commit came: the old ask is still open on Lime's phone.
  c.setAsk({ dismissedAt: undefined, supersededBy: undefined }, 0);
  await c.answer('good', 0);
  assert.equal(c.claude().head, h2.head);
  assert.ok(!c.claude().landed);
  assert.ok(!c.f.isDone());
  c.untouched();
});

test('claude-config send-back: an ask of a sent-back change is dismissed', async (t) => {
  const c = await configFloor(t);
  await c.asked(V2);
  c.f.writeOut('god-1', { to: AGENT, act: 'request', subject: 'redo', body: 'say it shorter', rework: ID, escalate: false });
  await c.quiet('god-1');
  assert.ok(c.ask().dismissedAt, 'the ask is dismissed');
  c.setAsk({ dismissedAt: undefined, supersededBy: undefined });
  await c.answer('good');
  assert.ok(!c.claude().landed);
  assert.ok(!c.f.isDone());
  c.untouched();
});

test('claude-config approval: a repo branch that appeared since the ask stops the apply', async (t) => {
  const c = await configFloor(t, { fence: null });
  await c.asked(V2);
  const b = c.repoBranch();
  await c.answer('good');
  assert.ok(c.claude().failed);
  assert.ok(!c.f.isDone());
  assert.equal(git(c.f.repo, 'rev-parse', b.branch), b.head);
  c.untouched();
});

test('claude-config approval: another session staged file is not committed', async (t) => {
  const c = await configFloor(t);
  await c.asked(V2);
  put(c.r.live, 'settings.json', 'staged elsewhere\n');
  git(c.r.live, 'add', 'settings.json');
  await c.answer('good');
  c.applied(V2);
  assert.equal(git(c.r.live, 'diff', '--cached', '--name-only'), 'settings.json');
  assert.equal(read(c.r.live, 'settings.json'), 'staged elsewhere\n');
});

test('claude-config approval: applies on a main that moved in other files', async (t) => {
  const c = await configFloor(t);
  await c.asked(V2);
  put(c.r.live, 'CLAUDE.md', 'theirs\n');
  git(c.r.live, 'commit', '-qam', 'theirs');
  const base = c.liveHead();
  await c.answer('good');
  c.applied(V2, base);
  assert.equal(read(c.r.live, 'CLAUDE.md'), 'theirs\n');
});

test('claude-config stale copy: refused at the approval', async (t) => {
  const c = await configFloor(t);
  await c.asked(V2);
  put(c.r.live, RULE, 'theirs\n');
  const mails = c.mailCount(AGENT);
  await c.answer('good');
  c.failedOpen(mails);
  assert.equal(c.liveHead(), c.r.sha);
  assert.equal(read(c.r.live, RULE), 'theirs\n', 'the live edit is kept');
});

test('claude-config approval: a refused commit leaves the card open and main unmoved', async (t) => {
  const c = await configFloor(t);
  await c.asked(V2);
  const unlock = lock(c, 'refs/heads/main.lock');
  const mails = c.mailCount(AGENT);
  await c.answer('good');
  unlock();
  c.failedOpen(mails);
  await c.sweep();
  assert.ok(!c.claude().landed, 'a spent approval is not used again');
  c.untouched();
});

test('claude-config approval: a half-written apply is finished by the sweep', async (t) => {
  const c = await configFloor(t);
  await c.asked(V2);
  const unlock = lock(c, 'index.lock');
  await c.answer('good');
  await c.sweep();
  assert.equal(c.ask().configChange.state, 'applying');
  assert.ok(!c.f.isDone(), 'the card stays open until the files and index are written');
  assert.ok(!c.claude().landed);
  assert.equal(bossMails(c, /could not be updated/).length, 1, 'the Boss is told once');
  unlock();
  await c.sweep();
  c.applied(V2);
});

test('claude-config approval: a rejected push is retried after the card closed', async (t) => {
  const c = await configFloor(t);
  await c.asked(V2);
  const hook = path.join(c.r.remote, 'hooks/pre-receive');
  fs.writeFileSync(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  await c.answer('good');
  assert.ok(c.f.isDone());
  assert.equal(c.claude().landed, c.liveHead());
  assert.equal(c.remoteHead(), c.r.sha);
  fs.rmSync(hook);
  await c.sweep();
  c.applied(V2);

  const d = await configFloor(t);
  await d.asked(V2);
  fs.writeFileSync(path.join(d.r.remote, 'hooks/pre-receive'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  await d.answer('good');
  for (let i = 0; i < CONFIG_PUSH_TRIES + 1; i++) await d.sweep();
  assert.equal(bossMails(d, /by hand/).length, 1, 'the Boss hears after the last try');
});

test('claude-config approval: a refused close keeps the landing and tells the Boss', async (t) => {
  const c = await configFloor(t);
  await c.asked(V2);
  const patchTask = c.f.hive.patchTask;
  c.f.hive.patchTask = function (id, patch, ...rest) { return id === ID && patch.status === 'done' ? false : patchTask.call(this, id, patch, ...rest); };
  await c.answer('good');
  await c.sweep();
  await c.sweep();
  assert.equal(c.claude().landed, c.liveHead());
  assert.equal(git(c.r.live, 'rev-list', '--count', `${c.r.sha}..main`), '1', 'applied once');
  assert.equal(c.remoteHead(), c.liveHead());
  assert.ok(!c.f.isDone());
  assert.equal(bossMails(c, /not closed|could not close|close[^\n]*refused/i).length, 1);
});

test('claude-config approval: a backlogged card applies nothing', async (t) => {
  const c = await configFloor(t);
  await c.asked(V2);
  c.f.hive.patchTask(ID, { backloggedAt: new Date().toISOString() });
  const mails = c.mailCount(AGENT);
  await c.answer('good');
  assert.ok(c.claude().failed);
  assert.ok(c.card().backloggedAt, 'the card stays shelved');
  assert.equal(c.mailCount(AGENT), mails, 'the worker is not woken');
  c.untouched();
});

test('claude-config question: the ask stays open and nothing is applied', async (t) => {
  const c = await configFloor(t);
  const { q } = await c.asked(V2);
  c.f.hive.routeHumanAnswer(ID, q, 'why is this needed?');
  await c.idle();
  assert.equal(c.openAsks().length, 1);
  assert.equal(c.ask().configChange.state, undefined);
  assert.ok(!c.claude().declined && !c.claude().failed);
  c.untouched();
});

// ── Restart ──

test('claude-config restart: a stored approval is applied once', async (t) => {
  const c = await configFloor(t);
  await c.asked(V2);
  c.setAsk({ a: 'good', answeredAt: new Date().toISOString() });
  await c.f.restart();
  await c.sweep();
  await c.sweep();
  c.applied(V2);
});

test('claude-config restart: its own commit is not read as a stale file', async (t) => {
  const c = await configFloor(t);
  await c.asked({ ...V2, [HOOK]: 'v2\n' });
  const mails = c.mailCount(AGENT);
  const commit = c.died(true);
  await c.f.restart();
  await c.sweep();
  assert.equal(c.liveHead(), commit);
  c.applied({ ...V2, [HOOK]: 'v2\n' });
  assert.ok(!c.claude().failed);
  assert.doesNotMatch(c.mails(AGENT, mails), /refused|not applied/i);
});
