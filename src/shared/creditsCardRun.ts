/**
 * Shared contract, defaults, validation, and status formatting for running any Camp card
 * on Lime's promotional Anthropic API credits via the reusable Agent SDK card runner.
 */

export const CREDITS_CARD_MODES = ['readonly', 'edit'] as const;
export type CreditsCardMode = typeof CREDITS_CARD_MODES[number];

export const CREDITS_CARD_MODELS = [
  'claude-sonnet-5-6',
  'claude-opus-5-6',
  'claude-haiku-5-5'
] as const;

export const CREDITS_CARD_DEFAULT_MODE: CreditsCardMode = 'readonly';
export const CREDITS_CARD_DEFAULT_MODEL = 'claude-sonnet-5-6';
export const CREDITS_CARD_DEFAULT_BUDGET_USD = 1.0;
export const CREDITS_CARD_MAX_BUDGET_USD = 25.0;
export const CREDITS_CARD_DEFAULT_MAX_TURNS = 40;
export const CREDITS_CARD_MAX_TURNS_LIMIT = 200;

export const RUN_CREDITS_CARD_ACT = 'run-credits-card';

const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{1,79}$/;

export interface CreditsCardRunRequest {
  cardId: string;
  mode?: CreditsCardMode;
  model?: string;
  maxBudgetUsd?: number;
  maxTurns?: number;
  cwd?: string;
}

export interface NormalizedCreditsCardRunRequest {
  cardId: string;
  mode: CreditsCardMode;
  model: string;
  maxBudgetUsd: number;
  maxTurns: number;
  cwd?: string;
}

export interface CreditsCardRunStatus {
  cardId: string;
  state: 'running' | 'completed' | 'failed';
  mode: CreditsCardMode;
  model: string;
  maxBudgetUsd: number;
  cwd: string;
  startedAt: number;
  finishedAt?: number;
  costUsd?: number;
  turns?: number;
  summary?: string;
  error?: string;
}

export type CreditsCardRunResult =
  | { ok: true; run: CreditsCardRunStatus }
  | { ok: false; error: string; run?: CreditsCardRunStatus };

export interface CreditsCardFormState {
  mode: CreditsCardMode;
  model: string;
  maxBudgetUsd: string;
  cwd: string;
}

function isAbsolutePath(p: string): boolean {
  return p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p);
}

export function validateCreditsCardRunRequest(
  raw: unknown
): { ok: true; request: NormalizedCreditsCardRunRequest } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'request must be an object' };
  }
  const r = raw as Record<string, unknown>;
  const cardId = typeof r.cardId === 'string' ? r.cardId.trim() : '';
  if (!cardId) return { ok: false, error: 'cardId is required' };

  const modeRaw = r.mode === undefined ? CREDITS_CARD_DEFAULT_MODE : r.mode;
  if (typeof modeRaw !== 'string' || !(CREDITS_CARD_MODES as readonly string[]).includes(modeRaw)) {
    return { ok: false, error: `mode must be one of: ${CREDITS_CARD_MODES.join(', ')}` };
  }
  const mode = modeRaw as CreditsCardMode;

  const modelRaw = r.model === undefined || r.model === '' ? CREDITS_CARD_DEFAULT_MODEL : r.model;
  if (typeof modelRaw !== 'string' || !MODEL_PATTERN.test(modelRaw.trim())) {
    return { ok: false, error: 'model must be a valid model id with no whitespace' };
  }
  const model = modelRaw.trim();

  const budgetRaw = r.maxBudgetUsd === undefined ? CREDITS_CARD_DEFAULT_BUDGET_USD : r.maxBudgetUsd;
  if (typeof budgetRaw !== 'number' || !Number.isFinite(budgetRaw) || budgetRaw <= 0 || budgetRaw > CREDITS_CARD_MAX_BUDGET_USD) {
    return { ok: false, error: `maxBudgetUsd must be > 0 and <= $${CREDITS_CARD_MAX_BUDGET_USD.toFixed(2)}` };
  }

  const turnsRaw = r.maxTurns === undefined ? CREDITS_CARD_DEFAULT_MAX_TURNS : r.maxTurns;
  if (typeof turnsRaw !== 'number' || !Number.isInteger(turnsRaw) || turnsRaw <= 0 || turnsRaw > CREDITS_CARD_MAX_TURNS_LIMIT) {
    return { ok: false, error: `maxTurns must be an integer between 1 and ${CREDITS_CARD_MAX_TURNS_LIMIT}` };
  }

  let cwd: string | undefined;
  if (r.cwd !== undefined && r.cwd !== '') {
    if (typeof r.cwd !== 'string' || !isAbsolutePath(r.cwd.trim())) {
      return { ok: false, error: 'cwd must be an absolute path' };
    }
    cwd = r.cwd.trim();
  }

  return {
    ok: true,
    request: { cardId, mode, model, maxBudgetUsd: budgetRaw, maxTurns: turnsRaw, ...(cwd ? { cwd } : {}) }
  };
}

export function defaultCreditsCardFormState(): CreditsCardFormState {
  return {
    mode: CREDITS_CARD_DEFAULT_MODE,
    model: CREDITS_CARD_DEFAULT_MODEL,
    maxBudgetUsd: CREDITS_CARD_DEFAULT_BUDGET_USD.toFixed(2),
    cwd: ''
  };
}

export function formatCreditsCardStatus(run: CreditsCardRunStatus | null | undefined): string {
  if (!run) return '';
  if (run.state === 'running') {
    return `running (${run.mode}, ${run.model}, cap $${run.maxBudgetUsd.toFixed(2)})...`;
  }
  const cost = typeof run.costUsd === 'number' && Number.isFinite(run.costUsd) ? `$${run.costUsd.toFixed(2)}` : 'unknown';
  const turns = typeof run.turns === 'number' ? `${run.turns} turn${run.turns === 1 ? '' : 's'}` : '';
  const meta = [cost, turns].filter(Boolean).join(', ');
  if (run.state === 'completed') {
    return `completed (${run.mode}, ${meta}) - awaiting boss review`;
  }
  return `failed (${meta}): ${run.error ?? 'error'}`;
}
