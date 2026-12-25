'use strict';
// The Unity limits in a prompt a real hive renders. unity-run-cap holds the broker to the stated limits on a fake disk.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ts = require('typescript');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');
const { statedLimits } = require('../test-support/unity-stated-limits.cjs');
const { HiveManager } = loadTs('src/main/hive.ts');

// The limits an agent reads come from the config the broker reads, so a changed setting changes both.
async function promptLimits(t, wire) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'unity-limits-'));
  t.after(() => rmTree(home));
  fs.mkdirSync(path.join(home, 'hive'), { recursive: true });
  const hive = new HiveManager(() => home);
  const meta = { id: 'a1', name: 'a1', provider: 'claude', cwd: home };
  await hive.ensureAgent(meta);
  hive.setWorkspace('a1', { unity: true });
  wire(hive);
  return () => {
    const text = hive.injectedPrompt(meta, hive.agentDir('a1'), hive.root(), true, false, undefined, '');
    return statedLimits(text);
  };
}

test('the prompt reads the limits at each render and states what the broker makes of odd settings', async (t) => {
  const { unityBrokerConfigDeps, UNITY_LIMITS_CLAIM } = loadTs('src/main/unityBrokerConfig.ts');
  let cfg = {};
  const render = await promptLimits(t, (hive) => hive.setUnityLimits(unityBrokerConfigDeps(() => cfg)));
  assert.equal(render().text, UNITY_LIMITS_CLAIM);
  for (const [max, sec, text] of [
    [9, 90, "max 3 at once (2 if Lime's editor is open), 1/agent/90 s if others wait"],
    [1, 0, 'max 1 at once'],
    [-1, NaN, UNITY_LIMITS_CLAIM]
  ]) {
    cfg = { unityMaxConcurrent: max, unityAgentCooldownSec: sec };
    assert.equal(render().text, text);
  }
});

test('installBrokers gives the prompt and the broker the same limits', async (t) => {
  // mainBrokers.ts cannot be loaded in a test, so its wiring is cut out and run against a real hive.
  const src = fs.readFileSync(path.join(__dirname, '../src/main/mainBrokers.ts'), 'utf8');
  const from = src.indexOf('hive.setUnityLimits(');
  assert.ok(from > 0);
  const end = '\n  });';
  const chunk = src.slice(from, src.indexOf(end, from) + end.length);
  const js = ts.transpileModule(chunk, { compilerOptions: { module: ts.ModuleKind.None, target: ts.ScriptTarget.ES2022 } }).outputText;
  const { unityBrokerConfigDeps } = loadTs('src/main/unityBrokerConfig.ts');
  let brokerDeps = null;
  const render = await promptLimits(t, (hive) => {
    const scope = {
      hive, unityBrokerConfigDeps, assetDeps: {}, unityBroker: null,
      readConfig: () => ({ unityMaxConcurrent: 1, unityAgentCooldownSec: 120 }),
      UnityBroker: class { constructor(deps) { brokerDeps = deps; } }
    };
    new Function(...Object.keys(scope), js)(...Object.values(scope));
  });
  assert.deepEqual([render().cap, render().cooldownSec], [1, 120]);
  assert.deepEqual([brokerDeps.maxConcurrent(), brokerDeps.agentCooldownSec()], [1, 120]);
});
