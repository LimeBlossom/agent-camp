// The Unity broker's tuning knobs, read from the live config on every call (index.ts passes readConfig).
// Pulled out of index.ts so the tests can check that each knob reaches the broker.

import type { HarnessConfig } from './config';

/** The config keys the broker reads; typed from HarnessConfig so a renamed key fails the typecheck. */
export type UnityBrokerTuning = Pick<HarnessConfig, 'unityEditorRoot' | 'unityMaxConcurrent' | 'unityMinMemAvailableGb' | 'unityMaxMemPressureAvg10' | 'unityStallMinutes' | 'unityAgentCooldownSec'>;

export function unityBrokerConfigDeps(read: () => UnityBrokerTuning): {
  editorRoot: () => string | undefined;
  maxConcurrent: () => number | undefined;
  minMemAvailableGb: () => number | undefined;
  maxMemPressureAvg10: () => number | undefined;
  stallMinutes: () => number | undefined;
  agentCooldownSec: () => number | undefined;
} {
  return {
    editorRoot: () => read().unityEditorRoot,
    maxConcurrent: () => read().unityMaxConcurrent,
    minMemAvailableGb: () => read().unityMinMemAvailableGb,
    maxMemPressureAvg10: () => read().unityMaxMemPressureAvg10,
    stallMinutes: () => read().unityStallMinutes,
    agentCooldownSec: () => read().unityAgentCooldownSec
  };
}
