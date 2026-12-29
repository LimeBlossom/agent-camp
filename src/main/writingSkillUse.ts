// Card 827: did the worker load the game-writing skill before the commit that added player text? Read from the
// card's session transcripts (card.models). A commit no readable transcript covers is 'unknown': the Boss checks
// it (writingLoadAccept), since a send-back the worker cannot satisfy would only bounce to the cap.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export type LoadState = true | false | 'unknown';
export interface WritingLoadHold { keys: string[] }
type ModelRun = { session?: string; start?: string; end?: string };

const GAME_WRITING = /(^|:)game-writing$/;

/** Times (ms) of every game-writing Skill call in a Claude transcript (JSONL); the plugin form counts too. */
export function skillLoadTimes(text: string): number[] {
  const out: number[] = [];
  for (const line of text.split('\n')) {
    if (!line.includes('game-writing')) continue;
    let rec: { type?: unknown; timestamp?: unknown; message?: { content?: unknown } };
    try { rec = JSON.parse(line); } catch { continue; }
    if (rec.type !== 'assistant' || typeof rec.timestamp !== 'string' || !Array.isArray(rec.message?.content)) continue;
    const at = Date.parse(rec.timestamp);
    if (!Number.isFinite(at)) continue;
    for (const c of rec.message!.content as Array<{ type?: unknown; name?: unknown; input?: { skill?: unknown } }>) {
      if (c?.type === 'tool_use' && c.name === 'Skill' && typeof c.input?.skill === 'string' && GAME_WRITING.test(c.input.skill)) { out.push(at); break; }
    }
  }
  return out;
}

/** A load counts only strictly before the commit (git times are whole seconds, so the same second is not before). */
export function loadState(commitMs: number, times: number[] | undefined): LoadState {
  if (!times) return 'unknown';
  return times.some((t) => t < commitMs);
}

/** The session that was running when the commit was made: only its own loads count, so a stale load in an
 *  earlier session never covers a later worker's wording. */
export function sessionAt(models: readonly ModelRun[] | undefined, commitMs: number): ModelRun | undefined {
  return [...(models ?? [])].reverse().find((r) => {
    const s = Date.parse(r.start ?? '');
    const e = r.end ? Date.parse(r.end) : Infinity;
    return Number.isFinite(s) && s <= commitMs && commitMs <= (Number.isFinite(e) ? e : Infinity);
  });
}

/** The accept key that follows a commit through a rebase. */
export const patchKey = (id: string): string => `patch:${id}`;
export const isPatchKey = (key: string): boolean => key.startsWith('patch:');

/** The commit's load state and its hold key (`<session>:<sha7>`). An accepted key counts as loaded; an accepted patch
 *  only stands in for a transcript that cannot be read, never for one that shows no load. */
export function commitLoad(opts: { models?: readonly ModelRun[]; sha: string; commitMs: number; accepted?: readonly string[]; read?: (sid: string) => string | undefined; patchId?: () => string | undefined }): { state: LoadState; key: string } {
  const run = sessionAt(opts.models, opts.commitMs);
  const key = `${run?.session ?? 'none'}:${opts.sha.slice(0, 7)}`;
  if (opts.accepted?.includes(key)) return { state: true, key };
  const text = run?.session ? (opts.read ?? readClaudeTranscript)(run.session) : undefined;
  const state = loadState(opts.commitMs, text === undefined ? undefined : skillLoadTimes(text));
  const patch = state === 'unknown' ? opts.patchId?.() : undefined;
  return { state: patch && opts.accepted?.includes(patchKey(patch)) ? true : state, key };
}

/** ~/.claude/projects/<dir>/<sid>.jsonl, or undefined (an Antigravity or Codex session, a missing file). */
export function readClaudeTranscript(sid: string): string | undefined {
  if (!/^[\w-]+$/.test(sid)) return undefined;
  const root = path.join(os.homedir(), '.claude', 'projects');
  try {
    for (const dir of readdirSync(root)) {
      const f = path.join(root, dir, `${sid}.jsonl`);
      if (existsSync(f)) return readFileSync(f, 'utf8');
    }
  } catch { /* no projects folder */ }
  return undefined;
}

/** One Boss hold per set of unknown keys: keys already accepted, or already on the open hold, never hold again. */
export function planWritingHold(opts: { unknownKeys: readonly string[]; accepted: readonly string[]; hold: WritingLoadHold | undefined }): { action: 'hold' | 'none'; keys: string[] } {
  const keys = opts.unknownKeys.filter((k) => !opts.accepted.includes(k));
  if (!keys.length) return { action: 'none', keys: [] };
  if (opts.hold && keys.every((k) => opts.hold!.keys.includes(k))) return { action: 'none', keys: opts.hold.keys };
  return { action: 'hold', keys };
}

/** The Boss's writingLoadAccept: the held keys become accepted and the hold clears. A worker is refused. */
export function applyLoadAccept(opts: { hold: WritingLoadHold | undefined; accepted: readonly string[] }, by: 'boss' | 'worker'): { ok: boolean; accepted: string[]; hold: WritingLoadHold | undefined; reason?: string } {
  const accepted = [...opts.accepted];
  if (by !== 'boss') return { ok: false, accepted, hold: opts.hold, reason: 'only the Boss accepts an unverified game-writing load' };
  if (!opts.hold) return { ok: false, accepted, hold: undefined, reason: 'the card has no game-writing load hold' };
  for (const k of opts.hold.keys) if (!accepted.includes(k)) accepted.push(k);
  return { ok: true, accepted, hold: undefined };
}
