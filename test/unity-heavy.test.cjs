'use strict';
// Which requests count as heavy (a player build or a lightmap bake). Method names are the ones in Camp's log.

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('../test-support/load-ts.cjs');
const { isHeavyRequest, unityHeavyPatterns } = loadTs('src/main/unityHeavy.ts');

const heavy = (method, args, setting) => isHeavyRequest(method, args, unityHeavyPatterns(setting));

test('real build and bake methods are heavy by default', () => {
  for (const m of ['BuildScripts.BuildWebGLRelease', 'BuildScripts.BuildWindowsTest', 'BuildScripts.BuildLinuxTest',
    'GravityTactics.Editor.MapBakeTool.BakeMapsFromEnv', 'MapBakeTool.BakeOneMapFromEnv', 'WebGLBuilder.Build',
    'ImagoBuild.Build', 'HiveImagoWindowsMono.Build', 'WebDesktopBaseline.Build', 'ClipPoserChecks.BuildLinuxPlayer',
    'MomentumTools.Build', 'VisualPassTools.BakeAndRender', 'JunkMapProbe.Run', 'BakedMapVisibilityProbe.Run']) {
    assert.equal(heavy(m, ['-quit']), true, m);
  }
  assert.equal(heavy(undefined, ['-runTests', '-testPlatform', 'StandaloneLinux64']), true, 'a player test run builds a player');
});

test('a capture reel run is heavy: it builds a player when its build is stale', () => {
  assert.equal(heavy('CaptureReelRun.Run', ['-quit']), true);
});

test('scene and asset builders, captures, tests and compile checks are not heavy', () => {
  for (const m of ['WorkshopSceneBuilder.Build', 'WorkshopAssetBuilder.Build', 'LadderLookBuilder.Build', 'ItemIconBake.Run',
    'MapPictureBake.Run', 'UnitModelBake.Run', 'ImagoBuild.Check', 'ItchCoverBuild.Run', 'ReleaseCompileCheck.Run', 'BattleUiCapture.Run']) {
    assert.equal(heavy(m, ['-quit']), false, m);
  }
  assert.equal(heavy(undefined, ['-quit', '-buildTarget', 'WebGL']), false);
  assert.equal(heavy(undefined, ['-runTests', '-testPlatform', 'EditMode']), false);
  assert.equal(heavy(undefined, undefined), false, 'nothing to classify by');
});

test('a bad setting falls back to the default, never to nothing', () => {
  for (const bad of [undefined, null, 'x', [], [1], ['('], ['Ok\\.Run', '['], {}]) {
    assert.equal(heavy('BuildScripts.BuildWebGLRelease', [], bad), true, JSON.stringify(bad) ?? 'undefined');
  }
  assert.equal(heavy('Only.This', [], ['^Only\\.This$']), true);
  assert.equal(heavy('BuildScripts.BuildWebGLRelease', [], ['^Only\\.This$']), false, 'a good setting replaces the default');
});
