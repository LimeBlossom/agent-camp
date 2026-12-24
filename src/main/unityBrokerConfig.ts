// The Unity broker's tuning knobs, read from the live config on every call (index.ts passes readConfig).
// Pulled out of index.ts so the tests can check that each knob reaches the broker.

import type { HarnessConfig } from './config';
import type { HistoryLimitSettings } from './unityHistory';
import { realUnityCgroup, type UnityCgroup, type UnityMemorySettings } from './unityMemory';
import { codeStateOf } from './unityCodeState';
import { readMachineLoad, type MachineLoad } from './unityLoad';
import type { CaptureSettings } from './unityCaptureLimit';

/** The config keys the broker reads; typed from HarnessConfig so a renamed key fails the typecheck. */
export type UnityBrokerTuning = Pick<HarnessConfig, 'unityEditorRoot' | 'unitySharedLibraryRoot' | 'unitySharedLibraryRefreshDays' | 'unityMaxConcurrent' | 'unityMinMemAvailableGb' | 'unityMaxMemPressureAvg10' | 'unityStallMinutes' | 'unityAgentCooldownSec' | 'unityGateHoldSec' | 'unityHeavyMethods' | 'unityHistoryLimitMultiplier' | 'unityHistoryLimitFloorSec' | 'unityHistoryMinRuns' | 'unityHistoryWindow' | 'unitySliceMemoryHighGb' | 'unitySliceMemoryMaxGb' | 'unitySliceSwapMaxGb' | 'unitySliceWeight' | 'unityExpectedGbDefault' | 'unityExpectedGbHeavy' | 'unityMemoryHistoryRuns' | 'unityMemoryMaxPasses' | 'unityRepeatFailureLimit' | 'unityOverloadLoadPerCore' | 'unityOverloadIoPressure' | 'unityCaptureLimit' | 'unityUiCaptureLimit' | 'unityCaptureMethods' | 'unityUiCaptureMethods' | 'unityCaptureLimitProjects' | 'unityCaptureGitTimeoutSec'>;

export function unityBrokerConfigDeps(read: () => UnityBrokerTuning): {
  editorRoot: () => string | undefined;
  sharedLibraryRoot: () => string | undefined;
  sharedLibraryRefreshDays: () => number | undefined;
  maxConcurrent: () => number | undefined;
  minMemAvailableGb: () => number | undefined;
  maxMemPressureAvg10: () => number | undefined;
  stallMinutes: () => number | undefined;
  agentCooldownSec: () => number | undefined;
  gateHoldSec: () => number | undefined;
  heavyMethods: () => string[] | undefined;
  historyLimit: () => HistoryLimitSettings;
  unityCgroup: UnityCgroup;
  memorySettings: () => UnityMemorySettings;
  codeState: (project: string) => Promise<string | null>;
  machineLoad: () => MachineLoad;
  repeatFailureLimit: () => number | undefined;
  overloadLoadPerCore: () => number | undefined;
  overloadIoPressure: () => number | undefined;
  captureLimit: () => CaptureSettings;
} {
  return {
    editorRoot: () => read().unityEditorRoot,
    sharedLibraryRoot: () => read().unitySharedLibraryRoot,
    sharedLibraryRefreshDays: () => read().unitySharedLibraryRefreshDays,
    maxConcurrent: () => read().unityMaxConcurrent,
    minMemAvailableGb: () => read().unityMinMemAvailableGb,
    maxMemPressureAvg10: () => read().unityMaxMemPressureAvg10,
    stallMinutes: () => read().unityStallMinutes,
    agentCooldownSec: () => read().unityAgentCooldownSec,
    gateHoldSec: () => read().unityGateHoldSec,
    heavyMethods: () => read().unityHeavyMethods,
    unityCgroup: realUnityCgroup(),
    memorySettings: () => {
      const c = read();
      return {
        sliceHighGb: c.unitySliceMemoryHighGb, sliceMaxGb: c.unitySliceMemoryMaxGb, sliceSwapGb: c.unitySliceSwapMaxGb, sliceWeight: c.unitySliceWeight,
        expectedGb: c.unityExpectedGbDefault, expectedHeavyGb: c.unityExpectedGbHeavy, historyRuns: c.unityMemoryHistoryRuns, maxPasses: c.unityMemoryMaxPasses
      };
    },
    codeState: codeStateOf,
    machineLoad: () => readMachineLoad(),
    repeatFailureLimit: () => read().unityRepeatFailureLimit,
    overloadLoadPerCore: () => read().unityOverloadLoadPerCore,
    overloadIoPressure: () => read().unityOverloadIoPressure,
    historyLimit: () => {
      const c = read();
      return { multiplier: c.unityHistoryLimitMultiplier, floorSec: c.unityHistoryLimitFloorSec, minRuns: c.unityHistoryMinRuns, window: c.unityHistoryWindow };
    },
    captureLimit: () => {
      const c = read();
      return { limit: c.unityCaptureLimit, uiLimit: c.unityUiCaptureLimit, methods: c.unityCaptureMethods, uiMethods: c.unityUiCaptureMethods, projects: c.unityCaptureLimitProjects, gitTimeoutSec: c.unityCaptureGitTimeoutSec };
    }
  };
}
