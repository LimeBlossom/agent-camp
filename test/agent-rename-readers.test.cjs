'use strict';
// Card camp-rename-agent-moves-everything: history keeps the old id, so what reads it, cleans up by it or starts on it must know the new one.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const F = require('../test-support/agent-rename-floor.cjs');
const { OLD, NEW, THIRD, OTHER, BOSS, SESSION } = F;

const SRC = path.join(__dirname, '..', 'src');
const source = (rel) => fs.readFileSync(path.join(SRC, rel), 'utf8');
const now = (f, id) => F.renames.currentAgentId(f.hive, id);
const manager = (f) => new (F.loadTs('src/main/hive.ts').HiveManager)(() => f.harnessHome);
/** The rename and its sweep, as two starts of Camp do them. */
const finished = async (f, ...args) => { const r = await F.renamed(f, ...args); await F.rename.runDueSweeps(f.places); return r; };

test('the rename record follows a chain, a way back and an undo', async (t) => {
  const f = F.floor(t);
  assert.equal(now(f, OLD), OLD, 'no record yet');
  await finished(f);
  await finished(f, NEW, 'Empoleon');
  assert.deepEqual([now(f, OLD), now(f, NEW), now(f, THIRD), now(f, OTHER)], [THIRD, THIRD, THIRD, OTHER]);
  assert.equal(F.renames.currentAgentPath(f.hive, path.join(f.agent(OLD), 'research', 'report.md')), path.join(f.agent(THIRD), 'research', 'report.md'));
  assert.ok(fs.existsSync(F.renames.currentAgentPath(f.hive, path.join(f.agent(OLD), 'research', 'report.md'))));
  await finished(f, THIRD, 'Piplup');
  assert.deepEqual([now(f, OLD), now(f, NEW), now(f, THIRD)], [OLD, OLD, OLD], 'the way back leaves no loop');

  const g = F.floor(t);
  await F.ask(g);
  await F.run(g, { beforeStep: F.failAt((await registryStep(t)).name) });
  assert.equal(now(g, OLD), OLD);
  assert.equal(now(g, NEW), NEW);
});
async function registryStep(t) {
  const f = F.floor(t);
  await F.ask(f);
  const step = (await F.steps(f)).find((s) => s.name.includes('registry'));
  assert.ok(step);
  return step;
}

test('a hire cannot take the old id of a renamed agent', async (t) => {
  const f = F.floor(t);
  await F.renamed(f);
  const m = manager(f);
  const hire = async (id) => { try { await m.ensureAgent({ id, name: 'Newcomer', provider: 'claude', cwd: f.project }); } catch { /* refusing is fine */ } };
  await hire(OLD);
  assert.equal(m.registry().agents[OLD], undefined);
  assert.equal(fs.existsSync(f.agent(OLD)), false);
  assert.equal(m.registry().agents[NEW].name, 'Prinplup', 'the renamed agent is not overwritten either');
  await hire('newcomer-1');
  assert.ok(m.registry().agents['newcomer-1'], 'an ordinary hire still works');
});

test('spend totals and old mail resolve to the renamed agent', async (t) => {
  const f = F.floor(t);
  const ledger = path.join(f.hive, 'cost-ledger.jsonl');
  const was = fs.readFileSync(ledger, 'utf8');
  await F.renamed(f);
  assert.equal(fs.readFileSync(ledger, 'utf8'), was, 'history is never edited');
  // The session goes on after the rename. Rows are running totals, so 3 then 5 is 5 for one session, not 8.
  fs.appendFileSync(ledger, JSON.stringify({ ts: 2, agent_id: NEW, session_id: SESSION, usd: 5, input: 20, output: 9 }) + '\n');
  const text = fs.readFileSync(ledger, 'utf8');
  const mapId = (id) => now(f, id);
  const { CostLedgerTotals, lifetimeUsdFromLedger } = F.loadTs('src/main/costLifetime.ts');
  assert.deepEqual([...lifetimeUsdFromLedger(text, mapId)], [[NEW, 5]]);
  const totals = new CostLedgerTotals(mapId);
  await totals.refreshFully(ledger);
  assert.equal(totals.usdFor(NEW), 5);
  const { foldSpend } = F.loadTs('src/main/bugOriginReport.ts');
  assert.deepEqual([...foldSpend(text, [], mapId).agentUsd], [[NEW, 5]]);
  const { parseCostLedger } = F.loadTs('src/main/usageLedger.ts');
  assert.deepEqual(parseCostLedger(text, mapId).map((r) => [r.agentId, r.input]), [[NEW, 20]]);
  const { cardOwner } = F.loadTs('src/shared/settleHandoff.ts');
  assert.equal(cardOwner({ id: 'archived', handedOff: { by: OLD } }, mapId), NEW);

  const m = manager(f);
  F.put(path.join(f.agent(OTHER), 'outbox', 'm1.json'), { to: OLD, act: 'inform', subject: 'reply to old mail', body: 'hello' });
  m.routeOnce();
  const inbox = fs.readdirSync(path.join(f.agent(NEW), 'inbox')).filter((n) => n.endsWith('.json'));
  assert.equal(inbox.length, 1);
  assert.equal(F.json(path.join(f.agent(NEW), 'inbox', inbox[0])).subject, 'reply to old mail');
});

test('every ledger reader maps the agent id', () => {
  const files = ['main', 'shared'].flatMap((d) => fs.readdirSync(path.join(SRC, d)).filter((n) => n.endsWith('.ts')).map((n) => d + '/' + n));
  // p and payload are hook payloads of a running agent; anything else with an agent_id is a row read back from a ledger.
  const readers = files.filter((rel) => [...source(rel).matchAll(/\b(\w+)\.agent_id\b/g)].some((m) => !['p', 'payload'].includes(m[1])));
  for (const known of ['main/costLifetime.ts', 'main/usageLedger.ts']) assert.ok(readers.includes(known), 'the search finds ' + known);
  assert.deepEqual(readers.filter((rel) => !/\b(currentAgentId|mapId)\(/.test(source(rel))), []);
});

test('reclaim keeps a renamed file the vault cites by its old path', async (t) => {
  const f = F.floor(t);
  const vault = path.join(f.root, 'Vault');
  F.put(path.join(vault, 'Notes', 'a.md'), 'Art is in ~/.hive-scratch/' + OLD + '/art/a.txt.\nAgents keep files in .hive-scratch/' + OLD + '/ by rule.\n');
  await F.renamed(f);
  const { vaultCitedScratchPaths, isProtected } = F.loadTs('src/main/scratchReclaim.ts');
  const cited = vaultCitedScratchPaths([vault], f.scratch, [BOSS, NEW, OTHER], f.hive);
  assert.ok(isProtected(path.join(f.scratch, NEW, 'art'), cited), cited.join('\n'));
  assert.equal(isProtected(path.join(f.scratch, NEW, 'other'), cited), false, 'a bare agent folder protects nothing');
});

/** One idle-files pass far in the future, over the agents' own scratch folders. */
async function hold(f, tasks) {
  const { runScratchHolding } = F.loadTs('src/main/scratchReclaim.ts');
  const ids = Object.keys(F.json(f.file.registry).agents);
  const r = await runScratchHolding({ scratchRoot: f.scratch, hiveRoot: f.hive, agentIds: ids, agents: ids.map((id) => ({ id, cwd: f.project })), tasks,
    cited: [], dryRun: false, nowMs: Date.now() + 400 * 86_400_000, log: () => {} });
  return r.held.map((h) => path.relative(f.scratch, h.from)).sort();
}

test('reclaim keeps a renamed file an open card cites by its old path', async (t) => {
  const f = F.floor(t);
  await F.renamed(f);
  const { openCardsReferencing } = F.loadTs('src/main/worktreeCloseout.ts');
  const card = (root) => [{ id: 'open', status: 'todo', brief: 'Use ' + path.join(root, OLD, 'art') + ' for this.' }];
  const art = path.join(f.scratch, NEW, 'art');
  for (const root of [f.scratch, f.scratchLink]) assert.deepEqual(openCardsReferencing(card(root), art, f.hive), ['open'], root);
  assert.deepEqual(openCardsReferencing(card(f.scratch), path.join(f.scratch, OTHER, 'art'), f.hive), []);
  assert.deepEqual(await hold(f, card(f.scratchLink)), [path.join(OTHER, 'art')], 'the idle pass takes the other agent\'s folder only');
  assert.deepEqual(await hold(f, []), [path.join(NEW, 'art')], 'and this one once no card names it');
  for (const file of ['main/leftovers.ts', 'main/approvedMerge.ts']) assert.match(source(file), /openCardsReferencing\([^)]*,[^)]*,[^)]*\)/, file + ' passes the hive');
});

test('reclaim skips an agent whose rename is unfinished', async (t) => {
  const f = F.floor(t);
  await F.ask(f);
  const last = (await registryStep(t)).name;
  const [r] = await F.run(f, { beforeStep: (s) => { if (s.undo || s.name === last) throw new Error('read-only drive'); } });
  assert.equal(r.result, 'held');
  F.put(path.join(f.scratch, OLD, 'left', 'b.txt'), 'b');
  assert.deepEqual(await hold(f, []), [path.join(OTHER, 'art')]);
  assert.ok(fs.existsSync(path.join(f.scratch, OLD, 'left', 'b.txt')));
  assert.ok(fs.existsSync(path.join(f.scratch, NEW, 'art', 'a.txt')));
});

test('rename runs before any store loads in both start modes', () => {
  const order = (text, ...marks) => {
    let at = -1;
    for (const mark of marks) { const next = text.indexOf(mark, at + 1); assert.ok(next > at, 'missing or out of order: ' + mark); at = next; }
  };
  const shell = source('main/mainShell.ts');
  order(shell, 'if (!app.requestSingleInstanceLock()) { setAllowQuit(true); app.quit(); return; }', 'applyQueuedRenames(', 'new PersistStore()', 'createHostSupervisor({');
  const slack = source('main/mainSlack.ts');
  const install = slack.slice(slack.indexOf('export function installSlack('));
  order(install, 'app.requestSingleInstanceLock()', 'if (!gotInstanceLock) {', 'app.quit();', '} else {', 'applyQueuedRenames(');
  assert.match(install, /!inHiveHost[^\n]*applyQueuedRenames\(/, 'the hive host is started after the shell has already done it');
  for (const file of fs.readdirSync(path.join(SRC, 'main')).filter((n) => n.endsWith('.ts') && !['mainShell.ts', 'mainSlack.ts', 'agentRename.ts'].includes(n))) {
    assert.ok(!source('main/' + file).includes('applyQueuedRenames('), file);
  }
});
