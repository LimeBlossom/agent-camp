'use strict';

// The app is called Camp (card task-20261222054314-598). An install made under the old name keeps its userData
// folder and its keyring identity: Linux safeStorage looks its key up by the app name Electron has at startup.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('../test-support/load-ts.cjs');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const OLD_DIR = 'munder-difflin';

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'camp-rename-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** The parts of Electron's app the identity step may touch, with its default userData rule. */
function fakeApp(appData, dataDirSwitch) {
  const state = { name: 'Camp', userData: null, listeners: {} };
  return {
    state,
    commandLine: { hasSwitch: (s) => s === 'user-data-dir' && !!dataDirSwitch },
    getName: () => state.name,
    setName: (n) => { state.name = n; },
    getPath: (k) => (k === 'appData' ? appData : state.userData ?? dataDirSwitch ?? path.join(appData, state.name)),
    setPath: (k, v) => { assert.equal(k, 'userData'); state.userData = v; },
    once: (event, fn) => { (state.listeners[event] ||= []).push(fn); },
    emit: (event) => { for (const fn of state.listeners[event] || []) fn(); },
  };
}

test('the product name resolves to Camp', () => {
  const pkg = JSON.parse(read('package.json'));
  assert.equal(pkg.productName, 'Camp');
  assert.equal(pkg.name, 'camp');
  assert.equal(JSON.parse(read('package-lock.json')).name, 'camp');
  assert.match(read('electron-builder.yml'), /^productName: Camp$/m);
  const override = read('electron-builder.camp.yml').match(/^productName: (.*)$/m);
  if (override) assert.equal(override[1], 'Camp');
  assert.equal(loadTs('src/shared/themePack.ts').DEFAULT_APP_TITLE, 'Camp');
  assert.match(read('src/renderer/index.html'), /<title>Camp<\/title>/);
});

test('installer names and updater links are Camp\'s', () => {
  const { REPO, installerUrl } = loadTs('src/shared/updateState.ts');
  assert.equal(REPO, 'LimeBlossom/agent-camp');
  assert.match(installerUrl('1.0.0', 'linux', 'x64'), /agent-camp\/releases\/download\/v1\.0\.0\/Camp-1\.0\.0-/);
  // electron-builder reads owner and repo from package.json, so the address appears only as a whole.
  assert.doesNotMatch(read('electron-builder.yml'), /^ {2}(owner|repo):/m);
  assert.equal(JSON.parse(read('package.json')).repository.url, `https://github.com/${REPO}.git`);
  for (const rel of ['src/renderer/src/components/UpdateToast.tsx', 'src/renderer/src/components/SettingsHeroCard.tsx']) {
    assert.doesNotMatch(read(rel), /chaitanyagiri/, rel);
  }
});

test('an existing userData folder under the old name is still used, untouched', (t) => {
  const { applyAppIdentity } = loadTs('src/main/appIdentity.ts');
  const appData = tempDir(t);
  const old = path.join(appData, OLD_DIR);
  fs.mkdirSync(old);
  fs.writeFileSync(path.join(old, 'config.json'), '{"hive":1}');

  const app = fakeApp(appData);
  applyAppIdentity(app);
  assert.equal(app.getPath('userData'), old);
  // Electron reads the keyring name between the main script and will-finish-launching.
  assert.equal(app.getName(), OLD_DIR);
  app.emit('will-finish-launching');
  assert.equal(app.getName(), 'Camp');
  assert.equal(app.getPath('userData'), old);

  assert.deepEqual(fs.readdirSync(appData), [OLD_DIR]);
  assert.equal(fs.readFileSync(path.join(old, 'config.json'), 'utf8'), '{"hive":1}');
});

test('a fresh install uses Camp\'s own folder', (t) => {
  const { applyAppIdentity } = loadTs('src/main/appIdentity.ts');
  const appData = tempDir(t);
  const app = fakeApp(appData);
  applyAppIdentity(app);
  app.emit('will-finish-launching');
  assert.equal(app.getName(), 'Camp');
  assert.equal(app.getPath('userData'), path.join(appData, 'Camp'));
});

test('the identity step runs before every other main-process import but the temp root', () => {
  const imports = read('src/main/index.ts').split('\n').filter((l) => /^import\b/.test(l));
  assert.equal(imports[1], "import './appIdentityBoot';");
  assert.match(read('src/main/appIdentityBoot.ts'), /applyAppIdentity\(app\)/);
});

test('process and window checks know the Camp executable and still know the old one', () => {
  const restart = read('tools/camp-restart').match(/^CAMP_EXE_NAMES = \{(.*)\}$/m)[1];
  const snip = read('src/main/snipContext.ts').match(/CAMP_CLASSES = new Set\(\[(.*)\]\)/)[1];
  for (const list of [restart, snip]) {
    for (const name of ['camp', OLD_DIR, 'poke-camp']) assert.match(list, new RegExp(`["']${name}["']`));
  }
  const pattern = new RegExp(read('local-build.sh').match(/pgrep -f '([^']+)'/)[1].replace('[.]', '\\.'));
  for (const name of ['camp', OLD_DIR, 'poke-camp']) assert.match(`/tmp/.mount_abc123/${name}`, pattern);
});

test('the audit finds no old name in the app identity files', () => {
  const { identityBrandOffenders } = require('../scripts/public-export-audit.cjs');
  assert.deepEqual(identityBrandOffenders(ROOT), []);
});

test('the identity audit flags an old name and keeps the scheme and hire format id', (t) => {
  const { identityBrandOffenders } = require('../scripts/public-export-audit.cjs');
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, 'electron-builder.yml'), [
    'appId: in.munderdiffl.app',
    'productName: Poke Camp',
    'protocols:',
    '  - name: Camp',
    '    schemes:',
    '      - munderdifflin',
    '# munderdifflin:// deep link, munder-difflin/hire@1',
    'title: Munder Difflin ${version}',
  ].join('\n'));
  assert.deepEqual(identityBrandOffenders(dir).map((o) => o.split(':').slice(0, 2).join(':')),
    ['electron-builder.yml:1', 'electron-builder.yml:2', 'electron-builder.yml:8']);
});

test('the UI shows no old name', () => {
  const offenders = [];
  const walk = (rel) => {
    for (const e of fs.readdirSync(path.join(ROOT, rel), { withFileTypes: true })) {
      const child = `${rel}/${e.name}`;
      if (e.isDirectory()) walk(child);
      else if (/\.(tsx?|html|json)$/.test(e.name)) {
        read(child).split('\n').forEach((line, i) => {
          if (/^\s*(\/\/|\/\*|\*|\{\/\*|<!--)/.test(line)) return;
          if (/Munder[ -]?Difflin|MUNDER ?DIFFLIN|Poke Camp/.test(line)) offenders.push(`${child}:${i + 1}`);
        });
      }
    }
  };
  walk('src/renderer');
  walk('src/shared');
  assert.deepEqual(offenders, []);
});

// A test instance on an install under the old name must never open the real profile.
test('a launch with --user-data-dir keeps that folder when the old folder exists', (t) => {
  const { applyAppIdentity } = loadTs('src/main/appIdentity.ts');
  const appData = tempDir(t);
  fs.mkdirSync(path.join(appData, OLD_DIR));
  const other = tempDir(t);

  const app = fakeApp(appData, other);
  applyAppIdentity(app);
  assert.equal(app.getPath('userData'), other);
  // The keyring name stays the old one, as the build under the old name had it.
  assert.equal(app.getName(), OLD_DIR);
});

// The orphan-launcher sweep runs only on the default profile, which on an old install is not appData/<app name>.
test('the default userData folder is the old one when it exists, else Camp', (t) => {
  const { defaultUserData } = loadTs('src/main/appIdentity.ts');
  const appData = tempDir(t);
  assert.equal(defaultUserData(appData), path.join(appData, 'Camp'));
  fs.mkdirSync(path.join(appData, OLD_DIR));
  assert.equal(defaultUserData(appData), path.join(appData, OLD_DIR));
});

test('no main source rebuilds the default userData folder from the app name', () => {
  const offenders = fs.readdirSync(path.join(ROOT, 'src/main'), { recursive: true })
    .filter((rel) => rel.endsWith('.ts'))
    .filter((rel) => /getPath\(\s*'appData'\s*\)\s*,\s*app\.getName\(\)/.test(read(path.join('src/main', rel))));
  assert.deepEqual(offenders, []);
});

test('the README no longer says the app carries the old name', () => {
  assert.doesNotMatch(read('README.md').replace(/\s+/g, ' '), /still use the Munder Difflin name/);
});
