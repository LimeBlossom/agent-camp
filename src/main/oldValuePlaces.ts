import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { SweepPlaces } from './oldValueSweep';
import { campRepo, hiveScratchRoot, obsidianVaults } from './workspacePaths';

/** Where this Camp keeps its live state, for the old value search. The vault is a registered repo with an .obsidian folder. */
export function oldValuePlaces(harnessHome: string, userData: string): SweepPlaces {
  let registered: string[] = [];
  try { registered = (JSON.parse(readFileSync(join(userData, 'config.json'), 'utf8')) as { registeredRepos?: string[] }).registeredRepos ?? []; } catch { /* no vault is known */ }
  const vault = obsidianVaults(Array.isArray(registered) ? registered : [])[0];
  return { harnessHome, home: homedir(), userData, scratchRoot: hiveScratchRoot(), campRepo: campRepo(join(harnessHome, 'hive')), ...(vault ? { vault } : {}) };
}
