'use strict';
// What a run changed in the main checkout's art survives a Camp restart, a failed handover and the sweep (card 719).
// Each Camp that dies here is a process of its own, killed with the run in flight.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { rig, BAKE, BAKED, DELETED, handedOver, deletedFiles, onHandoverRename, files } = require('../test-support/unity-private-assets-rig.cjs');

const { appendJobResult, jobResultLines } = loadTs('src/shared/jobResults.ts');

const linuxOnly = { skip: process.platform !== 'linux' };
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const handovers = (h, reqId = 'r1') => fs.readdirSync(h.results('agent', reqId)).filter((n) => n.startsWith('private-assets'));
const record = (h, reqId = 'r1') => path.join(h.hive, 'agents', 'a1', 'unity-requests', '.running', reqId + '.json');
/** The results a request filed again under a finished run's id got, each in a fresh folder: r1-2, r1-3. */
const freshResults = (h) => fs.readdirSync(path.dirname(h.results('agent'))).filter((n) => /^r1-\d+$/.test(n)).map((n) => h.result('agent', n)).filter(Boolean);

function assertHandedOver(h, result) {
  assert.ok(result.privateAssets, 'the result names no private-assets folder: ' + JSON.stringify(result));
  assert.deepEqual(handedOver(result.privateAssets), BAKED);
  assert.deepEqual(deletedFiles(result.privateAssets), DELETED);
  assert.ok(h.notes.some((n) => n.body.includes(result.privateAssets)), 'the mail names the folder');
  assert.deepEqual(h.layers(), []);
}

test('an adopted run hands over its changed files and removes its layer', linuxOnly, async (t) => {
  const h = rig(t);
  const before = h.snapshot(h.main);
  h.plan(BAKE, { pause: true, exit: 0 });
  const run = await h.crash('agent');
  await h.broker.tick();
  assert.equal(h.logs.some((l) => l.kind === 'unity-run-adopted'), true);
  await run.finish();
  await h.tickUntil(() => h.result('agent'));
  assertHandedOver(h, h.result('agent'));
  assert.deepEqual(h.snapshot(h.main), before);
});

test('a run that ended while Camp was down hands over its changed files at the next start', linuxOnly, async (t) => {
  await t.test('ended', async (t) => {
    const h = rig(t);
    h.plan(BAKE, { pause: true, exit: 0 });
    await (await h.crash('agent')).finish();
    await h.tickUntil(() => h.result('agent'));
    assertHandedOver(h, h.result('agent'));
  });
  await t.test('reaped', async (t) => {
    const h = rig(t);
    h.plan(BAKE, { pause: true });
    await h.crash('agent');
    // An owner record without a start time cannot be adopted.
    const owner = path.join(h.results('agent'), 'owner.json');
    const { startedMs, timeoutSec, ...rest } = JSON.parse(fs.readFileSync(owner, 'utf8'));
    fs.writeFileSync(owner, JSON.stringify(rest));
    await h.tickUntil(() => h.result('agent'));
    assert.equal(h.logs.some((l) => l.kind === 'unity-orphan-reaped'), true);
    assertHandedOver(h, h.result('agent'));
  });
});

test('a run told to resubmit after a Camp restart still hands over its changed files, also when its result goes to a fresh results folder', linuxOnly, async (t) => {
  await t.test('in its own results folder', async (t) => {
    const h = rig(t);
    h.plan(BAKE, { pause: true });
    await (await h.crash('agent')).finish();
    await h.tickUntil(() => h.result('agent'));
    assert.match(h.result('agent').reason, /submit/i);
    assertHandedOver(h, h.result('agent'));
  });
  await t.test('when its result goes to a fresh results folder', async (t) => {
    const h = rig(t);
    h.plan(() => {});
    await h.run('agent');
    h.plan(BAKE, { pause: true });
    // Filed again under the id of a finished run whose result is still there.
    await (await h.crash('agent')).finish();
    h.restart();
    await h.tickUntil(() => freshResults(h).length > 0);
    assert.equal(freshResults(h).length, 1);
    assertHandedOver(h, freshResults(h)[0]);
  });
});

test('a handover cut off by a Camp exit, before or after the rename, arrives exactly once after the next start', linuxOnly, async (t) => {
  for (const atRename of ['before', 'after']) {
    for (const listed of [true, false]) {
      await t.test(atRename + (listed ? '' : ', deletions unknown'), async (t) => {
        const h = rig(t);
        h.plan(BAKE, { exit: 0 });
        if (!listed) fs.writeFileSync(path.join(h.home, 'cut-output'), '');
        await h.crash('agent', { atRename });
        await h.tickUntil(() => h.result('agent'));
        const result = h.result('agent');
        assert.deepEqual(handovers(h), ['private-assets']);
        assert.equal(result.privateAssets, path.join(h.results('agent'), 'private-assets'));
        if (listed) { assertHandedOver(h, result); return; }
        assert.deepEqual(handedOver(result.privateAssets), BAKED);
        assert.equal(deletedFiles(result.privateAssets), null);
        assert.equal(result.deletionsUnknown, true);
        const mail = h.notes.find((n) => n.body.includes(result.privateAssets));
        assert.match(mail.body, /delet/i);
      });
    }
  }
});

test('a reaped run with no request record still hands over its changed files', linuxOnly, async (t) => {
  const h = rig(t);
  h.plan(BAKE, { pause: true });
  await h.crash('agent');
  fs.rmSync(record(h));
  await h.tickUntil(() => h.result('agent'));
  assertHandedOver(h, h.result('agent'));
});

test('a gate run that died with the old Camp leaves no layer after the next start', linuxOnly, async (t) => {
  const h = rig(t);
  h.plan(BAKE, { pause: true });
  const run = await h.crash('gate');
  assert.equal(h.layers().length, 1);
  await run.finish();
  await h.tickUntil(() => h.result('gate'));
  assert.deepEqual(h.layers(), []);
  assert.deepEqual(fs.readdirSync(h.results('gate')).filter((n) => n.startsWith('private-assets')), []);
});

test("the sweep hands over a dead agent run's files before removing its layer and leaves a live run's layer alone", linuxOnly, async (t) => {
  let now = Date.now();
  const h = rig(t, { broker: { now: () => now } });
  h.plan(BAKE, { pause: true });
  const dead = await h.crash('agent', { reqId: 'dead' });
  assert.equal(h.layers().length, 1);
  await dead.finish();
  fs.rmSync(record(h, 'dead')); // recovery has nothing to go by: only the sweep finds this layer
  fs.rmSync(path.join(h.home, 'baked.at'));
  fs.rmSync(path.join(h.home, 'baked.go'));
  await h.tickUntil(() => { now += HOUR; return handovers(h, 'dead').length > 0; });
  assert.deepEqual(handedOver(path.join(h.results('agent', 'dead'), 'private-assets')), BAKED);
  assert.deepEqual(h.layers(), []);

  const live = h.run('agent', h.clone, 'live');
  await h.paused();
  assert.equal(h.layers().length, 1);
  for (let i = 0; i < 3; i++) { now += 2 * HOUR; await h.broker.tick(); }
  assert.equal(h.layers().length, 1, 'the sweep took a live run\'s layer');
  h.go();
  const { result } = await live;
  assert.deepEqual(handedOver(result.privateAssets), BAKED);
});

test('a handover that fails keeps the changed files, names their folder in the result and frees the project', linuxOnly, async (t) => {
  const h = rig(t);
  h.plan(BAKE);
  const undo = onHandoverRename(() => { throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }); });
  t.after(undo);
  const { result } = await h.run('agent');
  assert.equal(h.layers().length, 1, 'the changed files are gone');
  const layer = path.join(h.layersRoot, h.layers()[0]);
  assert.ok(files(layer).some((f) => f.endsWith('new/deep/bake.asset')), files(layer).join('\n'));
  assert.ok(JSON.stringify(result).includes(layer), 'the result names the folder: ' + JSON.stringify(result));
  assert.ok(h.notes[0].body.includes(layer), h.notes[0].body);
  undo();
  const next = await h.run('agent', h.clone, 'r2');
  assert.equal(next.status, 'done', 'the project is still held');
  assert.deepEqual(handedOver(next.result.privateAssets), BAKED);
});

// Review send-back 1: a carded result sends no mail, so the start prompt of its next session is the only place the worker hears of its art.
test('a run that reports to its card says there where its changed art is, also when it hung after its work', linuxOnly, async (t) => {
  const HUNG_WINDOW_MIN = 1 / 60;
  const SHUTDOWN = 'Input System module state changed to: Shutdown.\\nCleanup mono\\nMemory Statistics:';
  const cardRun = async (t, { hung, before = () => {} }) => {
    const entries = [];
    const h = rig(t, { broker: {
      card: (id) => (id === 'c1' ? { id: 'c1', assignee: 'a1', status: 'blocked', openBrokerRequest: true } : null),
      jobResult: (agentId, cardId, entry) => { entries.push(entry); return 'applied'; },
      stallCheckMs: () => 50,
      hungAfterWorkMinutes: () => HUNG_WINDOW_MIN
    } });
    // Hung: Unity logs its shutdown, then holds at the pause until the broker kills it.
    h.plan('(u) => { (' + BAKE + ')(u); ' + (hung ? "u.log('" + SHUTDOWN + "');" : '') + ' }', { pause: hung });
    before(h, t);
    const { result } = await h.run('agent', h.clone, 'r1', { cardId: 'c1' });
    assert.equal(result.outputKept, hung ? true : undefined, JSON.stringify(result));
    assert.equal(entries.length, 1);
    assert.equal(h.notes.length, 0, 'a carded result sends no mail');
    // What the worker's next session reads: the entry as the card stores it, in its start prompt.
    return { h, result, said: jobResultLines(appendJobResult([], entries[0])).join('\n') };
  };
  for (const hung of [false, true]) {
    await t.test(hung ? 'hung after work' : 'finished', async (t) => {
      const { result, said } = await cardRun(t, { hung });
      assert.deepEqual(handedOver(result.privateAssets), BAKED);
      assert.ok(said.includes(result.privateAssets), said);
      assert.match(said, /deleted-files\.txt/);
    });
  }
  await t.test('hung after work, handover failed', async (t) => {
    const { h, said } = await cardRun(t, { hung: true, before: (h, t) => {
      t.after(onHandoverRename(() => { throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }); }));
    } });
    assert.ok(said.includes(path.join(h.layersRoot, h.layers()[0])), said);
    assert.match(said, /for 7 days/);
  });
  await t.test('hung after work, deletions unknown', async (t) => {
    const { result, said } = await cardRun(t, { hung: true, before: (h) => fs.writeFileSync(path.join(h.home, 'cut-output'), '') });
    assert.equal(result.deletionsUnknown, true);
    assert.match(said, /could not be listed/);
  });
});

test('the sweep keeps a failed handover for seven days and then removes it', linuxOnly, async (t) => {
  let now = Date.now();
  const h = rig(t, { broker: { now: () => now } });
  h.plan(BAKE);
  t.after(onHandoverRename(() => { throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }); }));
  await h.run('agent');
  assert.equal(h.layers().length, 1);
  now += 6 * DAY;
  await h.broker.tick();
  await h.broker.tick();
  assert.equal(h.layers().length, 1, 'removed too early');
  now += 2 * DAY;
  await h.tickUntil(() => h.layers().length === 0);
});

async function adoptedRunHoldsMain(h) {
  h.plan((u) => { u.write('Assets/Pack/edit.meta', 'baked'); }, { pause: true, exit: 0 });
  const run = await h.crash('agent');
  await h.broker.tick();
  assert.equal(h.logs.some((l) => l.kind === 'unity-run-adopted'), true);
  assert.equal((await h.run('agent', h.main, 'main1')).status, 'deferred', 'a run on main started while an adopted run reads its art');
  fs.rmSync(path.join(h.hive, 'agents', 'a1', 'unity-requests', 'main1.json'));
  await run.finish();
  await h.tickUntil(() => h.result('agent'));
  assert.deepEqual(handedOver(h.result('agent').privateAssets), { 'Assets/Pack/edit.meta': 'baked' });
}

test('an adopted run still holds the main checkout as its asset source', linuxOnly, (t) => adoptedRunHoldsMain(rig(t)));

test('a run adopted in a checkout whose only mounts are linked art still holds the main checkout as its asset source', linuxOnly, async (t) => {
  const h = rig(t, { folders: ['Assets/Pack'] });
  fs.symlinkSync(path.join(h.main, 'Assets/Pack'), path.join(h.clone, 'Assets/Pack'));
  for (const f of ['art.asset', 'still.asset']) fs.writeFileSync(path.join(h.clone, 'Assets/Mixed', f), 'own');
  await adoptedRunHoldsMain(h);
});

test("a checkout folder removed while Camp was down does not report main's art as deleted", linuxOnly, async (t) => {
  for (const then of ['missing', 'replaced']) {
    await t.test(then, async (t) => {
      const h = rig(t);
      h.plan((u) => { u.write('Assets/Half/sub/deep.asset', 'baked'); }, { pause: true, exit: 0 });
      const run = await h.crash('agent');
      const half = path.join(h.clone, 'Assets', 'Half');
      fs.renameSync(half, path.join(h.home, 'half-was'));
      if (then === 'replaced') fs.mkdirSync(half);
      await run.finish();
      await h.tickUntil(() => h.result('agent'));
      const result = h.result('agent');
      assert.deepEqual(handedOver(result.privateAssets), { 'Assets/Half/sub/deep.asset': 'baked' });
      assert.equal(deletedFiles(result.privateAssets), null);
      assert.equal(result.deletionsUnknown, true);
    });
  }
});
