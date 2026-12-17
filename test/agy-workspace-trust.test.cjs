'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');
const { indexSource } = require('../test-support/main-source.cjs');

// ensureAgyWorkspaceTrust() writes below os.homedir(). Redirect both home vars
// before loading config.ts so this test can never touch the user's real agy config.
const realHome = process.env.HOME;
const realUserProfile = process.env.USERPROFILE;
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-agy-trust-'));
process.env.HOME = home;
process.env.USERPROFILE = home;
assert.equal(os.homedir(), home, 'home redirect failed; refusing to run against the real home');

const userData = path.join(home, 'user-data');
const electron = require.resolve('electron');
require.cache[electron] = {
  id: electron,
  filename: electron,
  loaded: true,
  exports: { app: { getPath: () => userData } }
};

const config = loadTs('src/main/config.ts');
const agyDir = path.join(home, '.gemini', 'antigravity-cli');
const settingsPath = path.join(agyDir, 'settings.json');
const scratchDir = path.join(home, '.hive-scratch', 'tepig-mxeuvkm8');
const worktreeDir = path.join(scratchDir, 'munder-difflin-Tepig');

function resetSettings() {
  fs.rmSync(agyDir, { recursive: true, force: true });
}

test.beforeEach(resetSettings);
test.after(() => {
  if (realHome === undefined) delete process.env.HOME;
  else process.env.HOME = realHome;
  if (realUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = realUserProfile;
  fs.rmSync(home, { recursive: true, force: true });
});

test('creates agy settings.json with trustedWorkspaces for the worker scratch dir and worktree', () => {
  assert.equal(typeof config.ensureAgyWorkspaceTrust, 'function', 'ensureAgyWorkspaceTrust must be exported from src/main/config.ts');
  fs.mkdirSync(worktreeDir, { recursive: true });

  config.ensureAgyWorkspaceTrust([worktreeDir, scratchDir]);

  const parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
  assert.ok(Array.isArray(parsed.trustedWorkspaces));
  assert.ok(parsed.trustedWorkspaces.includes(worktreeDir));
  assert.ok(parsed.trustedWorkspaces.includes(scratchDir));
});

test('merges worker folders into existing agy settings.json without losing unrelated keys or entries', () => {
  assert.equal(typeof config.ensureAgyWorkspaceTrust, 'function');
  fs.mkdirSync(agyDir, { recursive: true });
  fs.mkdirSync(worktreeDir, { recursive: true });
  fs.writeFileSync(settingsPath, JSON.stringify({
    colorScheme: 'dark',
    model: 'Gemini 4 Neon (Medium)',
    permissions: { allow: ['read_url(*)'] },
    trustedWorkspaces: ['/existing/trusted/project', scratchDir]
  }, null, 2), 'utf8');

  config.ensureAgyWorkspaceTrust([worktreeDir, scratchDir]);

  const parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
  assert.equal(parsed.colorScheme, 'dark');
  assert.equal(parsed.model, 'Gemini 4 Neon (Medium)');
  assert.deepEqual(parsed.permissions, { allow: ['read_url(*)'] });
  assert.deepEqual(parsed.trustedWorkspaces, ['/existing/trusted/project', scratchDir, worktreeDir]);
});

test('trusts both the symlink spelling and realpath spelling of a worker folder', () => {
  assert.equal(typeof config.ensureAgyWorkspaceTrust, 'function');
  const realRoot = path.join(home, 'real-scratch', 'tepig-mxeuvkm8');
  const linkParent = path.join(home, 'link-scratch');
  const viaLink = path.join(linkParent, 'tepig-mxeuvkm8');
  fs.mkdirSync(realRoot, { recursive: true });
  fs.symlinkSync(path.join(home, 'real-scratch'), linkParent);

  config.ensureAgyWorkspaceTrust([viaLink]);

  const parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
  assert.ok(parsed.trustedWorkspaces.includes(viaLink));
  assert.ok(parsed.trustedWorkspaces.includes(fs.realpathSync(realRoot)));
});

test('is idempotent and does not rewrite settings.json when folders are already trusted', () => {
  assert.equal(typeof config.ensureAgyWorkspaceTrust, 'function');
  fs.mkdirSync(worktreeDir, { recursive: true });
  config.ensureAgyWorkspaceTrust([worktreeDir, scratchDir]);

  const oldTime = new Date(Date.now() - 60_000);
  fs.utimesSync(settingsPath, oldTime, oldTime);
  const before = fs.statSync(settingsPath).mtimeMs;

  config.ensureAgyWorkspaceTrust([worktreeDir, scratchDir]);

  assert.equal(fs.statSync(settingsPath).mtimeMs, before);
});

test('refuses blanket trust of / or $HOME (including symlinks and trailing slashes)', () => {
  assert.equal(typeof config.ensureAgyWorkspaceTrust, 'function');
  const homeLink = path.join(home, 'home-alias');
  fs.symlinkSync(home, homeLink);

  config.ensureAgyWorkspaceTrust(['/', `${home}/`, home, homeLink, '', 'relative/path']);
  assert.equal(fs.existsSync(settingsPath), false, 'unsafe paths alone must not create settings.json');

  fs.mkdirSync(worktreeDir, { recursive: true });
  config.ensureAgyWorkspaceTrust(['/', home, worktreeDir]);
  const parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
  assert.deepEqual(parsed.trustedWorkspaces, [worktreeDir]);
});

test('preserves malformed or unsafe agy settings.json byte-for-byte', () => {
  assert.equal(typeof config.ensureAgyWorkspaceTrust, 'function');
  fs.mkdirSync(agyDir, { recursive: true });
  const badJson = '{\n  "model": "Gemini 4 Neon (Medium)",\n';
  fs.writeFileSync(settingsPath, badJson, 'utf8');
  const warnings = [];
  const origWarn = console.warn;
  console.warn = (...a) => warnings.push(a.map(String).join(' '));
  try {
    config.ensureAgyWorkspaceTrust([worktreeDir]);
  } finally {
    console.warn = origWarn;
  }
  assert.equal(fs.readFileSync(settingsPath, 'utf8'), badJson);
  assert.ok(warnings.some((w) => w.includes(settingsPath)));

  const badShape = JSON.stringify({ trustedWorkspaces: 'not-an-array' }, null, 2);
  fs.writeFileSync(settingsPath, badShape, 'utf8');
  config.ensureAgyWorkspaceTrust([worktreeDir]);
  assert.equal(fs.readFileSync(settingsPath, 'utf8'), badShape);
});

test('spawnPty pre-trusts antigravity worker folders before spawning PTY and does not loosen permissions or jail', () => {
  const indexSrc = indexSource();
  const jailSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'agentJail.ts'), 'utf8');

  const trustCallIdx = indexSrc.indexOf('ensureAgyWorkspaceTrust(');
  const spawnCallIdx = indexSrc.indexOf('ptyManager.spawn({ ...opts');
  assert.ok(trustCallIdx > 0, 'src/main/index.ts must call ensureAgyWorkspaceTrust on antigravity spawn');
  assert.ok(spawnCallIdx > trustCallIdx, 'ensureAgyWorkspaceTrust must run before ptyManager.spawn');

  const trustBlock = indexSrc.slice(Math.max(0, trustCallIdx - 250), trustCallIdx + 250);
  assert.match(trustBlock, /provider\s*===\s*'antigravity'/, 'trust write must be scoped to antigravity spawns');
  assert.match(trustBlock, /opts\.cwd/, 'must trust opts.cwd (worktree or workspace)');
  assert.match(trustBlock, /hiveScratchRoot\(\)/, 'must also trust the worker .hive-scratch/<agent-id> folder');

  // Boundaries: never loosen agy tool permissions or the jail hooks protection.
  assert.doesNotMatch(trustBlock, /--yolo|--dangerously-skip-permissions|--trust-all/);
  assert.match(jailSrc, /readOnly:\s*\['\.gemini\/antigravity-cli\/hooks\.json'\]/);
});

test('a symlinked settings.json stays a link, its target gains the folder and keeps its mode', () => {
  fs.mkdirSync(worktreeDir, { recursive: true });
  fs.mkdirSync(agyDir, { recursive: true });
  const dotfiles = path.join(home, 'dotfiles');
  fs.mkdirSync(dotfiles, { recursive: true });
  const target = path.join(dotfiles, 'agy-settings.json');
  fs.writeFileSync(target, JSON.stringify({ keep: 1, trustedWorkspaces: ['/x'] }), { mode: 0o644 });
  fs.chmodSync(target, 0o644);
  fs.symlinkSync(target, settingsPath);

  config.ensureAgyWorkspaceTrust([worktreeDir]);

  assert.ok(fs.lstatSync(settingsPath).isSymbolicLink(), 'link replaced by a plain file');
  assert.equal(fs.realpathSync(settingsPath), fs.realpathSync(target));
  const parsed = JSON.parse(fs.readFileSync(target, 'utf8'));
  assert.equal(parsed.keep, 1);
  assert.ok(parsed.trustedWorkspaces.includes('/x'));
  assert.ok(parsed.trustedWorkspaces.includes(worktreeDir));
  assert.equal(fs.statSync(target).mode & 0o777, 0o644);
});

test('a dangling symlinked settings.json (absolute or relative) stays a link and its target is created', () => {
  fs.mkdirSync(worktreeDir, { recursive: true });
  fs.mkdirSync(agyDir, { recursive: true });
  const abs = path.join(home, 'dotfiles-abs', 'missing.json');
  fs.symlinkSync(abs, settingsPath);
  config.ensureAgyWorkspaceTrust([worktreeDir]);
  assert.ok(fs.lstatSync(settingsPath).isSymbolicLink(), 'link replaced by a plain file');
  assert.ok(JSON.parse(fs.readFileSync(abs, 'utf8')).trustedWorkspaces.includes(worktreeDir));
  assert.equal(fs.statSync(abs).mode & 0o777, 0o600);
  fs.rmSync(settingsPath);
  fs.symlinkSync(path.join('..', '..', 'dotfiles-rel', 'missing.json'), settingsPath);
  config.ensureAgyWorkspaceTrust([worktreeDir]);
  assert.ok(fs.lstatSync(settingsPath).isSymbolicLink());
  const rel = path.join(home, 'dotfiles-rel', 'missing.json');
  assert.ok(JSON.parse(fs.readFileSync(rel, 'utf8')).trustedWorkspaces.includes(worktreeDir));
});

test('a plain settings.json keeps its mode; a new one is 0600', () => {
  fs.mkdirSync(worktreeDir, { recursive: true });
  config.ensureAgyWorkspaceTrust([worktreeDir]);
  assert.equal(fs.statSync(settingsPath).mode & 0o777, 0o600);
  fs.chmodSync(settingsPath, 0o640);
  config.ensureAgyWorkspaceTrust([scratchDir]);
  assert.equal(fs.statSync(settingsPath).mode & 0o777, 0o640);
});

test('a concurrent agy write between the read and the rename survives beside the new folders', () => {
  fs.mkdirSync(agyDir, { recursive: true });
  fs.writeFileSync(settingsPath, JSON.stringify({ trustedWorkspaces: ['/existing/project'] }, null, 2), 'utf8');
  let landed = false;

  config.ensureAgyWorkspaceTrust([worktreeDir], home, {
    beforeRename: () => {
      if (landed) return;
      landed = true;
      // What a running agy does when Lime trusts a folder or changes a setting.
      fs.writeFileSync(settingsPath, JSON.stringify({ model: 'Gemini 4 Neon (Low)', trustedWorkspaces: ['/existing/project', '/agy/trusted/meanwhile'] }, null, 2), 'utf8');
    },
  });

  assert.ok(landed, 'the concurrent write must have landed in the race window');
  const parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
  assert.equal(parsed.model, 'Gemini 4 Neon (Low)');
  assert.deepEqual(parsed.trustedWorkspaces, ['/existing/project', '/agy/trusted/meanwhile', worktreeDir]);
  assert.deepEqual(fs.readdirSync(agyDir).filter((f) => f.endsWith('.tmp')), []);
});

test('a concurrent write that already adds the wanted folders leaves no temp file behind', () => {
  fs.mkdirSync(agyDir, { recursive: true });
  fs.writeFileSync(settingsPath, JSON.stringify({ trustedWorkspaces: ['/existing/project'] }, null, 2), 'utf8');
  let theirs = null;

  config.ensureAgyWorkspaceTrust([worktreeDir], home, {
    beforeRename: () => {
      if (theirs !== null) return;
      // The other writer trusts the same folders Camp is about to add (Camp's tmp holds them).
      const tmp = fs.readdirSync(agyDir).find((f) => f.endsWith('.tmp'));
      const merged = JSON.parse(fs.readFileSync(path.join(agyDir, tmp), 'utf8'));
      theirs = JSON.stringify({ model: 'Gemini 4 Neon (Low)', ...merged }, null, 2);
      fs.writeFileSync(settingsPath, theirs, 'utf8');
    },
  });

  assert.ok(theirs !== null, 'the concurrent write must have landed in the race window');
  assert.equal(fs.readFileSync(settingsPath, 'utf8'), theirs);
  assert.deepEqual(fs.readdirSync(agyDir).filter((f) => f.endsWith('.tmp')), []);
});

test('a settings.json that never stops changing is left to the other writer, with no temp file', () => {
  fs.mkdirSync(agyDir, { recursive: true });
  let n = 0;
  const warn = console.warn;
  console.warn = () => {};
  try {
    config.ensureAgyWorkspaceTrust([worktreeDir], home, {
      beforeRename: () => {
        n += 1;
        fs.writeFileSync(settingsPath, JSON.stringify({ trustedWorkspaces: [`/agy/${n}`] }), 'utf8');
      },
    });
  } finally {
    console.warn = warn;
  }

  assert.ok(n > 1, 'Camp must retry after a change');
  assert.deepEqual(JSON.parse(fs.readFileSync(settingsPath, 'utf8')), { trustedWorkspaces: [`/agy/${n}`] });
  assert.deepEqual(fs.readdirSync(agyDir).filter((f) => f.endsWith('.tmp')), []);
});
