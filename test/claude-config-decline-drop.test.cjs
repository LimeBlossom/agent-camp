'use strict';

// The ways a ~/.claude change ends without landing: Lime's no, a refused apply, a drop. And the ways it comes back.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { configFloor, git, put, read, ID, AGENT, RULE, HOOK } = require('../test-support/claude-config-floor.cjs');

const V2 = { [RULE]: 'v2\n' };

async function declined(t, answer = 'no') {
  const c = await configFloor(t);
  await c.asked(V2);
  c.h1 = c.claude().head;
  c.before = c.mailCount(AGENT);
  await c.answer(answer);
  c.assign(AGENT);
  return c;
}

// ── Decline ──

test('claude-config decline: wakes the worker and nothing is applied', async (t) => {
  const c = await configFloor(t);
  await c.asked(V2);
  const before = c.mailCount(AGENT);
  await c.answer('no');
  assert.equal(c.ask().configChange.state, 'declined');
  assert.ok(c.claude().declined, 'the no is on the change');
  assert.ok(['todo', 'doing'].includes(c.card().status));
  assert.equal(c.mailCount(AGENT), before + 1);
  assert.match(c.mails(AGENT, before), /Lime answered: no/);
  await c.sweep();
  c.untouched();
});

test('claude-config decline: a done without the change asks nothing', async (t) => {
  const c = await declined(t);
  await c.send();
  assert.ok(c.f.openReview(), 'the done is reviewed');
  await c.accept();
  await c.f.settled();
  assert.ok(c.f.isDone());
  assert.equal(c.asks().length, 1, 'Lime is not asked again');
  c.untouched();
});

test('claude-config decline: the declined files are refused', async (t) => {
  const c = await declined(t);
  await c.refused(() => c.send([RULE]), /Lime answered: no/);
  put(c.r.live, 'CLAUDE.md', 'theirs\n');
  git(c.r.live, 'commit', '-qam', 'theirs');
  git(c.copy, 'pull', '-q');
  await c.refused(() => c.send([RULE], { base: c.liveHead() }), /Lime answered: no/);
  assert.equal(c.f.openReview(), undefined);
});

test('claude-config decline: an earlier decline still refuses its files', async (t) => {
  const c = await declined(t);
  await c.proposed({ [RULE]: 'v3\n' });
  await c.sendBack();
  await c.refused(() => c.edited(V2), /Lime answered: no/);
});

test('claude-config decline: the default change does not carry declined files along', async (t) => {
  const c = await declined(t);
  const told = await c.refused(() => c.edited({ [RULE]: 'v2\n', [HOOK]: 'v2\n' }, { byDefault: true }), /Lime answered: no/);
  assert.ok(told.includes(RULE), 'the declined file is named');
  assert.equal(c.f.openReview(), undefined);
});

test('claude-config decline: a named declined file is asked again with the earlier answer', async (t) => {
  const c = await declined(t);
  await c.asked({ [RULE]: 'v2\n', [HOOK]: 'v2\n' });
  assert.equal(c.asks().length, 2);
  assert.match(c.ask().q, /Lime answered: no/, 'the ask gives the earlier answer');
  await c.answer('good');
  c.applied({ [RULE]: 'v2\n', [HOOK]: 'v2\n' });
});

test('claude-config decline: a dismissed ask counts as a no', async (t) => {
  const c = await configFloor(t);
  await c.asked(V2);
  const before = c.mailCount(AGENT);
  await c.dismiss();
  assert.ok(c.claude().declined);
  assert.ok(['todo', 'doing'].includes(c.card().status), 'the card is not left blocked');
  assert.equal(c.mailCount(AGENT), before + 1);
  c.assign(AGENT);
  await c.refused(() => c.send([RULE]), /dismissed/);
  c.untouched();
});

test('claude-config decline: the next change is reviewed and asked', async (t) => {
  const c = await declined(t);
  await c.asked({ [RULE]: 'v3\n' });
  assert.notEqual(c.claude().head, c.h1);
  assert.equal(c.asks().length, 2);
  await c.answer('good');
  c.applied({ [RULE]: 'v3\n' });
});

// ── An ask the harness closed is not Lime's no ──

for (const [how, end] of Object.entries({
  'a new commit': async (c) => { await c.proposed({ [RULE]: 'v3\n' }); },
  'a send-back': async (c) => {
    c.f.writeOut('god-1', { to: AGENT, act: 'request', subject: 'redo', body: 'say it shorter', rework: ID, escalate: false });
    await c.quiet('god-1');
  },
  'a withdrawal': (c) => c.send([]),
  'a drop': async (c) => { await c.drop(); c.reopen(); }
})) {
  test(`claude-config decline: an ask closed by ${how} is not Lime's no`, async (t) => {
    const c = await configFloor(t);
    await c.asked(V2);
    await end(c);
    await c.sweep();
    assert.ok(c.asks()[0].dismissedAt, 'the harness closed the ask');
    assert.notEqual(c.asks()[0].configChange.state, 'declined');
    assert.ok(!c.claude()?.declined);
    assert.doesNotMatch(c.mails(AGENT), /Lime answered|Lime dismissed/);
    c.assign(AGENT);
    const next = await c.proposed({ [RULE]: 'v2\n', [HOOK]: 'v2\n' }, { byDefault: true });
    assert.deepEqual(next.paths, [HOOK, RULE], 'the same text may be sent again');
    c.untouched();
  });
}

// ── A refused change ──

/** Lime said yes, but main's ref was locked: the change is failed and the lock is gone again. */
async function refusedApply(t) {
  const c = await configFloor(t);
  await c.asked(V2);
  const lock = path.join(c.r.live, '.git/refs/heads/main.lock');
  fs.writeFileSync(lock, '');
  await c.answer('good');
  fs.rmSync(lock);
  assert.ok(c.claude().failed);
  c.assign(AGENT);
  return c;
}

test('claude-config refused change: a done that leaves it out is refused', async (t) => {
  const c = await refusedApply(t);
  await c.refused(() => c.send(), /paths \[\]/);
  assert.ok(!c.f.isDone());
  await c.send([]);
  assert.equal(c.claude(), undefined, 'a withdrawal is accepted');
});

test('claude-config refused change: the same files sent again are reviewed and asked again', async (t) => {
  const c = await refusedApply(t);
  const old = c.claude();
  const next = await c.proposed(V2);
  assert.equal(next.files, old.files);
  assert.ok(!next.failed && !next.accepted, 'a new change, not the spent one');
  await c.accept();
  assert.equal(c.openAsks().length, 1);
  await c.answer('good');
  c.applied(V2);
});

test('claude-config stale copy: the same files can be sent again once the live file is back', async (t) => {
  const c = await configFloor(t);
  await c.proposed(V2);
  put(c.r.live, RULE, 'theirs\n');
  await c.accept();
  assert.ok(c.claude().failed);
  put(c.r.live, RULE, 'v1\n');
  c.assign(AGENT);
  await c.asked(V2);
  await c.answer('good');
  c.applied(V2);
});

// ── Drop ──

for (const accepted of [false, true]) {
  test(`claude-config drop: a card closed before the ask lands nothing (accept on the change: ${accepted})`, async (t) => {
    const c = await configFloor(t);
    const change = await c.proposed(V2);
    if (accepted) c.f.hive.patchTask(ID, { claudeChange: { ...change, accepted: { mark: '0:' } } });
    await c.drop();
    assert.equal(c.claude().failed, 'dropped');
    assert.equal(c.cardRef(), '');
    assert.equal(c.openAsks().length, 0);
    await c.sweep();
    c.untouched();
  });
}

test('claude-config drop: a late approval applies nothing', async (t) => {
  const c = await configFloor(t);
  await c.asked(V2);
  await c.drop();
  assert.ok(c.ask().dismissedAt);
  assert.equal(c.cardRef(), '');
  c.setAsk({ dismissedAt: undefined, supersededBy: undefined });
  await c.answer('good');
  await c.sweep();
  assert.equal(c.claude().failed, 'dropped');
  c.untouched();
});

test('claude-config drop: a stored approval of a dropped card is not applied', async (t) => {
  const c = await configFloor(t);
  await c.asked(V2);
  c.setAsk({ a: 'good', answeredAt: new Date().toISOString() });
  await c.drop();
  await c.f.restart();
  await c.sweep();
  assert.equal(c.claude().failed, 'dropped');
  assert.ok(!['applying', 'committed', 'pushed'].includes(c.ask().configChange.state));
  c.untouched();
});

test('claude-config drop: an apply that had not moved main is stopped', async (t) => {
  const c = await configFloor(t);
  await c.asked(V2);
  c.died(false);
  await c.drop();
  await c.f.restart();
  await c.sweep();
  assert.equal(c.claude().failed, 'dropped');
  assert.equal(c.ask().configChange.state, 'refused');
  c.untouched();
});

test('claude-config drop: a half-written apply is still finished', async (t) => {
  const c = await configFloor(t);
  await c.asked(V2);
  const commit = c.died(true);
  const told = c.f.inbox('god-1').length;
  await c.drop();
  assert.ok(!c.claude().failed, 'main holds the change, so it is not recorded as dropped');
  await c.sweep();
  await c.sweep();
  assert.equal(c.liveHead(), commit);
  c.applied(V2);
  const mails = c.f.inbox('god-1').slice(told).filter((m) => /before[^\n]*(drop|clos)/i.test(`${m.subject}\n${m.body}`));
  assert.equal(mails.length, 1, 'the Boss is told once that it was live before the drop');
});
