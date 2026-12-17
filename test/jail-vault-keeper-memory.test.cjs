'use strict';

// camp-claude-projects-memory-writable: the Vault Keeper may write ~/.claude/projects/*/memory;
// every other role keeps it read-only.

const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const loadTs = require('../test-support/load-ts.cjs');

const { jailPlan } = loadTs('src/main/agentJail.ts');
const { VAULT_KEEPER_ROLE } = loadTs('src/shared/vaultKeeperRole.ts');

function fixture() {
  const base = mkdtempSync(join(tmpdir(), 'jail-vk-'));
  const home = join(base, 'home');
  const hive = join(base, 'hive');
  const agentDir = join(hive, 'agents', 'a1');
  const scratchRoot = join(base, 'scratch');
  const project = join(base, 'proj');
  for (const d of [agentDir, join(scratchRoot, 'a1'), project, join(home, '.claude', 'hooks'), join(hive, 'bin')]) mkdirSync(d, { recursive: true });
  const mem = join(home, '.claude', 'projects', '-home-lime-Vault', 'memory');
  mkdirSync(mem, { recursive: true });
  writeFileSync(join(mem, 'MEMORY.md'), '# index');
  return { base, home, hive, agentDir, scratchRoot, project, mem };
}

function planFor(f, role) {
  return jailPlan({
    provider: 'claude', agentId: 'a1', home: f.home, agentDir: f.agentDir, hiveRoot: f.hive,
    scratchRoot: f.scratchRoot, cwd: f.project, extraWritable: [], runtimeDirs: [], mainTrees: [],
    ...(role ? { role } : {})
  });
}

test('the Vault Keeper mounts projects/*/memory writable', () => {
  const f = fixture();
  try {
    const r = planFor(f, VAULT_KEEPER_ROLE);
    assert.equal(r.ok, true, r.error);
    assert.ok(!r.plan.readOnly.includes(f.mem), 'memory dir not read-only');
    assert.ok(r.plan.writable.some((w) => f.mem === w || f.mem.startsWith(w + '/')), 'memory dir is under a writable bind');
  } finally { rmSync(f.base, { recursive: true, force: true }); }
});

test('a Software Developer and an unnamed role keep it read-only', () => {
  const f = fixture();
  try {
    for (const role of ['Software Developer', undefined]) {
      const r = planFor(f, role);
      assert.equal(r.ok, true, r.error);
      assert.ok(r.plan.readOnly.includes(f.mem), String(role));
    }
  } finally { rmSync(f.base, { recursive: true, force: true }); }
});
