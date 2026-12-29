/** The Boss's floor tool: the compact roster and open cards summary. */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { readRestartPending, restartPendingLines } from './restartPending';
import { readMergeOnly } from './mergeOnly';
import { mergeOnlyLines } from '../shared/mergeOnly';
import { fleetLimitHold, stalledAgents } from './standupGate';
import { cardColumnsOf, computeWaitingOn, waitLabel } from '../shared/waitingOn';
import { liveTimings } from './timings';
import { readProjectFocus } from './projectFocus';
import { readProjectSwitches } from './projectSwitches';
import { cardHeldOff, projectSwitchLines } from '../shared/projectSwitches';

export interface FloorOptions {
  hiveRoot?: string;
}

export interface FloorResult {
  ok: boolean;
  summary: string;
  rosterCount: number;
  openCardCount: number;
  error?: string;
}

/** A board this small is listed card by card; a bigger one is summarised by column with only doing and blocked cards named. */
const FLOOR_LIST_ALL_MAX = 30;
const FLOOR_LIST_CAP = 60;

export function floorSummary(opts: FloorOptions): FloorResult {
  const hiveRoot = opts.hiveRoot || process.env.HIVE_ROOT || '';
  let fleetAgents: Array<Record<string, unknown>> = [];
  let regAgents: Record<string, Record<string, unknown>> = {};
  let allTasks: Array<Record<string, unknown>> = [];
  let openTasks: Array<Record<string, unknown>> = [];

  const fleetPath = path.join(hiveRoot, 'fleet.json');
  if (fs.existsSync(fleetPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(fleetPath, 'utf8'));
      if (Array.isArray(parsed.agents)) fleetAgents = parsed.agents;
    } catch { /* unreadable */ }
  }

  const regPath = path.join(hiveRoot, 'registry.json');
  if (fs.existsSync(regPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(regPath, 'utf8'));
      if (parsed.agents && typeof parsed.agents === 'object') regAgents = parsed.agents;
    } catch { /* unreadable */ }
  }

  const tasksPath = path.join(hiveRoot, 'tasks.json');
  if (fs.existsSync(tasksPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(tasksPath, 'utf8'));
      if (Array.isArray(parsed.tasks)) {
        allTasks = parsed.tasks.filter((t: any) => t && typeof t === 'object');
        openTasks = allTasks.filter((t: any) => t.status !== 'done' && t.status !== 'closed');
      }
    } catch { /* unreadable */ }
  }

  const switches = readProjectSwitches(hiveRoot);
  const stalled = stalledAgents({ agents: fleetAgents }, { tasks: openTasks }, liveTimings().stallAfterMs / 1000, Date.now(), (c) => cardHeldOff(c, switches, () => allTasks));
  const banner = [...restartPendingLines(readRestartPending(hiveRoot)), ...mergeOnlyLines(!!hiveRoot && readMergeOnly(hiveRoot)), ...projectSwitchLines(switches)];
  const focus = hiveRoot ? readProjectFocus(hiveRoot) : null;
  const focusLine = focus ? [`FOCUS: ${focus} (the pool starts its cards first; prefer them when you dispatch)`, ''] : [];
  const lines: string[] = [...banner, ...(banner.length ? [''] : []), ...focusLine, 'ROSTER:'];
  if (fleetAgents.length > 0) {
    for (const a of fleetAgents) {
      const id = String(a.id ?? '');
      const name = String(a.name ?? regAgents[id]?.name ?? id);
      const role = String(a.role ?? regAgents[id]?.role ?? 'agent');
      const state = a.dormant ? 'dormant' : a.hasProcess === false ? 'no process' : String(a.status ?? 'active');
      const model = a.model ? String(a.model) : '';
      const breaker = a.breaker ? `breaker: ${a.breaker}` : '';
      const inbox = a.inboxBacklog !== undefined ? `inbox: ${a.inboxBacklog}` : '';
      const stallCard = stalled.get(id);
      const stall = stallCard ? `STALLED on ${stallCard} (restart_agent)` : '';
      const jail = a.jailRefused && typeof a.jailRefused === 'object' ? `DOWN: sandbox refused spawn: ${String((a.jailRefused as { error?: unknown }).error)}` : '';
      const held = fleetLimitHold(a, Date.now()) ?? '';
      const details = [state, model, breaker, inbox, stall, held, jail].filter(Boolean).join(' | ');
      lines.push(`- ${name} [${id}] (${role}) | ${details}`);
    }
  } else {
    for (const [id, a] of Object.entries(regAgents)) {
      lines.push(`- ${a.name ?? id} [${id}] (${a.role ?? 'agent'}) | ${a.dormant ? 'dormant' : 'active'}`);
    }
  }

  lines.push('', `OPEN CARDS (${openTasks.length}):`);
  const columnOf = cardColumnsOf(allTasks);
  const counts: Record<string, number> = {};
  const cardLines: Array<{ column: string; marked: boolean; line: string }> = [];
  for (const t of openTasks) {
    const id = String(t.id ?? '');
    const column = columnOf(t);
    counts[column] = (counts[column] ?? 0) + 1;
    let status: string = column;
    if (column === 'blocked') {
      const waits = computeWaitingOn(t, allTasks);
      status = waits.length === 0 ? 'blocked, no wait' : `blocked on ${waits.slice(0, 3).map(waitLabel).join(', ')}${waits.length > 3 ? `, +${waits.length - 3}` : ''}`;
    }
    const project = String(t.project ?? 'NoProject');
    const assignee = String(t.assignee || (t.assignment === 'pool' ? 'Pool' : 'unassigned'));
    const title = String(t.title ?? '');
    const blocks = column !== 'done' && typeof t.blocksMergesOf === 'string' ? t.blocksMergesOf : '';
    cardLines.push({ column, marked: !!blocks, line: `- [${id}] ${status} (${assignee}) [${project}]${blocks ? ` (blocks ${blocks} merges)` : ''} ${title}` });
  }
  if (cardLines.length <= FLOOR_LIST_ALL_MAX) {
    for (const c of cardLines) lines.push(c.line);
  } else {
    lines.push(`By column: ${Object.entries(counts).map(([k, n]) => `${n} ${k}`).join(', ')}. Listed: merge-blocking, doing and blocked cards only (read a card with hive-card).`);
    const shown = [...cardLines.filter((c) => c.marked), ...cardLines.filter((c) => !c.marked && (c.column === 'doing' || c.column === 'blocked'))];
    for (const c of shown.slice(0, FLOOR_LIST_CAP)) lines.push(c.line);
    if (shown.length > FLOOR_LIST_CAP) lines.push(`... ${shown.length - FLOOR_LIST_CAP} more of these cards not listed`);
  }

  return {
    ok: true,
    summary: lines.join('\n'),
    rosterCount: fleetAgents.length || Object.keys(regAgents).length,
    openCardCount: openTasks.length
  };
}
