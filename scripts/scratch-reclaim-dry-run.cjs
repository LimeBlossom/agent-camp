#!/usr/bin/env node
'use strict';
// What the standup's scratch clean-up would remove, reclaim and hold, changing nothing.
//   node scripts/scratch-reclaim-dry-run.cjs [--hive DIR] [--config FILE] [--scratch DIR] [--json FILE]
// Defaults: the hive in ~/HarnessAgents, Camp's config.json, ~/.hive-scratch.
// Seconds per step, with the load average each began under, go to stderr.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// load-ts swaps HOME for a throwaway, so every real path is fixed before it loads.
const HOME = os.homedir();
const args = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? path.resolve(args[i + 1]) : dflt;
};
const hiveDir = opt('--hive', path.join(HOME, 'HarnessAgents', 'hive'));
const legacyProfile = path.join(HOME, '.config', 'munder-difflin'); // src/main/appIdentity.ts
const profile = fs.statSync(legacyProfile, { throwIfNoEntry: false })?.isDirectory() ? legacyProfile : path.join(HOME, '.config', 'Camp');
const configFile = opt('--config', path.join(profile, 'config.json'));
const scratch = opt('--scratch', process.env.MD_HIVE_SCRATCH_ROOT || path.join(HOME, '.hive-scratch'));
const jsonFile = opt('--json', null);

const loadTs = require('../test-support/load-ts.cjs');
const { scanLeftovers, formatLeftovers } = loadTs('src/main/leftovers.ts');
const { SCRATCH_SCAN_DEPTH, formatReclaim, reclaimUnityCaches, runReclaim, runScratchHolding, vaultCitedScratchPaths } = loadTs('src/main/scratchReclaim.ts');

const { scratchWaits } = loadTs('src/shared/scratchWaits.ts');

const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));

async function main() {
  const config = readJson(configFile);
  const registered = config.registeredRepos ?? [];
  const waits = scratchWaits(config.scratchCleanup);
  const registry = readJson(path.join(hiveDir, 'registry.json')).agents ?? {};
  const agentIds = Object.keys(registry);
  const agentNames = Object.values(registry).map((a) => a.name ?? '');
  const agents = Object.entries(registry).map(([id, a]) => ({ id, cwd: a.cwd }));
  const tasks = readJson(path.join(hiveDir, 'tasks.json')).tasks ?? [];
  let copiesSinceMs;
  try { copiesSinceMs = fs.statSync(hiveDir).birthtimeMs || undefined; } catch { /* lists every copy */ }

  const roots = [...registered, path.join(HOME, 'src'), { path: scratch, depth: SCRATCH_SCAN_DEPTH }];
  const steps = [];
  const at = (step) => { steps.push({ step, startMs: performance.now(), load1: os.loadavg()[0] }); };
  const log = () => { throw new Error('a dry run logged an action'); };

  // Same order as the standup (scanForStandup).
  at('reading vault citations');
  const cited = vaultCitedScratchPaths(registered.filter((r) => fs.existsSync(path.join(r, '.obsidian'))), scratch, agentIds);
  at('freeing Unity caches');
  const cachePass = await reclaimUnityCaches({ scratchRoot: scratch, hiveRoot: hiveDir, agents, cited, dryRun: true, nowMs: Date.now(), waits, log });
  const list = await scanLeftovers(roots, agentNames, { copiesSinceMs, tasks, agents, onPhase: at });
  const nowMs = Date.now();
  at('removing finished worktrees');
  const reclaim = await runReclaim(list, { scratchRoot: scratch, hiveRoot: hiveDir, agents, tasks, cited, dryRun: true, nowMs, waits, log });
  at('holding idle scratch');
  const holding = await runScratchHolding({ scratchRoot: scratch, hiveRoot: hiveDir, agentIds, agents, tasks, cited, dryRun: true, nowMs, log });
  at('end');
  for (const [i, s] of steps.slice(0, -1).entries()) {
    process.stderr.write(`${((steps[i + 1].startMs - s.startMs) / 1000).toFixed(1).padStart(8)} s  ${s.step} (load average ${s.load1.toFixed(0)})\n`);
  }

  // Nothing was deleted, so a checkout listed for removal still counts its caches in its own size.
  const leaving = new Set([...reclaim.removed, ...reclaim.archived].map((r) => r.path));
  const caches = { ...cachePass, caches: cachePass.caches.filter((c) => !leaving.has(c.path)) };
  if (jsonFile) fs.writeFileSync(jsonFile, `${JSON.stringify({ cited, caches, reclaim, holding }, null, 2)}\n`);
  const removed = new Set(reclaim.removed.map((r) => r.path));
  const out = [
    formatReclaim(reclaim, holding, HOME, caches) ?? 'Scratch clean-up: nothing to do.',
    formatLeftovers(list.filter((l) => !removed.has(l.path)), HOME, nowMs, waits.finishedMs)
  ].filter(Boolean);
  process.stdout.write(`${out.join('\n\n')}\n`);
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
