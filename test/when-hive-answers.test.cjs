'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { whenHiveAnswers } = loadTs('src/shared/whenHiveAnswers.ts');

function fakeHost(state) {
  const subs = new Set();
  return {
    state,
    subs,
    set(s) { this.state = s; for (const cb of [...subs]) cb({ state: s }); },
    status() { return Promise.resolve({ state: this.state }); },
    onStatus(cb) { subs.add(cb); return () => subs.delete(cb); },
    pause: () => Promise.resolve()
  };
}
const settle = () => new Promise((r) => setImmediate(r));

test('a config load rejected while the host is down is made again when the host is ready', async () => {
  const host = fakeHost('down');
  let calls = 0;
  const load = whenHiveAnswers(async () => {
    calls++;
    if (host.state !== 'ready') throw new Error('hive down');
    return { onboardingComplete: true };
  }, host, () => false);
  await settle();
  assert.equal(calls, 1);
  host.set('starting');
  await settle();
  assert.equal(calls, 1, 'a starting host is not asked');
  host.set('ready');
  assert.deepEqual(await load, { onboardingComplete: true });
  assert.equal(calls, 2);
  assert.equal(host.subs.size, 0);
});

test('a host that hangs again between tries is waited for again', async () => {
  const host = fakeHost('ready');
  let calls = 0;
  const load = whenHiveAnswers(async () => { if (++calls < 3) throw new Error('hive restarting'); return calls; }, host, () => false);
  assert.equal(await load, 3);
});

test('an unmounted window stops asking', async () => {
  const host = fakeHost('down');
  let gone = false;
  let calls = 0;
  const load = whenHiveAnswers(async () => { calls++; throw new Error('hive down'); }, host, () => gone);
  await settle();
  gone = true;
  host.set('ready');
  assert.equal(await load, undefined);
  assert.equal(calls, 1);
});

test('App makes its load-time hive calls through whenHiveAnswers', () => {
  const src = readFileSync(join(__dirname, '../src/renderer/src/App.tsx'), 'utf8');
  for (const name of ['getConfig', 'drainPendingHires']) {
    const uses = src.split('\n').filter((l) => l.includes(`window.cth.${name}`));
    assert.ok(uses.length > 0, name);
    for (const l of uses) assert.match(l, /whenHiveAnswers\(/, l);
  }
});
