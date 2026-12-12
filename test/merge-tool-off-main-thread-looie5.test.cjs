'use strict';

// Card looie5: the merge tool's git work in campTools (mergeBranch, queueBrokerPush: a long run of spawnSync calls) runs in
// the camp MCP server, a separate stdio process (campMcpServer.ts), never on Camp's main thread. This pins that: no main-process
// module may import mergeBranch or the other sync merge helpers from campTools, and the only caller of the tool handler is the server.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const SRC = path.join(__dirname, '..', 'src', 'main');
const files = fs.readdirSync(SRC).filter((f) => f.endsWith('.ts'));
const read = (f) => fs.readFileSync(path.join(SRC, f), 'utf8');

// What campTools exports that runs git synchronously for the merge tool.
const SYNC_MERGE_EXPORTS = ['mergeBranch', 'mcpMergeCloseout', 'resolveMergeCard'];

test('mergeBranch is called only from the camp MCP tool handler inside campTools', () => {
  const callers = files.filter((f) => f !== 'campTools.ts' && /\bmergeBranch\b/.test(read(f)));
  assert.deepEqual(callers, [], 'a main-process module uses mergeBranch: its spawnSync would block Camp');
});

test('no module imports the sync merge helpers from campTools except the MCP server path', () => {
  const offenders = [];
  for (const f of files.filter((x) => x !== 'campTools.ts')) {
    const src = read(f);
    for (const m of src.matchAll(/import\s*\{([^}]*)\}\s*from\s*'\.\/campTools'/g)) {
      const names = m[1].split(',').map((s) => s.replace(/\btype\b/, '').trim().split(/\s+as\s+/)[0]).filter(Boolean);
      for (const n of names) if (SYNC_MERGE_EXPORTS.includes(n)) offenders.push(`${f}: ${n}`);
    }
  }
  assert.deepEqual(offenders, []);
});

test('the only module that serves the campTools handlers is the stdio MCP server process', () => {
  const servers = files.filter((f) => /handleCampMcpCall(Awaited)?\b/.test(read(f)) && f !== 'campTools.ts');
  assert.deepEqual(servers, ['campMcpServer.ts']);
  assert.match(read('campMcpServer.ts'), /stdio|createInterface/, 'campMcpServer speaks JSON-RPC over stdio');
});
