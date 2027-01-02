'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const ts = require('typescript');
// A helper of a test run (the merge-eval child) has no preload. Record its temp folders, before this file makes any.
// Fixtures copy this loader on its own, so the preload may be absent.
const TMP_CLEANUP = path.join(__dirname, 'tmp-cleanup.cjs');
if (process.env.CAMP_SUITE_TMP_LEDGER && fs.existsSync(TMP_CLEANUP)) {
  globalThis.campTmpHelper = true;
  require(TMP_CLEANUP);
}
// Before any test can build a hive: folder removal ends the hive git still writing there.
require('./hive-git-drain.cjs');

const cache = new Map();

const COMPILER_OPTIONS = {
  module: ts.ModuleKind.CommonJS,
  target: ts.ScriptTarget.ES2022,
  jsx: ts.JsxEmit.React,
  strict: true,
  // Match tsconfig.node/tsconfig.web. Without it a default import of a CJS
  // builtin (`import path from 'node:path'`) compiles to `path_1.default`,
  // which is undefined at run time - the module loads fine and then explodes
  // on first use. Test harness only; no shipped code compiles through here.
  esModuleInterop: true
};

// Every test file is its own process and each one transpiles the same sources again (hive.ts alone is 9k
// lines). Output lands on disk keyed by everything that shapes it, so a later process reads instead of compiling.
const SELF_HASH = crypto.createHash('sha256').update(fs.readFileSync(__filename)).digest('hex');
const CACHE_SALT = [SELF_HASH, ts.version, JSON.stringify(COMPILER_OPTIONS)].join('\n');
// MD_LOAD_TS_CACHE_DIR points the cache at one private folder, so a test of the cache itself shares nothing with
// the other suites' processes.
const CACHE_DIRS = process.env.MD_LOAD_TS_CACHE_DIR ? [process.env.MD_LOAD_TS_CACHE_DIR] : [
  path.resolve(__dirname, '..', 'node_modules', '.cache', 'md-load-ts'),
  path.join(os.tmpdir(), `md-load-ts-${typeof process.getuid === 'function' ? process.getuid() : 'u'}`)
];

function cachePath(dir, source, filename) {
  const key = crypto.createHash('sha256').update(CACHE_SALT).update('\n' + path.extname(filename) + '\n').update(source).digest('hex');
  return path.join(dir, key + '.js');
}

function readCached(source, filename) {
  for (const dir of CACHE_DIRS) {
    try { return fs.readFileSync(cachePath(dir, source, filename), 'utf8'); } catch { /* miss */ }
  }
  return null;
}

// Eight or more test processes run at once: write a private temp file, then rename, so a reader sees all of an
// entry or none of it. A directory that cannot be written falls through to the next, then to no cache.
function writeCached(source, filename, text) {
  for (const dir of CACHE_DIRS) {
    let tmp = null;
    try {
      fs.mkdirSync(dir, { recursive: true });
      const target = cachePath(dir, source, filename);
      tmp = `${target}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      fs.writeFileSync(tmp, text);
      fs.renameSync(tmp, target);
      return;
    } catch {
      // A write that failed after creating the file (ENOSPC) must not leave it behind.
      if (tmp !== null) { try { fs.unlinkSync(tmp); } catch { /* already gone */ } }
    }
  }
}

function transpile(source, filename) {
  const cached = readCached(source, filename);
  if (cached !== null) return cached;
  const output = ts.transpileModule(source, { compilerOptions: COMPILER_OPTIONS, fileName: filename, reportDiagnostics: true });
  if (output.diagnostics?.length) {
    throw new Error(ts.formatDiagnosticsWithColorAndContext(output.diagnostics, {
      getCurrentDirectory: () => process.cwd(),
      getCanonicalFileName: (name) => name,
      getNewLine: () => '\n'
    }));
  }
  writeCached(source, filename, output.outputText);
  return output.outputText;
}

// resolveCommand() and bare-name spawns find the stubs here before any real CLI. The
// real codex calls chatgpt.com, which the agent jail denies on every test run.
const STUB_BIN = path.join(__dirname, 'bin');
process.env.MD_TEST_COMMAND_DIR = STUB_BIN;
if (!(process.env.PATH || '').split(path.delimiter).includes(STUB_BIN)) {
  process.env.PATH = [STUB_BIN, process.env.PATH].filter(Boolean).join(path.delimiter);
}

// Code under test reads the user's home through os.homedir() (~/.codex, ~/.claude, ~/.gemini,
// ~/.pi), and a codex agent's ensureAgent creates folders under ~/.codex/sessions. Every
// process that loads TypeScript through here therefore gets a throwaway home, and the home
// it was started with is not exported, so a test has no way to point back at it.
const LAUNCH_HOME = os.homedir();
const TEST_HOME_PREFIX = 'md-test-home-';
// A child spawned by a test process inherits that process's throwaway home. It reuses it: the parent owns and
// removes it, and a child ended by a signal (SIGKILL cannot be caught) would otherwise leak a home of its own.
const INHERITED_HOME = path.dirname(LAUNCH_HOME) === os.tmpdir() && path.basename(LAUNCH_HOME).startsWith(TEST_HOME_PREFIX);
const TEST_HOME = INHERITED_HOME ? LAUNCH_HOME : fs.mkdtempSync(path.join(os.tmpdir(), TEST_HOME_PREFIX));
process.env.HOME = TEST_HOME;
process.env.USERPROFILE = TEST_HOME;
// A worker spawn makes <scratch root>/<agent id>; the real root is the live floor's.
process.env.MD_HIVE_SCRATCH_ROOT = path.join(TEST_HOME, '.hive-scratch');
// Code with no hive root falls back to HIVE_ROOT, which inside a hive agent is the live floor.
delete process.env.HIVE_ROOT;
// Unity broker runs wrap in a real `systemd-run --user --scope`; a suite of concurrent test processes would
// share that user manager and its unit-name space. Tests run Unity stand-ins in the test's own cgroup.
process.env.MD_NO_AGENT_SCOPE = '1';
if (!INHERITED_HOME) {
  process.on('exit', () => {
    try { fs.rmSync(TEST_HOME, { recursive: true, force: true }); } catch { /* best-effort */ }
  });
  // Node skips 'exit' on a default fatal signal; exiting from the handler runs the removal above.
  for (const [signal, code] of [['SIGTERM', 143], ['SIGINT', 130], ['SIGHUP', 129]]) process.on(signal, () => process.exit(code));
}
process.on('exit', () => {
  if (!INHERITED_HOME && os.homedir() === LAUNCH_HOME) {
    process.stderr.write(`load-ts: this test process ended with its home set back to ${LAUNCH_HOME}; tests must stay in a throwaway home\n`);
    process.exitCode = 1;
  }
});

function resolveTs(fromDir, request) {
  const cleanRequest = request.replace(/\?.*$/, '');
  const base = cleanRequest.startsWith('@shared/')
    ? path.resolve(__dirname, '..', 'src/shared', cleanRequest.slice('@shared/'.length))
    : cleanRequest.startsWith('@brand/')
    ? path.resolve(__dirname, '..', 'docs', cleanRequest.slice('@brand/'.length))
    : cleanRequest.startsWith('@/')
    ? path.resolve(__dirname, '..', 'src/renderer/src', cleanRequest.slice('@/'.length))
    : path.resolve(fromDir, cleanRequest);
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts'), path.join(base, 'index.tsx')]) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
  }
  return null;
}

const CHILD_PROCESS = path.resolve(__dirname, '..', 'src/main/childProcess.ts');
let realGitFence = false;
/** childProcess.ts's view of hostFence.ts when the test did not ask for the real one: git starts plain. */
const plainGit = (fence) => Object.create(fence, { fenceHost: { value: (file, args) => ({ file, args }) } });

function loadFile(filename) {
  const cached = cache.get(filename);
  if (cached) return cached.exports;
  // A `.json` import is data, not TypeScript. The bundler parses it (the app
  // compiles with resolveJsonModule); handing it to transpileModule instead
  // fails output generation outright, so parse it the same way here.
  if (filename.endsWith('.json')) {
    const json = { exports: JSON.parse(fs.readFileSync(filename, 'utf8')) };
    cache.set(filename, json);
    return json.exports;
  }
  if (/\.(png|ttf|woff|woff2|jpg|svg)$/i.test(filename)) {
    const asset = { exports: filename };
    cache.set(filename, asset);
    return asset.exports;
  }
  if (/\.(tmj|xml|txt)$/i.test(filename)) {
    const asset = { exports: fs.readFileSync(filename, 'utf8') };
    cache.set(filename, asset);
    return asset.exports;
  }
  let source = fs.readFileSync(filename, 'utf8');
  if (source.includes('import.meta')) {
    source = source.replace(/import\.meta\.glob\([^)]*\)/gs, '{}');
    source = source.replace(/import\.meta\.env/g, 'process.env');
  }
  const outputText = transpile(source, filename);
  const mod = { exports: {} };
  cache.set(filename, mod);
  const localRequire = (request) => {
    if (request.startsWith('.') || request.startsWith('@shared/') || request.startsWith('@brand/') || request.startsWith('@/')) {
      const resolved = resolveTs(path.dirname(filename), request);
      if (resolved) return filename === CHILD_PROCESS && request === './hostFence' && !realGitFence ? plainGit(loadFile(resolved)) : loadFile(resolved);
    }
    return require(request);
  };
  const run = new Function('module', 'exports', 'require', '__filename', '__dirname', outputText);
  run(mod, mod.exports, localRequire, filename, path.dirname(filename));
  return mod.exports;
}

/** Load a TypeScript module and its local TypeScript imports for node:test. */
module.exports = function loadTs(relativePath) {
  return loadFile(path.resolve(__dirname, '..', relativePath));
};

/** Start git behind the real host fence, as Camp does. Call it before the first loadTs. The other tests run git on repos
 *  they made themselves, some thousands of times in one file, and the fence's mounts made those files about four times slower. */
module.exports.useRealGitFence = function useRealGitFence() {
  if (cache.has(CHILD_PROCESS)) throw new Error('useRealGitFence: childProcess.ts is already loaded');
  realGitFence = true;
};

/** Where transpiled output is cached, first choice first. */
module.exports.transpileCacheDirs = CACHE_DIRS;

/** The real CLI on PATH with the stub dir left out, for a test that must start it on purpose. */
module.exports.realCommandOnPurpose = function realCommandOnPurpose(name) {
  const realPath = (process.env.PATH || '').split(path.delimiter).filter((d) => d !== STUB_BIN).join(path.delimiter);
  const r = require('node:child_process').spawnSync('/bin/sh', ['-c', `command -v ${name}`], { encoding: 'utf8', env: { ...process.env, PATH: realPath } });
  return (r.status === 0 && r.stdout.trim()) || null;
};
