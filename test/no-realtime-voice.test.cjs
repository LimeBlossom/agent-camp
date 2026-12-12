'use strict';

// Card 1848 (Lime, 2026-12-05: "Remove voice mode"): Realtime Michael, the inherited OpenAI Realtime voice
// orchestrator, is gone. Free Flow dictation (Groq) is a different feature and stays.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const exists = (rel) => fs.existsSync(path.join(root, rel));
function walk(dir, out = []) {
  for (const e of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
    const rel = path.join(dir, e.name);
    if (e.isDirectory()) walk(rel, out);
    else out.push(rel);
  }
  return out;
}
const sources = () => ['src/main', 'src/preload', 'src/renderer/src', 'src/shared'].flatMap((d) => walk(d))
  .filter((f) => /\.(ts|tsx|json|md)$/.test(f) && !/i18n[\\/]locales/.test(f));

test('no realtime module remains', () => {
  for (const rel of [
    'src/renderer/src/realtime', 'src/renderer/src/components/RealtimeMichaelToggle.tsx',
    'src/main/realtime.ts', 'src/main/realtimeActions.ts', 'src/main/realtimeCost.ts',
    'src/main/realtimeCompletionWatcher.ts', 'src/main/realtimeFloorWatcher.ts', 'src/shared/realtimePricing.ts'
  ]) assert.equal(exists(rel), false, `${rel} must be removed`);
  const left = sources().filter((f) => /realtime/i.test(path.basename(f)));
  assert.deepEqual(left, [], 'no source file is named for realtime');
});

test('no realtime IPC channel, preload bridge or settings field remains', () => {
  const offenders = [];
  for (const f of sources()) {
    const text = read(f);
    for (const re of [/['"`]realtime:/, /\brealtime(?:HasOpenAiKey|MintToken|Action|SetSessionLive|DrainCompletions|WaitFor)\b/,
      /\bonRealtime[A-Z]\w*/, /\brealtimeVoiceEnabled\b/, /\brealtimeIdleDisconnectMs\b/, /RealtimeMichael/, /@openai\/agents-realtime/]) {
      if (re.test(text)) offenders.push(`${f}: ${re}`);
    }
  }
  assert.deepEqual(offenders, []);
});

test('the realtime dependency is gone from package.json', () => {
  const pkg = JSON.parse(read('package.json'));
  assert.equal(Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }).filter((n) => /agents-realtime/.test(n)).length, 0);
});

test('Free Flow dictation is untouched', () => {
  const config = read('src/main/config.ts');
  assert.match(config, /freeflowEnabled/);
  assert.match(read('src/renderer/src/components/MessageQueueComposer.tsx'), /queueComposer\.voice/);
});

test('no voice-only i18n keys remain in any locale', () => {
  const dir = 'src/renderer/src/i18n/locales';
  const gone = ['openaiKey', 'openaiKeyDesc1', 'openaiKeyDesc2', 'voiceChat', 'voiceChatDesc', 'realtime', 'idleDisconnect', 'idleDisconnectDesc', 'keySaved', 'noKey',
    'keyPlaceholderSaved', 'save', 'keySavedNote', 'couldNotSave', '30s', '1m', '2m', '3m', '5m', '10m', 'never'];
  const bad = [];
  for (const f of fs.readdirSync(path.join(root, dir))) {
    const j = JSON.parse(read(`${dir}/${f}`));
    if (j.devicePicker) bad.push(`${f}: devicePicker`);
    if (j.costHud && Object.keys(j.costHud).some((k) => k !== 'tok')) bad.push(`${f}: costHud`);
    if (j.realtimeToggle) bad.push(`${f}: realtimeToggle namespace`);
    if (!j.settings || !j.settings.voice || typeof j.settings.voice.setItUpNow !== 'string') bad.push(`${f}: settings.voice.setItUpNow`);
    for (const k of gone) if (j.settings && j.settings.voice && k in j.settings.voice) bad.push(`${f}: settings.voice.${k}`);
  }
  assert.deepEqual(bad, []);
});
