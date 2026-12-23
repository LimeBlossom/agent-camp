'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { runPublicSync, PUBLIC_SYNC_MESSAGE_PREFIX } = loadTs('src/main/publicSync.ts');

// Fake world: every dep records its call so a path can assert what did NOT happen.
function world(over = {}) {
  const calls = [];
  const cards = [];
  const logs = [];
  let state = { ...(over.state || {}) };
  const deps = {
    head: () => over.head || 'bbbb111',
    today: () => over.today || '2026-12-09',
    readState: () => ({ ...state }),
    writeState: (s) => { state = { ...s }; calls.push('writeState'); },
    buildExport: (sha) => { calls.push('buildExport:' + sha); return over.build || { ok: true, dir: '/tmp/export' }; },
    commitOnMain: (dir, message) => { calls.push('commit:' + message); return over.commit || { ok: true, sha: 'cccc222', changed: true }; },
    pushFastForward: () => { calls.push('push'); return over.push || { ok: true }; },
    fileCard: (subject, body) => { cards.push({ subject, body }); },
    log: (row) => logs.push(row)
  };
  return { deps, calls, cards, logs, state: () => state };
}

test('clean export makes ONE commit named "Sync with Camp <date>", pushes fast-forward, records the sha', async () => {
  const w = world();
  const r = await runPublicSync(w.deps);
  assert.equal(r.result, 'published');
  assert.deepEqual(w.calls.filter((c) => c.startsWith('commit') || c === 'push'), [
    'commit:' + PUBLIC_SYNC_MESSAGE_PREFIX + ' 2026-12-09', 'push'
  ]);
  assert.equal(w.state().lastSha, 'bbbb111');
  assert.equal(w.state().lastDay, '2026-12-09');
  assert.equal(w.cards.length, 0);
});

test('an audit hit stops before any commit or push and files exactly one card with the hits', async () => {
  const w = world({ build: { ok: false, kind: 'audit', detail: 'a.txt: denylisted identifier (x in rot13)' } });
  const r = await runPublicSync(w.deps);
  assert.equal(r.result, 'audit-hit');
  assert.equal(w.calls.some((c) => c.startsWith('commit') || c === 'push'), false);
  assert.equal(w.cards.length, 1);
  assert.match(w.cards[0].body, /a\.txt: denylisted identifier/);
  assert.equal(w.state().lastSha, undefined, 'a failed sync never counts as published');
  assert.equal(w.state().failedSha, 'bbbb111');
});

test('a red public test stops the publish like an audit hit', async () => {
  const w = world({ build: { ok: false, kind: 'tests', detail: '# fail 1' } });
  const r = await runPublicSync(w.deps);
  assert.equal(r.result, 'tests-red');
  assert.equal(w.calls.some((c) => c.startsWith('commit') || c === 'push'), false);
  assert.equal(w.cards.length, 1);
  assert.match(w.cards[0].body, /# fail 1/);
});

test('a rejected push files one card, records the failure, and never retries with force', async () => {
  const w = world({ push: { ok: false, rejected: true, detail: 'non-fast-forward' } });
  const r = await runPublicSync(w.deps);
  assert.equal(r.result, 'push-rejected');
  assert.equal(w.cards.length, 1);
  assert.match(w.cards[0].body, /non-fast-forward/);
  assert.equal(w.calls.filter((c) => c === 'push').length, 1);
  assert.equal(w.state().lastSha, undefined);
});

test('nothing changed since the last published sha skips without building', async () => {
  const w = world({ state: { lastSha: 'bbbb111', lastDay: '2026-12-08' } });
  assert.equal((await runPublicSync(w.deps)).result, 'skipped-unchanged');
  assert.deepEqual(w.calls, []);
});

test('at most one attempt a day, even for a newer sha', async () => {
  const w = world({ state: { lastSha: 'aaaa000', lastDay: '2026-12-09' } });
  assert.equal((await runPublicSync(w.deps)).result, 'skipped-today');
  assert.deepEqual(w.calls, []);
});

test('a sha that already failed does not refile its card the next day; a new sha retries', async () => {
  const stale = world({ state: { lastSha: 'aaaa000', lastDay: '2026-12-08', failedSha: 'bbbb111' } });
  assert.equal((await runPublicSync(stale.deps)).result, 'skipped-failed-same-sha');
  assert.equal(stale.cards.length, 0);
  const fresh = world({ head: 'dddd333', state: { lastSha: 'aaaa000', lastDay: '2026-12-08', failedSha: 'bbbb111' } });
  assert.equal((await runPublicSync(fresh.deps)).result, 'published');
});

test('an export identical to published main records the sha without a commit or push', async () => {
  const w = world({ commit: { ok: true, changed: false } });
  assert.equal((await runPublicSync(w.deps)).result, 'nothing-to-commit');
  assert.equal(w.calls.includes('push'), false);
  assert.equal(w.state().lastSha, 'bbbb111');
});

test('a throwing dep files a card instead of escaping the beat', async () => {
  const w = world();
  w.deps.buildExport = () => { throw new Error('disk full'); };
  const r = await runPublicSync(w.deps);
  assert.equal(r.result, 'error');
  assert.equal(w.cards.length, 1);
  assert.match(w.cards[0].body, /disk full/);
});
