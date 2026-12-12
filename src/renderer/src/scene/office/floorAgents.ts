import type { Agent } from '@/store/store';
import { sdkAgentView, sdkCardStatus, sdkRowFacts, type SdkStateSnapshot } from '../../../../shared/sdkAgentView';

/** The Agent SDK state main publishes (agent-sdk:state), set by the floor's polling hook. A headless
 *  worker has no PTY, so this snapshot is the only thing that says it is enrolled and what it is doing. */
let floorSdk: SdkStateSnapshot | null = null;
const sdkListeners = new Set<() => void>();
/** The floor redraws from this: called whenever the snapshot actually changes (by identity). */
export function subscribeFloorSdk(fn: () => void): () => void {
  sdkListeners.add(fn);
  return () => { sdkListeners.delete(fn); };
}
export function setFloorSdkState(snap: SdkStateSnapshot | null): void {
  if (snap === floorSdk) return;
  floorSdk = snap;
  for (const fn of Array.from(sdkListeners)) fn();
}
export function getFloorSdkState(): SdkStateSnapshot | null { return floorSdk; }

// One result per (agents, restorableAgents, archivedAgents, desktop, snapshot) identity, so the
// per-frame callers do not rebuild the array or the agent copies.
let memo: { k: [unknown, unknown, unknown, boolean, unknown]; out: Agent[] } | null = null;

/** Live agents plus any closed to start a new card and being woken fresh (store.ts
 *  `rewaking`), drawn idle so the swap does not walk them out and back in, plus every
 *  non-archived, non-Boss Agent SDK worker: working (with its current step as its action) while
 *  its headless wake runs, idle otherwise. Every other dormant agent (not loaded this launch, a limit
 *  switch, a failed wake) is absent, and so is the Boss or prep assistant. A desktop window mirrors only `agents`. */
export function floorAgentsOf(
  s: { agents: Agent[]; restorableAgents: Agent[]; archivedAgents?: Agent[] },
  desktop = false,
  sdk: SdkStateSnapshot | null = floorSdk
): Agent[] {
  if (desktop) return s.agents;
  if (memo && memo.k[0] === s.agents && memo.k[1] === s.restorableAgents && memo.k[2] === s.archivedAgents && memo.k[3] === desktop && memo.k[4] === sdk) return memo.out;
  const out = computeFloorAgents(s, sdk);
  memo = { k: [s.agents, s.restorableAgents, s.archivedAgents, desktop, sdk], out };
  return out;
}

function computeFloorAgents(
  s: { agents: Agent[]; restorableAgents: Agent[]; archivedAgents?: Agent[] },
  sdk: SdkStateSnapshot | null
): Agent[] {
  // A live SDK agent with a running wake is working whatever its hook-derived status says.
  const live = s.agents.map((a) => {
    const view = sdkAgentView(a.id, sdk);
    if (!view.isSdk || view.status !== 'working') return a;
    const status = sdkCardStatus(a.status, view);
    const facts = sdkRowFacts(a.id, sdk);
    const action = facts.running ? facts.headline : a.action;
    return status === a.status && action === a.action ? a : { ...a, status, action };
  });
  const liveIds = new Set(live.map((a) => a.id));
  const archived = new Set((s.archivedAgents ?? []).map((a) => a.id));
  const extra: Agent[] = [];
  for (const a of s.restorableAgents) {
    if (a.isGod || a.isAssistant || a.archived || archived.has(a.id) || liveIds.has(a.id)) continue;
    const view = sdkAgentView(a.id, sdk);
    if (view.isSdk) {
      const facts = sdkRowFacts(a.id, sdk);
      extra.push({
        ...a, ptyId: undefined, lastPrompt: undefined,
        status: sdkCardStatus('idle' as Agent['status'], view) as Agent['status'],
        action: facts.running ? facts.headline : ''
      });
    } else if (a.rewaking) {
      extra.push({ ...a, status: 'idle' as const, action: '', lastPrompt: undefined, ptyId: undefined });
    }
  }
  if (!extra.length && live.every((a, i) => a === s.agents[i])) return s.agents;
  return [...live, ...extra];
}
