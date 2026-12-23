'use strict';
// log.jsonl passed 180 MB while eight callers read it whole in the process that carries every terminal, so each read froze
// typing for a second or more. These hold the follower to reading only what was appended, and every caller to using it.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { makeTempDir } = require('../test-support/temp-dir.cjs');

const { JsonlFollower, LogRows, matchingLines } = loadTs('src/main/jsonlFollow.ts');
const { gatherUsageLedger } = loadTs('src/main/usageLedger.ts');

const row = (o) => JSON.stringify(o) + '\n';

function follow(file, needles = ['"kind":"a"']) {
  const lines = [];
  let resets = 0;
  const f = new JsonlFollower(file, needles, (l) => lines.push(JSON.parse(l).n), () => { resets++; lines.length = 0; });
  return { f, lines, resets: () => resets };
}

/** Bytes read through fs while fn runs, sync and promise reads both. */
async function bytesRead(t, fn) {
  let bytes = 0;
  const readSync = fs.readSync;
  const readFileSync = fs.readFileSync;
  const open = fs.promises.open;
  const readFile = fs.promises.readFile;
  const mocks = [
    t.mock.method(fs, 'readSync', (...a) => { const n = readSync(...a); bytes += n; return n; }),
    t.mock.method(fs, 'readFileSync', (...a) => { const r = readFileSync(...a); bytes += r.length; return r; }),
    t.mock.method(fs.promises, 'readFile', async (...a) => { const r = await readFile(...a); bytes += r.length; return r; }),
    t.mock.method(fs.promises, 'open', async (...a) => {
      const fh = await open(...a);
      const read = fh.read.bind(fh);
      fh.read = async (...b) => { const r = await read(...b); bytes += r.bytesRead; return r; };
      return fh;
    })
  ];
  try { await fn(); } finally { for (const m of mocks) m.mock.restore(); }
  return bytes;
}

test('each matching line is handed over once, sync or async, and other lines never', async (t) => {
  const file = path.join(makeTempDir(t, 'md-follow-'), 'x.jsonl');
  const { f, lines } = follow(file);
  f.catchUpSync();
  assert.deepEqual(lines, [], 'a missing file is empty, not an error');
  fs.writeFileSync(file, row({ kind: 'a', n: 1 }) + row({ kind: 'b', n: 2 }) + row({ kind: 'a', n: 3 }));
  f.catchUpSync();
  await f.catchUp();
  assert.deepEqual(lines, [1, 3]);
  fs.appendFileSync(file, row({ kind: 'a', n: 4 }));
  await f.catchUp();
  f.catchUpSync();
  assert.deepEqual(lines, [1, 3, 4]);
});

test('a torn last line waits for its end; a whole one without a newline counts', (t) => {
  const file = path.join(makeTempDir(t, 'md-follow-'), 'x.jsonl');
  const { f, lines } = follow(file);
  const whole = JSON.stringify({ kind: 'a', n: 2 });
  fs.writeFileSync(file, row({ kind: 'a', n: 1 }) + whole.slice(0, -3));
  f.catchUpSync();
  assert.deepEqual(lines, [1]);
  fs.appendFileSync(file, whole.slice(-3));
  f.catchUpSync();
  assert.deepEqual(lines, [1, 2]);
  fs.appendFileSync(file, '\n' + row({ kind: 'a', n: 3 }));
  f.catchUpSync();
  assert.deepEqual(lines, [1, 2, 3]);
});

test('a line longer than one read chunk is still read whole', async (t) => {
  const file = path.join(makeTempDir(t, 'md-follow-'), 'x.jsonl');
  fs.writeFileSync(file, row({ kind: 'a', n: 1, pad: 'x'.repeat(3 * 1024 * 1024) }) + row({ kind: 'a', n: 2 }));
  const s = follow(file);
  s.f.catchUpSync();
  const a = follow(file);
  await a.f.catchUp();
  assert.deepEqual([s.lines, a.lines], [[1, 2], [1, 2]]);
});

test('a replaced or shortened file is read again from the start', (t) => {
  const file = path.join(makeTempDir(t, 'md-follow-'), 'x.jsonl');
  const { f, lines, resets } = follow(file);
  fs.writeFileSync(file, row({ kind: 'a', n: 1 }) + row({ kind: 'a', n: 2 }));
  f.catchUpSync();
  fs.writeFileSync(file, row({ kind: 'a', n: 3 }));
  f.catchUpSync();
  assert.deepEqual([lines, resets()], [[3], 1]);
  fs.writeFileSync(file + '.new', row({ kind: 'a', n: 4 }) + row({ kind: 'a', n: 5 }));
  fs.renameSync(file + '.new', file);
  f.catchUpSync();
  assert.deepEqual([[...lines], resets()], [[4, 5], 2]);
});

test('a sync read in the middle of an async one hands no line over twice', async (t) => {
  const file = path.join(makeTempDir(t, 'md-follow-'), 'x.jsonl');
  const count = 40_000; // several chunks, so the async pass is still going when the sync one runs
  let text = '';
  for (let n = 0; n < count; n++) text += row({ kind: 'a', n, pad: 'x'.repeat(60) });
  fs.writeFileSync(file, text);
  const { f, lines } = follow(file);
  const passes = [f.catchUp(), f.catchUp()];
  await new Promise((r) => setImmediate(r));
  f.catchUpSync();
  await Promise.all(passes);
  assert.equal(lines.length, count);
  assert.ok(lines.every((n, i) => n === i), 'in file order');
});

test('LogRows gives a kind its own rows, not lines that only mention it', (t) => {
  const file = path.join(makeTempDir(t, 'md-follow-'), 'log.jsonl');
  fs.writeFileSync(file, row({ kind: 'session', n: 1 }) + row({ kind: 'message', body: '"kind":"session"', n: 2 }) + row({ kind: 'message', nested: { kind: 'session' }, n: 3 }));
  assert.deepEqual(new LogRows(file).rows('session').map((r) => r.n), [1]);
  assert.equal(matchingLines(file, ['"kind":"message"']).length, 2);
});

test('a second usage pass reads only what was appended', async (t) => {
  const root = makeTempDir(t, 'md-follow-usage-');
  const hiveRoot = path.join(root, 'hive');
  const sessions = path.join(hiveRoot, 'agents', 'a1', '.codex', 'sessions', '2026', '12', '22');
  fs.mkdirSync(sessions, { recursive: true });
  const rollout = path.join(sessions, 'rollout-1.jsonl');
  const tokens = (n) => row({ type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: n, output_tokens: 1, total_tokens: n + 1 } } } });
  const filler = row({ type: 'response_item', payload: { text: 'x'.repeat(200_000) } });
  fs.writeFileSync(rollout, row({ type: 'session_meta', payload: { id: 's1' } }) + filler + tokens(10));
  fs.writeFileSync(path.join(hiveRoot, 'log.jsonl'), row({ kind: 'message', body: 'x'.repeat(200_000) }));
  fs.writeFileSync(path.join(hiveRoot, 'cost-ledger.jsonl'), row({ ts: Date.now(), agent_id: 'a2', session_id: 's2', input: 5, output: 1, pad: 'x'.repeat(200_000) }));
  const gather = () => gatherUsageLedger({ hiveRoot, userCodexHome: path.join(root, 'codex'), agyHome: path.join(root, 'agy') });
  const total = (rows, id) => rows.find((r) => r.agentId === id)?.totalTokens;
  const first = await gather();
  assert.deepEqual([total(first, 'a1'), total(first, 'a2')], [11, 6]);
  fs.appendFileSync(rollout, tokens(20));
  let second;
  const read = await bytesRead(t, async () => { second = await gather(); });
  assert.equal(total(second, 'a1'), 21, 'the appended sample is seen');
  assert.ok(read > 0 && read < 10_000, `the second pass read ${read} bytes of about 600,000`);
});

test('nothing in src/main reads log.jsonl whole', () => {
  const dir = path.join(__dirname, '..', 'src', 'main');
  // The hive-send script it generates runs in its own short process.
  const exempt = new Set(['hiveSendReceipt.ts']);
  // Writers, a stat and two bounded readers. Any other function handed the path may read all of it.
  const takesPath = new Set(['append', 'appendFileSync', 'openSync', 'pushMtime', 'startupReader', 'LogRows']);
  const bad = [];
  for (const name of fs.readdirSync(dir, { recursive: true })) {
    if (!name.endsWith('.ts') || exempt.has(name)) continue;
    const src = fs.readFileSync(path.join(dir, name), 'utf8');
    const lines = src.split('\n');
    lines.forEach((line, i) => {
      const taker = /(\w+)\((?:path\.)?join\([^;]*?['"]log\.jsonl['"]\)/.exec(line)?.[1];
      if (taker && !takesPath.has(taker)) bad.push(`${name}:${i + 1}`);
      const named = /(?:const|let) (\w+) = [^;]*['"/]log\.jsonl['"`]/.exec(line)?.[1];
      // A named path is followed through the rest of its function: up to the next line that closes one.
      if (!named) return;
      for (let j = i + 1; j < lines.length && !/^\}/.test(lines[j]); j++) {
        if (new RegExp(`readFile(Sync)?\\(${named}\\b`).test(lines[j])) bad.push(`${name}:${j + 1}`);
      }
    });
  }
  assert.deepEqual(bad, [], 'use logRows or matchingLines from jsonlFollow.ts');
});
