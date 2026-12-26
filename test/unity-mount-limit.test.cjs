'use strict';
// Stays real-disk: the refusal is about what a checkout holds against its main checkout, file by file.
// A listed folder is one mount however much of it is missing. Files listed or linked one by one are one mount each, and
// thousands of them overflow bwrap (9000 arguments) or the kernel's argument list, which used to surface as "spawn E2BIG".
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const loadTs = require('../test-support/load-ts.cjs');

const { mountLimitReason, gitignoredAssetMounts } = loadTs('src/main/unityAssetMounts.ts');
const { releaseCompileFailDetail } = loadTs('src/main/mergePreflight.ts');

function tmp(t, prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A main checkout with `total` art files and a checkout holding all but `missing` of them, planned with the missing files
 *  listed one by one, or with their `folder` listed. */
function halfFilled(t, total, missing, { clonePrefix = 'ml-clone-', folder = false } = {}) {
  const source = tmp(t, 'ml-main-');
  const project = tmp(t, clonePrefix);
  for (const root of [source, project]) fs.mkdirSync(path.join(root, 'Assets/Art'), { recursive: true });
  for (let i = 0; i < total; i++) {
    fs.writeFileSync(path.join(source, 'Assets/Art', `a${i}.png`), '');
    if (i >= missing) fs.writeFileSync(path.join(project, 'Assets/Art', `a${i}.png`), '');
  }
  const folders = folder ? ['Assets/Art'] : Array.from({ length: missing }, (_, i) => `Assets/Art/a${i}.png`);
  const planned = gitignoredAssetMounts(project, { source, folders });
  assert.equal(planned.ok, true);
  return { source, project, mounts: planned.value };
}

test('a listed folder lacking thousands of its files is one mount and fits', (t) => {
  const { source, project, mounts } = halfFilled(t, 3001, 3000, { folder: true });
  assert.deepEqual(mounts, [{ src: path.join(source, 'Assets/Art'), dst: path.join(project, 'Assets/Art'), over: true }]);
  assert.equal(mountLimitReason(project, source, mounts, {}), null);
});

test('a listed folder holding hardlinks to the main checkout is one mount over the checkout side', (t) => {
  const { source, project } = halfFilled(t, 2, 2);
  for (const f of ['a0.png', 'a1.png']) fs.linkSync(path.join(source, 'Assets/Art', f), path.join(project, 'Assets/Art', f));
  const planned = gitignoredAssetMounts(project, { source, folders: ['Assets/Art'] });
  assert.deepEqual(planned.value, [{ src: path.join(source, 'Assets/Art'), dst: path.join(project, 'Assets/Art'), over: true }]);
});

test('thousands of loose links are refused as links, not as missing files', (t) => {
  const source = tmp(t, 'ml-main-');
  const project = tmp(t, 'ml-clone-');
  const mounts = Array.from({ length: 3000 }, (_, i) => ({ src: `${source}/${i}.png`, dst: `${project}/${i}.png`, file: true, over: true }));
  const reason = mountLimitReason(project, source, mounts, {});
  assert.match(reason, /holds 3000 links to loose art files/);
  assert.match(reason, /Replace each link with a copy/);
  assert.match(releaseCompileFailDetail(reason, ''), /^release-compile setup error/);
});

test('thousands of missing files are refused with the count, some names and the copy step', (t) => {
  const { source, project, mounts } = halfFilled(t, 3001, 3000);
  const reason = mountLimitReason(project, source, mounts, {});
  assert.match(reason, /lacks 3000 gitignored art files/);
  assert.match(reason, /Assets\/Art\/a\d+\.png/);
  assert.ok(reason.includes(`Copy the missing files from the main checkout ${source}`), reason);
  assert.equal(reason.includes('\n'), false, 'one line, so a gate keeps all of it');
});

test('a project with scripts/unity-art.sh is told to run it', (t) => {
  const { source, project, mounts } = halfFilled(t, 3001, 3000);
  fs.mkdirSync(path.join(project, 'scripts'));
  fs.writeFileSync(path.join(project, 'scripts/unity-art.sh'), '');
  const reason = mountLimitReason(project, source, mounts, {});
  assert.ok(reason.includes(`bash '${project}/scripts/unity-art.sh' '${project}'`), reason);
});

for (const [name, clonePrefix] of [['a space', 'ml Game Jams-'], ['a single quote', "ml Sam's-"]]) {
  test(`the suggested command runs as pasted for a checkout path holding ${name}`, { skip: process.platform === 'win32' }, (t) => {
    const { source, project, mounts } = halfFilled(t, 3001, 3000, { clonePrefix });
    fs.mkdirSync(path.join(project, 'scripts'));
    fs.writeFileSync(path.join(project, 'scripts/unity-art.sh'), 'printf %s "$1"\n');
    const reason = mountLimitReason(project, source, mounts, {});
    const command = /Run `(.*)`, then/.exec(reason)[1];
    assert.equal(execFileSync('bash', ['-c', command], { encoding: 'utf8', stdio: 'pipe' }), project);
  });
}

/** A main checkout with `folders` art subfolders of one file each, all absent from the checkout, plus `loose` missing files, each listed by itself. */
function missingSubfolders(t, folders, loose) {
  const source = tmp(t, 'ml-main-');
  const project = tmp(t, 'ml-clone-');
  for (const root of [source, project]) {
    fs.mkdirSync(path.join(root, 'Assets/Art'), { recursive: true });
    fs.writeFileSync(path.join(root, 'Assets/Art/kept.png'), '');
  }
  for (let i = 0; i < folders; i++) {
    fs.mkdirSync(path.join(source, 'Assets/Art', `d${i}`, 'deep'), { recursive: true });
    fs.writeFileSync(path.join(source, 'Assets/Art', `d${i}`, 'deep', 'x.png'), '');
  }
  for (let i = 0; i < loose; i++) fs.writeFileSync(path.join(source, 'Assets/Art', `l${i}.png`), '');
  const listed = [...Array.from({ length: folders }, (_, i) => `Assets/Art/d${i}`), ...Array.from({ length: loose }, (_, i) => `Assets/Art/l${i}.png`)];
  const planned = gitignoredAssetMounts(project, { source, folders: listed });
  assert.equal(planned.ok, true);
  return { source, project, mounts: planned.value };
}

test('files inside wholly missing subfolders are counted and named', (t) => {
  const { source, project, mounts } = missingSubfolders(t, 3000, 0);
  const reason = mountLimitReason(project, source, mounts, {});
  assert.match(reason, /lacks 3000 gitignored art files/);
  assert.match(reason, /\(Assets\/Art\/d\d+\/deep\/x\.png, /);
});

test('missing loose files and missing subfolders are counted together', (t) => {
  const { source, project, mounts } = missingSubfolders(t, 2000, 1500);
  assert.match(mountLimitReason(project, source, mounts, {}), /lacks 3500 gitignored art files/);
});

test('long paths are refused on bytes before the argument count is reached', (t) => {
  const source = tmp(t, 'ml-main-');
  const mounts = Array.from({ length: 2500 }, (_, i) => ({ src: `${source}/${'d'.repeat(200)}/${'e'.repeat(200)}/${i}`, dst: `${source}/${'f'.repeat(400)}/${i}`, file: true }));
  assert.match(mountLimitReason(source, source, mounts, {}), /lacks 2500/);
});

test('a few missing files, one whole-folder bind and a large environment each keep their verdict', (t) => {
  const { source, project, mounts } = halfFilled(t, 5, 3);
  assert.equal(mounts.length, 3);
  assert.equal(mountLimitReason(project, source, mounts, {}), null);
  assert.equal(mountLimitReason(project, source, [{ src: source, dst: project }], {}), null);
  assert.match(mountLimitReason(project, source, mounts, { BIG: 'x'.repeat(2 * 1024 * 1024) }), /lacks 3 /);
});

test('the release compile check reports the refusal as a setup error, not a compile failure', (t) => {
  const { source, project, mounts } = halfFilled(t, 3001, 3000);
  assert.match(releaseCompileFailDetail(mountLimitReason(project, source, mounts, {}), ''), /^release-compile setup error \(not a compile failure\): /);
});
