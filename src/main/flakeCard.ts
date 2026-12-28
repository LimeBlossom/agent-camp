// HiveManager: a test the gate excused as flaky goes to the pool as a deflake card.
import * as os from 'node:os';
import type { HiveManager } from './hive';
import type { HiveTask } from './hiveTypes';
import { type BugOrigin, cardInfoFrom, lookupOrigin, mergeLinksOf } from './bugOrigin';
import { matchingLines } from './jsonlFollow';
import { join, resolve } from 'node:path';
import { projectEntries } from './projects';

import { DEFLAKE_TITLE_PREFIX } from '../shared/cardSteps';
export { DEFLAKE_TITLE_PREFIX };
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
    'Make the test deterministic: find what it races (wall-clock time, a sleep, process scheduling, a shared temp path, a port, another test file) and remove that dependence. Wait on the state you assert with until() from test-support/wait.cjs, not on a timer, and lower the file entry in test-support/fixed-sleep-allowlist.json. A longer timeout, a retry or a wider tolerance is not a fix.',
    '',
    'Flaky tests seen by the gate (test, first seen, merge card):'
  ].join('\n');
}

/** Card 601: the steps and brief of a card that fixes a red or flaky test. The design review reads the brief, so the
 *  table's shape is asked for there. */
export const ROOT_CAUSE_STEPS = [{ title: 'root cause', kind: 'design' }, { title: 'fix', kind: 'code' }] as const;
export function rootCauseBrief(intro: string, tests: readonly string[]): string {
  return [
    intro, '',
    'Step 1 is the root cause. Its design table has one row per failing test: State = the test and its cause; Path = the cause class (test-only | product design | environment) and the class-level fix; Test = the test that proves the class is closed. Camp reviews the table before any fix.',
    'The table also needs an origin row: State = origin; Path = the full sha of the commit on the target that introduced the cause (git log and git blame on the files the failing tests name show it), or "pre-existing/unknown: <reason>" when no commit did; Test = the row\'s test. Never block on it: an unknown origin with a reason is a complete answer.',
    'A product design cause (a shared mutable global, hidden input, order or time coupling, an ambient singleton) is fixed in the design, or carried by a follow-up card filed with fileFollowUp. A test-only reset or retry around a design cause is a blocking finding.',
    ...(tests.length ? ['', 'Failing tests:', ...tests.map((t) => `- ${t}`)] : [])
  ].join('\n');
}

function evidenceLine(test: string, mergeCardId: string | null, message?: string): string {
  return `- ${test} (${new Date().toISOString()}, ${mergeCardId ?? 'no card'})${message ? `: ${message}` : ''}`;
}

/** What follows `- <test> (` on that test's own evidence line. The date keeps test `a` off the line of test `a (b)`. */
const EVIDENCE_TAIL = /^(\d{4}-\d\d-\d\dT[\d:.]+Z, [^)]*\))(?:: (.*))?$/;

/** The description with this sighting on the test's one line, or undefined when it says nothing new. */
function withSighting(description: string, test: string, mergeCardId: string | null, message?: string): string | undefined {
  const lines = description.replace(/\s+$/, '').split('\n');
  const prefix = `- ${test} (`;
  const at = lines.findIndex((l) => l.startsWith(prefix) && EVIDENCE_TAIL.test(l.slice(prefix.length)));
  if (at < 0) return [...lines, evidenceLine(test, mergeCardId, message)].join('\n');
  const [, firstSeen, shown] = EVIDENCE_TAIL.exec(lines[at].slice(prefix.length)) as RegExpExecArray;
  if (!message || shown === message) return undefined;
  // The list is headed "first seen": the date and merge card stay, only the message is the newest.
  lines[at] = `${prefix}${firstSeen}: ${message}`;
  return lines.join('\n');
}

export interface MachineLoad { load1: number; cpus: number }
const machineLoad = (): MachineLoad => ({ load1: os.loadavg()[0], cpus: os.cpus().length });

/** Logs a gate flake and files or extends the one open deflake card for its file. */
export function suiteFlakeSeen(this: HiveManager, mergeCardId: string | null, rawFlake: { file: string; test: string; message?: string; timeout?: boolean; /** The load when the file timed out. */ load?: MachineLoad; gateFlakes?: number; gateFileLevelOnly?: boolean; gateIndex?: number; gateFiles?: string[] }, where: { repo?: string; target?: string } | undefined, machine: () => MachineLoad = machineLoad): void {
  const { gateFlakes = 1, gateFileLevelOnly = false, gateIndex = 0, gateFiles = [], ...flake } = rawFlake;
  this.appendLog({ kind: 'suite-flake', cardId: mergeCardId, ...flake });
  if (!flake.file) return;
  if (gateFlakes > GATE_LOAD_FLAKE_LIMIT || (gateFileLevelOnly && gateFlakes >= GATE_LOAD_FILE_LEVEL_MIN)) {
    // One gate-load row per gate run, written by its first flake; no per-file deflake cards.
    if (gateIndex === 0) this.appendLog({ kind: 'gate-load', cardId: mergeCardId, flakes: gateFlakes, fileLevelOnly: gateFileLevelOnly, files: gateFiles, ...machine() });
    return;
  }
  // A whole file past the time limit on an overloaded machine is the machine's: no test edit fixes it, so no card.
  // The load is the one read when the file timed out: by now the overload may be over, or a new one begun.
  const load = flake.timeout ? flake.load : undefined;
  if (load && load.load1 > load.cpus) {
    this.appendLog({ kind: 'gate-load', cardId: mergeCardId, flakes: gateFlakes, fileLevelOnly: gateFileLevelOnly, files: [flake.file], ...load });
    return;
  }
  const title = deflakeTitle(flake.file);
  const ledger = (this.readLedger() ?? []) as HiveTask[];
  const open = ledger.find((t) => !!t && t.status !== 'done' && t.title === title);
  if (open) {
    const description = withSighting(String(open.description ?? ''), flake.test, mergeCardId, flake.message);
    if (description === undefined) return;
    if (this.patchTask(open.id, { description } as Partial<Omit<HiveTask, 'id'>>)) {
      this.appendLog({ kind: 'deflake-card-extended', id: open.id, file: flake.file, test: flake.test });
    }
    return;
  }
  const slug = flake.file.replace(/^.*\//, '').replace(/\.test\.c?[jt]s$/, '').replace(/[^a-zA-Z0-9-]+/g, '-');
  const id = `deflake-${slug}-${Date.now().toString(36)}`;
  const card = { id, title, description: `${deflakeBrief(flake.file)}\n${evidenceLine(flake.test, mergeCardId, flake.message)}`, brief: rootCauseBrief(deflakeBrief(flake.file), [flake.test]), steps: [...ROOT_CAUSE_STEPS].map((x) => ({ ...x })), bugOrigin: originFor(this, ledger, flake.file, where, mergeCardId), assignment: 'pool', project: fixProject(this, where), status: 'todo', dependsOn: [], priority: DEFLAKE_PRIORITY, tests: false, createdAt: new Date().toISOString() } as HiveTask;
  if (this.addTask(card)) this.appendLog({ kind: 'deflake-card-filed', id, file: flake.file, test: flake.test });
}

const overlaps = (a: readonly string[], b: readonly string[]): boolean => a.some((t) => b.includes(t));

/** Card 601: a gate declined a card on known red tests. File (or reuse the open) fix card that starts with a root cause
 *  step and make the declined card wait on it. No named tests files nothing. */
export function fileKnownRedFixCard(this: HiveManager, declinedId: string, failingRaw: readonly string[], where?: { repo?: string; target?: string }): string | null {
  const failing = [...new Set(failingRaw.filter((f) => f.length > 0))];
  if (!failing.length) return null;
  const ledger = (this.readLedger() ?? []) as HiveTask[];
  const declined = ledger.find((t) => !!t && t.id === declinedId);
  if (!declined) return null;
  const open = ledger.find((t) => !!t && t.id !== declinedId && t.status !== 'done' && overlaps(((t as HiveTask & { knownRedTests?: string[] }).knownRedTests ?? []), failing));
  let fixId = open?.id ?? null;
  if (!fixId) {
    const base = `fix-red-${Date.now().toString(36)}`;
    fixId = base;
    for (let n = 2; ledger.some((t) => !!t && t.id === fixId); n++) fixId = `${base}-${n}`;
    const intro = `The Camp merge gate declined ${declinedId} on tests that are red: no merge passes with known red tests. Find why they fail before fixing them.`;
    const card = { id: fixId, title: `Fix red tests: ${failing[0].slice(0, 80)}${failing.length > 1 ? ` (+${failing.length - 1})` : ''}`, description: intro, brief: rootCauseBrief(intro, failing), steps: [...ROOT_CAUSE_STEPS].map((x) => ({ ...x })), bugOrigin: { ...originFor(this, ledger, failing[0].split(': ')[0], where, declinedId), declinedCard: declinedId }, knownRedTests: failing, assignment: 'pool', project: fixProject(this, where), status: 'todo', dependsOn: [], priority: DEFLAKE_PRIORITY, tests: false, createdAt: new Date().toISOString() } as unknown as HiveTask;
    if (!this.addTask(card)) return null;
    this.appendLog({ kind: 'known-red-card-filed', id: fixId, declined: declinedId, failing });
  }
  // An open card that names only some of these tests takes the rest, so overlapping declines share one card.
  const named = ((open as (HiveTask & { knownRedTests?: string[] }) | undefined)?.knownRedTests ?? []);
  if (open && failing.some((t) => !named.includes(t))) this.patchTask(open.id, { knownRedTests: [...new Set([...named, ...failing])] } as unknown as Partial<Omit<HiveTask, 'id'>>);
  const deps = Array.isArray(declined.dependsOn) ? declined.dependsOn : [];
  if (!deps.includes(fixId)) this.patchTask(declinedId, { dependsOn: [...deps, fixId] } as Partial<Omit<HiveTask, 'id'>>);
  return fixId;
}

/** The project whose suite went red: a red test is fixed in its own repo. Camp's gate has no `suite` entry. */
function fixProject(h: HiveManager, where?: { repo?: string }): string {
  const root = h.root();
  const repo = where?.repo ? resolve(where.repo) : undefined;
  const own = root && repo ? projectEntries(root).find((e) => !!e.suite && !!e.repo && resolve(e.repo) === repo) : undefined;
  return own?.name ?? 'PokeCamp';
}

/** The model-pick rows cardInfoFrom looks through, the queued ones last. A row landing mid-read can appear twice, which its last-match search ignores. */
function modelPickText(h: HiveManager): string {
  const root = h.root();
  if (!root) return '';
  const path = join(root, 'log.jsonl');
  const queued = h.appends.unwritten(path);
  return [...matchingLines(path, ['"kind":"model-pick"']), queued].join('\n');
}

/** Card 615: the origin a new fix card is filed with. Never throws: a failed lookup is unknown with its reason. */
function originFor(h: HiveManager, ledger: readonly HiveTask[], testFile: string, where?: { repo?: string; target?: string }, mergeCardId?: string | null): BugOrigin {
  try {
    const src = where?.repo && where.target ? { repo: where.repo, target: where.target } : h.originSource(mergeCardId ?? undefined);
    return lookupOrigin({ repo: src.repo, target: src.target, testFile, links: mergeLinksOf(ledger), cardInfo: cardInfoFrom(ledger, modelPickText(h)) });
  } catch (e) {
    return { candidates: [], unknown: `no origin source: ${e instanceof Error ? e.message : String(e)}`.slice(0, 200) };
  }
}

/** The repo and target a fix card's origin is searched in when the caller has none: the filing merge card's newest
 *  link. Never another card's link, which can name another project's repo. */
export function originSource(this: HiveManager, cardId?: string): { repo: string; target: string } {
  const ledger = (this.readLedger() ?? []) as HiveTask[];
  const own = cardId ? mergeLinksOf(ledger.filter((c) => !!c && c.id === cardId)) : [];
  const link = own[own.length - 1];
  if (!link) throw new Error('the gate named no repo and the merge card has no merge link');
  return { repo: link.repo, target: link.target };
}
