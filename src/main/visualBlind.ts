/**
 * The blind naming behind a visual PASS (card 582): fresh safe-mode sessions, each in an empty folder holding only the
 * player-size image says what it is. The harness runs it, so the reviewer can neither lead the viewer nor type its answer.
 * Runs under plain node: no electron.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { removeTreeSync } from './removeTree';
import { campTempDir } from './campTempDir';
import { claudeHelperArgv, helperConclusion, helperUsageOf, HELPER_MODEL_CAPABLE, type HelperRun, type HelperUsage } from './claudeHelper';

/** Under the visual_verdict tool's own wait (campTools), so the reviewer gets the answer in the same call. */
export const BLIND_TIMEOUT_MS = 40_000;

export const BLIND_PROMPT = (file: string): string =>
  `Look at ${file} in this folder. Reply with only the name of the thing in it, in a few words.`;

/** `count` sessions at once, so they fit the tool's one wait. Any that gives no answer fails the whole hearing. */
export async function runBlindNamings(imagePath: string, run: HelperRun, count: number): Promise<{ answers: string[]; model: string; usages: (HelperUsage | undefined)[] }> {
  const settled = await Promise.allSettled(Array.from({ length: count }, () => runBlindNaming(imagePath, run)));
  const heard = settled.flatMap((s) => (s.status === 'fulfilled' ? [s.value] : []));
  const failed = settled.find((s): s is PromiseRejectedResult => s.status === 'rejected');
  if (failed) throw new Error(`${count - heard.length} of ${count} blind sessions gave no answer (${failed.reason instanceof Error ? failed.reason.message : String(failed.reason)})`);
  return { answers: heard.map((h) => h.answer), model: HELPER_MODEL_CAPABLE, usages: heard.map((h) => h.usage) };
}

export async function runBlindNaming(imagePath: string, run: HelperRun): Promise<{ answer: string; model: string; usage?: HelperUsage }> {
  const dir = campTempDir('view');
  try {
    const file = `image${path.extname(imagePath).toLowerCase()}`;
    fs.copyFileSync(imagePath, path.join(dir, file));
    const res = await run(claudeHelperArgv({ task: BLIND_PROMPT(file), model: HELPER_MODEL_CAPABLE }), dir, { signal: AbortSignal.timeout(BLIND_TIMEOUT_MS) });
    const out = helperConclusion(res.stdout);
    const answer = out.text.trim();
    if (res.code !== 0 || !out.ok || !answer) throw new Error(answer || `claude exited ${res.code} with no answer`);
    return { answer, model: HELPER_MODEL_CAPABLE, usage: helperUsageOf(res.stdout, HELPER_MODEL_CAPABLE) };
  } finally {
    removeTreeSync(dir);
  }
}
