'use strict';

// Every place a queued result is routed onward asks sentBackWork.dropSentBackWork first. A new send-back site
// either asks it too, or is listed below with why its input was never queued behind a head.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const MAIN = path.join(__dirname, '..', 'src', 'main');
const source = (file) => fs.readFileSync(path.join(MAIN, file), 'utf8');

/** A file's top-level functions (and HiveManager's methods, in hive.ts) with their text. */
function functions(file) {
  const start = file === 'hive.ts' ? /^  (?:async )?(?!(?:if|for|while|switch)\b)(\w+)\(.*\{\s*$/ : /^(?:export )?(?:async )?function (\w+)/;
  const out = [];
  for (const line of source(file).split('\n')) {
    const name = start.exec(line)?.[1];
    if (name) out.push({ name: file + ':' + name, text: line });
    else if (out.length) out[out.length - 1].text += '\n' + line;
  }
  return out;
}

const all = fs.readdirSync(MAIN).filter((f) => f.endsWith('.ts')).flatMap(functions);
const GUARD = /\b(?:dropSentBackWork|cancelMergeForSendBack)\(/;
const SINKS = [
  'hiveReview.ts:openReviewCard', 'hiveReview.ts:handleReviewerDone', 'hiveReview.ts:reviewSendBack', 'hiveReview.ts:reviewAccept',
  'hiveAutoMerge.ts:driveHeldAsk', 'hiveMerge.ts:holdApprovedRun', 'hiveModelRuns.ts:sendBackForLandedFindings', 'reviewWaitRoute.ts:toReviewer'
];
const NOT_QUEUED = {
  'hive.ts:sendDesignBack': 'a design send-back has no code head',
  'hiveMerge.ts:sendBackForMergeReview': 'runs inside the approval it judges; a later result goes through holdApprovedRun',
  'hiveTaskMessages.ts:reworkFromPatch': 'the Boss asks for it now',
  'hiveRouting.ts:drainOutboxes': 'an agent asks for it now; a waiting done is dropped by deadDone',
  'playerTextGate.ts:answerPlayerTextHold': 'the Boss asks for it now'
};

test('every routing sink asks whether the head was sent back', () => {
  for (const sink of SINKS) {
    const fn = all.find((f) => f.name === sink);
    assert.ok(fn, sink + ' is gone: name its successor here');
    assert.match(fn.text, /\bdropSentBackWork\(/, sink);
  }
});

test('every send-back site is guarded or listed with a reason', () => {
  const sites = all.filter((f) => /\b(?:this|hive)\.applyRework\(/.test(f.text));
  const unguarded = sites.filter((f) => !GUARD.test(f.text)).map((f) => f.name);
  assert.deepEqual(unguarded.sort(), Object.keys(NOT_QUEUED).sort());
});
