/**
 * `<hive>/bin/runtime/hive-archive [file]`: appends older or superseded memory to the agent's own
 * memory-archive.md under a dated header, reading stdin when no file is given. The archive grows to
 * megabytes, so a worker adds to it through this append and never Reads it whole first.
 * `hive-archive --move <fixed-string> [--move ...] [--all] [file]` is the safe trim: it takes the lines
 * containing each fixed string out of file (default: memory.md), appends them to the archive and rewrites
 * file through a temp file plus rename. It refuses an empty pattern, a pattern matching no line, and a
 * move of more than half the file's lines unless --all is passed (card 2196: an empty sed line number
 * once archived and deleted a whole memory.md). A flag given where a pattern belongs is refused. The rewrite is
 * staged before the archive append and the append rolled back when the rename fails, so a failure leaves each
 * line in exactly one file; moving lines out of AGENT_DIR/memory.md sets the backstop's write-pending marker
 * and copies the staged rewrite to its last-good copy before the rename (card 2204: an intended trim is not a wipe).
 * Exit 0 on append, 1 when the input or archive cannot be read or written, 2 on misuse
 * (no AGENT_DIR, extra arguments, or nothing to archive).
 */
import { MEMORY_SNAPSHOT_FILE, MEMORY_WRITE_PENDING_FILE } from './memoryGuard';

export const HIVE_ARCHIVE_CJS = `'use strict';
const fs = require('node:fs');
const path = require('node:path');
const dir = process.env.AGENT_DIR;
const usage = 'usage: hive-archive [file] | hive-archive --move <fixed-string> [--move ...] [--all] [file] (needs AGENT_DIR)\\n';
const argv = process.argv.slice(2);
const patterns = [];
let all = false;
const args = [];
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--move') { i++; patterns.push(i < argv.length ? argv[i] : ''); }
  else if (argv[i] === '--all') all = true;
  else args.push(argv[i]);
}
const moving = patterns.length > 0;
const flag = patterns.find((p) => /^--[a-z][\\w-]*$/.test(p));
if (flag) { process.stderr.write('hive-archive: ' + flag + ' is a flag, not a pattern; put the text to move right after --move. Nothing moved.\\n'); process.exit(2); }
if (!dir || args.length > 1 || (all && !moving) || argv.includes('--move') !== moving) { process.stderr.write(usage); process.exit(2); }
const archive = path.join(dir, 'memory-archive.md');
if (moving) {
  const target = args.length ? args[0] : path.join(dir, 'memory.md');
  // Moving out of the agent's own memory.md holds the backstop off (its write-pending marker) and makes the
  // staged rewrite the last-good copy before the rename, so the backstop never sees the trim as a wipe.
  const ownMemory = path.resolve(target) === path.resolve(dir, 'memory.md');
  const pending = path.join(dir, '${MEMORY_WRITE_PENDING_FILE}');
  const snapshot = path.join(dir, '${MEMORY_SNAPSHOT_FILE}');
  const release = () => { if (ownMemory) { try { fs.unlinkSync(pending); } catch { /* none */ } } };
  const fail = (code, msg) => { release(); process.stderr.write('hive-archive: ' + msg + '\\n'); process.exit(code); };
  if (patterns.some((p) => !p.length)) fail(2, 'empty --move pattern refused; ' + target + ' unchanged');
  let text;
  try { text = fs.readFileSync(target, 'utf8'); } catch (e) { fail(1, 'cannot read ' + target + ': ' + (e && e.message)); }
  const lines = text.split('\\n');
  const trailing = lines.length && lines[lines.length - 1] === '';
  if (trailing) lines.pop();
  for (const p of patterns) {
    if (!lines.some((l) => l.includes(p))) fail(2, 'no line in ' + target + ' contains ' + JSON.stringify(p) + '; nothing moved, file unchanged');
  }
  const hit = lines.map((l) => patterns.some((p) => l.includes(p)));
  const movedLines = lines.filter((_, i) => hit[i]);
  if (!all && movedLines.length * 2 > lines.length) fail(2, 'would move ' + movedLines.length + ' of ' + lines.length + ' lines (more than half); pass --all to allow it. ' + target + ' unchanged');
  const kept = lines.filter((_, i) => !hit[i]);
  const lead = fs.existsSync(archive) && fs.statSync(archive).size > 0 ? '\\n' : '';
  const chunk = lead + '## Archived ' + new Date().toISOString().slice(0, 10) + '\\n\\n' + movedLines.join('\\n') + '\\n';
  const tmp = target + '.move-tmp';
  const dropTmp = () => { try { fs.unlinkSync(tmp); } catch { /* not written */ } };
  if (ownMemory) {
    try { fs.writeFileSync(pending, ''); }
    catch (e) { fail(1, 'cannot hold the memory backstop off (' + pending + '): ' + (e && e.message) + '; nothing moved'); }
  }
  try { fs.writeFileSync(tmp, kept.join('\\n') + (kept.length && trailing ? '\\n' : '')); }
  catch (e) { dropTmp(); fail(1, 'cannot stage the rewrite of ' + target + ': ' + (e && e.message) + '; nothing moved'); }
  if (ownMemory) {
    try { fs.copyFileSync(tmp, snapshot); }
    catch (e) { dropTmp(); fail(1, 'cannot refresh the memory snapshot ' + snapshot + ': ' + (e && e.message) + '; nothing moved'); }
  }
  let archivedSize = -1;
  try { archivedSize = fs.statSync(archive).size; } catch { /* no archive yet */ }
  try { fs.appendFileSync(archive, chunk); }
  catch (e) { dropTmp(); fail(1, 'cannot append to ' + archive + ': ' + (e && e.message) + '; nothing moved'); }
  try { fs.renameSync(tmp, target); }
  catch (e) {
    dropTmp();
    try { if (archivedSize < 0) fs.unlinkSync(archive); else fs.truncateSync(archive, archivedSize); } catch { /* best effort */ }
    if (ownMemory) { try { fs.copyFileSync(target, snapshot); } catch { /* the untrimmed file stays above the floor */ } }
    fail(1, 'cannot rewrite ' + target + ': ' + (e && e.message) + '; nothing moved');
  }
  release();
  process.stdout.write('moved ' + movedLines.length + ' lines to ' + archive + '; ' + target + ' now ' + kept.length + ' lines, ' + fs.statSync(target).size + ' bytes\\n');
  process.exit(0);
}
let body;
try {
  body = fs.readFileSync(args.length ? args[0] : 0, 'utf8');
} catch (e) {
  process.stderr.write('hive-archive: cannot read ' + (args[0] || 'stdin') + ': ' + (e && e.message) + '\\n');
  process.exit(1);
}
if (!body.trim()) { process.stderr.write('hive-archive: nothing to archive\\n'); process.exit(2); }
const lead = fs.existsSync(archive) && fs.statSync(archive).size > 0 ? '\\n' : '';
const chunk = lead + '## Archived ' + new Date().toISOString().slice(0, 10) + '\\n\\n' + body.replace(/\\s+$/, '') + '\\n';
try {
  fs.appendFileSync(archive, chunk);
} catch (e) {
  process.stderr.write('hive-archive: cannot append to ' + archive + ': ' + (e && e.message) + '\\n');
  process.exit(1);
}
process.stdout.write('appended ' + Buffer.byteLength(chunk) + ' bytes to ' + archive + '\\n');
`;
