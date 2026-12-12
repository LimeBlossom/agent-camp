'use strict';

// Routine background denies stay blocked but do not fill the hive log. Unexpected denies are logged.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');

const { reportJailDeny } = loadTs('src/main/agentJail.ts');

function run(provider, host) {
  const logs = [];
  const asks = [];
  reportJailDeny(provider, host, { log: (e) => logs.push(e), ask: (h) => asks.push(h) });
  return { logs, asks };
}

test('claude: the Datadog intake host is logged quiet and never asks the Boss', () => {
  const r = run('claude', 'http-intake.logs.us5.datadoghq.com');
  assert.deepEqual(r.asks, []);
  assert.deepEqual(r.logs, []);
});

test('the proxy logs an unlisted host without mailing the Boss', () => {
  const r = run('claude', 'example.org');
  assert.deepEqual(r.logs, [{ hosts: ['example.org'] }]);
  assert.deepEqual(r.asks, []);
});

test('claude: a look-alike domain is not quiet', () => {
  assert.deepEqual(run('claude', 'evildatadoghq.com').logs, [{ hosts: ['evildatadoghq.com'] }]);
});

test('antigravity: Datadog is not on its quiet list', () => {
  const host = 'http-intake.logs.us5.datadoghq.com';
  assert.deepEqual(run('antigravity', host).logs, [{ hosts: [host] }]);
});

test('codex: startup traffic to the image host is quiet', () => {
  const host = 'sdmntprwestus3.oaiusercontent.com';
  const r = run('codex', host);
  assert.deepEqual(r.logs, []);
  assert.deepEqual(r.asks, []);
});

test('reportJailDeny records proxy details (CONNECT target, method, port) in the log entry', () => {
  const logs = [];
  const asks = [];
  const details = { method: 'CONNECT', connectTarget: 'sdmntprwestus3.oaiusercontent.com:443', port: 443 };
  reportJailDeny('codex', 'sdmntprwestus3.oaiusercontent.com', { log: (e) => logs.push(e), ask: (h) => asks.push(h) }, details);
  assert.deepEqual(logs, []);
  assert.deepEqual(asks, []);

  const plainLogs = [];
  const plainDetails = { method: 'CONNECT', connectTarget: 'example.org:8443', port: 8443 };
  reportJailDeny('claude', 'example.org', { log: (e) => plainLogs.push(e) }, plainDetails);
  assert.deepEqual(plainLogs, [{ hosts: ['example.org'], ...plainDetails }]);
});

// Measured 2026-11-23 on b6700905: every jailed Claude spawn also dials its updater and the
// browser log intake; each asked the Boss on every restart.
for (const host of ['registry.npmjs.org', 'downloads.claude.ai', 'browser-intake-us5-datadoghq.com']) {
  test(`claude: startup host ${host} is quiet`, () => {
    const r = run('claude', host);
    assert.deepEqual(r.asks, []);
    assert.deepEqual(r.logs, []);
  });
}

test('claude: other npm and claude.ai hosts are logged without the quiet flag', () => {
  for (const host of ['www.npmjs.com', 'claude.ai']) {
    assert.deepEqual(run('claude', host).logs, [{ hosts: [host] }]);
  }
});

// Background telemetry any CLI emits: denied with a log line, never a Boss mail.
for (const provider of ['claude', 'codex', 'antigravity']) {
  for (const host of ['ab.chatgpt.com', 'mobile.events.data.microsoft.com', 'Mobile.Events.Data.Microsoft.com.', 'cdp.cloud.unity3d.com', 'config.uca.cloud.unity3d.com', 'public-cdn.cloud.unity3d.com']) {
    test(`${provider}: telemetry host ${host} is quiet`, () => {
      const r = run(provider, host);
      assert.deepEqual(r.asks, []);
      assert.deepEqual(r.logs, []);
    });
  }
}

for (const provider of ['claude', 'codex']) {
  test(`${provider}: play.googleapis.com is quiet`, () => {
    const r = run(provider, 'play.googleapis.com');
    assert.deepEqual(r.asks, []);
    assert.deepEqual(r.logs, []);
  });
}

test('the quiet flag stays limited to known background hosts', () => {
  for (const host of ['chatgpt.com', 'example.com', 'api.nuget.org', 'evilab.chatgpt.com', 'ab.chatgpt.com.evil.io', 'events.data.microsoft.com', 'unity3d.com', 'cloud.unity3d.com', 'other.cloud.unity3d.com.evil.io']) {
    assert.deepEqual(run('codex', host).logs, [{ hosts: [host] }], host);
  }
});
