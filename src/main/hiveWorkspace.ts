/**
 * The agent workspace, capability and broker lookups for the hive (moved out of hiveSetup.ts to keep it under the line ceiling; no behavior change).
 */
import { type AgentMcp, cleanAgentMcp, enabledAgentMcp } from '../shared/agentMcp';
import { CARD_NEEDS, type CardNeed, cardNeedsOf } from '../shared/cardNeeds';
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { existsSync, mkdirSync } from 'node:fs';
import { cleanExtraDirs, extraDirsOf } from '../shared/workspace';
import { expandTilde } from './fs';
import { renamedId } from '../shared/agentRenameId';
import { noteIdentities } from './agentIdentities';
import { renameHold } from './agentRenameFiles';
import { dropRenameRequest, requestAgentRename } from './agentRenameRequest';
import type { HiveManager } from './hive';

/** The agent's main folder, extra folders and Unity flag, from the registry entry. */
export function workspaceOf(this: HiveManager, id: string): { cwd: string; extraDirs: string[]; unity: boolean; network: boolean; mcp: AgentMcp } | null {
  const agent = this.root() ? this.registry().agents[id] : undefined;
  if (!agent) return null;
  return { cwd: agent.cwd, extraDirs: extraDirsOf(agent), unity: agent.unity === true, network: this.capabilitiesOf(id).network, mcp: cleanAgentMcp(agent.mcp) };
}

/** What the agent may use this session: its registry override flag, or the needs of any
 *  of its cards that is not done. `from` says which granted each. */
export function capabilitiesOf(this: HiveManager, id: string): Record<CardNeed, boolean> & { from: Record<CardNeed, string[]> } {
  const agent = this.root() ? this.registry().agents[id] : undefined;
  const ledger = this.root() ? this.readLedger() ?? [] : [];
  const cards = cardNeedsOf(ledger, id).cards;
  const out = { from: {} } as Record<CardNeed, boolean> & { from: Record<CardNeed, string[]> };
  for (const n of CARD_NEEDS) {
    // Network comes from open cards only: the per-agent flag is gone from Edit Agent, so a stale one grants nothing.
    const override = n === 'unity' && agent?.[n] === true;
    const from = [...(override ? ['agent override'] : []), ...cards[n].map((c) => `card ${c}`)];
    out[n] = from.length > 0;
    out.from[n] = from;
  }
  return out;
}

/** The broker's view of an agent: its workspace with Unity as granted by capabilitiesOf. */
export function brokerAgent(this: HiveManager, id: string): { cwd: string; extraDirs: string[]; unity: boolean } | null {
  const ws = this.workspaceOf(id);
  return ws ? { cwd: ws.cwd, extraDirs: ws.extraDirs, unity: this.capabilitiesOf(id).unity } : null;
}

/** Stores a workspace edit on the registry entry: a new main folder (when `cwd` is given;
 *  it must exist), the extra folders and the Unity flag. Applies on the next spawn. The
 *  renderer roster holds the cwd a spawn actually uses, so the caller updates it too. */
export function setWorkspace(this: HiveManager, id: string, patch: { cwd?: unknown; extraDirs?: unknown; unity?: unknown; mcp?: unknown }): { ok: boolean; cwd?: string; error?: string } {
  const root = this.root();
  if (!root) return { ok: false, error: 'hive disabled (no harnessHome)' };
  let cwd: string | undefined;
  if (patch.cwd !== undefined) {
    if (typeof patch.cwd !== 'string' || !patch.cwd.trim()) return { ok: false, error: 'Folder is required' };
    cwd = expandTilde(patch.cwd.trim());
    const v = this.cwdValidity(cwd);
    if (!v.valid) return { ok: false, error: `Folder ${v.issue === 'not-absolute' ? 'must be an absolute path' : 'does not exist'}: ${cwd}` };
  }
  try {
    const reg = this.registry();
    const agent = reg.agents[id];
    if (!agent) return { ok: false, error: 'Agent not found' };
    if (cwd !== undefined) { agent.cwd = cwd; agent.cwdValid = true; }
    if (patch.extraDirs !== undefined) {
      agent.extraDirs = cleanExtraDirs(patch.extraDirs).map(expandTilde);
      delete agent.codexExtraDirs;
    }
    if (typeof patch.unity === 'boolean') {
      agent.unity = patch.unity;
      if (patch.unity) mkdirSync(join(this.agentDir(id), 'unity-requests'), { recursive: true });
    }
    if (patch.mcp !== undefined) agent.mcp = { ...cleanAgentMcp(agent.mcp), ...cleanAgentMcp(patch.mcp) };
    this.atomicWriteJson(join(root, 'registry.json'), reg);
    this.appendLog({ kind: 'workspace', agentId: id, cwd: agent.cwd, extraDirs: agent.extraDirs ?? [], unity: agent.unity === true, mcp: enabledAgentMcp(agent.mcp) });
    this.commit(`hive: workspace ${id}`);
    return { ok: true, cwd: agent.cwd };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

export interface RenameReply { ok: boolean; name?: string; queued?: boolean; newId?: string; error?: string }

/** Takes back the rename that waits for the next start. The agent's own name cannot stand for this: an agent whose id does
 *  not match its name asks for a new id with it. */
export function cancelRename(this: HiveManager, id: string): RenameReply {
  const root = this.root();
  if (!root) return { ok: false, error: 'hive disabled (no harnessHome)' };
  try { dropRenameRequest(root, id); return { ok: true }; } catch (e) { return { ok: false, error: e instanceof Error ? e.message : String(e) }; }
}

/** A name that gives a new id waits for the next start of Camp, which moves the id, the folders and every record at once
 *  (agentRename.ts); until then nothing changes. A name that keeps the id is written now. */
export function renameAgent(this: HiveManager, id: string, name: string, character?: string): RenameReply {
  const root = this.root();
  if (!root) return { ok: false, error: 'hive disabled (no harnessHome)' };

  const nextName = name.trim();
  if (!nextName) return { ok: false, error: 'Name is required' };

  if (renamedId(id, nextName) !== id) return { name: nextName, ...requestAgentRename({ harnessHome: dirname(root) }, { id, name: nextName, character }) };

  try {
    const reg = this.registry();
    const agent = reg.agents[id];
    if (!agent) return { ok: false, error: 'Agent not found' };
    const hold = renameHold(root, id);
    if (hold) return { ok: false, error: `Cannot rename now: ${hold}` };
    dropRenameRequest(root, id); // the last name asked for wins
    if (agent.name === nextName) return { ok: true, name: nextName };

    const previousName = agent.name;
    noteIdentities(root, 'registry', [{ id, name: nextName }]);
    agent.name = nextName;
    this.writeJson(join(root, 'registry.json'), reg);

    // fleet.json is ephemeral and may not exist yet. When it does, keep its
    // display name in lockstep with the registry so rosterContext() is fresh.
    const fleetPath = join(root, 'fleet.json');
    if (this.snapshots.latest(fleetPath) !== undefined || existsSync(fleetPath)) {
      try {
        const fleet = this.readFleet<{ agents?: Array<{ id?: string; name?: string }> }>(root);
        if (Array.isArray(fleet.agents)) {
          const row = fleet.agents.find((candidate) => candidate.id === id);
          if (row) {
            row.name = nextName;
            this.writeFleetSnapshot(fleet);
          }
        }
      } catch { /* periodic snapshot will repair a malformed/stale fleet file */ }
    }

    this.appendLog({ kind: 'rename', agentId: id, previousName, name: nextName });
    this.commit(`hive: rename ${id}`);
    return { ok: true, name: nextName };
  } catch {
    return { ok: false, error: 'Could not rename agent' };
  }
}
