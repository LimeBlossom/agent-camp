/**
 * The env block of ~/.claude/settings.json overrides a Claude session's process env, so a launch value
 * Camp passes only in the process env loses to the user's own (card 708: every agent compacted at the
 * user's window). The env block of the --settings file is a layer above both. Measured on 2.1.357: with
 * 183000 in the user settings, a process env of 250000 gave a 183k window and --settings env gave 250k.
 */
import { readFileSync } from 'node:fs';
import { isAbsolute, relative } from 'node:path';

const CLAUDE_SETTING_RE = /^CLAUDE_CODE_/;
/** A credential stays out of the file and out of argv. */
const CREDENTIAL_RE = /_(TOKEN|KEY|SECRET)$/;

/** The launch env values a user's settings env could override: every CLAUDE_CODE_* that is not a credential. */
export function settingsEnvOf(env: Record<string, string> | undefined): Record<string, string> {
  return Object.fromEntries(Object.entries(env ?? {}).filter(([k]) => CLAUDE_SETTING_RE.test(k) && !CREDENTIAL_RE.test(k)));
}

function isInside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

/** Puts the final launch env's CLAUDE_CODE_* values in the session's --settings env and returns the argv.
 *  Camp's own settings file (under `hiveRoot`) is updated in place; a launch without --settings gets an
 *  inline one. A settings file Camp did not write is the user's choice for that session and is left alone. */
export function withSettingsEnv(
  args: string[],
  env: Record<string, string> | undefined,
  hiveRoot: string | null | undefined,
  writeJson: (path: string, value: object) => void
): string[] {
  const set = settingsEnvOf(env);
  if (Object.keys(set).length === 0) return args;
  if (args.some((a) => a.startsWith('--settings='))) return args;
  const at = args.lastIndexOf('--settings');
  if (at < 0) return ['--settings', JSON.stringify({ env: set }), ...args];
  const value = args[at + 1] ?? '';
  const merged = (json: string): object => {
    const settings = JSON.parse(json) as { env?: Record<string, string> };
    return { ...settings, env: { ...settings.env, ...set } };
  };
  if (value.trimStart().startsWith('{')) return [...args.slice(0, at + 1), JSON.stringify(merged(value)), ...args.slice(at + 2)];
  if (hiveRoot && isInside(hiveRoot, value)) writeJson(value, merged(readFileSync(value, 'utf8')));
  return args;
}
