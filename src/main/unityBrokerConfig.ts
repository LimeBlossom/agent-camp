// The Unity broker's tuning knobs, read from the live config on every call (index.ts passes readConfig).
// Pulled out of index.ts so the tests can check that each knob reaches the broker.

import type { HarnessConfig } from './config';
import type { HistoryLimitSettings } from './unityHistory';
import { realUnityCgroup, type UnityCgroup, type UnityMemorySettings } from './unityMemory';
import { codeStateOf } from './unityCodeState';
import { readMachineLoad, type MachineLoad } from './unityLoad';
import type { CaptureSettings } from './unityCaptureLimit';

/** Lime 12-22: three agent runs. UNITY_MACHINE_INSTANCE_LIMIT still counts his editor, so two start while it is open. */
export const UNITY_MAX_CONCURRENT_DEFAULT = 3;
export const UNITY_AGENT_COOLDOWN_DEFAULT_SEC = 300;
export const UNITY_MACHINE_INSTANCE_LIMIT = 3;
const SEC_PER_MIN = 60;

/** Where the run cap and start spacing are read from; the broker and the agent prompt share one source. */
export interface UnityLimitSource {
  maxConcurrent?(): number | undefined;
  agentCooldownSec?(): number | undefined;
}

function nonNegativeInt(v: unknown, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : fallback;
}

/** The cap and spacing in force: an unset or invalid setting falls back to its default. */
export function unityLimits(source: UnityLimitSource): { maxConcurrent: number; cooldownSec: number } {
  return {
    maxConcurrent: nonNegativeInt(source.maxConcurrent?.(), UNITY_MAX_CONCURRENT_DEFAULT),
    cooldownSec: nonNegativeInt(source.agentCooldownSec?.(), UNITY_AGENT_COOLDOWN_DEFAULT_SEC)
  };
}

/** When a queued run may start (slotBusyReason in unityBroker.ts), as the agent prompt states it. */
export function unityLimitsText(source: UnityLimitSource): string {
  const { maxConcurrent, cooldownSec } = unityLimits(source);
  const cap = Math.min(maxConcurrent, UNITY_MACHINE_INSTANCE_LIMIT);
  const capWithEditor = Math.min(maxConcurrent, UNITY_MACHINE_INSTANCE_LIMIT - 1);
  const editor = capWithEditor < cap ? ` (${capWithEditor} if Lime's editor is open)` : '';
  const every = cooldownSec % SEC_PER_MIN === 0 ? `${cooldownSec / SEC_PER_MIN} min` : `${cooldownSec} s`;
  return `max ${cap} at once${editor}${cooldownSec > 0 ? `, 1/agent/${every} if others wait` : ''}`;
}

/** Process claim (test/process-claims.test.cjs): the limits text when neither setting is set. */
export const UNITY_LIMITS_CLAIM = unityLimitsText({});

/** The config keys the broker reads; typed from HarnessConfig so a renamed key fails the typecheck. */
export type UnityBrokerTuning = Pick<HarnessConfig, 'unityEditorRoot' | 'unitySharedLibraryRoot' | 'unitySharedLibraryRefreshDays' | 'unityMaxConcurrent' | 'unityMinMemAvailableGb' | 'unityMaxMemPressureAvg10' | 'unityStallMinutes' | 'unityStartupStallMinutes' | 'unityImportStallMinutes' | 'unityRunLimitMinutes' | 'unityLogLoopMinutes' | 'unityAgentCooldownSec' | 'unityGateHoldSec' | 'unityHeavyMethods' | 'unityHistoryLimitMultiplier' | 'unityHistoryLimitFloorSec' | 'unityHistoryMinRuns' | 'unityHistoryWindow' | 'unitySliceMemoryHighGb' | 'unitySliceMemoryMaxGb' | 'unitySliceSwapMaxGb' | 'unitySliceWeight' | 'unityExpectedGbDefault' | 'unityExpectedGbHeavy' | 'unityMemoryHistoryRuns' | 'unityMemoryMaxPasses' | 'unityGateWaitMinutes' | 'unityRepeatFailureLimit' | 'unityOverloadLoadPerCore' | 'unityOverloadIoPressure' | 'unityCaptureLimit' | 'unityUiCaptureLimit' | 'unityCaptureMethods' | 'unityUiCaptureMethods' | 'unityCaptureLimitProjects' | 'unityCaptureGitTimeoutSec' | 'unityLongestWaitMinutes'>;

export function unityBrokerConfigDeps(read: () => UnityBrokerTuning): {
  editorRoot: () => string | undefined;
  sharedLibraryRoot: () => string | undefined;
  sharedLibraryRefreshDays: () => number | undefined;
  maxConcurrent: () => number | undefined;
  minMemAvailableGb: () => number | undefined;
  maxMemPressureAvg10: () => number | undefined;
  stallMinutes: () => number | undefined;
  startupStallMinutes: () => number | undefined;
  importStallMinutes: () => number | undefined;
  runLimitMinutes: () => number | undefined;
  logLoopMinutes: () => number | undefined;
  agentCooldownSec: () => number | undefined;
  gateHoldSec: () => number | undefined;
  longestWaitMinutes: () => number | undefined;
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
    startupStallMinutes: () => read().unityStartupStallMinutes,
    importStallMinutes: () => read().unityImportStallMinutes,
    runLimitMinutes: () => read().unityRunLimitMinutes,
    logLoopMinutes: () => read().unityLogLoopMinutes,
    agentCooldownSec: () => read().unityAgentCooldownSec,
    gateHoldSec: () => read().unityGateHoldSec,
    longestWaitMinutes: () => read().unityLongestWaitMinutes,
    heavyMethods: () => read().unityHeavyMethods,
    unityCgroup: realUnityCgroup(),
    memorySettings: () => {
      const c = read();
      return {
        sliceHighGb: c.unitySliceMemoryHighGb, sliceMaxGb: c.unitySliceMemoryMaxGb, sliceSwapGb: c.unitySliceSwapMaxGb, sliceWeight: c.unitySliceWeight,
        expectedGb: c.unityExpectedGbDefault, expectedHeavyGb: c.unityExpectedGbHeavy, historyRuns: c.unityMemoryHistoryRuns, maxPasses: c.unityMemoryMaxPasses, gateWaitMinutes: c.unityGateWaitMinutes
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
