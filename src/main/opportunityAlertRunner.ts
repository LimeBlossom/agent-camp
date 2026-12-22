/**
 * Sends opportunity alerts from a timer outside Camp, so they arrive while Camp is closed. Only reads the hive.
 * Usage: node opportunityAlertRunner.js <settings.json>
 * Settings: { "hiveRoot": "...", "stateFile": "...", "command": ["program", "arg", "{message}"], "leads"?: { "step": [3,1,0], "closing": [14,7,3,1,0] } }
 * The command delivers one message ({message} is replaced by its text) and must exit 0 only when it was delivered.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { DEFAULT_ALERT_LEADS, alertMessage, localDay, opportunityViews, planOpportunityAlerts, type AlertLeads, type OpportunityAlert } from '../shared/opportunities';
import { OPPORTUNITIES_FILE, OPPORTUNITY_CHANGES_DIR, queuedChanges, readCards, readOpportunities } from './opportunityStore';

export interface AlertSettings { hiveRoot: string; stateFile: string; command: string[]; leads?: Partial<AlertLeads> }

const MESSAGE_SLOT = '{message}';
const SEND_TIMEOUT_MS = 60_000;
/** Camp applies a queued change within seconds, so one this old means Camp is closed or stuck. */
const QUEUE_STUCK_MS = 86_400_000;
const SYSTEM_ID = 'camp';

export function readSettings(file: string): AlertSettings {
  const s = JSON.parse(fs.readFileSync(file, 'utf8')) as AlertSettings;
  if (!s.hiveRoot || !s.stateFile || !Array.isArray(s.command) || !s.command.some((a) => a.includes(MESSAGE_SLOT))) {
    throw new Error(`${file} needs hiveRoot, stateFile and a command with ${MESSAGE_SLOT}`);
  }
  return s;
}

/** Everything due now. A state that cannot be read is itself an alert: silence would look like "nothing due". */
export function dueAlerts(settings: AlertSettings, now: Date, everSent: boolean): OpportunityAlert[] {
  const today = localDay(now);
  const system = (key: string, line: string): OpportunityAlert => ({ key: `${SYSTEM_ID}:${key}:${today}`, opportunityId: SYSTEM_ID, heading: 'Opportunities', line });
  try {
    if (!fs.existsSync(settings.hiveRoot)) return [system('unreadable', `Cannot check them: ${settings.hiveRoot} does not exist`)];
    const stuck = queuedChanges(settings.hiveRoot).filter(({ file }) =>
      now.getTime() - fs.statSync(path.join(settings.hiveRoot, OPPORTUNITY_CHANGES_DIR, file)).mtimeMs > QUEUE_STUCK_MS);
    const out = stuck.length ? [system('queue', `${stuck.length} saved change${stuck.length === 1 ? '' : 's'} waiting for Camp to start`)] : [];
    if (!fs.existsSync(path.join(settings.hiveRoot, OPPORTUNITIES_FILE))) {
      return everSent ? [...out, system('unreadable', 'Cannot check them: the opportunities file is gone')] : out;
    }
    const views = opportunityViews(readOpportunities(settings.hiveRoot), readCards(settings.hiveRoot), today);
    return [...out, ...planOpportunityAlerts(views, today, { ...DEFAULT_ALERT_LEADS, ...settings.leads })];
  } catch (e) {
    return [system('unreadable', `Cannot check them: ${e instanceof Error ? e.message : String(e)}`)];
  }
}

export function runAlerts(settings: AlertSettings, send: (message: string) => void, now = new Date()): number {
  let sent: string[] = [];
  const ran = fs.existsSync(settings.stateFile);
  // A damaged state file repeats alerts, which is better than losing one.
  try { if (ran) sent = (JSON.parse(fs.readFileSync(settings.stateFile, 'utf8')) as { sent: string[] }).sent ?? []; } catch { sent = []; }
  const due = dueAlerts(settings, now, sent.length > 0);
  const fresh = due.filter((a) => !sent.includes(a.key));
  if (!fresh.length) return 0;
  // One message per opportunity: a channel that cuts long messages cannot cut one off the end of a batch.
  for (const id of [...new Set(fresh.map((a) => a.opportunityId))]) {
    const mine = fresh.filter((a) => a.opportunityId === id);
    send(alertMessage(mine));
    sent = [...sent, ...mine.map((a) => a.key)];
    fs.mkdirSync(path.dirname(settings.stateFile), { recursive: true });
    fs.writeFileSync(`${settings.stateFile}.tmp`, JSON.stringify({ sent }, null, 2), 'utf8');
    fs.renameSync(`${settings.stateFile}.tmp`, settings.stateFile);
  }
  return fresh.length;
}

export function commandSender(command: readonly string[]): (message: string) => void {
  return (message) => {
    const [program, ...args] = command.map((a) => a.split(MESSAGE_SLOT).join(message));
    execFileSync(program, args, { stdio: ['ignore', 'inherit', 'inherit'], timeout: SEND_TIMEOUT_MS });
  };
}

if (process.argv[1] && /opportunityAlertRunner\.js$/.test(process.argv[1])) {
  const settings = readSettings(process.argv[2] ?? '');
  console.log(`${runAlerts(settings, commandSender(settings.command))} opportunity alert(s) sent`);
}
