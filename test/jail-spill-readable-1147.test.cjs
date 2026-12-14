'use strict';

// Card 1147: the "whole output: <path>" a jailed worker is told must be a path its jail can open.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const { join } = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { jailPlan } = loadTs('src/main/agentJail.ts');
const { excerptToolOutput, TOOL_OUTPUT_DIR } = loadTs('src/main/contextSavers.ts');

const ID = 'bulba-test01';

test('a worker spill path printed by excerptToolOutput is under a folder its jail plan binds', () => {
  const base = fs.realpathSync(fs.mkdtempSync(join(os.tmpdir(), 'spill-1147-')));
  const home = join(base, 'home'), hive = join(base, 'hive'), agentDir = join(hive, 'agents', ID);
  const scratchRoot = join(base, 'scratch'), runtime = join(base, 'runtime');
  for (const x of [home, join(agentDir, 'inbox'), join(hive, 'bin'), join(scratchRoot, ID), runtime]) fs.mkdirSync(x, { recursive: true });
  const r = jailPlan({ provider: 'claude', agentId: ID, home, agentDir, hiveRoot: hive, scratchRoot, cwd: agentDir, extraWritable: [], runtimeDirs: [runtime], mainTrees: [] });
  assert.ok(r.ok, r.error);
  const plan = r.plan;
  const sessionPad = join(os.tmpdir(), 'claude-1000', 's', 'abc', 'scratchpad');
  const payload = { tool_name: 'Bash', tool_use_id: 'toolu_x', scratchpad_dir: sessionPad, tool_response: { stdout: 'x'.repeat(9000) } };
  const out = excerptToolOutput(payload, { dir: join(scratchRoot, ID, TOOL_OUTPUT_DIR) });
  const m = /whole output: (\S+)/.exec(JSON.stringify(out));
  assert.ok(m, 'marker printed');
  const path = m[1].replace(/[\]\\.,]+$/, '');
  const bound = [...plan.writable, ...plan.readOnly, ...Object.keys(plan.reveal ?? {})];
  assert.ok(bound.some((b) => path === b || path.startsWith(b + '/')), path + ' not under ' + bound.join(', '));
  assert.ok(!path.startsWith(sessionPad), 'not in the session scratchpad');
  assert.equal(fs.readFileSync(path, 'utf8').length, 9000);
});
