/**
 * Unity inside an agent jail. The jail covers every installed editor binary with a script that refuses and names the
 * broker request to send, so neither a direct launch nor a repo script can start Unity from an agent's shell. The
 * covers exist only in the jail's mount namespace: the broker's own runs and the user's shell still see the editor.
 * An agent outside a jail is refused by unityGuard.ts, with the same text.
 */
import { chmodSync, existsSync, readdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { unityEditorRootUnder } from './unityLaunch';

/** The refusal script's name in the agent's jail network folder. */
export const JAIL_UNITY_REFUSAL = 'unity-refused.sh';

/** The shell's "found but cannot be run", which is not an exit code a Unity run returns. */
export const JAIL_UNITY_REFUSED_EXIT = 126;

/** Covers an editor when the plan has no refusal script: running it fails with "Permission denied". */
const NOT_EXECUTABLE = '/dev/null';

/** A file laid read-only over another inside the jail. */
export interface JailMask { src: string; dst: string }

/** Stands in for the project in the refusal's request when the launch did not name one. */
export const UNITY_PROJECT_PLACEHOLDER = '<absolute path of the Unity project>';

/** What a refused agent reads: the rule, and the broker request to send instead. */
export function unityRefusalText(project: string, agentDir: string): string {
  return [
    "refused: Unity does not run from an agent's shell inside Camp. Only Camp's Unity broker starts it.",
    `Send this request instead: call request_job with kind "unity" and this spec, or write the spec to ${agentDir}/unity-requests/<name>.json:`,
    `{"project":"${project}","args":["-quit"],"timeoutSec":600}`,
    'That compiles the project. Add "executeMethod" to run a method. Then end your turn: the broker reports the result to you.'
  ].join('\n');
}

/** The refusal also goes to -logFile, since a script that launches Unity may show only the log it asked for. */
const REFUSAL_SCRIPT = [
  '#!/bin/sh',
  `project='${UNITY_PROJECT_PLACEHOLDER}'`,
  "log=''",
  "prev=''",
  'for a in "$@"; do',
  '  case "$prev" in',
  '    -[pP]roject[pP]ath) case "$a" in /*) project=$a ;; *) project=$PWD/$a ;; esac ;;',
  '    -[lL]og[fF]ile) log=$a ;;',
  '  esac',
  '  prev=$a',
  'done',
  "agent=${AGENT_DIR:-'$AGENT_DIR'}",
  'message() {',
  'cat <<REFUSED',
  // The heredoc expands these two shell variables.
  unityRefusalText('$project', '$agent'),
  'REFUSED',
  '}',
  'message >&2',
  'if [ -n "$log" ] && [ "$log" != - ]; then { message > "$log"; } 2>/dev/null; fi',
  `exit ${JAIL_UNITY_REFUSED_EXIT}`,
  ''
].join('\n');

/** Write the refusal script into a jail network folder. A running jail may be executing the old copy, so a changed
 *  script replaces it by rename: a half-written shell script would exit 0 and read as a Unity run that worked. */
export function installUnityRefusal(dir: string): string {
  const p = join(dir, JAIL_UNITY_REFUSAL);
  let current: string | null = null;
  try { current = readFileSync(p, 'utf8'); } catch { /* not written yet */ }
  if (current !== REFUSAL_SCRIPT) {
    const tmp = `${p}.${process.pid}.tmp`;
    writeFileSync(tmp, REFUSAL_SCRIPT);
    chmodSync(tmp, 0o755);
    renameSync(tmp, p);
  }
  return p;
}

/** Each installed editor binary, by real path, since a version folder may be a link and bwrap mounts on the real path. */
function installedEditors(root: string): string[] {
  let versions: string[];
  try { versions = readdirSync(root); } catch { return []; }
  return versions.flatMap((v) => {
    try { return [realpathSync(join(root, v, 'Editor', 'Unity'))]; } catch { return []; }
  });
}

/** The covers for every editor under the user's Unity Hub folder and the configured one. */
export function unityMasks(home: string, configuredRoot: string | undefined, netDir: string | undefined): JailMask[] {
  const script = netDir ? join(netDir, JAIL_UNITY_REFUSAL) : null;
  const src = script && existsSync(script) ? script : NOT_EXECUTABLE;
  const roots = [unityEditorRootUnder(home), ...(configuredRoot ? [configuredRoot] : [])];
  return [...new Set(roots.flatMap(installedEditors))].map((dst) => ({ src, dst }));
}
