const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, mkdirSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');

const fs = require('node:fs');
const loadTs = require('../test-support/load-ts.cjs');
const { AgentSdkScheduler } = loadTs('src/main/agentSdkScheduler.ts');
const { HiveManager } = loadTs('src/main/hive.ts');

describe('main-stall incremental guards (card 1986)', () => {
  it('HiveManager.writeFleetSnapshot skips disk write when snapshot content is unchanged', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hive-fleet-snap-'));
    try {
      const hive = new HiveManager();
      hive.root = () => dir;
      let writes = 0;
      const origWrite = hive.snapshots.write.bind(hive.snapshots);
      hive.snapshots.write = (path, content) => {
        writes++;
        return origWrite(path, content);
      };

      const snap1 = { ts: 1000, agents: [{ id: 'a1', tokens: 10 }], hiveCommit: { ok: true } };
      const snap2 = { ts: 2000, agents: [{ id: 'a1', tokens: 10 }], hiveCommit: { ok: true } };
      const snap3 = { ts: 12000, agents: [{ id: 'a1', tokens: 10 }], hiveCommit: { ok: true } };
      hive.writeFleetSnapshot(snap1);
      hive.writeFleetSnapshot(snap2);

      assert.equal(writes, 1, 'unchanged agents/hiveCommit within 10s should not rewrite fleet.json');

      hive.writeFleetSnapshot(snap3);
      assert.equal(writes, 2, 'unchanged agents/hiveCommit after >=10s should rewrite fleet.json to advance ts');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('AgentSdkScheduler.tick skips inbox() sync IO when stateVersion is unchanged', async () => {
    let inboxCalls = 0;
    const scheduler = new AgentSdkScheduler({
      enrolled: () => ['a1', 'a2'],
      tasks: () => [],
      inbox: () => {
        inboxCalls++;
        return [];
      },
      stateVersion: () => 'v1',
      spawn: async () => ({ ok: true }),
      log: () => {}
    });

    await scheduler.tick();
    assert.equal(inboxCalls, 2, 'first tick reads inbox for each enrolled agent');

    await scheduler.tick();
    assert.equal(inboxCalls, 2, 'second tick with unchanged stateVersion should skip inbox()');
  });

  it('AgentSdkScheduler.tick calls bossSdk once per beat, passes it to stateVersion, and never reuses a stale gate after early returns', async () => {
    let bossCalls = 0;
    let gate = { id: 'boss-1', exhausted: false, ptyLive: true };
    let reserved = null;
    let inboxCalls = 0;
    const seenInVersion = [];
    const woken = [];
    const scheduler = new AgentSdkScheduler({
      enrolled: () => [],
      cwdOf: () => '/tmp',
      tasks: () => [],
      inbox: () => { inboxCalls++; return [{ id: 'm1', from: 'a1', to: 'boss-1', act: 'request', subject: 'hi', body: 'yo' }]; },
      bossSdk: () => { bossCalls++; return gate; },
      stateVersion: (boss) => {
        seenInVersion.push(boss);
        return boss ? `${boss.id}:${boss.exhausted}:${boss.ptyLive}` : '';
      },
      reserveRefusal: () => reserved,
      prompt: () => 'go',
      wake: async (req) => { woken.push(req.agentId); return { ok: true, turns: 1, exit: 'ok' }; },
      pane: () => {},
      log: () => {}
    });

    // Beat 1: bossSdk called once; passed to stateVersion; ptyLive so Boss is not woken.
    await scheduler.tick();
    assert.equal(bossCalls, 1);
    assert.equal(seenInVersion[0], gate, 'stateVersion gets the gate bossSdk returned this beat');
    assert.deepEqual(woken, []);

    // Beat 2: unchanged stateVersion returns early; bossSdk still called once for this beat.
    const inboxBeforeBeat2 = inboxCalls;
    assert.deepEqual(await scheduler.tick(), [], 'beat 2 wakes nobody');
    assert.equal(inboxCalls, inboxBeforeBeat2, 'beat 2 returned at the version check, before any per-agent read');
    assert.equal(bossCalls, 2);
    assert.equal(seenInVersion[1], gate);

    // Beat 3: gate changes while reserveRefusal is active -> returns early without waking.
    gate = { id: 'boss-1', exhausted: true, ptyLive: false };
    reserved = 'promo reserve';
    await scheduler.tick();
    assert.equal(bossCalls, 3);
    assert.equal(seenInVersion[2], gate);
    assert.deepEqual(woken, []);

    // Beat 4: reserve clears and PTY came back live -> stateVersion must get this beat's fresh ptyLive:true gate, NOT the
    // beat-3 gate. A scheduler that reads bossSdk only after its early returns (the pre-8613fade9 shape) hands stateVersion
    // nothing here, so the identity check below fails on that code.
    reserved = null;
    gate = { id: 'boss-1', exhausted: true, ptyLive: true };
    await scheduler.tick();
    assert.equal(bossCalls, 4);
    assert.equal(seenInVersion.length, 4, 'stateVersion runs once per beat');
    assert.equal(seenInVersion[3], gate);
    assert.notEqual(seenInVersion[3], seenInVersion[2], 'beat 4 did not reuse the beat-3 gate');
    assert.deepEqual(woken, [], 'fresh ptyLive:true gate must prevent stale headless Boss wake');
  });
});
