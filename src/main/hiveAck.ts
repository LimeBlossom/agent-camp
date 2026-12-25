/** Process claim (test/process-claims.test.cjs): how an agent files its mail. */
export const ACK_CLAIM = 'File routine mail with `hive-ack <id>...`; action-required notices need `hive-ack <id> --action "action or tracked recovery"`.';

/**
 * `<hive>/bin/runtime/hive-ack <id>...`: files handled inbox messages into inbox/.done in
 * one call. Camp's agent guard refuses a delete under `$AGENT_DIR/inbox`, so without this
 * a worker spends a copy, a compare and an unlink as separate model calls per message.
 * Exit 0 when every id is filed (or already was), 1 when one is unknown, 2 on misuse.
 */
export const HIVE_ACK_CJS = `'use strict';
const fs = require('node:fs');
const path = require('node:path');
const dir = process.env.AGENT_DIR;
const ids = process.argv.slice(2);
let action = null;
const actionFlag = ids.indexOf('--action');
if (actionFlag >= 0) {
  if (actionFlag === 0 || !ids[actionFlag + 1] || actionFlag + 2 !== ids.length) { process.stderr.write('usage: hive-ack <id>... [--action "recorded action or tracked recovery"] (needs AGENT_DIR)\\n'); process.exit(2); }
  action = ids[actionFlag + 1]; ids.splice(actionFlag);
}
if (!dir || !ids.length) { process.stderr.write('usage: hive-ack <id>... [--action "recorded action or tracked recovery"] (needs AGENT_DIR)\\n'); process.exit(2); }
const inbox = path.join(dir, 'inbox');
const done = path.join(inbox, '.done');
let failed = false;
for (const raw of ids) {
  const file = raw.endsWith('.json') ? raw : raw + '.json';
  if (file.includes('/') || file.includes('\\\\') || file.startsWith('.')) {
    process.stderr.write('hive-ack: ' + raw + ' is not an inbox message id\\n'); failed = true; continue;
  }
  const from = path.join(inbox, file);
  const to = path.join(done, file);
  try {
    const current = fs.existsSync(from) ? JSON.parse(fs.readFileSync(from, 'utf8')) : null;
    const filed = !current && fs.existsSync(to) ? JSON.parse(fs.readFileSync(to, 'utf8')) : null;
    const requiresAction = current?.action_required === true || filed?.action_required === true;
    const actionFile = path.join(done, file.replace(/\\.json$/, '.action.json'));
    if (requiresAction && !action && !fs.existsSync(actionFile)) {
      process.stderr.write('hive-ack: ' + raw + ' requires --action with a recorded action or tracked recovery\\n'); failed = true; continue;
    }
    if (requiresAction && action) {
      fs.mkdirSync(done, { recursive: true });
      fs.writeFileSync(path.join(done, file.replace(/\\.json$/, '.action.json')), JSON.stringify({ id: current.id || raw, action }), 'utf8');
    }
    if (fs.existsSync(from)) {
      fs.mkdirSync(done, { recursive: true });
      fs.renameSync(from, to);
    }
    if (fs.existsSync(to) && !fs.existsSync(from)) { process.stdout.write('filed ' + file + '\\n'); continue; }
    process.stderr.write('hive-ack: no inbox message ' + raw + '\\n');
  } catch (e) {
    process.stderr.write('hive-ack: ' + raw + ': ' + (e && e.message) + '\\n');
  }
  failed = true;
}
process.exit(failed ? 1 : 0);
`;

export function hiveAckSh(nodeExe: string, cjsPath: string): string {
  return `#!/bin/sh\nELECTRON_RUN_AS_NODE=1 exec "${nodeExe}" "${cjsPath}" "$@"\n`;
}
