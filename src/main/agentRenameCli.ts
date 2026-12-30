import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { dryRunAgentRename, renamePlaces, runDueSweeps } from './agentRename';
import { dropRenameRequest, queuedRename, requestAgentRename } from './agentRenameRequest';

// The hive-rename-agent script, and the search for left-over ids that a start forks. Both run under ELECTRON_RUN_AS_NODE,
// so nothing here or in what it imports may load electron. The first two arguments are the harness home and Camp's data folder.

const USAGE = 'usage: hive-rename-agent <agent-id> <new name> [--character <character>] [--dry-run], or hive-rename-agent <agent-id> --cancel';
const MB = 1e6;
const mb = (bytes: number): string => `${(bytes / MB).toFixed(1)} MB`;

function fail(text: string): never {
  process.stderr.write(`hive-rename-agent: ${text}\n`);
  process.exit(1);
}

function main(argv: readonly string[]): void {
  const [harnessHome, userData, ...args] = argv;
  if (!harnessHome || !userData) fail(USAGE);
  const places = renamePlaces(harnessHome, userData);
  if (args[0] === '--sweep') { runDueSweeps(places); return; }

  const words: string[] = [];
  let character: string | undefined;
  let dry = false;
  let cancel = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--dry-run') dry = true;
    else if (args[i] === '--cancel') cancel = true;
    else if (args[i] === '--character') { character = args[++i]; if (!character) fail(USAGE); }
    else if (args[i].startsWith('--')) fail(`${args[i]} is not an option. ${USAGE}`);
    else words.push(args[i]);
  }
  const [id, ...name] = words;
  const ask = { id, name: name.join(' ').trim(), character };
  if (!id || !!ask.name === cancel || (cancel && (dry || character))) fail(USAGE);

  if (dry) {
    const plan = dryRunAgentRename(places, ask);
    const lines = [`${id} would become ${plan.newId}.`,
      ...plan.moves.map((m) => `move ${m.from} -> ${m.to} (${mb(m.bytes)})`),
      ...plan.stores.filter((s) => s.rows).map((s) => `change ${s.name}: ${s.rows}`),
      ...plan.idleScratch.map((s) => `idle scratch, moves too: ${s.path} (${mb(s.bytes)})`),
      ...plan.refusals.map((r) => `not now: ${r}`)];
    process.stdout.write(lines.join('\n') + '\n');
    if (!plan.ok) process.exitCode = 1;
    return;
  }
  const caller = process.env.AGENT_ID;
  const { godId } = JSON.parse(readFileSync(join(harnessHome, 'hive', 'registry.json'), 'utf8')) as { godId?: string };
  if (caller && caller !== godId) fail('only the Boss or Lime renames an agent. --dry-run works for everyone.');
  if (cancel) {
    const hive = join(harnessHome, 'hive');
    const waiting = queuedRename(hive, id);
    dropRenameRequest(hive, id);
    process.stdout.write(waiting === null ? `No rename of ${id} waits.\n` : `Cancelled: ${id} is not renamed to ${waiting.name}.\n`);
    return;
  }
  const answer = requestAgentRename(places, ask);
  if (!answer.ok) fail(answer.error ?? 'refused');
  process.stdout.write(answer.queued
    ? `Queued: ${id} becomes ${answer.newId} (${ask.name}) at the next start of Camp. --cancel takes this back.\n`
    : `${id} already has this name; nothing is queued.\n`);
}

try { main(process.argv.slice(2)); } catch (e) { fail(e instanceof Error ? e.message : String(e)); }
