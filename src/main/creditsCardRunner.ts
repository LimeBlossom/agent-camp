/**
 * Camp-side launcher for running any card on Lime's promotional Anthropic API credits
 * via CreditsJobBroker + resources/credits-card-runner.mjs.
 *
 * Validates apikey:anthropic presence, CreditsLedger budget/expiry, request fields, and
 * target cwd allowlist (never allowing edit mode directly in a merge-target main tree).
 * Always hands off results by patching the card to `blocked` ("awaiting boss review")
 * with notes + brief; never auto-closes to `done` and never falls back to OAuth/subscription.
 */

import { agentStamp } from './agentTime';
import { joinNote } from './taskPatch';
import { existsSync, mkdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import {
  validateCreditsCardRunRequest,
  type CreditsCardMode,
  type CreditsCardRunResult,
  type CreditsCardRunStatus
} from '../shared/creditsCardRun';
import { mergeTargetHolding } from './workspacePaths';

export const CREDITS_CARD_DEFAULT_TIMEOUT_SEC = 900;
const USAGE_PREFIX = 'CREDITS_USAGE ';
const BRIEF_RESULT_CAP = 12_000;
const SUMMARY_CAP = 300;

export interface CreditsCardRecord {
  id: string;
  status?: string;
  title?: string;
  description?: string;
  notes?: string | string[];
  brief?: string;
  project?: string;
  assignee?: string;
}

export interface CreditsCardCwdPolicy {
  allowedRoots: string[];
  mergeTargets: string[];
}

export interface CreditsCardRunnerDeps {
  getCard: (cardId: string) => CreditsCardRecord | null;
  patchCard: (cardId: string, patch: { status?: string; notes?: string | string[]; brief?: string }) => boolean;
  hasKey: () => boolean;
  ledgerRefusal?: () => string | null;
  allowedRoots: () => string[];
  mergeTargets: () => string[];
  resolveDefaultCwd?: (card: CreditsCardRecord, mode: CreditsCardMode) => string | null;
  runnerScript: () => string;
  sdkDir: () => string;
  scratchRoot: () => string;
  runCamp: (script: string, args: string[], timeoutSec: number, jobId: string) => Promise<{ ok: boolean; stdout: string }>;
  notifyBoss?: (subject: string, body: string) => void;
  log: (event: Record<string, unknown>) => void;
  onStatusChange?: (status: CreditsCardRunStatus) => void;
  now?: () => number;
  timeoutSec?: number;
}

function within(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function realOr(p: string): string {
  try { return realpathSync(p); } catch { return p; }
}

export function validateCreditsCardCwd(cwd: string, mode: CreditsCardMode, policy: CreditsCardCwdPolicy): string | null {
  if (!cwd || !isAbsolute(cwd)) return 'cwd must be an absolute path';
  if (!existsSync(cwd)) return `cwd does not exist: ${cwd}`;
  let st;
  try { st = statSync(cwd); } catch { return `cwd cannot be inspected: ${cwd}`; }
  if (!st.isDirectory()) return `cwd is not a directory: ${cwd}`;

  const realCwd = realOr(cwd);
  const roots = policy.allowedRoots.filter(Boolean).map(realOr);
  if (!roots.some((r) => within(r, realCwd))) {
    return `cwd ${cwd} is outside allowed roots`;
  }
  if (mode === 'edit') {
    const mergeTargets = policy.mergeTargets.filter(Boolean).map(realOr);
    const held = mergeTargetHolding(realCwd, mergeTargets);
    if (held) {
      return `edit mode may not run inside merge target ${held}; use a worktree or scratch folder`;
    }
  }
  return null;
}

export function parseCreditsCardOutput(stdout: string): {
  text: string;
  costUsd?: number;
  turns: number;
  isError: boolean;
  error?: string;
} {
  const lines = stdout.split(/\r?\n/);
  const beginIdx = lines.indexOf('CARD_RESULT_BEGIN');
  const endIdx = beginIdx >= 0 ? lines.lastIndexOf('CARD_RESULT_END') : -1;
  const hasBlock = beginIdx >= 0 && endIdx > beginIdx;
  const text = hasBlock ? lines.slice(beginIdx + 1, endIdx).join('\n').trim() : '';

  let usageLines: string[];
  if (hasBlock) {
    usageLines = lines.slice(endIdx + 1);
  } else {
    let lastNonEmpty = '';
    for (let i = lines.length - 1; i >= 0; i--) {
      if (lines[i].trim() !== '') {
        lastNonEmpty = lines[i];
        break;
      }
    }
    usageLines = lastNonEmpty ? [lastNonEmpty] : [];
  }

  let costUsd: number | undefined;
  let turns = 0;
  let isError = false;
  let error: string | undefined;
  for (const line of usageLines) {
    if (!line.startsWith(USAGE_PREFIX)) continue;
    try {
      const u = JSON.parse(line.slice(USAGE_PREFIX.length)) as Record<string, unknown>;
      if (typeof u.cost_usd === 'number' && Number.isFinite(u.cost_usd)) {
        costUsd = (costUsd ?? 0) + u.cost_usd;
      }
      if (typeof u.num_turns === 'number' && Number.isFinite(u.num_turns)) turns += u.num_turns;
      if (u.is_error === true) isError = true;
      if (typeof u.error === 'string' && u.error.trim()) {
        isError = true;
        error = u.error.trim();
      }
    } catch { /* ignore non-JSON lines */ }
  }
  return {
    text,
    ...(costUsd !== undefined ? { costUsd } : {}),
    turns,
    isError,
    ...(error ? { error } : {})
  };
}

/** The run's note on the card's notes: text joins (trailing blanks trimmed), a list keeps its entries (the notes policy, joinNote);
 *  any other shape is left as it is rather than overwritten. */
function appendLine(prior: unknown, line: string): string | string[] | undefined {
  const base = typeof prior === 'string' ? prior.trimEnd() : prior;
  return joinNote(base, line) ?? (prior as string | string[] | undefined);
}

export class CreditsCardRunner {
  private readonly statuses = new Map<string, CreditsCardRunStatus>();
  private readonly active = new Set<string>();

  constructor(private readonly deps: CreditsCardRunnerDeps) {}

  status(cardId: string): CreditsCardRunStatus | null {
    return this.statuses.get(cardId) ?? null;
  }

  allStatuses(): Record<string, CreditsCardRunStatus> {
    const out: Record<string, CreditsCardRunStatus> = {};
    for (const [k, v] of this.statuses.entries()) out[k] = v;
    return out;
  }

  /** `onStarted` fires once the run is launched (before the broker call), so the Boss gets its receipt at launch, not at run end. */
  async run(rawReq: unknown, onStarted?: () => void): Promise<CreditsCardRunResult> {
    const check = validateCreditsCardRunRequest(rawReq);
    if (!check.ok) return { ok: false, error: check.error };
    const req = check.request;

    const card = this.deps.getCard(req.cardId);
    if (!card) return { ok: false, error: `unknown card: ${req.cardId}` };
    if (this.active.has(req.cardId)) {
      return { ok: false, error: `card ${req.cardId} already has a promo credits run in progress` };
    }
    if (!this.deps.hasKey()) {
      return {
        ok: false,
        error: 'no Console key is stored as apikey:anthropic; promo credits runs never fall back to the subscription'
      };
    }
    const ledgerWhy = this.deps.ledgerRefusal?.();
    if (ledgerWhy) return { ok: false, error: ledgerWhy };

    const resolvedCwd = req.cwd ?? this.deps.resolveDefaultCwd?.(card, req.mode) ?? '';
    if (!resolvedCwd) {
      return { ok: false, error: `no allowed cwd resolved for card ${req.cardId}; pass an explicit worktree or scratch cwd` };
    }
    const cwdErr = validateCreditsCardCwd(resolvedCwd, req.mode, {
      allowedRoots: this.deps.allowedRoots(),
      mergeTargets: this.deps.mergeTargets()
    });
    if (cwdErr) return { ok: false, error: cwdErr };

    const now = this.deps.now ?? (() => Date.now());
    const startedAt = now();
    const runningStatus: CreditsCardRunStatus = {
      cardId: req.cardId,
      state: 'running',
      mode: req.mode,
      model: req.model,
      maxBudgetUsd: req.maxBudgetUsd,
      cwd: resolvedCwd,
      startedAt
    };
    this.active.add(req.cardId);
    this.statuses.set(req.cardId, runningStatus);
    this.deps.onStatusChange?.(runningStatus);

    let payloadFile: string | null = null;
    let payloadWritten = false;
    try {
      const payloadDir = join(this.deps.scratchRoot(), 'credits-card-runs');
      mkdirSync(payloadDir, { recursive: true });
      const safeId = req.cardId.replace(/[^A-Za-z0-9._-]/g, '_');
      const jobId = `card-${safeId}-${startedAt}`;
      payloadFile = join(payloadDir, `${jobId}.json`);
      writeFileSync(payloadFile, JSON.stringify({
        id: card.id,
        title: card.title || card.id,
        description: card.description ?? '',
        brief: card.brief ?? '',
        cwd: resolvedCwd,
        mode: req.mode,
        model: req.model,
        maxBudgetUsd: req.maxBudgetUsd,
        maxTurns: req.maxTurns
      }));
      payloadWritten = true;
      onStarted?.();

      const timeoutSec = this.deps.timeoutSec ?? CREDITS_CARD_DEFAULT_TIMEOUT_SEC;
      const runRes = await this.deps.runCamp(
        this.deps.runnerScript(),
        [payloadFile, this.deps.sdkDir()],
        timeoutSec,
        jobId
      );
      const parsed = parseCreditsCardOutput(runRes.stdout);
      const ok = runRes.ok && !parsed.isError;
      const finishedAt = now();
      const errMsg = !ok
        ? (parsed.error || (runRes.stdout.trim().slice(0, SUMMARY_CAP) || 'credits card runner failed'))
        : undefined;
      const summary = (parsed.text || errMsg || '').slice(0, SUMMARY_CAP);
      const finishedStatus: CreditsCardRunStatus = {
        ...runningStatus,
        state: ok ? 'completed' : 'failed',
        finishedAt,
        ...(parsed.costUsd !== undefined ? { costUsd: parsed.costUsd } : {}),
        turns: parsed.turns,
        ...(summary ? { summary } : {}),
        ...(errMsg ? { error: errMsg } : {})
      };

      const stamp = agentStamp(finishedAt);
      const costStr = typeof parsed.costUsd === 'number' && Number.isFinite(parsed.costUsd)
        ? `$${parsed.costUsd.toFixed(2)}`
        : 'unknown';
      const noteLine = ok
        ? `${stamp} promo credits run (${req.mode}, ${req.model}, ${costStr}, ${parsed.turns} turns): awaiting boss review`
        : `${stamp} promo credits run failed (${req.mode}, ${req.model}, ${costStr}): ${errMsg}; awaiting boss review`;
      const briefBody = [
        `Promo credits run (${ok ? 'completed' : 'failed'}) at ${stamp}`,
        `- mode: ${req.mode}, model: ${req.model}, cwd: ${resolvedCwd}`,
        `- spend: ${costStr} (cap $${req.maxBudgetUsd.toFixed(2)}), turns: ${parsed.turns}`,
        '',
        (parsed.text || errMsg || '(no output)').slice(0, BRIEF_RESULT_CAP)
      ].join('\n');

      // Never auto-close to done: always leave blocked awaiting boss review.
      // Re-read the card so notes/brief written during the run are preserved.
      const latest = this.deps.getCard(req.cardId) ?? card;
      const priorBrief = (latest.brief ?? '').trimEnd();
      const mergedBrief = priorBrief ? `${priorBrief}\n\n---\n\n${briefBody}` : briefBody;
      this.deps.patchCard(req.cardId, {
        status: 'blocked',
        notes: appendLine(latest.notes, noteLine),
        brief: mergedBrief
      });

      this.statuses.set(req.cardId, finishedStatus);
      this.deps.onStatusChange?.(finishedStatus);
      this.deps.log({
        kind: 'credits-card-run',
        cardId: req.cardId,
        mode: req.mode,
        model: req.model,
        cwd: resolvedCwd,
        ok,
        ...(parsed.costUsd !== undefined ? { costUsd: parsed.costUsd } : {}),
        turns: parsed.turns,
        ...(errMsg ? { error: errMsg } : {})
      });
      this.deps.notifyBoss?.(
        `credits card ${req.cardId} ${ok ? 'completed' : 'failed'}`,
        `${noteLine}\n\n${(parsed.text || errMsg || '').slice(0, 1500)}`
      );

      return ok
        ? { ok: true, run: finishedStatus }
        : { ok: false, error: errMsg ?? 'credits card runner failed', run: finishedStatus };
    } catch (err) {
      const errMsg = (err instanceof Error ? err.message : String(err)).trim() || 'credits card runner failed';
      const finishedStatus: CreditsCardRunStatus = {
        ...runningStatus,
        state: 'failed',
        finishedAt: now(),
        error: errMsg
      };
      this.statuses.set(req.cardId, finishedStatus);
      this.deps.onStatusChange?.(finishedStatus);
      this.deps.log({
        kind: 'credits-card-run',
        cardId: req.cardId,
        mode: req.mode,
        model: req.model,
        cwd: resolvedCwd,
        ok: false,
        error: errMsg
      });
      return { ok: false, error: errMsg, run: finishedStatus };
    } finally {
      this.active.delete(req.cardId);
      if (payloadWritten && payloadFile) {
        try { rmSync(payloadFile, { force: true }); } catch { /* best-effort cleanup */ }
      }
    }
  }
}
