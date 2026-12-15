'use strict';

// Card camp-mcp-server-electron-crash-r2: the Camp MCP server must load under plain node.
// Static guard: follow runtime (non-type) imports from the MCP entry and fail on any path to electron or config.ts.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('../test-support/repo-read.cjs');
const path = require('node:path');

const repoRoot = path.resolve(__dirname, '..');
const IMPORT = /(?:import|export)(?!\s+type\b)\s[^'"]*?from\s*['"]([^'"]+)['"]|import(?!\s+type\b)\s*['"]([^'"]+)['"]|require\(\s*['"]([^'"]+)['"]\s*\)/g;

function resolveLocal(from, spec) {
  const base = path.resolve(path.dirname(from), spec);
  for (const cand of [`${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts'), base]) {
    if (fs.existsSync(cand) && fs.statSync(cand).isFile()) return cand;
  }
  return null;
}

function runtimeChain(entry) {
  const parent = new Map([[entry, null]]);
  const queue = [entry];
  const hits = [];
  while (queue.length) {
    const file = queue.shift();
    const src = fs.readFileSync(file, 'utf8');
    IMPORT.lastIndex = 0;
    let m;
    while ((m = IMPORT.exec(src))) {
      const spec = m[1] || m[2] || m[3];
      if (spec === 'electron' || spec === 'electron/main') {
        const chain = [];
        for (let c = file; c; c = parent.get(c)) chain.unshift(path.relative(repoRoot, c));
        hits.push(`${chain.join(' -> ')} -> ${spec}`);
      }
      if (!spec.startsWith('.')) continue;
      const target = resolveLocal(file, spec);
      if (target && !parent.has(target)) { parent.set(target, file); queue.push(target); }
    }
  }
  return { hits, visited: parent };
}

test('the Camp MCP server import graph reaches neither electron nor config.ts at runtime', () => {
  const { hits, visited } = runtimeChain(path.join(repoRoot, 'src/main/campMcpServer.ts'));
  assert.ok(visited.size > 20, 'the walk followed the real import graph');
  assert.deepEqual(hits, [], `electron reachable from campMcpServer:\n${hits.join('\n')}`);
  const reachesConfig = [...visited.keys()].some((f) => path.basename(f) === 'config.ts');
  assert.equal(reachesConfig, false, 'config.ts (which imports electron) is not in the MCP server graph');
});
