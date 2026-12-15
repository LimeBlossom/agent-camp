'use strict';
/**
 * readSessionUsage incremental-cache tests. Self-contained, no framework; run
 * with `node test/transcript-usage.test.cjs` (mirrors test/breaker.test.cjs).
 * transcript.ts + its dependency pricing.ts are transpiled with the bundled
 * `typescript` compiler.
 *
 * The breaker beat calls readSessionUsage every ~30s per agent without live
 * OTel. These pin the cached implementation to the same observable results
 * across appends, partial writes and rewrites, and pin that it reads only the
 * session's own transcript, never the rest of a shared project dir.
 */

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ts = require('typescript');

// Sandbox HOME so projectDir() maps into a throwaway dir, never the user's
// real ~/.claude/projects. os.homedir() reads $HOME/$USERPROFILE per call.
const FAKE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'home-'));
process.env.HOME = FAKE_HOME;
process.env.USERPROFILE = FAKE_HOME;

const SRC = path.join(__dirname, '..', 'src', 'main');
const out = fs.mkdtempSync(path.join(os.tmpdir(), 'transcript-'));
for (const name of ['pricing', 'transcript']) {
  const js = ts.transpileModule(fs.readFileSync(path.join(SRC, `${name}.ts`), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true }
  }).outputText;
  fs.writeFileSync(path.join(out, `${name}.js`), js, 'utf8');
}
const { readSessionUsage, projectDir } = require(path.join(out, 'transcript.js'));

/** A fake cwd whose projectDir we can write transcripts into. */
function makeProject() {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'proj-'));
  const dir = projectDir(cwd);
  fs.mkdirSync(dir, { recursive: true });
  return { cwd, dir };
}

function rec(output, opts = {}) {
  // sessionId: null omits the field entirely (a record no filtered query owns).
  const r = {
    type: 'assistant',
    message: {
      model: opts.model ?? 'claude-haiku-4-5',
      usage: {
        input_tokens: opts.input ?? 10,
        output_tokens: output,
        cache_read_input_tokens: opts.cacheRead ?? 0,
        cache_creation_input_tokens: opts.cacheWrite ?? 0
      }
    }
  };
  if (opts.sessionId !== null) r.sessionId = opts.sessionId ?? 's1';
  return JSON.stringify(r);
}

let failures = 0;
function test(name, fn) {
  try { fn(); console.log(`  ok  ${name}`); }
  catch (e) { failures++; console.error(`FAIL  ${name}\n      ${e.message}`); }
}

const read = (cwd, s = 's1') => readSessionUsage(cwd, s);

test('sums usage across the session transcript', () => {
  const { cwd, dir } = makeProject();
  fs.writeFileSync(path.join(dir, 's1.jsonl'), rec(100) + '\n' + rec(200) + '\n' + rec(50) + '\n');
  const u = read(cwd);
  assert.equal(u.outputTokens, 350);
  assert.equal(u.inputTokens, 30);
  assert.ok(u.estimatedCostUsd > 0);
});

test('other transcripts in the project dir are never read', () => {
  const { cwd, dir } = makeProject();
  fs.writeFileSync(path.join(dir, 's1.jsonl'), rec(100) + '\n');
  fs.writeFileSync(path.join(dir, 'other.jsonl'), rec(999, { sessionId: 's1' }) + '\n');
  assert.equal(read(cwd).outputTokens, 100);
});

test('appended records are picked up (incremental tail parse)', () => {
  const { cwd, dir } = makeProject();
  const f = path.join(dir, 's1.jsonl');
  fs.writeFileSync(f, rec(100) + '\n');
  assert.equal(read(cwd).outputTokens, 100); // primes the cache
  fs.appendFileSync(f, rec(25) + '\n' + rec(75) + '\n');
  assert.equal(read(cwd).outputTokens, 200);
});

test('repeat reads with no change are stable, and callers cannot mutate the cache', () => {
  const { cwd, dir } = makeProject();
  fs.writeFileSync(path.join(dir, 's1.jsonl'), rec(100) + '\n');
  const a = read(cwd);
  a.outputTokens = 0;
  const b = read(cwd);
  assert.equal(b.outputTokens, 100);
  assert.deepEqual(read(cwd), b);
});

test('a partial trailing line is not counted until completed', () => {
  const { cwd, dir } = makeProject();
  const f = path.join(dir, 's1.jsonl');
  const full = rec(500);
  fs.writeFileSync(f, rec(100) + '\n' + full.slice(0, 40)); // torn mid-write
  assert.equal(read(cwd).outputTokens, 100);
  fs.appendFileSync(f, full.slice(40) + '\n'); // writer finishes the line
  assert.equal(read(cwd).outputTokens, 600, 'completed line counts exactly once');
});

test('a rewritten (shrunk) file is re-parsed from scratch', () => {
  const { cwd, dir } = makeProject();
  const f = path.join(dir, 's1.jsonl');
  fs.writeFileSync(f, rec(100) + '\n' + rec(200) + '\n');
  assert.equal(read(cwd).outputTokens, 300);
  fs.writeFileSync(f, rec(40) + '\n'); // smaller rewrite
  assert.equal(read(cwd).outputTokens, 40);
});

test('a deleted transcript reads as zero', () => {
  const { cwd, dir } = makeProject();
  fs.writeFileSync(path.join(dir, 's1.jsonl'), rec(100) + '\n');
  assert.equal(read(cwd).outputTokens, 100);
  fs.rmSync(path.join(dir, 's1.jsonl'));
  assert.equal(read(cwd).outputTokens, 0);
});

test('each session reads its own file, with every field and its own model', () => {
  const { cwd, dir } = makeProject();
  fs.writeFileSync(path.join(dir, 's1.jsonl'), rec(100, { sessionId: 's1', model: 'claude-haiku-4-5', input: 7, cacheRead: 3, cacheWrite: 5 }) + '\n');
  fs.writeFileSync(path.join(dir, 's2.jsonl'), rec(200, { sessionId: 's2', model: 'claude-opus-4-8', input: 9, cacheRead: 11, cacheWrite: 13 }) + '\n');
  const fields = (u) => [u.inputTokens, u.outputTokens, u.cacheReadTokens, u.cacheWriteTokens];
  const s1 = read(cwd, 's1');
  const s2 = read(cwd, 's2');
  assert.deepEqual(fields(s1), [7, 100, 3, 5], 's1');
  assert.deepEqual(fields(s2), [9, 200, 11, 13], 's2');
  assert.equal(s1.model, 'claude-haiku-4-5');
  assert.equal(s2.model, 'claude-opus-4-8');
  assert.ok(s1.estimatedCostUsd > 0 && s2.estimatedCostUsd > 0, 'each session is priced');
});

test('records stamped with another session, or none, are not counted', () => {
  const { cwd, dir } = makeProject();
  fs.writeFileSync(path.join(dir, 's1.jsonl'),
    rec(100, { sessionId: 's1' }) + '\n' + rec(400, { sessionId: null }) + '\n' + rec(800, { sessionId: 's0' }) + '\n');
  assert.equal(read(cwd).outputTokens, 100);
});

test('malformed lines and non-assistant records are skipped', () => {
  const { cwd, dir } = makeProject();
  fs.writeFileSync(path.join(dir, 's1.jsonl'),
    'not json\n' + JSON.stringify({ type: 'user', sessionId: 's1' }) + '\n' + rec(70) + '\n\n');
  assert.equal(read(cwd).outputTokens, 70);
});

test('model is the last one seen', () => {
  const { cwd, dir } = makeProject();
  fs.writeFileSync(path.join(dir, 's1.jsonl'),
    rec(1, { model: 'claude-haiku-4-5' }) + '\n' + rec(2, { model: 'claude-opus-4-8' }) + '\n');
  assert.equal(read(cwd).model, 'claude-opus-4-8');
});

test('a session id that is not a plain file stem reads as zero', () => {
  const { cwd, dir } = makeProject();
  fs.writeFileSync(path.join(dir, 's1.jsonl'), rec(100) + '\n');
  for (const bad of ['', '../s1', 'x/../s1', '.s1']) assert.equal(read(cwd, bad).outputTokens, 0, bad);
});

test('missing project dir yields zeros', () => {
  const u = readSessionUsage('/nonexistent/cwd/for/testing', 's1');
  assert.equal(u.outputTokens, 0);
  assert.equal(u.estimatedCostUsd, 0);
});

process.exit(failures ? 1 : 0);
