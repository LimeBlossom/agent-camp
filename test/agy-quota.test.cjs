'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const loadTs = require('../test-support/load-ts.cjs');

const { classifyAgyScreen, parseAgyQuota, bindingRemaining, agyPoolWindows } = loadTs('src/main/agyQuotaParse.ts');
const fixture = (n) => fs.readFileSync(path.join(__dirname, 'fixtures', `agy-${n}.screen.txt`), 'utf8');

test('each captured agy 1.2.14 screen is recognised', () => {
  assert.equal(classifyAgyScreen(fixture('ready')), 'ready');
  assert.equal(classifyAgyScreen(fixture('trust')), 'trust');
  assert.equal(classifyAgyScreen(fixture('menu-quota')), 'menu-quota');
  assert.equal(classifyAgyScreen(fixture('menu-exit')), 'menu-exit');
  assert.equal(classifyAgyScreen(fixture('quota')), 'quota');
  assert.equal(classifyAgyScreen('Update available! Press enter to install'), 'unknown');
  assert.equal(classifyAgyScreen(''), 'unknown');
});

test('the /quota panel parses into both pools with weekly and 5-hour windows', () => {
  const q = parseAgyQuota(fixture('quota'), 123);
  assert.deepEqual(q, {
    at: 123,
    pools: [
      { name: 'GEMINI MODELS', label: 'gem',
        weekly: { remaining: 86.09, note: 'Refreshes in 72h 46m' },
        fiveHour: { remaining: 88.57, note: 'Refreshes in 20m' } },
      { name: 'CLAUDE AND GPT MODELS', label: 'claude',
        weekly: { remaining: 100, note: 'Quota available' },
        fiveHour: { remaining: 100, note: 'Quota available' } }
    ]
  });
  assert.equal(bindingRemaining(q.pools[0]), 86.09);
  assert.ok(!JSON.stringify(q).includes('@'), 'the account line is never carried');
});

test('a partial or absent panel is no reading', () => {
  const text = fixture('quota');
  assert.equal(parseAgyQuota(text.slice(0, text.indexOf('CLAUDE AND GPT MODELS')), 1), null);
  assert.equal(parseAgyQuota(fixture('ready'), 1), null);
  assert.equal(parseAgyQuota(fixture('menu-quota'), 1), null);
});

test('refreshInMs reads agy refresh notes', () => {
  const { refreshInMs } = loadTs('src/main/agyQuotaParse.ts');
  assert.equal(refreshInMs('Refreshes in 72h 46m'), (72 * 60 + 46) * 60_000);
  assert.equal(refreshInMs('Refreshes in 1d 2h'), 26 * 3_600_000);
  assert.equal(refreshInMs('Quota available'), 0);
  assert.equal(refreshInMs(undefined), undefined);
  assert.equal(refreshInMs('Refreshes in soon'), undefined);
});

// Captured 2026-10-02 07:47 CDT while the Claude pool's 5-hour window was spent.
test('a spent Claude pool parses: 5-hour 0% with its refresh, weekly still 61%', () => {
  const { agyPoolWindows } = loadTs('src/main/agyQuotaParse.ts');
  const at = 1_790_000_000_000;
  const q = parseAgyQuota(fixture('quota-exhausted'), at);
  assert.equal(classifyAgyScreen(fixture('quota-exhausted')), 'quota');
  const claude = q.pools.find((p) => p.label === 'claude');
  assert.deepEqual(claude.fiveHour, { remaining: 0, note: 'Refreshes in 4h 18m' });
  assert.deepEqual(claude.weekly, { remaining: 61.22, note: 'Refreshes in 158h 4m' });
  assert.equal(bindingRemaining(claude), 0);
  assert.deepEqual(agyPoolWindows(claude, at), [
    { percent: 100, resetsAtMs: at + (4 * 60 + 18) * 60_000, lengthMs: 5 * 3_600_000 },
    { percent: 100 - 61.22, resetsAtMs: at + (158 * 60 + 4) * 60_000, lengthMs: 7 * 86_400_000 }
  ]);
  const gem = q.pools.find((p) => p.label === 'gem');
  assert.deepEqual(agyPoolWindows(gem, at)[0], { percent: 0, resetsAtMs: at, lengthMs: 5 * 3_600_000 });
});

test('durationMs reads agy\'s run-together refusal form and ignores words', () => {
  const { durationMs } = loadTs('src/shared/agyRefresh.ts');
  assert.equal(durationMs('4h16m24s'), ((4 * 60 + 16) * 60 + 24) * 1000);
  assert.equal(durationMs('72h 46m'), (72 * 60 + 46) * 60_000);
  assert.equal(durationMs('5 minutes'), undefined);
});

test('a pool whose weekly limit is spent shows no 5-hour bar and still parses', () => {
  const at = 1_000_000;
  const q = parseAgyQuota(fixture('quota-weekly-spent'), at);
  assert.ok(q, 'the reading must not be dropped');
  const claude = q.pools.find((p) => p.label === 'claude');
  assert.deepEqual(claude.weekly, { remaining: 0, note: 'Refreshes in 159h 0m' });
  assert.equal(claude.fiveHour, undefined);
  assert.equal(bindingRemaining(claude), 0);
  assert.deepEqual(agyPoolWindows(claude, at), [undefined, { percent: 100, resetsAtMs: at + 159 * 3_600_000, lengthMs: 7 * 86_400_000 }]);
  assert.equal(q.pools.find((p) => p.label === 'gem').fiveHour.remaining, 89.54);
});

test('the live panel has two pools, GEMINI MODELS and CLAUDE AND GPT MODELS, and no Argon pool', () => {
  const q = parseAgyQuota(fixture('quota'), 1);
  assert.deepEqual(q.pools.map((p) => p.label), ['gem', 'claude']);
});

test('a spent 5-hour window stops holding its engine once its own refresh time passes', () => {
  const { spentUntil } = loadTs('src/main/providerLimits.ts');
  const at = 1_000_000;
  const q = parseAgyQuota(fixture('quota-exhausted'), at);
  const windows = agyPoolWindows(q.pools.find((p) => p.label === 'claude'), at);
  const resetAt = at + (4 * 60 + 18) * 60_000;
  assert.equal(spentUntil(windows, at), resetAt);
  assert.equal(spentUntil(windows, resetAt - 1), resetAt);
  assert.equal(spentUntil(windows, resetAt), undefined);
});

test('a reading older than three probe intervals is no reading for engine choice', () => {
  const { agyQuotaForEngines, AGY_QUOTA_STALE_MS, AGY_PROBE_EVERY_MS } = loadTs('src/main/agyQuotaParse.ts');
  assert.equal(AGY_QUOTA_STALE_MS, 3 * AGY_PROBE_EVERY_MS);
  const at = 1_000_000;
  const q = parseAgyQuota(fixture('quota-exhausted'), at);
  assert.equal(agyQuotaForEngines(q, at), q);
  assert.equal(agyQuotaForEngines(q, at + AGY_QUOTA_STALE_MS), q);
  assert.equal(agyQuotaForEngines(q, at + AGY_QUOTA_STALE_MS + 1), null);
  assert.equal(agyQuotaForEngines(null, at), null);
});

test('probe failures reach log.jsonl once per reason, and the recovery once', () => {
  const { agyProbeLogEvent } = loadTs('src/main/agyQuotaParse.ts');
  const okAt = Date.UTC(2026, 9, 22, 0, 0, 0);
  assert.equal(agyProbeLogEvent(null, null, 0, okAt), null);
  assert.deepEqual(agyProbeLogEvent(null, 'agy did not reach its prompt (unknown)', 1, okAt),
    { kind: 'agy-quota-probe', ok: false, error: 'agy did not reach its prompt (unknown)', failures: 1, lastOk: '2026-10-22T00:00:00.000Z' });
  assert.equal(agyProbeLogEvent('agy did not reach its prompt (unknown)', 'agy did not reach its prompt (unknown)', 2, okAt), null);
  assert.deepEqual(agyProbeLogEvent('agy did not reach its prompt (unknown)', 'the /quota menu entry did not appear', 3, undefined),
    { kind: 'agy-quota-probe', ok: false, error: 'the /quota menu entry did not appear', failures: 3, lastOk: null });
  assert.deepEqual(agyProbeLogEvent('the /quota menu entry did not appear', null, 0, okAt),
    { kind: 'agy-quota-probe', ok: true, after: 'the /quota menu entry did not appear' });
});

test('agy pool windows feed readEngine with resetsAtMs so spendBeforeReset fires at 86% with 1h left', () => {
  const { readEngine } = loadTs('src/main/engineChoice.ts');
  const at = 1_792_800_000_000;
  const pool = {
    name: 'GEMINI MODELS',
    label: 'gem',
    weekly: { remaining: 14, note: 'Refreshes in 1h 0m' },
    fiveHour: { remaining: 95, note: 'Refreshes in 4h 45m' }
  };
  const windows = agyPoolWindows(pool, at);
  assert.equal(windows[1].percent, 86);
  assert.equal(windows[1].resetsAtMs, at + 3_600_000);
  assert.equal(windows[1].lengthMs, 7 * 86_400_000);

  const reading = readEngine(windows, at);
  assert.equal(reading.percent, 86);
  assert.equal(reading.spendBeforeReset, true);
  assert.equal(reading.resetInMs, 3_600_000);
  assert.equal(reading.lockoutMs, 0);
});

test('each captured agy 1.5.23 screen is recognised without false-ready on sign-in', () => {
  assert.equal(classifyAgyScreen(fixture('1.5.23-ready')), 'ready');
  assert.equal(classifyAgyScreen(fixture('1.5.23-ready-banner')), 'ready');
  assert.equal(
    classifyAgyScreen(fixture('1.5.23-ready-banner').replace(
      '> Auto mode: Ask anything, @ to mention, / for workflows',
      '> Auto mode: edits & safe commands auto-approved (shift+tab to cycle)'
    )),
    'ready'
  );
  assert.equal(classifyAgyScreen(fixture('1.5.23-menu-quota')), 'menu-quota');
  assert.equal(classifyAgyScreen(fixture('1.5.23-menu-exit')), 'menu-exit');
  assert.equal(classifyAgyScreen(fixture('1.5.23-quota')), 'quota');
  assert.equal(
    classifyAgyScreen('Welcome to the Antigravity CLI. You are currently not signed in.\n\n ⣽  Signing in...\nOrchestrator (Neon) │ ctx 0% ░░░░░░'),
    'signed-out'
  );
});

test('the agy 1.5.23 /quota panel parses both pools and 3-part refresh durations', () => {
  const at = 1_800_000_000_000;
  const q = parseAgyQuota(fixture('1.5.23-quota'), at);
  assert.deepEqual(q, {
    at,
    pools: [
      {
        name: 'GEMINI MODELS',
        label: 'gem',
        weekly: { remaining: 33.17, note: 'Refreshes in 5d 1h 23m' },
        fiveHour: { remaining: 87.6, note: 'Refreshes in 4h 10m' }
      },
      {
        name: 'CLAUDE AND GPT MODELS',
        label: 'claude',
        weekly: { remaining: 0, note: 'Refreshes in 5d 5h 35m' }
      }
    ]
  });
  assert.ok(!JSON.stringify(q).includes('@'), 'no account email is carried');
  const [gem5h, gemWk] = agyPoolWindows(q.pools[0], at);
  assert.equal(gem5h.resetsAtMs, at + (4 * 60 + 10) * 60_000);
  assert.equal(gemWk.resetsAtMs, at + ((5 * 24 + 1) * 60 + 23) * 60_000);
  const [claude5h, claudeWk] = agyPoolWindows(q.pools[1], at);
  assert.equal(claude5h, undefined);
  assert.equal(claudeWk.percent, 100);
  assert.equal(claudeWk.resetsAtMs, at + ((5 * 24 + 5) * 60 + 35) * 60_000);
});

test('a signed-out agy reaches the title bar as a notice, not an empty gauge', () => {
  const { classifyAgyScreen, agyFirstScreenError, agyChipNotice, AGY_SIGNED_OUT_ERROR } = loadTs('src/main/agyQuotaParse.ts');
  for (const screen of ['You are currently not signed in.', 'Select login method\n 1. Google']) {
    const err = agyFirstScreenError(classifyAgyScreen(screen));
    assert.equal(err, AGY_SIGNED_OUT_ERROR);
    assert.equal(agyChipNotice({ quota: null, error: err, signedOut: true }), 'agy signed out');
    assert.match(err, /click/);
  }
  assert.equal(agyFirstScreenError('trust'), 'agy asked to trust its folder');
  assert.equal(agyFirstScreenError('timeout'), 'agy did not reach its prompt (timeout)');
  assert.equal(agyChipNotice({ quota: null, error: agyFirstScreenError('timeout'), signedOut: false }), 'agy no reading');
  assert.equal(agyChipNotice({ quota: { at: 1, pools: [] }, error: agyFirstScreenError('timeout'), signedOut: false }), null);
  assert.equal(agyChipNotice({ quota: null, error: null, signedOut: false }), null);
});

test('the signed-out text names the click, not a plain agy run', () => {
  const { AGY_SIGNED_OUT_ERROR, AGY_SIGNED_OUT_TIP } = loadTs('src/main/agyQuotaParse.ts');
  for (const text of [AGY_SIGNED_OUT_ERROR, AGY_SIGNED_OUT_TIP]) {
    assert.match(text, /click/i);
    assert.doesNotMatch(text, /run agy once/i);
  }
  assert.match(AGY_SIGNED_OUT_TIP, /token store/i);
  const chip = fs.readFileSync(path.join(__dirname, '..', 'src/renderer/src/components/AgyQuotaChip.tsx'), 'utf8');
  assert.doesNotMatch(chip, /run agy once/i);
  assert.match(chip, /agyQuotaSignIn/);
});

const { EventEmitter } = require('node:events');
function stubSpawn(missing = []) {
  const calls = [];
  const spawn = (file, args, opts) => {
    const child = new EventEmitter();
    calls.push({ file, args, opts, child });
    setImmediate(() => { if (missing.includes(file)) child.emit('error', Object.assign(new Error('nope'), { code: 'ENOENT' })); else child.emit('spawn'); });
    return child;
  };
  return { spawn, calls };
}

test('sign-in terminal runs agy with the jail env in the trusted cwd, and no credentials', async () => {
  const { signInAgy } = loadTs('src/main/agySignIn.ts');
  const { jailProviderEnv } = loadTs('src/main/agentJail.ts');
  const { spawn, calls } = stubSpawn();
  const r = await signInAgy({
    cwd: '/trusted/dir', bin: '/bin/agy', baseEnv: { HOME: '/h', HIVE_ROOT: '/hive', AGENT_ID: 'x', FOO: '1' }, path: '/usr/bin',
    terminal: 'kitty', platform: 'linux', spawn, refresh: () => {}
  });
  assert.deepEqual(r, { ok: true });
  assert.equal(calls.length, 1);
  const c = calls[0];
  const flat = [c.file, ...c.args].join(' ');
  for (const [k, v] of Object.entries(jailProviderEnv('antigravity'))) assert.ok(flat.includes(`${k}=${v}`) || c.opts.env[k] === v, k);
  assert.ok(flat.includes('/bin/agy'));
  assert.ok(flat.includes('/trusted/dir') || c.opts.cwd === '/trusted/dir');
  assert.equal(c.opts.cwd, '/trusted/dir');
  assert.equal(c.opts.env.FOO, '1');
  assert.equal(c.opts.env.HIVE_ROOT, undefined);
  assert.equal(c.opts.env.AGENT_ID, undefined);
  assert.doesNotMatch(flat, /password|secret|--token|api[_-]?key/i);
});

test('sign-in tries $TERMINAL, kitty, x-terminal-emulator, gnome-terminal in order and errors when none starts', async () => {
  const { signInAgy } = loadTs('src/main/agySignIn.ts');
  const { spawn, calls } = stubSpawn(['foot', 'kitty', 'x-terminal-emulator', 'gnome-terminal']);
  const r = await signInAgy({ cwd: '/t', bin: 'agy', baseEnv: {}, path: '/usr/bin', terminal: 'foot', platform: 'linux', spawn, refresh: () => {} });
  assert.deepEqual(calls.map((c) => c.file), ['foot', 'kitty', 'x-terminal-emulator', 'gnome-terminal']);
  assert.ok(r.error && /terminal/i.test(r.error));
  const second = stubSpawn(['foot', 'kitty']);
  const ok = await signInAgy({ cwd: '/t', bin: 'agy', baseEnv: {}, path: '/usr/bin', terminal: 'foot', platform: 'linux', spawn: second.spawn, refresh: () => {} });
  assert.deepEqual(ok, { ok: true });
  assert.equal(second.calls.at(-1).file, 'x-terminal-emulator');
});

test('sign-in refuses without a trusted folder and spawns nothing', async () => {
  const { signInAgy } = loadTs('src/main/agySignIn.ts');
  const { spawn, calls } = stubSpawn();
  const r = await signInAgy({ cwd: null, bin: 'agy', baseEnv: {}, path: '/usr/bin', terminal: undefined, platform: 'linux', spawn, refresh: () => {} });
  assert.ok(r.error);
  assert.equal(calls.length, 0);
});

test('the sign-in terminal closing forces a probe right away', async () => {
  const { signInAgy } = loadTs('src/main/agySignIn.ts');
  const { spawn, calls } = stubSpawn();
  const forced = [];
  const markerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-marker-'));
  await signInAgy({ cwd: '/t', bin: 'agy', baseEnv: {}, path: '/usr/bin', terminal: 'kitty', platform: 'linux', spawn, markerDir, refresh: (f) => forced.push(f) });
  assert.deepEqual(forced, []);
  fs.writeFileSync(path.join(markerDir, 'ran'), '');
  calls[0].child.emit('exit', 0);
  assert.deepEqual(forced, [true]);
});

test('a terminal that exits before agy ran falls through to the next one without probing', async () => {
  const { signInAgy } = loadTs('src/main/agySignIn.ts');
  const { spawn, calls } = stubSpawn();
  const forced = [];
  const markerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-marker-'));
  await signInAgy({ cwd: '/t', bin: 'agy', baseEnv: {}, path: '/usr/bin', terminal: 'gnome-terminal', platform: 'linux', spawn, markerDir, refresh: (f) => forced.push(f) });
  calls[0].child.emit('exit', 1);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(forced, []);
  assert.equal(calls.length, 2);
});

test('each terminal gets the argument shape it understands', () => {
  const { terminalArgs, terminalShape } = loadTs('src/main/agySignIn.ts');
  const cmd = ['a', 'b'];
  assert.deepEqual(terminalArgs(terminalShape('gnome-terminal'), cmd), ['--wait', '--', 'a', 'b']);
  assert.deepEqual(terminalArgs(terminalShape('x-terminal-emulator', '/usr/bin/gnome-terminal.wrapper'), cmd), ['--wait', '--', 'a', 'b']);
  assert.deepEqual(terminalArgs(terminalShape('xfce4-terminal'), cmd), ['--disable-server', '-x', 'a', 'b']);
  assert.deepEqual(terminalArgs(terminalShape('kitty'), cmd), cmd);
  assert.deepEqual(terminalArgs(terminalShape('xterm'), cmd), ['-e', 'a', 'b']);
});

test('a forced refresh during a running probe queues a fresh probe after it', async () => {
  const { AgyQuotaGauge } = loadTs('src/main/agyQuotaGauge.ts');
  const { AGY_SIGNED_OUT_ERROR } = loadTs('src/main/agyQuotaParse.ts');
  const quota = { at: 1, pools: [] };
  const releases = [];
  let n = 0;
  const probe = () => new Promise((res) => { const k = n++; releases.push(() => res(k === 0 ? { error: AGY_SIGNED_OUT_ERROR } : { quota })); });
  const g = new AgyQuotaGauge(probe, () => '/t');
  const first = g.refresh(true);
  const forced = g.refresh(true);
  releases[0]();
  await first;
  assert.equal(g.get().error, AGY_SIGNED_OUT_ERROR);
  await new Promise((r) => setImmediate(r));
  assert.equal(n, 2);
  releases[1]();
  await forced;
  assert.equal(g.get().error, null);
  assert.deepEqual(g.get().quota, quota);
});

test('the agyQuota:signIn handler refreshes the real gauge when the terminal closes', async () => {
  const { AgyQuotaGauge } = loadTs('src/main/agyQuotaGauge.ts');
  const { agySignInHandler } = loadTs('src/main/agySignIn.ts');
  let probes = 0;
  const gauge = new AgyQuotaGauge(async () => { probes++; return { quota: { at: 1, pools: [] } }; }, () => '/t');
  const { spawn, calls } = stubSpawn();
  const markerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-marker-'));
  const handler = agySignInHandler(gauge, { cwd: () => '/t', bin: 'agy', baseEnv: {}, path: () => '/usr/bin', terminal: () => 'kitty', spawn, markerDir, platform: 'linux' });
  assert.deepEqual(await handler(), { ok: true });
  fs.writeFileSync(path.join(markerDir, 'ran'), '');
  calls[0].child.emit('exit', 0);
  await new Promise((r) => setImmediate(r));
  assert.equal(probes, 1);
});

test('a signed-out error after an earlier reading still gets the sign-in notice', () => {
  const { agyChipNotice, AGY_SIGNED_OUT_ERROR } = loadTs('src/main/agyQuotaParse.ts');
  const src = fs.readFileSync(path.join(__dirname, '..', 'src/main/agyQuota.ts'), 'utf8');
  assert.match(src, /agyQuota:notice', \(\) => agyChipNotice\(gauge\.get\(\)\)/);
  assert.equal(agyChipNotice({ quota: { at: 1, pools: [] }, error: AGY_SIGNED_OUT_ERROR, signedOut: true }), 'agy signed out');
});

test('the agy probe runs in the agent scope at low CPU but normal disk priority', () => {
  const { wrapAgentCommand, AGY_PROBE_PRIORITY } = loadTs('src/main/agentScope.ts');
  const src = fs.readFileSync(path.join(__dirname, '..', 'src/main/agyQuota.ts'), 'utf8');
  assert.match(src, /inAgentScope\(bin, \[\], AGY_PROBE_PRIORITY\)/);
  const run = wrapAgentCommand('agy', [], { scope: false, tools: { nice: 'nice', ionice: 'ionice' }, priority: AGY_PROBE_PRIORITY });
  assert.deepEqual([run.file, ...run.args], ['nice', '-n', '10', 'ionice', '-c', '2', 'agy']);
});

test('the sign-in button survives a probe that never reached a known screen', async () => {
  const { AgyQuotaGauge } = loadTs('src/main/agyQuotaGauge.ts');
  const { agyChipNotice, agyFirstScreenError, AGY_NO_POOLS_ERROR } = loadTs('src/main/agyQuotaParse.ts');
  const signedOut = { error: agyFirstScreenError('signed-out') };
  const unknown = { error: agyFirstScreenError('unknown') };
  const run = async (results) => {
    const g = new AgyQuotaGauge(async () => results.shift(), () => '/t');
    while (results.length) await g.refresh(true);
    return agyChipNotice(g.get());
  };
  assert.equal(await run([signedOut, unknown]), 'agy signed out');
  assert.equal(await run([{ quota: { at: 1, pools: [] } }, signedOut, unknown]), 'agy signed out');
  assert.equal(await run([unknown]), 'agy no reading');
  assert.equal(await run([signedOut, { quota: { at: 1, pools: [] } }, unknown]), null);
  assert.equal(await run([signedOut, { error: AGY_NO_POOLS_ERROR }]), 'agy no reading');
});

test('the chip click calls the sign-in and surfaces its error', async () => {
  const { runAgySignIn } = loadTs('src/shared/agySignInClick.ts');
  const seen = [];
  let called = 0;
  await runAgySignIn(async () => { called++; return { error: 'no terminal' }; }, (e) => seen.push(e));
  assert.equal(called, 1);
  assert.deepEqual(seen, [null, 'no terminal']);
  const chip = fs.readFileSync(path.join(__dirname, '..', 'src/renderer/src/components/AgyQuotaChip.tsx'), 'utf8');
  assert.match(chip, /onClick=\{signIn\}/);
  assert.match(chip, /runAgySignIn\(window\.cth\.agyQuotaSignIn/);
  assert.match(chip, /if \(notice \|\| !quota/);
});
