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

const BULBA = { kinds: ['code', 'research'], projects: ['PokeCamp', 'WWR'], needs: ['unity', 'network'] };

async function hiveWithSink(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-pool-enroll-'));
  t.after(() => rmTree(home));
  const hive = new HiveManager(() => home, () => true);
  const workers = { bulbasaur: { ...BULBA } };
  hive.setPoolEnrollSink((id, role) => {
    const entry = enrollmentFor(id, role, workers, hive.registry().agents);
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

test('the Spawn form sends directAssignOnly on both the PTY and the SDK path', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src/renderer/src/components/AddAgentModal.tsx'), 'utf8');
  assert.match(src, /\.\.\.\(directAssignOnly \? \{ directAssignOnly: true \} : \{\}\)/);
  assert.equal(src.match(/\.\.\.\(directAssignOnly \? \{ directAssignOnly: true \} : \{\}\)/g).length, 2);
  assert.match(src, /setDirectAssignOnly\(e\.target\.checked\)/);
});
