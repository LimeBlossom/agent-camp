// The Unity broker's tuning knobs, read from the live config on every call (index.ts passes readConfig).
// Pulled out of index.ts so the tests can check that each knob reaches the broker.

import type { HarnessConfig } from './config';
import type { HistoryLimitSettings } from './unityHistory';

/** The config keys the broker reads; typed from HarnessConfig so a renamed key fails the typecheck. */
export type UnityBrokerTuning = Pick<HarnessConfig, 'unityEditorRoot' | 'unityMaxConcurrent' | 'unityMinMemAvailableGb' | 'unityMaxMemPressureAvg10' | 'unityStallMinutes' | 'unityAgentCooldownSec' | 'unityGateHoldSec' | 'unityHeavyMethods' | 'unityHistoryLimitMultiplier' | 'unityHistoryLimitFloorSec' | 'unityHistoryMinRuns' | 'unityHistoryWindow'>;

export function unityBrokerConfigDeps(read: () => UnityBrokerTuning): {
  editorRoot: () => string | undefined;
  maxConcurrent: () => number | undefined;
  minMemAvailableGb: () => number | undefined;
  maxMemPressureAvg10: () => number | undefined;
  stallMinutes: () => number | undefined;
  agentCooldownSec: () => number | undefined;
  gateHoldSec: () => number | undefined;
  heavyMethods: () => string[] | undefined;
  historyLimit: () => HistoryLimitSettings;
} {
  return {
    editorRoot: () => read().unityEditorRoot,
    maxConcurrent: () => read().unityMaxConcurrent,
    minMemAvailableGb: () => read().unityMinMemAvailableGb,
    maxMemPressureAvg10: () => read().unityMaxMemPressureAvg10,
    stallMinutes: () => read().unityStallMinutes,
    agentCooldownSec: () => read().unityAgentCooldownSec,
    gateHoldSec: () => read().unityGateHoldSec,
    heavyMethods: () => read().unityHeavyMethods,
    historyLimit: () => {
      const c = read();
      return { multiplier: c.unityHistoryLimitMultiplier, floorSec: c.unityHistoryLimitFloorSec, minRuns: c.unityHistoryMinRuns, window: c.unityHistoryWindow };
    }
  };
}
