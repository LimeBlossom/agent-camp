/**
 * Card 2493: filing a long job (the camp_helper request_job tool). Kept free of Electron and the broker so the
 * stdio helper server can load it; src/main/jobRunner.ts runs what is filed here.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isJobKind, type JobKind } from '../shared/jobResults';

export const REQUEST_JOB_TOOL = 'request_job';
export const JOB_REQUESTS_DIR = 'job-requests';
export const JOB_RESULTS_DIR = 'job-results';
/** The most characters of a failed job's output tail that go on the card verbatim. */
export const JOB_FAILURE_TAIL_CHARS = 4000;
export const JOB_TIMEOUT_SEC_DEFAULT = 1800;
export const JOB_TIMEOUT_SEC_MAX = 3600;
/** Jobs running at once across the floor; each agent runs one at a time. */
export const JOB_MAX_CONCURRENT_DEFAULT = 2;

/** The line every provider's pack and the tool result carry: a filed job is not waited on. */
export const END_TURN_AFTER_JOB = 'Then end your turn: the result lands on your card (jobResults) and a fresh session starts on it. Never wait or poll for it.';

export interface JobRequest {
  cardId?: string;
  kind: Exclude<JobKind, 'unity'>;
  /** Every kind but splat. */
  command?: string[];
  /** kind splat: the export script, its clips and the worktree (splatExport.ts checks it). */
  spec?: unknown;
  cwd?: string;
  timeoutSec?: number;
}

/** Writes a job request for an agent. kind unity goes to the Unity broker's queue with spec as the request. */
export function fileJobRequest(agentDir: string, args: Record<string, unknown>, nowMs: number): { ok: true; text: string } | { ok: false; text: string } {
  const kind = args.kind;
  if (!isJobKind(kind)) return { ok: false, text: 'request_job needs "kind": unity, splat, test, build, bake or command' };
  const cardId = typeof args.cardId === 'string' && args.cardId.trim() ? args.cardId.trim() : undefined;
  const jobId = `${kind}-${nowMs}`;
  if (kind === 'unity') {
    const spec = args.spec;
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) return { ok: false, text: 'request_job kind unity needs "spec": the Unity request object (project, executeMethod, args, env, timeoutSec)' };
    const dir = join(agentDir, 'unity-requests');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${jobId}.json`), JSON.stringify({ ...spec, ...(cardId ? { cardId } : {}) }, null, 2) + '\n', 'utf8');
    return { ok: true, text: `Unity request ${jobId} queued with the broker. ${END_TURN_AFTER_JOB}` };
  }
  const command = args.command;
  const splat = kind === 'splat';
  if (splat && (!args.spec || typeof args.spec !== 'object' || Array.isArray(args.spec))) {
    return { ok: false, text: 'request_job kind splat needs "spec": {script: "tools/<monster>.py", clips: [...], project?}' };
  }
  if (splat && !(args.spec as { clips?: unknown }).clips) {
    return { ok: false, text: 'request_job kind splat needs "clips" in its spec: name every clip to export, so a stopped export can continue' };
  }
  if (!splat && (!Array.isArray(command) || command.length === 0 || !command.every((a) => typeof a === 'string'))) {
    return { ok: false, text: 'request_job needs "command": the argv to run, such as ["npm", "test"]' };
  }
  const req: JobRequest = {
    ...(cardId ? { cardId } : {}), kind, ...(splat ? { spec: args.spec } : { command: command as string[] }),
    ...(typeof args.cwd === 'string' && args.cwd ? { cwd: args.cwd } : {}),
    ...(typeof args.timeoutSec === 'number' ? { timeoutSec: args.timeoutSec } : {})
  };
  const dir = join(agentDir, JOB_REQUESTS_DIR);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${jobId}.json`), JSON.stringify(req, null, 2) + '\n', 'utf8');
  return { ok: true, text: `Job ${jobId} queued. ${END_TURN_AFTER_JOB}` };
}

export function requestJobTool(): { name: string; description: string; inputSchema: Record<string, unknown> } {
  return {
    name: REQUEST_JOB_TOOL,
    description: `Run a long job outside your session: a test suite, build, bake or Unity run. ${END_TURN_AFTER_JOB}`,
    inputSchema: {
      type: 'object',
      properties: {
        cardId: { type: 'string', description: 'The card the job is for (defaults to your only active card).' },
        kind: { type: 'string', enum: ['unity', 'splat', 'test', 'build', 'bake', 'command'] },
        command: { type: 'array', items: { type: 'string' }, description: 'argv to run in your jail (not for unity or splat).' },
        cwd: { type: 'string', description: 'Folder to run in (default: your working folder).' },
        timeoutSec: { type: 'number', description: `Default ${JOB_TIMEOUT_SEC_DEFAULT}, max ${JOB_TIMEOUT_SEC_MAX}.` },
        spec: { type: 'object', description: 'kind unity: the Unity request object. kind splat (a SplatSprites strip export, on the graphics card): {script: "tools/<monster>.py", clips: [every clip to export], project?}; the same request again continues a stopped one.' }
      },
      required: ['kind']
    }
  };
}
