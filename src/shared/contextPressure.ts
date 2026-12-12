import type { ContextRule } from './triggers';
import { LOCAL_MODEL } from './localModel';

export const LOCAL_CONTEXT_WINDOW = 65_536;

export type ContextReading = {
  isGod?: boolean;
  contextTokens?: number;
  contextLimit?: number;
  model?: string;
  liveModel?: string;
  localOnly?: boolean;
};

export function isLocalContextModel(model: string | undefined): boolean {
  return model === LOCAL_MODEL || model === `${LOCAL_MODEL}:latest`;
}

export function effectiveContextLimit(
  a: Pick<ContextReading, 'contextLimit' | 'model' | 'liveModel' | 'localOnly'>
): number {
  const isLocal = !!a.localOnly || isLocalContextModel(a.liveModel) || isLocalContextModel(a.model);
  if (isLocal) {
    return a.contextLimit && a.contextLimit > 0
      ? Math.min(a.contextLimit, LOCAL_CONTEXT_WINDOW)
      : LOCAL_CONTEXT_WINDOW;
  }
  return a.contextLimit && a.contextLimit > 0
    ? a.contextLimit : (/1m/i.test(a.liveModel ?? a.model ?? '') ? 1_000_000 : 200_000);
}

export function passesContextPressure(a: ContextReading, rule: ContextRule): boolean {
  const used = a.contextTokens;
  const measured = used !== undefined && Number.isFinite(used);
  const absolute = rule.bossMinContextTokens;
  if (a.isGod && absolute !== undefined && Number.isFinite(absolute) && absolute > 0) {
    // An absolute threshold requires a token reading; window-size guesses cannot substitute.
    return measured && used >= absolute;
  }
  const limit = effectiveContextLimit(a);
  const bar = (a.contextLimit ?? 0) >= 500_000 && limit >= 500_000
    ? rule.minContextPctLargeWindow
    : rule.minContextPct;
  if (!(bar > 0) || !measured) return true;
  return (used / limit) * 100 >= bar;
}

export function hasExactBossBudget(rule: ContextRule): boolean {
  const budget = rule.bossMinContextTokens;
  return typeof budget === 'number' && Number.isFinite(budget) && budget > 0;
}

export interface BossCodexCompactDue {
  agentId: string;
  ptyId: string;
  sessionId: string;
  completedAt: number;
  offerId: number;
  expiresAt: number;
}
