'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');

const { AgyContextDedupe } = loadTs(path.join(__dirname, '..', 'src', 'main', 'agyContextDedupe.ts'));

function makeSender() {
  const sent = [];
  return {
    sent,
    sender: {
      send(channel, payload) {
        sent.push({ channel, payload });
      },
    },
  };
}

describe('AgyContextDedupe', () => {
  it('sends once, skips when unchanged, and resends when changed', () => {
    const dedupe = new AgyContextDedupe();
    const { sent, sender } = makeSender();

    assert.equal(dedupe.maybeSend('a1', { tokens: 100, limit: 1000 }, sender), true);
    assert.equal(dedupe.maybeSend('a1', { tokens: 100, limit: 1000 }, sender), false);
    assert.equal(dedupe.maybeSend('a1', { tokens: 200, limit: 1000 }, sender), true);
    assert.equal(dedupe.maybeSend('a1', { tokens: 200, limit: 2000 }, sender), true);

    assert.deepEqual(sent, [
      { channel: 'hive:contextUpdate', payload: { agentId: 'a1', tokens: 100, limit: 1000 } },
      { channel: 'hive:contextUpdate', payload: { agentId: 'a1', tokens: 200, limit: 1000 } },
      { channel: 'hive:contextUpdate', payload: { agentId: 'a1', tokens: 200, limit: 2000 } },
    ]);
  });

  it('does not cache when liveWebContents() is null so subsequent tick sends', () => {
    const dedupe = new AgyContextDedupe();
    const { sent, sender } = makeSender();

    assert.equal(dedupe.maybeSend('a1', { tokens: 100, limit: 1000 }, null), false);
    assert.equal(sent.length, 0);

    assert.equal(dedupe.maybeSend('a1', { tokens: 100, limit: 1000 }, sender), true);
    assert.deepEqual(sent, [
      { channel: 'hive:contextUpdate', payload: { agentId: 'a1', tokens: 100, limit: 1000 } },
    ]);
  });

  it('clears cached entry when ctx becomes undefined so resumed agent with same totals resends', () => {
    const dedupe = new AgyContextDedupe();
    const { sent, sender } = makeSender();

    assert.equal(dedupe.maybeSend('a1', { tokens: 100, limit: 1000 }, sender), true);
    assert.equal(dedupe.maybeSend('a1', undefined, sender), false);
    assert.equal(dedupe.maybeSend('a1', { tokens: 100, limit: 1000 }, sender), true);

    assert.equal(sent.length, 2);
  });

  it('prunes agents no longer in the live snapshot', () => {
    const dedupe = new AgyContextDedupe();
    const { sent, sender } = makeSender();

    assert.equal(dedupe.maybeSend('a1', { tokens: 100, limit: 1000 }, sender), true);
    assert.equal(dedupe.maybeSend('a2', { tokens: 200, limit: 1000 }, sender), true);

    dedupe.prune(new Set(['a1']));

    assert.equal(dedupe.maybeSend('a1', { tokens: 100, limit: 1000 }, sender), false);
    assert.equal(dedupe.maybeSend('a2', { tokens: 200, limit: 1000 }, sender), true);
    assert.equal(sent.length, 3);
  });

  it('clears all cached entries on reload', () => {
    const dedupe = new AgyContextDedupe();
    const { sent, sender } = makeSender();

    assert.equal(dedupe.maybeSend('a1', { tokens: 100, limit: 1000 }, sender), true);
    dedupe.clear();
    assert.equal(dedupe.maybeSend('a1', { tokens: 100, limit: 1000 }, sender), true);

    assert.equal(sent.length, 2);
  });
});
