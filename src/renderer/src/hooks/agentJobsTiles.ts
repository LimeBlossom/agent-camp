import type { AgentJobsTileApi, AgentJobsTileStore } from '@shared/agentJobsView';
import { useStore } from '@/store/store';

/** Camp's agent-job IPC, for refreshAgentJobTiles and clearAgentJobsFromTile (card 2339). */
export const agentJobsTileApi: AgentJobsTileApi = {
  jobs: () => window.cth.hiveAgentJobs(),
  notices: () => window.cth.hiveAgentJobNotices(),
  clear: (agentId) => window.cth.hiveClearAgentJobs(agentId)
};

/** Live and dormant agent tiles in the renderer store. */
export const agentJobsTileStore: AgentJobsTileStore = {
  tiles: () => {
    const { agents, restorableAgents } = useStore.getState();
    return [...agents, ...restorableAgents];
  },
  update: (agentId, patch) => useStore.getState().updateAgent(agentId, patch)
};
