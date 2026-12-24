import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setStartTemplateLoader } from '../shared/dormantWake';

/** Standard keys for harness-authored message templates. */
export type MessageTemplateKey =
  | 'drainForStop'
  | 'workerReapedTokenCap'
  | 'workerReapedIdle'
  | 'workerWorktreeReclaimed'
  | 'unityPrompt'
  | 'startPrompt';

/** Canonical bundled fallbacks for harness-authored message bodies. */
export const BUNDLED_MESSAGE_TEMPLATES: Readonly<Record<Exclude<MessageTemplateKey, 'startPrompt'>, string>> = Object.freeze({
  drainForStop:
    'You have {{count}} new hive message(s) in your inbox. Address them before finishing:\n' +
    '{{lines}}\n' +
    'Open the files in {{inboxDir}} for full detail, act on each, then move handled ones to {{doneDir}}. Reply via your outbox if a message requires it.',

  workerReapedTokenCap:
    'Worker {{workerId}} used {{used}} tokens (> its cap of {{tokenCap}}) and was reaped. Any committed work on its branch is preserved for you.',

  workerReapedIdle:
    'Worker {{workerId}} produced no output for {{idleMinutes}} min (> the {{capMinutes}} min cap) and never signaled done, so it was reaped. Any committed work on its branch is preserved for you.',

  workerWorktreeReclaimed:
    'The preserved worktree for {{workerId}} is now integrated ({{detail}}), so it and its scratch dir were garbage-collected.\nWorktree: {{wtPath}}',

  unityPrompt:
    'UNITY: harness only; batch/GPU, no window. JSON {{requestsFile}}: ' +
    '{"project":"<agent/extra-dir project>","executeMethod":"Namespace.Class.Method","args":[],"env":{},"timeoutSec":600} (required). ' +
    'args: -runTests/-quit; -testPlatform/-testFilter/-testCategory/-assemblyNames/-buildTarget <v>; ' +
    '-testResults [<file>]. Harness adds -batchmode, -projectPath, -logFile, -force-vulkan (Vulkan-only GPU); reject others. ' +
    'executeMethod needs -quit unless it exits Unity; never with -runTests. timeoutSec: 600 default, 3600 max. ' +
    'Env: uppercase keys only; ban LD_*, PATH, HOME, DISPLAY, XAUTHORITY, UNITY_*, BWRAP*. ' +
    'Queue: 1 run/project, max 2 concurrent, 1 start/agent/5 min; extras wait. Group each change\'s tests; never rerun a pass. ' +
    'Reject open projects and cross-tree hardlinked Libraries. Never copy a Library into a worktree: ' +
    'a run without one gets a shared warm one. Then end your turn: the result lands on your card (jobResults) and a fresh session starts on it; never wait or poll. Result: result.json ' +
    '{ok, exitCode, reason, durationSec, logPath, outputs}, unity.log and MD_UNITY_OUT. Writes only in project/MD_UNITY_OUT. ' +
    'PlayerPrefs: copy user values per run; discard after. Screenshots (ScreenCapture null in batch): ' +
    'PlayModeWindow.SetCustomRenderingResolution precedes EditorApplication.EnterPlaymode; switch root canvases ' +
    'Screen Space - Overlay to Screen Space - Camera; render Camera to RenderTexture and ReadPixels.'
});

type TemplateValues = Record<string, string | number | undefined | null>;

/** Fill `{{key}}` placeholders; a placeholder with no value is left as written. */
export function interpolateTemplate(template: string, values: TemplateValues = {}): string {
  return template.replace(/\{\{([A-Za-z0-9_-]+)\}\}/g, (match, param: string) => {
    const val = values[param];
    return val !== undefined && val !== null ? String(val) : match;
  });
}

/**
 * Read <hiveRoot>/prompts/messages/<key>.md afresh and fill it. Null (so the caller uses its built-in
 * text) when the root is unset, the key is unsafe, the file is missing, unreadable or blank, or it
 * names a placeholder this message has no value for.
 */
export function loadMessageTemplate(hiveRoot: string | null | undefined, key: string, values: TemplateValues = {}): string | null {
  if (!hiveRoot || !/^[A-Za-z][A-Za-z0-9_-]*$/.test(key)) return null;
  try {
    const raw = readFileSync(join(hiveRoot, 'prompts', 'messages', `${key}.md`), 'utf8');
    if (!raw.trim()) return null;
    for (const m of raw.matchAll(/\{\{([A-Za-z0-9_-]+)\}\}/g)) {
      if (values[m[1]] === undefined || values[m[1]] === null) return null;
    }
    return interpolateTemplate(raw, values);
  } catch {
    return null;
  }
}

/** The template override when present and valid, else `fallback` (text with placeholders, or a builder). */
export function renderMessageTemplate(
  hiveRoot: string | null | undefined,
  key: string,
  values: TemplateValues,
  fallback: string | ((v: TemplateValues) => string)
): string {
  const loaded = loadMessageTemplate(hiveRoot, key, values);
  if (loaded !== null) return loaded;
  return typeof fallback === 'function' ? fallback(values) : interpolateTemplate(fallback, values);
}

setStartTemplateLoader(loadMessageTemplate);
