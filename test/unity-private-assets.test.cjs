'use strict';
// A broker run on a worktree reads the main checkout's gitignored art and can never change it: what the run writes stays
// in a layer of its own, and an agent gets its changed files back in its results folder (card 719).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { until } = require('../test-support/wait.cjs');
const { nestedSandboxSkip } = require('../test-support/jail-test-env.cjs');
const { rig, BAKE, BAKED, DELETED, ART, handedOver, deletedFiles, put } = require('../test-support/unity-private-assets-rig.cjs');

const linuxOnly = { skip: process.platform !== 'linux' };
const ok = (out) => { assert.equal(out.status, 'done', JSON.stringify(out)); assert.equal(out.result.ok, true, JSON.stringify(out.result)); return out.result; };
const handover = (h, name = 'private-assets', reqId = 'r1') => path.join(h.results('agent', reqId), name);

/** In an ignored folder no mount covers: a checkout without it gets a copy of its own before the run (card 692). */
const OUTSIDE = 'Assets/Outside/o.asset';

/** Runs fn and asserts it left every file of the main checkout as it was. */
async function mainUnchanged(h, fn) {
  const before = h.snapshot(h.main);
  const out = await fn();
  assert.deepEqual(h.snapshot(h.main), before, 'the run changed the main checkout');
  return out;
}

test('an agent run that writes, replaces and deletes files in a mounted folder leaves the main checkout unchanged', linuxOnly, async (t) => {
  const h = rig(t);
  h.plan(BAKE);
  ok(await mainUnchanged(h, () => h.run('agent')));
  const seen = JSON.parse(fs.readFileSync(path.join(h.results('agent'), 'seen.json'), 'utf8'));
  assert.deepEqual(seen, ART.filter((f) => f.startsWith('Assets/Pack/')).map((f) => f.slice('Assets/Pack/'.length)).sort(), 'the run sees every file of the folder');
});

test('a run on the main checkout itself still writes to it', linuxOnly, async (t) => {
  const h = rig(t);
  h.plan(BAKE);
  const result = ok(await h.run('agent', h.main));
  for (const [f, text] of Object.entries(BAKED)) assert.equal(fs.readFileSync(path.join(h.main, f), 'utf8'), text, f);
  for (const f of DELETED) assert.equal(fs.existsSync(path.join(h.main, f)), false, f);
  assert.equal(result.privateAssets, undefined);
  assert.equal(fs.existsSync(handover(h)), false);
});

// Named as in the design table: unity-broker.test.cjs holds the same check on a bare project; here both runs carry art layers.
test('a run on the main checkout and a run on a clone mounting from it are serialized in both directions (unity-broker.test.cjs)', linuxOnly, async (t) => {
  const h = rig(t);
  h.plan((u) => { u.write('Assets/Pack/edit.meta', 'baked'); }, { pause: true });
  for (const [first, second] of [[h.clone, h.main], [h.main, h.clone]]) {
    const held = h.run('agent', first, 'first' + path.basename(first));
    await h.paused();
    assert.equal((await h.run('agent', second, 'second' + path.basename(second))).status, 'deferred', path.basename(second) + ' started beside ' + path.basename(first));
    h.go();
    ok(await held);
    for (const f of ['baked.at', 'baked.go']) fs.rmSync(path.join(h.home, f));
  }
});

test("a half-filled folder gets one overlay and the checkout's own file wins", linuxOnly, async (t) => {
  const h = rig(t);
  // Too many missing files to bind one by one, in a folder where the checkout holds a file of its own.
  for (let i = 0; i < 3000; i++) put(h.main, 'Assets/Half/many/' + i + '.asset', 'many');
  put(h.clone, 'Assets/Half/many/own.asset', 'own');
  put(h.main, 'Assets/Half/many/own.asset', 'main');
  put(h.clone, 'Assets/Half/gap.asset', 'clone gap');
  put(h.clone, OUTSIDE, 'own');
  h.plan((u) => {
    u.save('half.json', { many: u.list('Assets/Half/many').length, own: u.read('Assets/Half/many/own.asset'), gap: u.read('Assets/Half/gap.asset'), deep: u.read('Assets/Half/sub/deep.asset') });
    u.write('Assets/Half/sub/deep.asset', 'baked');
    u.write('Assets/Half/gap.asset', 'baked');
  });
  const clone = h.snapshot(h.clone);
  ok(await mainUnchanged(h, () => h.run('agent')));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(h.results('agent'), 'half.json'), 'utf8')), { many: 3001, own: 'own', gap: 'clone gap', deep: 'main Assets/Half/sub/deep.asset' });
  assert.deepEqual(h.snapshot(h.clone), clone, 'the run wrote through to the checkout');
  const half = h.binds()[0].filter((b) => b.dst.startsWith(path.join(h.clone, 'Assets', 'Half')));
  assert.deepEqual(half.map((b) => b.dst), [path.join(h.clone, 'Assets', 'Half')], 'one mount for the folder');
  assert.deepEqual(handedOver(handover(h)), { 'Assets/Half/gap.asset': 'baked', 'Assets/Half/sub/deep.asset': 'baked' });
});

test('a rerun after a startup hang keeps what the first attempt changed', linuxOnly, async (t) => {
  const h = rig(t, { broker: { startupStallMinutes: () => 0.01, stallCheckMs: () => 100 } });
  h.plan(async (u) => {
    if (u.exists('Assets/Pack/first.asset')) { u.write('Assets/Pack/second.asset', 'second'); return; }
    u.write('Assets/Pack/first.asset', 'first');
    u.log('[MODES] Loading mode Default (0) for mode-current-id-x');
    u.log('Unloading 22 Unused Serialized files (Serialized files now loaded: 0)');
    await u.pause('hang');
  });
  ok(await mainUnchanged(h, () => h.run('agent')));
  assert.equal(fs.existsSync(path.join(h.results('agent'), 'unity.startup-hang.log')), true, 'the first attempt hung');
  assert.deepEqual(handedOver(handover(h)), { 'Assets/Pack/first.asset': 'first', 'Assets/Pack/second.asset': 'second' });
});

test("an agent run's changed, new nested and deleted files all reach private-assets and its layer is removed", linuxOnly, async (t) => {
  const h = rig(t);
  h.plan(BAKE);
  const result = ok(await h.run('agent'));
  assert.equal(result.privateAssets, handover(h));
  assert.deepEqual(handedOver(handover(h)), BAKED);
  assert.deepEqual(deletedFiles(handover(h)), DELETED);
  assert.deepEqual(result.outputs.filter((o) => o.startsWith('private-assets')), [], 'named once, in privateAssets');
  assert.equal(h.layersDuring('agent'), 1, 'the layer lives outside every folder an agent can write');
  assert.deepEqual(h.layers(), []);
});

test('a run that changes no art hands over nothing', linuxOnly, async (t) => {
  const h = rig(t);
  h.plan((u) => { u.list('Assets/Pack'); });
  const result = ok(await h.run('agent'));
  assert.equal(h.layersDuring('agent'), 1);
  assert.equal(result.privateAssets, undefined);
  assert.equal(fs.existsSync(handover(h)), false);
  assert.deepEqual(h.layers(), []);
});

test('the agent is told where its changed files are', linuxOnly, async (t) => {
  const h = rig(t);
  h.plan(BAKE);
  ok(await h.run('agent'));
  assert.equal(h.notes.length, 1);
  assert.ok(h.notes[0].body.includes(handover(h)), h.notes[0].body);
});

test('a run earlyoom kills twice reports where the art it changed is', linuxOnly, async (t) => {
  const line = 'Nov 23 19:31:02 devbox earlyoom[1432]: sending SIGTERM to process 88123 uid 1000 "Unity": oom_score 812';
  const h = rig(t, { broker: { earlyoomJournal: async () => line, unityPids: () => [88123] } });
  h.plan(BAKE, { code: 137 });
  assert.equal((await h.run('agent')).status, 'deferred');
  const again = await h.broker.handle('a1', path.join(h.hive, 'agents', 'a1', 'unity-requests', 'r1.json'));
  assert.match(again.result.reason, /killed by earlyoom/);
  assert.equal(h.result('agent').privateAssets, handover(h));
  assert.ok(h.notes.at(-1).body.includes(handover(h)), h.notes.at(-1).body);
  assert.deepEqual(h.result('agent').outputs.filter((f) => f.startsWith(handover(h))), []);
});

test('a merge gate run leaves the main checkout unchanged and keeps none of its changes', linuxOnly, async (t) => {
  const h = rig(t);
  h.plan(BAKE);
  const result = ok(await mainUnchanged(h, () => h.run('gate')));
  assert.equal(h.layersDuring('gate'), 1);
  assert.equal(result.privateAssets, undefined);
  assert.deepEqual(fs.readdirSync(h.results('gate')).filter((n) => n.startsWith('private-assets')), []);
  assert.deepEqual(h.layers(), []);
});

test('a run refused or cancelled after its layer opened leaves no layer', linuxOnly, async (t) => {
  await t.test('refused as a repeat', async (t) => {
    const h = rig(t, { broker: { codeState: async () => 'head1:clean', machineLoad: () => ({ load1: 1, cpus: 32, cpuPressure: 0, ioPressure: 0 }) } });
    h.plan(BAKE, { exit: 1, code: 1 });
    await h.run('agent', h.clone, 'r1');
    await h.run('agent', h.clone, 'r2');
    const third = await h.run('agent', h.clone, 'r3');
    assert.match(third.result.reason, /^refused: /);
    assert.equal(h.layersDuring('agent', 'r1'), 1);
    assert.deepEqual(h.layers(), []);
  });
  await t.test('cancelled', async (t) => {
    const h = rig(t);
    h.plan(BAKE, { pause: true });
    const run = h.run('gate');
    await h.paused();
    assert.equal(h.layers().length, 1);
    h.broker.cancelPreflight('r1');
    await run;
    assert.deepEqual(h.layers(), []);
  });
  await t.test('launch error', async (t) => {
    let fail = false;
    const h = rig(t, { broker: { startDisplay: async () => { if (fail) throw new Error('no display'); return { display: 42, socket: '/nonexistent/X42', stop: async () => {} }; } } });
    h.plan(BAKE);
    ok(await h.run('agent', h.clone, 'r1'));
    assert.equal(h.layersDuring('agent', 'r1'), 1);
    fail = true;
    assert.equal((await h.run('agent', h.clone, 'r2')).result.ok, false);
    assert.deepEqual(h.layers(), []);
  });
});

test('a mount that fails refuses the run and frees the project', linuxOnly, async (t) => {
  const h = rig(t);
  h.plan(BAKE);
  fs.writeFileSync(path.join(h.home, 'fail-mount'), '');
  const out = await mainUnchanged(h, () => h.run('agent', h.clone, 'r1'));
  assert.equal(out.status, 'done');
  assert.equal(out.result.ok, false, 'a run without its art layer must not start');
  assert.equal(fs.existsSync(path.join(h.results('agent', 'r1'), 'seen.json')), false, 'Unity started');
  assert.deepEqual(h.layers(), []);
  fs.rmSync(path.join(h.home, 'fail-mount'));
  ok(await h.run('agent', h.clone, 'r2'));
});

test('a gate run whose art overlay cannot mount is reported as could not verify, never as a pass or a regression', linuxOnly, async (t) => {
  const { brokerEditModeRunner, fileBrokerQueue } = loadTs('src/main/gtMergeSuite.ts');
  const h = rig(t);
  h.plan(BAKE);
  fs.writeFileSync(path.join(h.home, 'fail-mount'), '');
  const requests = path.join(h.hive, 'unity-preflight', 'requests');
  const queued = () => fs.readdirSync(requests).filter((f) => f.endsWith('.json'));
  // The runner rejects only when a run left neither results nor a log; the gate reports a rejection as "could not verify".
  const verdict = brokerEditModeRunner(() => fileBrokerQueue(h.hive), { pollMs: 5 })(h.clone, path.join(h.home, 'editmode.xml'))
    .then(() => null, (e) => e);
  await until(() => queued().length === 1);
  const out = await h.broker.handlePreflight(path.join(requests, queued()[0]));
  const error = await verdict; // settled first: a failed assertion would leave it polling
  assert.equal(out.result.ok, false, 'the run passed without its art');
  assert.ok(error, 'the runner took the refused run for a result');
  assert.ok(error.message.includes(out.result.reason), error.message);
});

test('the release compile check reports a failed art overlay as a setup error', linuxOnly, async (t) => {
  const { releaseCompileFailDetail } = loadTs('src/main/mergePreflight.ts');
  const h = rig(t);
  h.plan(BAKE);
  fs.writeFileSync(path.join(h.home, 'fail-mount'), '');
  const { result } = await h.run('gate');
  assert.equal(result.ok, false, 'the run passed without its art');
  assert.match(releaseCompileFailDetail(result.reason, ''), /^release-compile setup error \(not a compile failure\): /);
});

const WRITE_LOOSE = (u) => {
  u.save('loose.json', [u.read('Assets/Mixed/art.asset'), u.read('Assets/Mixed/still.asset')]);
  u.write('Assets/Mixed/art.asset', 'baked');
  u.save('after.json', u.read('Assets/Mixed/art.asset'));
};
test('a run that writes a loose mounted file changes only its private copy', linuxOnly, async (t) => {
  const h = rig(t);
  h.plan(WRITE_LOOSE);
  ok(await mainUnchanged(h, () => h.run('agent')));
  const saved = (name) => JSON.parse(fs.readFileSync(path.join(h.results('agent'), name), 'utf8'));
  assert.deepEqual(saved('loose.json'), ['main Assets/Mixed/art.asset', 'main Assets/Mixed/still.asset']);
  assert.equal(saved('after.json'), 'baked');
});

test('a changed loose file reaches private-assets and an unchanged one does not', linuxOnly, async (t) => {
  const h = rig(t);
  h.plan(WRITE_LOOSE);
  ok(await h.run('agent'));
  assert.deepEqual(handedOver(handover(h)), { 'Assets/Mixed/art.asset': 'baked' });
  assert.equal(deletedFiles(handover(h)), null);
});

test('the checkout gains no file or folder from a run', linuxOnly, async (t) => {
  const { walk } = require('../test-support/unity-overlay-tools.cjs');
  for (const door of ['agent', 'gate']) {
    const h = rig(t);
    put(h.clone, OUTSIDE, 'own');
    h.plan(BAKE);
    const before = walk(path.join(h.clone, 'Assets'));
    ok(await h.run(door));
    assert.deepEqual(walk(path.join(h.clone, 'Assets')), before, door);
  }
});

test('a complete deletion listing names exactly the files the run deleted, and none that changed on main meanwhile', linuxOnly, async (t) => {
  const h = rig(t);
  h.plan(BAKE, { pause: true });
  const run = h.run('agent');
  await h.paused();
  fs.rmSync(path.join(h.main, 'Assets/Pack/keep.asset'));
  put(h.main, 'Assets/Pack/late.asset', 'late');
  h.go();
  const result = ok(await run);
  assert.deepEqual(deletedFiles(handover(h)), DELETED);
  assert.equal(result.deletionsUnknown, undefined);
});

test('a run whose deletions cannot be listed still hands over its files, writes no deleted-files.txt and is told its deletions are unknown', linuxOnly, async (t) => {
  // fail-mount: the listing cannot mount. cut-output: it exits 0 with its last line missing.
  for (const fault of ['fail-mount', 'cut-output']) {
    await t.test(fault, async (t) => {
      const h = rig(t);
      h.plan(BAKE, { pause: true });
      const run = h.run('agent');
      await h.paused();
      fs.writeFileSync(path.join(h.home, fault), '');
      h.go();
      const { result } = await run;
      assert.deepEqual(handedOver(handover(h)), BAKED);
      assert.equal(deletedFiles(handover(h)), null, 'a partial list reads as a complete one');
      assert.equal(result.deletionsUnknown, true);
      assert.match(h.notes[0].body, /delet/i);
      assert.deepEqual(h.layers(), []);
    });
  }
});

test('a planted link, file or folder at private-assets is left alone and the changed files arrive in private-assets-2', linuxOnly, async (t) => {
  const h = rig(t);
  const planted = path.join(h.home, 'planted');
  fs.mkdirSync(planted);
  const bake = BAKE.toString();
  const plants = {
    link: { step: 'fs.symlinkSync(' + JSON.stringify(planted) + ', at)', check: (at) => assert.equal(fs.readlinkSync(at), planted) },
    file: { step: 'fs.writeFileSync(at, "mine")', check: (at) => assert.equal(fs.readFileSync(at, 'utf8'), 'mine') },
    folder: { step: 'fs.mkdirSync(at)', check: (at) => assert.deepEqual(fs.readdirSync(at), []) }
  };
  for (const [kind, { step, check }] of Object.entries(plants)) {
    h.plan('async (u) => { const fs = require("node:fs"); const at = u.out + "/private-assets"; ' + step + '; (' + bake + ')(u); }');
    const result = ok(await h.run('agent', h.clone, kind));
    check(handover(h, 'private-assets', kind));
    assert.deepEqual(fs.readdirSync(planted), [], 'the link was followed');
    assert.equal(result.privateAssets, handover(h, 'private-assets-2', kind));
    assert.deepEqual(handedOver(result.privateAssets), BAKED);
  }
});

test('private-assets goes when its results folder is cleaned up', linuxOnly, async (t) => {
  const { pruneUnityResults, UNITY_RESULTS_MAX_AGE_MS } = loadTs('src/main/unityResultsPrune.ts');
  const h = rig(t);
  h.plan(BAKE);
  ok(await h.run('agent'));
  assert.equal(fs.existsSync(handover(h)), true);
  const report = pruneUnityResults([path.dirname(h.results('agent'))], Date.now() + UNITY_RESULTS_MAX_AGE_MS + 60_000);
  assert.deepEqual(report.errors, []);
  assert.equal(fs.existsSync(h.results('agent')), false);
});

const WRITE_LINKED = (u) => {
  u.save('linked.json', ['Assets/Pack/edit.meta', 'Assets/Outside/o.asset', 'Assets/Mixed/art.asset'].filter((f) => u.exists(f)).map((f) => u.read(f)));
  u.write('Assets/Pack/edit.meta', 'in place');
  u.write('Assets/Outside/o.asset', 'in place');
};
const LINKED = { 'Assets/Outside/o.asset': 'in place', 'Assets/Pack/edit.meta': 'in place' };
function hardlink(h, rel) {
  fs.mkdirSync(path.dirname(path.join(h.clone, rel)), { recursive: true });
  fs.linkSync(path.join(h.main, rel), path.join(h.clone, rel));
}

test("a run in a checkout holding hardlinks to main's art writes in place without changing main", linuxOnly, async (t) => {
  const h = rig(t);
  for (const f of ['Assets/Pack/edit.meta', 'Assets/Pack/keep.asset', 'Assets/Outside/o.asset', 'Assets/Mixed/art.asset']) hardlink(h, f);
  h.plan('(u) => { (' + WRITE_LINKED + ')(u); u.write("Assets/Mixed/art.asset", "in place"); }');
  ok(await mainUnchanged(h, () => h.run('agent')));
  assert.deepEqual(handedOver(handover(h)), { 'Assets/Mixed/art.asset': 'in place', ...LINKED });
});

test("two runs in a row in a checkout holding symlinks to main's art, one outside the listed folders, both see it and can write there; main is unchanged and the links stay", linuxOnly, async (t) => {
  const h = rig(t);
  const links = ['Assets/Pack', 'Assets/Outside']; // Outside is in no list
  for (const l of links) fs.symlinkSync(path.join(h.main, l), path.join(h.clone, l));
  h.plan(WRITE_LINKED);
  for (const reqId of ['r1', 'r2']) {
    ok(await mainUnchanged(h, () => h.run('agent', h.clone, reqId)));
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(h.results('agent', reqId), 'linked.json'), 'utf8')).slice(0, 2), ['main Assets/Pack/edit.meta', 'main Assets/Outside/o.asset']);
    assert.deepEqual(handedOver(handover(h, 'private-assets', reqId)), LINKED);
    for (const l of links) assert.equal(fs.readlinkSync(path.join(h.clone, l)), path.join(h.main, l), l);
  }
});

test("a worktree of a repo with no asset setting that holds hardlinks to main's art writes in place without changing main", linuxOnly, async (t) => {
  const h = rig(t, { noAssetSetting: true });
  for (const f of ['Assets/Pack/edit.meta', 'Assets/Outside/o.asset']) hardlink(h, f);
  for (const f of ['art.asset', 'still.asset']) put(h.clone, 'Assets/Mixed/' + f, 'own'); // a tracked .meta alone refuses the run
  h.plan(WRITE_LINKED);
  ok(await mainUnchanged(h, () => h.run('agent')));
  assert.deepEqual(handedOver(handover(h)), LINKED);
});

/** Two runs, on two checkouts, hold at the same point with each one's own write to the same file in place. */
async function overlapApart(t, over) {
  const h = rig(t, { ...over, maxConcurrent: () => 2 });
  const second = path.join(h.ws, 'Clone2');
  h.git(h.main, 'worktree', 'add', '-q', '--detach', second);
  put(h.clone, 'who.txt', 'first');
  put(second, 'who.txt', 'second');
  // Each holds in its own checkout: a real sandbox lets a run write nowhere else.
  const wait = JSON.stringify(require.resolve('../test-support/wait.cjs'));
  h.plan(`async (u) => {
    const me = u.read('who.txt');
    const art = 'Assets/Pack/edit.meta';
    const before = u.read(art);
    u.write(art, me);
    u.write('wrote.txt', '');
    await require(${wait}).until(() => u.exists('go.txt'));
    u.save('saw.json', [before, u.read(art)]);
  }`);
  const outs = await mainUnchanged(h, async () => {
    const runs = [h.run('agent', h.clone, 'r1'), h.run('gate', second, 'r2')];
    let ended = false;
    for (const run of runs) void run.finally(() => { ended = true; });
    await until(() => ended || [h.clone, second].every((p) => fs.existsSync(path.join(p, 'wrote.txt'))));
    for (const p of [h.clone, second]) put(p, 'go.txt', '');
    return Promise.all(runs);
  });
  outs.forEach(ok);
  const saw = (door, reqId) => JSON.parse(fs.readFileSync(path.join(h.results(door, reqId), 'saw.json'), 'utf8'));
  assert.deepEqual(saw('agent', 'r1'), ['main Assets/Pack/edit.meta', 'first']);
  assert.deepEqual(saw('gate', 'r2'), ['main Assets/Pack/edit.meta', 'second']);
  assert.deepEqual(handedOver(handover(h)), { 'Assets/Pack/edit.meta': 'first' });
}

test("two runs at once from different checkouts see main's art and not each other's writes", linuxOnly, (t) => overlapApart(t, {}));

test('two runs at once stay apart under the real bwrap and a real overlay', { skip: linuxOnly.skip || nestedSandboxSkip() }, (t) => overlapApart(t, { real: true }));

test("under the real bwrap and a real overlay a run changes none of main's files and hands over its own", { skip: linuxOnly.skip || nestedSandboxSkip() }, async (t) => {
  const h = rig(t, { real: true });
  h.plan(BAKE);
  const result = ok(await mainUnchanged(h, () => h.run('agent')));
  assert.deepEqual(handedOver(result.privateAssets), BAKED);
  assert.deepEqual(deletedFiles(result.privateAssets), DELETED);
  assert.deepEqual(h.layers(), []);
});
