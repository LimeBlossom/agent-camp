'use strict';

// Card 3989: a reviewer-role agent could not set a merge-review verdict. tools/merge-review-score.cjs lives in the Camp
// repo, which the reviewer's jail and cwd do not reach, and the Boss's own queued verdict was refused (only the reviewer
// sets them). The reviewer gets a camp tool, review_verdict, that queues the verdict through the harness's review-verdicts
// route. Only reviewer-role agents see it.
require('../test-support/fixture-identity.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { workerToolsFor, handleWorkerToolCall, WORKER_MCP_TOOLS } = loadTs('src/main/workerTools.ts');

const FINDING = '2538065c5#1';

async function floor(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-3989-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home);
  await hive.ensureAgent({ id: 'god-1', name: 'Boss', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'rev-1', name: 'Sprigatito', provider: 'claude', cwd: home, role: 'Code Reviewer' });
  await hive.ensureAgent({ id: 'w1', name: 'Worker', provider: 'claude', cwd: home });
  const root = path.join(home, 'hive');
  fs.writeFileSync(path.join(root, 'merge-review-scorecard.json'), JSON.stringify([{ id: FINDING, head: '2538065c5', repo: '/r', text: 'a finding' }]));
  const verdicts = () => { try { return JSON.parse(fs.readFileSync(path.join(root, 'merge-review-verdicts.json'), 'utf8')); } catch { return {}; } };
  // The harness routes the reviewer's outbox while the tool waits for its receipt.
  const timer = setInterval(() => { try { hive.routeOnce(); } catch { /* next tick */ } }, 10);
  t.after(() => clearInterval(timer));
  const call = (agentId, args) => handleWorkerToolCall('review_verdict', args, { hiveRoot: root, agentId, cwd: home }, { timeoutMs: 5000, pollMs: 10, graceMs: 100 });
  return { hive, root, verdicts, call };
}

test('only a reviewer-role agent is offered review_verdict', async (t) => {
  const f = await floor(t);
  assert.ok(workerToolsFor(f.root, 'rev-1').some((x) => x.name === 'review_verdict'));
  assert.ok(!workerToolsFor(f.root, 'w1').some((x) => x.name === 'review_verdict'));
  assert.ok(!WORKER_MCP_TOOLS.some((x) => x.name === 'review_verdict'), 'the shared worker list carries no reviewer text');
});

test('a reviewer sets a verdict end to end through the tool', async (t) => {
  const f = await floor(t);
  const res = await f.call('rev-1', { finding: FINDING, verdict: 'false' });
  assert.notEqual(res.isError, true, res.content[0].text);
  assert.equal(f.verdicts()[FINDING]?.verdict, 'false');
});

test('a real verdict needs the follow-up card or missed, and the tool says so before queueing anything', async (t) => {
  const f = await floor(t);
  const bad = await f.call('rev-1', { finding: FINDING, verdict: 'real' });
  assert.equal(bad.isError, true);
  assert.match(bad.content[0].text, /missed|follow-up card/);
  assert.deepEqual(f.verdicts(), {});
  const noScope = await f.call('rev-1', { finding: FINDING, verdict: 'real', card: 'task-20261211000000-0001' });
  assert.equal(noScope.isError, true);
  assert.match(noScope.content[0].text, /outOfScope/);
  assert.deepEqual(f.verdicts(), {});
  const ok = await f.call('rev-1', { finding: FINDING, verdict: 'real', card: 'task-20261211000000-0001', outOfScope: 'touches the scorer, not the card' });
  assert.notEqual(ok.isError, true, ok.content[0].text);
  assert.equal(f.verdicts()[FINDING]?.verdict, 'real');
  assert.equal(f.verdicts()[FINDING]?.outOfScope, 'touches the scorer, not the card');
});

test('an unknown finding is refused, and a non-reviewer agent is refused by the tool and the harness', async (t) => {
  const f = await floor(t);
  const unknown = await f.call('rev-1', { finding: 'nope#9', verdict: 'false' });
  assert.equal(unknown.isError, true);
  assert.match(unknown.content[0].text, /unknown finding/);
  const worker = await f.call('w1', { finding: FINDING, verdict: 'false' });
  assert.equal(worker.isError, true);
  assert.deepEqual(f.verdicts(), {});
});
