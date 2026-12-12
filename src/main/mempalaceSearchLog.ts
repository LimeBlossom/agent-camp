/**
 * `<hive>/bin/search-log/mempalace`: a PATH shim that runs the real `mempalace` unchanged and,
 * for `search`, appends one row to `<agentDir>/memory-search-log.jsonl`:
 * `{ts, agent, queryLen, hits, exitCode}`. The trial review could not say whether agents used
 * the shared memory search at all because nothing recorded a query. Total the rows with
 * `cat <hive>/agents/<star>/memory-search-log.jsonl | wc -l` (the query text is never logged,
 * only its length). The file is per agent because the agent jail writes only its own folder.
 * Logging is best effort: a failed append never changes what the search prints or its exit code.
 */
export const MEMPALACE_SEARCH_LOG_CJS = `'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const RECURSION_ENV = 'HIVE_MEMPALACE_SHIM';
if (process.env[RECURSION_ENV]) { process.stderr.write('mempalace: the hive logging shim ran itself instead of the real mempalace\\n'); process.exit(127); }
const me = fs.realpathSync(process.argv[1]);
const mine = [me, path.resolve(process.argv[1])];
const HEAD_BYTES = 4096;
// The shim on PATH is a wrapper that execs this file, so it is skipped by content, not by name.
const wrapsMe = (p) => {
  try {
    const fd = fs.openSync(p, 'r'); const b = Buffer.alloc(HEAD_BYTES);
    const n = fs.readSync(fd, b, 0, HEAD_BYTES, 0); fs.closeSync(fd);
    const head = b.subarray(0, n).toString('utf8');
    return mine.some((m) => head.includes(m));
  } catch { return false; }
};
const real = (process.env.PATH || '').split(path.delimiter).filter(Boolean).map((d) => path.join(d, 'mempalace'))
  .find((p) => { try { return fs.statSync(p).isFile() && fs.realpathSync(p) !== me && !wrapsMe(p); } catch { return false; } });
if (!real) { process.stderr.write('mempalace: not installed (no mempalace on PATH besides the hive logging shim)\\n'); process.exit(127); }
const args = process.argv.slice(2);
const FLAGS_WITH_VALUE = new Set(['--palace', '--backend']);
let sub = null, query = null;
for (let i = 0; i < args.length; i++) {
  if (FLAGS_WITH_VALUE.has(args[i])) { i++; continue; }
  if (args[i].startsWith('-')) continue;
  if (sub === null) sub = args[i]; else if (query === null) query = args[i];
}
const isSearch = sub === 'search';
const child = spawn(real, args, { env: { ...process.env, [RECURSION_ENV]: '1' }, stdio: ['inherit', isSearch ? 'pipe' : 'inherit', 'inherit'] });
let hits = 0, tail = '';
if (isSearch) child.stdout.on('data', (b) => {
  process.stdout.write(b);
  const lines = (tail + b.toString('utf8')).split('\\n');
  tail = lines.pop();
  for (const l of lines) if (/^\\s+\\[\\d+\\]\\s/.test(l)) hits++;
});
child.on('error', (e) => { process.stderr.write('mempalace: ' + e.message + '\\n'); process.exit(127); });
child.on('close', (code, signal) => {
  if (isSearch && /^\\s+\\[\\d+\\]\\s/.test(tail)) hits++;
  const dir = process.env.AGENT_DIR;
  if (isSearch && dir) {
    const row = { ts: new Date().toISOString(), agent: process.env.AGENT_ID || path.basename(dir), queryLen: (query || '').length, hits, exitCode: code === null ? signal : code };
    try { fs.appendFileSync(path.join(dir, 'memory-search-log.jsonl'), JSON.stringify(row) + '\\n'); } catch { /* best effort */ }
  }
  process.exit(code === null ? 1 : code);
});
`;
