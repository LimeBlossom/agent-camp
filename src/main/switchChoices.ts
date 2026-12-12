import { cleanModelList, type AgentModelEntry } from '../shared/modelEntry';

interface BuildSwitchChoicesInput {
  isBoss: boolean;
  tiers: AgentModelEntry[];
  current?: AgentModelEntry;
  catalog: AgentModelEntry[];
  allowed(entries: AgentModelEntry[]): AgentModelEntry[];
}

/** Models an agent may manually switch to. */
export function buildSwitchChoices(input: BuildSwitchChoicesInput): AgentModelEntry[] {
  const { tiers, current, catalog, allowed } = input;
  const candidates = [...tiers, ...(current ? [current] : []), ...catalog]
    .filter((entry) => !(entry.provider === 'claude' && entry.model === 'triage-local'));
  return cleanModelList(allowed(candidates));
}
