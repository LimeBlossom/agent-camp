'use strict';
// Hive host transport and bridge tests (card task-20261213-hive-utility-process). Pins, besides hostSupervisor.ts
// (see hive-host-lifecycle.test.cjs):
//   src/main/hostTransport.ts   forkHostHandle(entryPath) -> HostHandle over child_process.fork (the node-test transport;
//                               production wraps utilityProcess.fork behind the same HostHandle shape)
//   src/main/hostRuntime.ts     createHostRuntime(port) -> { ipcMain:{handle,on,removeHandler}, channels(), ready(), roster(r) }
//                               host-side shim that records handlers and answers {t:'invoke'}; port = {postMessage,onMessage}
//   src/shared/hostChannels.ts  HOST_CHANNELS (forwarded to the host), MAIN_LOCAL_CHANNELS (stay in main)
//   src/main/electronBridge.ts  backend modules import ipcMain etc. from it instead of 'electron'
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');

const root = path.join(__dirname, '..');
const realClock = { now: () => Date.now(), setTimeout: (f, ms) => setTimeout(f, ms), clearTimeout: (id) => clearTimeout(id) };

function supWith(spawn, extra = {}) {
  const { createHostSupervisor } = loadTs('src/main/hostSupervisor.ts');
  const statuses = [];
  const sup = createHostSupervisor({
    clock: realClock, spawn, init: () => ({}), log: () => {}, onStatus: (s) => statuses.push(s),
    readRosterSeed: () => [], onRoster: () => {}, appendStallRow: () => {}, ...extra,
  });
  return { sup, statuses };
}

test('hive-host: host channels match static hostChannels list', () => {
  const { HOST_CHANNELS, MAIN_LOCAL_CHANNELS } = loadTs('src/shared/hostChannels.ts');
  assert.ok(HOST_CHANNELS.length > 100, 'the list names the whole hive IPC surface');
  for (const ch of ['hive:cardClose', 'hive:agentJobs', 'hive:wakeModes', 'hive:limitSwitch', 'engine:chooseForAgent']) {
    assert.ok(HOST_CHANNELS.includes(ch), ch + ' is forwarded to the host');
  }
  for (const ch of ['hive:hostRestart', 'config:homeSync', 'roster:readSync']) {
    assert.ok(MAIN_LOCAL_CHANNELS.includes(ch), ch + ' stays in main');
    assert.ok(!HOST_CHANNELS.includes(ch));
  }
  assert.deepEqual(HOST_CHANNELS.filter((c) => MAIN_LOCAL_CHANNELS.includes(c)), [], 'a channel is in one list only');
  assert.equal(new Set(HOST_CHANNELS).size, HOST_CHANNELS.length, 'no duplicates');
  const dir = path.join(root, 'src/main');
  const hostSide = new Set(), mainSide = new Set();
  for (const f of fs.readdirSync(dir).filter((n) => n.endsWith('.ts'))) {
    const src = fs.readFileSync(path.join(dir, f), 'utf8');
    const m = /import\s*\{[^}]*\bipcMain\b[^}]*\}\s*from\s*'([^']+)'/.exec(src);
    if (!m) continue;
    const bridge = m[1] === './electronBridge';
    for (const c of src.matchAll(/ipcMain\.(?:handle|on|once)\(\s*['"]([^'"]+)['"]/g)) (bridge ? hostSide : mainSide).add(c[1]);
  }
  for (const c of hostSide) assert.ok(HOST_CHANNELS.includes(c), 'host registers ' + c + ' but hostChannels does not list it');
  for (const c of HOST_CHANNELS) assert.ok(hostSide.has(c), 'hostChannels lists ' + c + ' but no host module registers it');
  for (const c of mainSide) assert.ok(MAIN_LOCAL_CHANNELS.includes(c), 'main registers ' + c + ' but it is not in MAIN_LOCAL_CHANNELS');
});

test('hive-host: main-local IPC under 200ms while host timer blocks 5s', async () => {
  const { forkHostHandle } = loadTs('src/main/hostTransport.ts');
  const stub = path.join(root, 'test-support/hive-host-stub.cjs');
  const { sup, statuses } = supWith(() => forkHostHandle(stub), { pingMs: 100, busyMs: 800, hangMs: 60000 });
  sup.start();
  assert.deepEqual(await sup.invoke('echo', ['hi']), ['hi']);
  const t0 = Date.now();
  const blocked = sup.invoke('block', [5000]);
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(sup.state(), 'busy');
  assert.ok(statuses.some((s) => s.state === 'busy'), 'the renderer is told the hive is busy');
  // main-local round trips (window, settings, roster:readSync) do not touch the host
  const rtt = [];
  for (let i = 0; i < 5; i++) {
    const s = Date.now();
    await new Promise((r) => setTimeout(r, 0));
    sup.rosterSync();
    rtt.push(Date.now() - s);
  }
  assert.ok(Math.max(...rtt) < 200, 'main-local round trip stayed under 200 ms: ' + rtt);
  // a hive-bound call during the block queues instead of freezing, then resolves once the block ends
  const queued = sup.invoke('echo', ['later']);
  let early = false;
  queued.then(() => { early = Date.now() - t0 < 4500; });
  assert.equal(await blocked, 'done');
  assert.deepEqual(await queued, ['later']);
  assert.equal(early, false, 'the queued call waited for the block');
  assert.equal(sup.state(), 'ready');
  await sup.quit();
});

test('hive-host: restart-camp main_pid skips --type=utility', () => {
  const script = path.join(os.homedir(), '.claude/bin/camp-review/restart-camp.sh');
  if (!fs.existsSync(script)) return; // the script lives outside the repo; no copy on this machine
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'camp-ps-stub-'));
  try {
    const mount = '/tmp/.mount_PokeCaXYZ12/munder-difflin';
    const ps = [
      '#!/bin/sh',
      'cat <<EOF',
      ' 4101 ' + mount + ' --type=utility --utility-sub-type=node.mojom.NodeService --service-sanitized-name=camp-hive',
      ' 4102 ' + mount + ' --type=renderer --enable-crash-reporter',
      ' 4100 ' + mount,
      'EOF',
    ].join('\n');
    fs.writeFileSync(path.join(dir, 'ps'), ps, { mode: 0o755 });
    const r = spawnSync('bash', [script, 'pid'], { env: { ...process.env, PATH: dir + ':' + process.env.PATH }, encoding: 'utf8' });
    assert.equal(r.stdout.trim(), '4100', 'the utility process is never taken for Camp main');
    fs.writeFileSync(path.join(dir, 'ps'), ps.replace(' 4100 ' + mount + '\n', '').replace(/^ 4100.*\n/m, ''), { mode: 0o755 });
    const r2 = spawnSync('bash', [script, 'pid'], { env: { ...process.env, PATH: dir + ':' + process.env.PATH }, encoding: 'utf8' });
    assert.equal(r2.stdout.trim(), '', 'with only utility and renderer children there is no main pid');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
