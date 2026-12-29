'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const rmTree = require('../test-support/rm-tree.cjs');

const { HiveManager } = loadTs('src/main/hive.ts');
const { enrollmentFor, notInPool, directAssignMeta } = loadTs('src/main/poolEnroll.ts');
const { diagnosePoolNoProposal } = loadTs('src/main/poolAssignment.ts');
const { parsePoolRoles, poolRoleNotice } = loadTs('src/shared/poolRoles.ts');

const BULBA = { kinds: ['code', 'research'], projects: ['PokeCamp', 'WWR'], needs: ['unity', 'network'] };

const CAMP_DEV = { kinds: ['code'], projects: ['PokeCamp'], needs: ['network'] };

async function hiveWithSink(t, roleSetting) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-pool-enroll-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home, () => true);
  const workers = { bulbasaur: { ...BULBA } };
  hive.setPoolEnrollSink((id, role) => {
    const entry = enrollmentFor(id, role, workers, hive.registry().agents, parsePoolRoles(roleSetting).roles);
    if (entry) workers[id] = entry;
  });
  await hive.ensureAgent({ id: 'god-1', name: 'Oak', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'bulbasaur', name: 'Bulbasaur', provider: 'claude', cwd: home, role: 'Software Developer' });
  return { hive, home, workers };
}

test('spawning a Software Developer enrolls it with its peer entry and leaves existing entries alone', async (t) => {
  const { hive, home, workers } = await hiveWithSink(t);
  const before = JSON.stringify(workers.bulbasaur);
  await hive.ensureAgent({ id: 'tepig', name: 'Tepig', provider: 'claude', cwd: home, role: 'Software Developer' });
  assert.deepEqual(workers.tepig, BULBA);
  assert.notEqual(workers.tepig.projects, workers.bulbasaur.projects);
  assert.equal(JSON.stringify(workers.bulbasaur), before);
});

test('a direct-assign-only spawn, a non-pool role and a respawn are not enrolled', async (t) => {
  const { hive, home, workers } = await hiveWithSink(t);
  await hive.ensureAgent({ id: 'direct', name: 'D', provider: 'claude', cwd: home, role: 'Software Developer', directAssignOnly: true });
  await hive.ensureAgent({ id: 'rev', name: 'R', provider: 'claude', cwd: home, role: 'Code Reviewer' });
  assert.equal(workers.direct, undefined);
  assert.equal(workers.rev, undefined);
  delete workers.bulbasaur;
  await hive.ensureAgent({ id: 'bulbasaur', name: 'Bulbasaur', provider: 'claude', cwd: home, role: 'Software Developer' });
  assert.equal(workers.bulbasaur, undefined);
});

test('a registry agent missing from config shows as notInPool in the stall reason', () => {
  const agents = { oak: { isGod: true }, tepig: { role: 'Software Developer' }, old: { archived: true }, bulbasaur: {}, rv: { role: 'Code Reviewer' }, rv2: { role: ' code reviewer ' }, dir: { role: 'Software Developer', directAssignOnly: true } };
  const missing = notInPool(agents, { bulbasaur: BULBA }, 'oak');
  assert.deepEqual(missing, ['tepig']);
  const card = { id: '1', title: 'c', status: 'todo', dependsOn: [], priority: 'high', createdAt: '2026-12-08T00:00:00Z', project: 'PokeCamp', assignment: 'pool', kind: 'code' };
  const worker = { id: 'bulbasaur', dormant: false, restorable: true, live: true, idle: false, ...BULBA };
  const diag = diagnosePoolNoProposal([card], { workers: [worker], notInPool: missing });
  assert.match(diag.reason, /tepig:notInPool/);
});

test('a directAssignOnly agent is not reported notInPool', () => {
  const agents = { oak: { isGod: true }, tepig: { role: 'Software Developer', directAssignOnly: true }, rev: { role: 'Software Developer' } };
  assert.deepEqual(notInPool(agents, {}, 'oak'), ['rev']);
});

test('an SDK-created worker with the direct-assign flag is not enrolled; an unflagged one is', async (t) => {
  const { hive, home, workers } = await hiveWithSink(t);
  await hive.ensureAgent({ id: 'sdk-a', name: 'A', provider: 'claude', cwd: home, role: 'Software Developer', ...directAssignMeta(true) });
  await hive.ensureAgent({ id: 'sdk-b', name: 'B', provider: 'claude', cwd: home, role: 'Software Developer', ...directAssignMeta('yes') });
  assert.equal(workers['sdk-a'], undefined);
  assert.deepEqual(workers['sdk-b'], BULBA);
});

test('a Poke Camp Developer named in config.json gets its own entry, never a copy of a WWR worker', async (t) => {
  const { hive, home, workers } = await hiveWithSink(t, { 'Poke Camp Developer': CAMP_DEV });
  await hive.ensureAgent({ id: 'totodile', name: 'Totodile', provider: 'claude', cwd: home, role: 'Poke Camp Developer' });
  assert.deepEqual(workers.totodile, CAMP_DEV);
  assert.deepEqual(workers.bulbasaur, BULBA);
  await hive.ensureAgent({ id: 'direct', name: 'D', provider: 'claude', cwd: home, role: 'Poke Camp Developer', directAssignOnly: true });
  assert.equal(workers.direct, undefined);
});

test('an agent already listed keeps its entry', () => {
  const workers = { totodile: { ...BULBA } };
  assert.equal(enrollmentFor('totodile', 'Poke Camp Developer', workers, {}, parsePoolRoles(undefined).roles), null);
  assert.deepEqual(workers.totodile, BULBA);
});

test('a role added in config.json enrolls with its entry, and the default roles stay', async (t) => {
  const entry = { kinds: ['research'], projects: ['Vault'] };
  const { hive, home, workers } = await hiveWithSink(t, { 'Vault Keeper': entry });
  await hive.ensureAgent({ id: 'keeper', name: 'K', provider: 'claude', cwd: home, role: 'vault keeper' });
  await hive.ensureAgent({ id: 'tepig', name: 'Tepig', provider: 'claude', cwd: home, role: 'Software Developer' });
  assert.deepEqual(workers.keeper, entry);
  assert.deepEqual(workers.tepig, BULBA);
});

test('null takes a default role out of the pool', () => {
  assert.equal(parsePoolRoles({ 'Research Assistant': null }).roles.get('Research Assistant'), undefined);
});

test('a bad role setting is named and ignored, and a default role keeps its default', () => {
  const badValues = [
    'copy', 7, [], {},
    { kinds: ['coding'], projects: ['PokeCamp'] },
    { kinds: [], projects: ['PokeCamp'] },
    { kinds: ['code'], projects: [] },
    { kinds: ['code'], projects: 'PokeCamp' },
    { kinds: ['code'], projects: [' '] },
    { kinds: ['code'], projects: ['PokeCamp'], needs: ['internet'] },
    { kinds: ['code'], projects: ['PokeCamp'], needs: null }
  ];
  for (const value of badValues) {
    const { roles, bad } = parsePoolRoles({ 'Poke Camp Developer': value, Painter: value });
    assert.equal(bad.length, 2, JSON.stringify(value));
    assert.match(bad[0], /Poke Camp Developer/);
    assert.equal(roles.get('Poke Camp Developer'), undefined);
    assert.equal(roles.get('Software Developer'), 'peer');
    assert.equal(roles.get('Painter'), undefined);
  }
  for (const raw of [[], 'x', 3]) {
    const { roles, bad } = parsePoolRoles(raw);
    assert.equal(bad.length, 1);
    assert.equal(roles.get('Poke Camp Developer'), undefined);
    assert.equal(roles.get('Software Developer'), 'peer');
  }
});

test('the notice names an unlisted role and is silent for a listed or direct-assign-only agent', () => {
  assert.deepEqual(poolRoleNotice(' Level Designer ', false, undefined), { role: 'Level Designer', bad: [] });
  assert.deepEqual(poolRoleNotice('', false, undefined), { role: 'agent', bad: [] });
  assert.deepEqual(poolRoleNotice('Level Designer', true, undefined), { bad: [] });
  assert.deepEqual(poolRoleNotice('poke camp developer', false, { 'Poke Camp Developer': CAMP_DEV }), { bad: [] });
  assert.deepEqual(poolRoleNotice('Level Designer', false, { 'Level Designer': CAMP_DEV }), { bad: [] });
  const broken = poolRoleNotice('Level Designer', false, { 'Level Designer': { kinds: ['code'] } });
  assert.equal(broken.role, 'Level Designer');
  assert.match(broken.bad[0], /projects/);
});

test('the Spawn form renders the pool notice it is given, and nothing when there is none', () => {
  const React = require('react');
  const ReactDOMServer = require('react-dom/server');
  const ts = require('typescript');
  const filePath = path.join(__dirname, '..', 'src/renderer/src/components/PoolRoleNotice.tsx');
  const out = ts.transpileModule(fs.readFileSync(filePath, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React, esModuleInterop: true }
  });
  const mod = { exports: {} };
  new Function('require', 'module', 'exports', 'React', out.outputText)((id) => (id === 'react' ? React : require(id)), mod, mod.exports, React);
  const { PoolRoleNotice } = mod.exports;
  const tr = (key, vars) => `${key}|${vars?.role ?? vars?.detail ?? ''}`;
  const html = (notice) => ReactDOMServer.renderToStaticMarkup(React.createElement(PoolRoleNotice, { notice, tr }));
  assert.equal(html({ bad: [] }), '');
  assert.equal(html(poolRoleNotice('Poke Camp Developer', false, { 'Poke Camp Developer': CAMP_DEV })), '');
  assert.match(html(poolRoleNotice('Level Designer', false, undefined)), /addAgent\.poolRoleMissing\|Level Designer/);
  assert.match(html({ bad: ['roles entry is bad'] }), /addAgent\.poolRoleBad\|roles entry is bad/);
});

const { poolEnrollPlan } = loadTs('src/main/poolEnroll.ts');

test('a new Poke Camp Developer joins with its own entry, and no worker entry changes', () => {
  const workers = { wwr: BULBA };
  const plan = poolEnrollPlan('poke-1', 'Poke Camp Developer', { workers, roles: { 'Poke Camp Developer': CAMP_DEV } }, {});
  assert.deepEqual(plan.workers['poke-1'], CAMP_DEV);
  assert.deepEqual(plan.workers.wwr, BULBA);
  assert.equal(plan.notice, undefined);
});

test('a role with no entry gets no pool entry and a notice naming it', () => {
  const plan = poolEnrollPlan('ld-1', 'Level Designer', { workers: { wwr: BULBA } }, {});
  assert.equal(plan.workers, undefined);
  assert.match(plan.notice, /Level Designer/);
});

test('a spawned worker, a Code Reviewer, and a listed agent get no notice', () => {
  assert.equal(poolEnrollPlan('w-1', 'worker', {}, {}, true).notice, undefined);
  assert.equal(poolEnrollPlan('r-1', 'Code Reviewer', {}, {}).notice, undefined);
  const listed = poolEnrollPlan('ld-1', 'Level Designer', { roles: { 'Level Designer': CAMP_DEV }, workers: { 'ld-1': BULBA } }, {});
  assert.equal(listed.workers, undefined);
  assert.equal(listed.notice, undefined);
});

test('a config role setting enrolls its role, and a bad value enrolls nothing', () => {
  const configured = poolEnrollPlan('ld-1', 'Level Designer', { roles: { 'Level Designer': CAMP_DEV } }, {});
  assert.deepEqual(configured.workers['ld-1'], CAMP_DEV);
  const bad = poolEnrollPlan('p-1', 'Poke Camp Developer', { roles: { 'Poke Camp Developer': { kinds: ['nope'] } } }, {});
  assert.equal(bad.workers, undefined);
  assert.equal(bad.bad.length, 1);
});

test('Camp persists the enroll plan from its config.json setting', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src/main/mainPool.ts'), 'utf8');
  assert.match(src, /poolEnrollPlan\(id, role, poolAssignment, hive\.registry\(\)\.agents, quiet === true\)/);
  assert.match(src, /writeConfig\(\{ poolAssignment: \{ \.\.\.poolAssignment, workers: plan\.workers \} \}\)/);
  const hs = fs.readFileSync(path.join(__dirname, '..', 'src/main/hiveSetup.ts'), 'utf8');
  assert.match(hs, /poolEnrollSink\?\.\(meta\.id, role, meta\.spawnRequest === true\)/);
});

test('the Spawn form sends directAssignOnly on both the PTY and the SDK path', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src/renderer/src/components/AddAgentModal.tsx'), 'utf8');
  assert.match(src, /\.\.\.\(directAssignOnly \? \{ directAssignOnly: true \} : \{\}\)/);
  assert.equal(src.match(/\.\.\.\(directAssignOnly \? \{ directAssignOnly: true \} : \{\}\)/g).length, 2);
  assert.match(src, /setDirectAssignOnly\(e\.target\.checked\)/);
});

test('a Boss spawn-request worker with no cards is quiet, and a hand-made worker- agent is not', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-pool-quiet-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home, () => true);
  const seen = {};
  hive.setPoolEnrollSink((id, role, quiet) => { seen[id] = quiet; });
  await hive.ensureAgent({ id: 'god-1', name: 'Oak', provider: 'claude', cwd: home, isGod: true });
  await hive.ensureAgent({ id: 'worker-wwr-wizard-staff-r2', name: 'Wizard', provider: 'claude', cwd: home, role: 'worker', spawnRequest: true });
  await hive.ensureAgent({ id: 'worker-handmade', name: 'Hand', provider: 'claude', cwd: home, role: 'worker' });
  assert.equal(seen['worker-wwr-wizard-staff-r2'], true);
  assert.equal(seen['worker-handmade'], false);
});
