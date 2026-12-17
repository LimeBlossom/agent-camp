// HiveManager: a test the gate excused as flaky goes to the pool as a deflake card.
import * as os from 'node:os';
import type { HiveManager } from './hive';
import type { HiveTask } from './hiveTypes';

export const DEFLAKE_TITLE_PREFIX = 'Deflake ';
export const DEFLAKE_PRIORITY = 'high';
/** More excused files than this in one gate run is machine load, not a set of separate races. */
export const GATE_LOAD_FLAKE_LIMIT = 3;
/** This many file-level reds (a timeout or crash, no assertion) in one gate run are load too. */
export const GATE_LOAD_FILE_LEVEL_MIN = 2;

function deflakeTitle(file: string): string { return `${DEFLAKE_TITLE_PREFIX}${file}`; }

function deflakeBrief(file: string): string {
  return [
    `The Camp merge gate failed ${file}, then passed it on a rerun of the same commit, so it excused it as flaky. Every gate run now pays a rerun for this file, and a second red under load sends a whole batch into a bisect for a culprit that is not there.`,
    '',
    'Make the test deterministic: find what it races (wall-clock time, a sleep, process scheduling, a shared temp path, a port, another test file) and remove that dependence. A longer timeout, a retry or a wider tolerance is not a fix.',
    '',
    'Flaky tests seen by the gate (test, first seen, merge card):'
  ].join('\n');
}

function evidenceLine(test: string, mergeCardId: string | null): string {
  return `- ${test} (${new Date().toISOString()}, ${mergeCardId ?? 'no card'})`;
}

/** Logs a gate flake and files or extends the one open deflake card for its file. */
export function suiteFlakeSeen(this: HiveManager, mergeCardId: string | null, rawFlake: { file: string; test: string; gateFlakes?: number; gateFileLevelOnly?: boolean; gateIndex?: number; gateFiles?: string[] }): void {
  const { gateFlakes = 1, gateFileLevelOnly = false, gateIndex = 0, gateFiles = [], ...flake } = rawFlake;
  this.appendLog({ kind: 'suite-flake', cardId: mergeCardId, ...flake });
  if (!flake.file) return;
  if (gateFlakes > GATE_LOAD_FLAKE_LIMIT || (gateFileLevelOnly && gateFlakes >= GATE_LOAD_FILE_LEVEL_MIN)) {
    // One gate-load row per gate run, written by its first flake; no per-file deflake cards.
    if (gateIndex === 0) this.appendLog({ kind: 'gate-load', cardId: mergeCardId, flakes: gateFlakes, fileLevelOnly: gateFileLevelOnly, files: gateFiles, load1: os.loadavg()[0], cpus: os.cpus().length });
    return;
  }
  const title = deflakeTitle(flake.file);
  const ledger = (this.readLedger() ?? []) as HiveTask[];
  const open = ledger.find((t) => !!t && t.status !== 'done' && t.title === title);
  if (open) {
    const description = String(open.description ?? '');
    if (description.split('\n').some((l) => l.startsWith(`- ${flake.test} (`))) return;
    if (this.patchTask(open.id, { description: `${description.replace(/\s+$/, '')}\n${evidenceLine(flake.test, mergeCardId)}` } as Partial<Omit<HiveTask, 'id'>>)) {
      this.appendLog({ kind: 'deflake-card-extended', id: open.id, file: flake.file, test: flake.test });
    }
    return;
  }
  const slug = flake.file.replace(/^.*\//, '').replace(/\.test\.c?[jt]s$/, '').replace(/[^a-zA-Z0-9-]+/g, '-');
  const id = `deflake-${slug}-${Date.now().toString(36)}`;
  const card = { id, title, description: `${deflakeBrief(flake.file)}\n${evidenceLine(flake.test, mergeCardId)}`, assignment: 'pool', project: 'PokeCamp', status: 'todo', dependsOn: [], priority: DEFLAKE_PRIORITY, tests: false, createdAt: new Date().toISOString() } as HiveTask;
  if (this.addTask(card)) this.appendLog({ kind: 'deflake-card-filed', id, file: flake.file, test: flake.test });
}
