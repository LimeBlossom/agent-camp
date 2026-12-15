'use strict';

// camp-jail-provider-claude step 5: a sandboxed agent the jail refuses to spawn is down,
// so the floor (fleet row, Boss floor tool, standup) says so, not only log.jsonl.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { standupProblems } = loadTs('src/main/standupGate.ts');
const { floorSummary } = loadTs('src/main/campTools.ts');
const { JailRefusals } = loadTs('src/main/jailRefusals.ts');

const ERR = 'the agent sandbox does not support provider "codex" yet';

function state(jailRefused) {
  return {
    fleet: { agents: [{ id: 'scorbunny', name: 'Scorbunny', isGod: false, dormant: false, breaker: 'healthy', lastActiveSecAgo: 60, inboxBacklog: 0, ...(jailRefused ? { jailRefused } : {}) }] },
    tasks: { tasks: [] }
  };
}

test('floor tool shows a jail-refused agent as down', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camp-jail-refused-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { fleet, tasks } = state({ error: ERR, at: 1000 });
  fs.writeFileSync(path.join(root, 'fleet.json'), JSON.stringify(fleet));
  fs.writeFileSync(path.join(root, 'tasks.json'), JSON.stringify(tasks));
  const result = floorSummary({ hiveRoot: root });
  assert.equal(result.ok, true);
  assert.match(result.summary.split('\n').find(line => line.includes('[scorbunny]')), /sandbox refused/i);
});
